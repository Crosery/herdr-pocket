/**
 * Real-Process Official Server End-to-End Verification (`B-32` / `T-048` Re-Audit).
 *
 * Spawns an unmodified `apps/relay/src/main.ts` child process backed by an isolated
 * temp SQLite DB and an ephemeral localhost port (`0`), wired to a local fake GitHub
 * OAuth 2.0 HTTP server (no internal Relay modules mocked).
 *
 * Exercises the complete real HTTP + WebSocket round-trip:
 * 1. PKCE S256 OAuth login -> fragment-only deep-link callback (`herdrpocket://auth/callback#...`)
 * 2. Tenant creation / device enrollment (`POST /v1/auth/device`) + host pairing (`POST /v1/auth/pair-code` -> `POST /v1/pair`)
 * 3. Mandatory cryptographic device bind proof (`POST /v1/tenant/devices/bind`, blocks cross-tenant hijack)
 * 4. Real WebSocket tenant isolation (snapshot filtering, cross-tenant RPC denial, per-IP WS connection cap)
 * 5. Production `/v1/files-fast/stream` via default `files.readChunk` host RPC (`200`, `206`, `304`, cross-tenant `404`)
 * 6. Zero-Knowledge E2EE vault write/read/search (`atmamis.e2ee.v1`), raw SQLite zero-plaintext check, cross-tenant denial
 * 7. Telemetry auth & per-IP rate limiting + expired `oauth_sessions` pruning
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import {
  computeE2eeBlindIndex,
  openE2eeEnvelope,
  sealE2eeEnvelope,
  type E2eeCipherEnvelopeV1,
} from "@herdr-pocket/protocol";
import { OPAQUE_TENANT_DENIAL_MESSAGE } from "../src/tenantIsolation.ts";

const RELAY_MAIN_PATH = resolve(fileURLToPath(new URL("../src/main.ts", import.meta.url)));
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

interface FakeGitHubUser {
  readonly id: number;
  readonly login: string;
  readonly name: string;
  readonly email: string;
}

async function startFakeGitHubOAuthServer() {
  const issuedCodes = new Map<
    string,
    {
      readonly user: FakeGitHubUser;
      readonly codeChallenge: string;
      readonly redirectUri: string;
    }
  >();
  const accessTokens = new Map<string, FakeGitHubUser>();
  let nextUser: FakeGitHubUser = {
    id: 1001,
    login: "alice-dev",
    name: "Alice Official",
    email: "alice@tenant.example",
  };

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/login/oauth/authorize") {
      const state = url.searchParams.get("state") ?? "";
      const redirectUri = url.searchParams.get("redirect_uri") ?? "";
      const codeChallenge = url.searchParams.get("code_challenge") ?? "";
      const method = url.searchParams.get("code_challenge_method") ?? "";
      if (!state || !redirectUri || !codeChallenge || method !== "S256") {
        res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "invalid_request" }));
        return;
      }
      const code = `gh_code_${randomBytes(12).toString("base64url")}`;
      issuedCodes.set(code, { user: nextUser, codeChallenge, redirectUri });
      const callbackUrl = new URL(redirectUri);
      callbackUrl.searchParams.set("code", code);
      callbackUrl.searchParams.set("state", state);
      res.writeHead(302, { Location: callbackUrl.toString() }).end();
      return;
    }

    if (req.method === "POST" && url.pathname === "/login/oauth/access_token") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
      const code = form.get("code") ?? "";
      const verifier = form.get("code_verifier") ?? "";
      const redirectUri = form.get("redirect_uri") ?? "";
      const rec = issuedCodes.get(code);
      issuedCodes.delete(code);
      if (!rec || rec.redirectUri !== redirectUri) {
        res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "bad_verification_code" }));
        return;
      }
      const computedChallenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
      if (computedChallenge !== rec.codeChallenge) {
        res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "pkce_verification_failed" }));
        return;
      }
      const token = `gho_test_${randomBytes(16).toString("base64url")}`;
      accessTokens.set(token, rec.user);
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ access_token: token, token_type: "bearer" }));
      return;
    }

    if (req.method === "GET" && (url.pathname === "/user" || url.pathname === "/user/emails")) {
      const auth = req.headers.authorization ?? "";
      const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      const user = accessTokens.get(token);
      if (!user) {
        res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ message: "Bad credentials" }));
        return;
      }
      if (url.pathname === "/user") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({ id: user.id, login: user.login, name: user.name, email: user.email }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify([{ email: user.email, primary: true, verified: true }]),
      );
      return;
    }

    res.writeHead(404).end();
  });

  const port = await new Promise<number>((resolvePort, rejectPort) => {
    server.once("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") rejectPort(new Error("failed to bind fake OAuth server"));
      else resolvePort(addr.port);
    });
  });

  cleanups.push(async () => {
    await new Promise<void>((done) => server.close(() => done()));
  });

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    setNextUser(user: FakeGitHubUser) {
      nextUser = user;
    },
  };
}

async function spawnRealRelayProcess(opts: {
  readonly fakeOAuthBaseUrl: string;
  readonly adminToken: string;
  readonly maxConnectionsPerIp: number;
  readonly telemetryRateLimitPerMin: number;
}) {
  const dir = mkdtempSync(join(tmpdir(), "hp-b32-official-e2e-"));
  const dbPath = join(dir, "relay.db");
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];

  const child: ChildProcess = spawn(process.execPath, [RELAY_MAIN_PATH], {
    env: {
      ...process.env,
      POCKET_HOST: "127.0.0.1",
      POCKET_PORT: "0",
      POCKET_DB: dbPath,
      POCKET_ADMIN_TOKEN: opts.adminToken,
      POCKET_STUN_PORT: "0",
      RELAY_REQUIRE_DEVICE_BIND_PROOF: "1",
      RELAY_TELEMETRY_REQUIRE_AUTH: "1",
      RELAY_TELEMETRY_RATE_LIMIT_PER_MIN: String(opts.telemetryRateLimitPerMin),
      RELAY_MAX_CONNECTIONS_PER_IP: String(opts.maxConnectionsPerIp),
      RELAY_OAUTH_GITHUB_CLIENT_ID: "test-gh-client-id",
      RELAY_OAUTH_GITHUB_CLIENT_SECRET: "test-gh-client-secret",
      RELAY_OAUTH_GITHUB_AUTHORIZE_URL: `${opts.fakeOAuthBaseUrl}/login/oauth/authorize`,
      RELAY_OAUTH_GITHUB_TOKEN_URL: `${opts.fakeOAuthBaseUrl}/login/oauth/access_token`,
      RELAY_OAUTH_GITHUB_USER_URL: `${opts.fakeOAuthBaseUrl}/user`,
      RELAY_OAUTH_GITHUB_EMAILS_URL: `${opts.fakeOAuthBaseUrl}/user/emails`,
      RELAY_OAUTH_ALLOW_LOOPBACK_REDIRECT: "1",
      RELAY_OSS_PROVIDER: "none",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const baseUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
    const timer = setTimeout(() => {
      rejectUrl(
        new Error(
          `Relay child process did not start in time.\nstdout:\n${stdoutLines.join("")}\nstderr:\n${stderrLines.join("")}`,
        ),
      );
    }, 15_000);
    timer.unref?.();

    const onChunk = (buf: Buffer) => {
      const text = buf.toString("utf8");
      stdoutLines.push(text);
      const match = /\[relay\] listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(stdoutLines.join(""));
      if (match) {
        clearTimeout(timer);
        resolveUrl(match[1]!);
      }
    };
    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", (buf: Buffer) => stderrLines.push(buf.toString("utf8")));
    child.once("exit", (code, sig) => {
      clearTimeout(timer);
      rejectUrl(
        new Error(
          `Relay child exited early (code=${code}, sig=${sig}).\nstdout:\n${stdoutLines.join("")}\nstderr:\n${stderrLines.join("")}`,
        ),
      );
    });
  });

  cleanups.push(async () => {
    if (child.exitCode === null && !child.killed) {
      await new Promise<void>((done) => {
        const killTimer = setTimeout(() => {
          child.kill("SIGKILL");
          done();
        }, 4_000);
        killTimer.unref?.();
        child.once("exit", () => {
          clearTimeout(killTimer);
          done();
        });
        child.kill("SIGTERM");
      });
    }
    rmSync(dir, { recursive: true, force: true });
  });

  return { child, baseUrl, wsBaseUrl: baseUrl.replace(/^http:/, "ws:"), dbPath };
}

async function runOAuthLoginFlow(
  relayBaseUrl: string,
  fakeOAuth: { setNextUser(u: FakeGitHubUser): void },
  user: FakeGitHubUser,
): Promise<{ sessionToken: string; tenantId: string; state: string; callbackUrl: string }> {
  fakeOAuth.setNextUser(user);
  const startRes = await fetch(`${relayBaseUrl}/v1/auth/oauth/github/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clientRedirectUri: "herdrpocket://auth/callback" }),
  });
  assert.equal(startRes.status, 200);
  const started = (await startRes.json()) as {
    authorizeUrl: string;
    state: string;
    codeChallengeMethod: string;
  };
  assert.equal(started.codeChallengeMethod, "S256");

  // Step 1: Fake GitHub authorize endpoint redirects to Relay's /v1/auth/oauth/github/callback?code=...&state=...
  const providerRedirect = await fetch(started.authorizeUrl, { redirect: "manual" });
  assert.equal(providerRedirect.status, 302);
  const callbackUrl = providerRedirect.headers.get("location") ?? "";
  assert.ok(callbackUrl.startsWith(`${relayBaseUrl}/v1/auth/oauth/github/callback?`));

  // Step 2: Real Relay callback verifies state + PKCE with fake GitHub and redirects 302 to fragment-only deep link
  const cbRes = await fetch(callbackUrl, { redirect: "manual" });
  assert.equal(cbRes.status, 302);
  assert.equal(cbRes.headers.get("cache-control"), "no-store");
  assert.equal(cbRes.headers.get("referrer-policy"), "no-referrer");
  const deepLink = cbRes.headers.get("location") ?? "";
  assert.ok(deepLink.startsWith("herdrpocket://auth/callback#"), `expected canonical deep link fragment, got ${deepLink}`);
  assert.ok(!deepLink.split("#")[0]!.includes("sessionToken"), "sessionToken must never appear in query string");

  const fragment = new URLSearchParams(deepLink.slice(deepLink.indexOf("#") + 1));
  const sessionToken = fragment.get("sessionToken") ?? "";
  const tenantId = fragment.get("tenantId") ?? "";
  assert.ok(sessionToken.startsWith("ps_"));
  assert.ok(tenantId.startsWith("t_"));
  assert.equal(fragment.get("provider"), "github");
  assert.equal(fragment.get("state"), started.state);

  return { sessionToken, tenantId, state: started.state, callbackUrl };
}

interface WsSession {
  readonly ws: WebSocket;
  readonly frames: Array<Record<string, unknown>>;
  waitForFrame(predicate: (frame: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

async function openRelayWs(wsUrl: string, token: string): Promise<WsSession> {
  const frames: Array<Record<string, unknown>> = [];
  const waiters: Array<{
    predicate: (f: Record<string, unknown>) => boolean;
    resolve: (f: Record<string, unknown>) => void;
  }> = [];

  const ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${token}` } });
  // Attach message listener BEFORE awaiting `open` so immediate welcome/snapshot frames on Linux are never dropped.
  ws.on("message", (data, isBinary) => {
    if (isBinary) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
    } catch {
      return;
    }
    frames.push(parsed);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (waiters[i]!.predicate(parsed)) {
        const w = waiters.splice(i, 1)[0]!;
        w.resolve(parsed);
      }
    }
  });

  await new Promise<void>((resolveOpen, rejectOpen) => {
    const t = setTimeout(() => rejectOpen(new Error(`WS open timeout: ${wsUrl}`)), 8_000);
    t.unref?.();
    ws.once("open", () => {
      clearTimeout(t);
      resolveOpen();
    });
    ws.once("error", (err) => {
      clearTimeout(t);
      rejectOpen(err);
    });
  });

  const session: WsSession = {
    ws,
    frames,
    waitForFrame(predicate, timeoutMs = 8_000) {
      const existing = frames.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolveFrame, rejectFrame) => {
        const t = setTimeout(() => rejectFrame(new Error("Timed out waiting for WS frame")), timeoutMs);
        t.unref?.();
        waiters.push({
          predicate,
          resolve: (frame) => {
            clearTimeout(t);
            resolveFrame(frame);
          },
        });
      });
    },
    close() {
      if (ws.readyState === WebSocket.CLOSED) return Promise.resolve();
      return new Promise<void>((done) => {
        ws.once("close", () => done());
        ws.close();
      });
    },
  };

  cleanups.push(() => session.close());
  return session;
}

describe("B-32 Official Server Real-Process E2E", () => {
  it("completes real HTTP/WS OAuth -> tenant/device bind proof -> fast binary stream -> E2EE -> cross-tenant isolation & hardening guards", async () => {
    const fakeOAuth = await startFakeGitHubOAuthServer();
    const adminToken = `adm_${randomBytes(24).toString("hex")}`;
    const relay = await spawnRealRelayProcess({
      fakeOAuthBaseUrl: fakeOAuth.baseUrl,
      adminToken,
      maxConnectionsPerIp: 4,
      telemetryRateLimitPerMin: 3,
    });

    // 1. Health, OAuth providers & zero-knowledge security boundary
    const health = (await (await fetch(`${relay.baseUrl}/v1/health`)).json()) as { ok: boolean };
    assert.equal(health.ok, true);

    const providers = (await (await fetch(`${relay.baseUrl}/v1/auth/providers`)).json()) as {
      enabled: boolean;
      providers: { github: { enabled: boolean }; google: { enabled: boolean } };
    };
    assert.equal(providers.enabled, true);
    assert.equal(providers.providers.github.enabled, true);
    assert.equal(providers.providers.google.enabled, false);

    const boundary = (await (await fetch(`${relay.baseUrl}/v1/security/boundary`)).json()) as {
      planes: {
        control_plane_metadata: { holdsE2eeDecryptionKeys: boolean };
        e2ee_ciphertext_only: { serverCanDecrypt: boolean };
      };
    };
    assert.equal(boundary.planes.control_plane_metadata.holdsE2eeDecryptionKeys, false);
    assert.equal(boundary.planes.e2ee_ciphertext_only.serverCanDecrypt, false);

    // 2. Full real PKCE OAuth login for Alice and Bob (including state replay rejection)
    const alice = await runOAuthLoginFlow(relay.baseUrl, fakeOAuth, {
      id: 2001,
      login: "alice-e2e",
      name: "Alice E2E",
      email: "alice@official.example",
    });
    const bob = await runOAuthLoginFlow(relay.baseUrl, fakeOAuth, {
      id: 2002,
      login: "bob-e2e",
      name: "Bob E2E",
      email: "bob@official.example",
    });
    assert.notEqual(alice.tenantId, bob.tenantId);

    const replayRes = await fetch(alice.callbackUrl, { redirect: "manual" });
    assert.equal(replayRes.status, 401);

    const aliceMe = (await (
      await fetch(`${relay.baseUrl}/v1/auth/me`, {
        headers: { Authorization: `Bearer ${alice.sessionToken}` },
      })
    ).json()) as { tenantId: string; canDecryptE2eeContent: boolean };
    assert.equal(aliceMe.tenantId, alice.tenantId);
    assert.equal(aliceMe.canDecryptE2eeContent, false);

    // 3. OAuth-to-device enrollment + OAuth host pair code + strict cryptographic bind proof
    const enrollAliceViewer = await fetch(`${relay.baseUrl}/v1/auth/device`, {
      method: "POST",
      headers: { Authorization: `Bearer ${alice.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "viewer", name: "Alice Desktop", platform: "macos" }),
    });
    assert.equal(enrollAliceViewer.status, 201);
    const aliceViewer = (await enrollAliceViewer.json()) as { device: { id: string }; token: string; tenantId: string };
    assert.equal(aliceViewer.tenantId, alice.tenantId);

    const enrollBobViewer = await fetch(`${relay.baseUrl}/v1/auth/device`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bob.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "viewer", name: "Bob Phone", platform: "ios" }),
    });
    assert.equal(enrollBobViewer.status, 201);
    const bobViewer = (await enrollBobViewer.json()) as { device: { id: string }; token: string; tenantId: string };

    // Mint OAuth-owned host pair code for Alice and redeem via real POST /v1/pair
    const pairCodeRes = await fetch(`${relay.baseUrl}/v1/auth/pair-code`, {
      method: "POST",
      headers: { Authorization: `Bearer ${alice.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "host" }),
    });
    assert.equal(pairCodeRes.status, 200);
    const pairCodeBody = (await pairCodeRes.json()) as { code: string; tenantId: string };
    assert.equal(pairCodeBody.tenantId, alice.tenantId);

    const pairHostRes = await fetch(`${relay.baseUrl}/v1/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: pairCodeBody.code, kind: "host", name: "Alice Mac Studio", platform: "macos" }),
    });
    assert.equal(pairHostRes.status, 200);
    const aliceHost = (await pairHostRes.json()) as { device: { id: string }; token: string };

    // Also mint an admin host pair code (initially unbound) to test mandatory device bind proof
    const adminCodeRes = await fetch(`${relay.baseUrl}/v1/pair/codes`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "host" }),
    });
    assert.equal(adminCodeRes.status, 200);
    const adminCode = ((await adminCodeRes.json()) as { code: string }).code;
    const rawHost = (await (
      await fetch(`${relay.baseUrl}/v1/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: adminCode, kind: "host", name: "Unbound Host", platform: "linux" }),
      })
    ).json()) as { device: { id: string }; token: string };

    // Bob cannot hijack unbound rawHost without proof or with wrong token
    const hijackNoProof = await fetch(`${relay.baseUrl}/v1/tenant/devices/bind`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bob.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: rawHost.device.id }),
    });
    assert.equal(hijackNoProof.status, 403);
    assert.equal(((await hijackNoProof.json()) as { error: { message: string } }).error.message, OPAQUE_TENANT_DENIAL_MESSAGE);

    const hijackWrongToken = await fetch(`${relay.baseUrl}/v1/tenant/devices/bind`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bob.sessionToken}`,
        "Content-Type": "application/json",
        "X-Pocket-Device-Token": "hp_wrong_token_proof",
      },
      body: JSON.stringify({ deviceId: rawHost.device.id }),
    });
    assert.equal(hijackWrongToken.status, 403);

    // Alice binds rawHost using cryptographic X-Pocket-Device-Token proof
    const validBind = await fetch(`${relay.baseUrl}/v1/tenant/devices/bind`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${alice.sessionToken}`,
        "Content-Type": "application/json",
        "X-Pocket-Device-Token": rawHost.token,
      },
      body: JSON.stringify({ deviceId: rawHost.device.id }),
    });
    assert.equal(validBind.status, 200);
    assert.equal(((await validBind.json()) as { tenantId: string }).tenantId, alice.tenantId);

    // Even with the real token, Bob cannot re-bind a device already owned by Alice
    const stealBound = await fetch(`${relay.baseUrl}/v1/tenant/devices/bind`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bob.sessionToken}`,
        "Content-Type": "application/json",
        "X-Pocket-Device-Token": rawHost.token,
      },
      body: JSON.stringify({ deviceId: rawHost.device.id }),
    });
    assert.equal(stealBound.status, 403);

    const aliceDevicesList = (await (
      await fetch(`${relay.baseUrl}/v1/tenant/devices`, {
        headers: { Authorization: `Bearer ${alice.sessionToken}` },
      })
    ).json()) as { deviceIds: string[] };
    assert.ok(aliceDevicesList.deviceIds.includes(aliceHost.device.id));
    assert.ok(aliceDevicesList.deviceIds.includes(rawHost.device.id));
    assert.ok(!aliceDevicesList.deviceIds.includes(bobViewer.device.id));

    // 4. Real WebSocket round-trip: tenant isolation + default production /v1/files-fast/stream (NO 501!)
    const binaryPayload = randomBytes(320 * 1024); // spans > 256 KiB chunk boundary
    const binarySha = createHash("sha256").update(binaryPayload).digest("hex");
    const fixedMtime = 1_760_000_000_000;

    const hostWs = await openRelayWs(`${relay.wsBaseUrl}/v1/ws`, aliceHost.token);
    await hostWs.waitForFrame((f) => f.type === "snapshot");
    hostWs.ws.on("message", (raw, isBinary) => {
      if (isBinary) return;
      const frame = JSON.parse(raw.toString("utf8")) as {
        type?: string;
        id?: string;
        method?: string;
        params?: { path?: string; offset?: number; length?: number };
      };
      if (frame.type === "rpc" && frame.method === "files.readChunk" && frame.id) {
        const offset = Math.max(0, Number(frame.params?.offset ?? 0));
        const length = Math.max(0, Number(frame.params?.length ?? 256 * 1024));
        const slice = binaryPayload.subarray(offset, Math.min(binaryPayload.length, offset + length));
        hostWs.ws.send(
          JSON.stringify({
            type: "rpc_result",
            id: frame.id,
            result: {
              path: frame.params?.path ?? "report.bin",
              size: binaryPayload.length,
              mtime: fixedMtime,
              offset,
              bytes: slice.length,
              eof: offset + slice.length >= binaryPayload.length,
              mime: "application/octet-stream",
              base64: slice.toString("base64"),
            },
          }),
        );
      }
    });

    const aliceViewerWs = await openRelayWs(`${relay.wsBaseUrl}/v1/ws`, aliceViewer.token);
    const aliceSnap = (await aliceViewerWs.waitForFrame((f) => f.type === "snapshot")) as {
      devices: Array<{ id: string }>;
    };
    assert.ok(
      aliceSnap.devices.some((d) => d.id === aliceHost.device.id),
      "Alice viewer WS snapshot must include Alice's host",
    );

    const bobViewerWs = await openRelayWs(`${relay.wsBaseUrl}/v1/ws`, bobViewer.token);
    const bobSnap = (await bobViewerWs.waitForFrame((f) => f.type === "snapshot")) as {
      devices: Array<{ id: string }>;
    };
    assert.ok(
      !bobSnap.devices.some((d) => d.id === aliceHost.device.id || d.id === aliceViewer.device.id),
      "Bob viewer WS snapshot must NEVER expose Alice's devices",
    );

    // Bob's cross-tenant WS RPC to Alice's host must be rejected with opaque denial
    bobViewerWs.ws.send(
      JSON.stringify({ type: "rpc", id: "cross-rpc-1", to: aliceHost.device.id, method: "files.list", params: {} }),
    );
    const crossRpcResp = (await bobViewerWs.waitForFrame(
      (f) => f.type === "rpc_result" && f.id === "cross-rpc-1",
    )) as { error?: { code: string; message: string } };
    assert.equal(crossRpcResp.error?.code, "forbidden");
    assert.equal(crossRpcResp.error?.message, OPAQUE_TENANT_DENIAL_MESSAGE);

    // Production /v1/files-fast/stream (no mock fastBinaryFileReader!) streams 200, 206, 304 from real WS host
    const stream200 = await fetch(
      `${relay.baseUrl}/v1/files-fast/stream?deviceId=${encodeURIComponent(aliceHost.device.id)}&path=report.bin`,
      { headers: { Authorization: `Bearer ${alice.sessionToken}` } },
    );
    assert.equal(stream200.status, 200);
    const streamEtag = stream200.headers.get("etag") ?? "";
    assert.ok(streamEtag.startsWith('W/"hc-'));
    const fullBytes = Buffer.from(await stream200.arrayBuffer());
    assert.equal(createHash("sha256").update(fullBytes).digest("hex"), binarySha);

    const stream206 = await fetch(
      `${relay.baseUrl}/v1/files-fast/stream?deviceId=${encodeURIComponent(aliceHost.device.id)}&path=report.bin`,
      { headers: { Authorization: `Bearer ${alice.sessionToken}`, Range: "bytes=260000-270000" } },
    );
    assert.equal(stream206.status, 206);
    const rangeBytes = Buffer.from(await stream206.arrayBuffer());
    assert.deepEqual(rangeBytes, binaryPayload.subarray(260_000, 270_001));

    const stream304 = await fetch(
      `${relay.baseUrl}/v1/files-fast/stream?deviceId=${encodeURIComponent(aliceHost.device.id)}&path=report.bin`,
      { headers: { Authorization: `Bearer ${alice.sessionToken}`, "If-None-Match": streamEtag } },
    );
    assert.equal(stream304.status, 304);
    assert.equal((await stream304.arrayBuffer()).byteLength, 0);

    // Bob is denied access to Alice's /v1/files-fast/stream with opaque 404
    const bobFastStream = await fetch(
      `${relay.baseUrl}/v1/files-fast/stream?deviceId=${encodeURIComponent(aliceHost.device.id)}&path=report.bin`,
      { headers: { Authorization: `Bearer ${bob.sessionToken}` } },
    );
    assert.equal(bobFastStream.status, 404);
    assert.equal(((await bobFastStream.json()) as { error: { message: string } }).error.message, OPAQUE_TENANT_DENIAL_MESSAGE);

    // 5. Zero-Knowledge E2EE Vault write / read / blind-index search / cross-tenant rejection
    const masterKey = randomBytes(32);
    const secretMarker = `e2ee-real-process-secret-${randomBytes(8).toString("hex")}`;
    const envelope = sealE2eeEnvelope({
      masterKey,
      tenantId: alice.tenantId,
      resourceKind: "memory",
      resourceId: "mem-b32-e2e-01",
      keyVersion: 1,
      plaintext: Buffer.from(secretMarker, "utf8"),
      blindTerms: [{ field: "tag", value: "official-launch" }],
    });

    const putBlobRes = await fetch(`${relay.baseUrl}/v1/e2ee/blobs`, {
      method: "POST",
      headers: { Authorization: `Bearer ${alice.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(envelope),
    });
    assert.equal(putBlobRes.status, 201);
    const storedBlob = (await putBlobRes.json()) as { id: string; envelope: E2eeCipherEnvelopeV1 };

    // Read & decrypt locally as Alice
    const getBlobRes = await fetch(`${relay.baseUrl}/v1/e2ee/blobs/${encodeURIComponent(storedBlob.id)}`, {
      headers: { Authorization: `Bearer ${alice.sessionToken}` },
    });
    assert.equal(getBlobRes.status, 200);
    const fetchedBlob = (await getBlobRes.json()) as { envelope: E2eeCipherEnvelopeV1 };
    const opened = openE2eeEnvelope({
      masterKey,
      envelope: fetchedBlob.envelope,
      expectedTenantId: alice.tenantId,
      expectedResourceKind: "memory",
      expectedResourceId: "mem-b32-e2e-01",
    });
    assert.equal(Buffer.from(opened).toString("utf8"), secretMarker);

    // Blind-index search works for Alice and returns empty for Bob
    const blindToken = computeE2eeBlindIndex({
      masterKey,
      tenantId: alice.tenantId,
      keyVersion: 1,
      field: "tag",
      value: "official-launch",
    });
    const aliceSearch = (await (
      await fetch(`${relay.baseUrl}/v1/e2ee/search?token=${encodeURIComponent(blindToken)}`, {
        headers: { Authorization: `Bearer ${alice.sessionToken}` },
      })
    ).json()) as { blobs: Array<{ id: string }> };
    assert.equal(aliceSearch.blobs.length, 1);
    assert.equal(aliceSearch.blobs[0]!.id, storedBlob.id);

    const bobSearch = (await (
      await fetch(`${relay.baseUrl}/v1/e2ee/search?token=${encodeURIComponent(blindToken)}`, {
        headers: { Authorization: `Bearer ${bob.sessionToken}` },
      })
    ).json()) as { blobs: Array<{ id: string }> };
    assert.equal(bobSearch.blobs.length, 0);

    // Bob cannot read or delete Alice's E2EE blob even with exact blobId
    const bobGetBlob = await fetch(`${relay.baseUrl}/v1/e2ee/blobs/${encodeURIComponent(storedBlob.id)}`, {
      headers: { Authorization: `Bearer ${bob.sessionToken}` },
    });
    assert.equal(bobGetBlob.status, 404);
    const bobDelBlob = await fetch(`${relay.baseUrl}/v1/e2ee/blobs/${encodeURIComponent(storedBlob.id)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${bob.sessionToken}` },
    });
    assert.equal(bobDelBlob.status, 404);

    // Control plane can never fetch E2EE keys, and raw SQLite DB contains zero plaintext
    const keyReq = await fetch(`${relay.baseUrl}/v1/e2ee/keys`, {
      headers: { Authorization: `Bearer ${alice.sessionToken}` },
    });
    assert.equal(keyReq.status, 403);
    const rawDbBytes = readFileSync(relay.dbPath);
    assert.equal(rawDbBytes.includes(Buffer.from(secretMarker, "utf8")), false, "SQLite DB must contain zero plaintext");

    // 6. T-048 Defect #6 hardening guards live in spawned process:
    // (a) Telemetry auth & per-IP rate limiting
    const unauthStats = await fetch(`${relay.baseUrl}/v1/telemetry/stats`);
    assert.equal(unauthStats.status, 403);
    const oauthStats = await fetch(`${relay.baseUrl}/v1/telemetry/stats`, {
      headers: { Authorization: `Bearer ${alice.sessionToken}` },
    });
    assert.equal(oauthStats.status, 403);
    const adminStats = await fetch(`${relay.baseUrl}/v1/telemetry/stats`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(adminStats.status, 200);

    const telBody = JSON.stringify({
      events: [{ event: "app.boot", durationMs: 120, platform: "macos", appVersion: "0.3.46-beta.32" }],
    });
    const unauthTelPost = await fetch(`${relay.baseUrl}/v1/telemetry/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: telBody,
    });
    assert.equal(unauthTelPost.status, 401);

    for (let i = 0; i < 3; i += 1) {
      const okPost = await fetch(`${relay.baseUrl}/v1/telemetry/events`, {
        method: "POST",
        headers: { Authorization: `Bearer ${alice.sessionToken}`, "Content-Type": "application/json" },
        body: telBody,
      });
      assert.equal(okPost.status, 202, `telemetry request #${i + 1} within limit must succeed`);
    }
    const rateLimitedTel = await fetch(`${relay.baseUrl}/v1/telemetry/events`, {
      method: "POST",
      headers: { Authorization: `Bearer ${alice.sessionToken}`, "Content-Type": "application/json" },
      body: telBody,
    });
    assert.equal(rateLimitedTel.status, 429);
    assert.ok(Number(rateLimitedTel.headers.get("retry-after") ?? "0") >= 1);

    // (b) Per-IP active WebSocket cap (`RELAY_MAX_CONNECTIONS_PER_IP=4`; 3 are open: hostWs, aliceViewerWs, bobViewerWs)
    const fourthWs = await openRelayWs(`${relay.wsBaseUrl}/v1/ws`, rawHost.token);
    await fourthWs.waitForFrame((f) => f.type === "snapshot");

    const fifthStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
      const ws = new WebSocket(`${relay.wsBaseUrl}/v1/ws`, {
        headers: { Authorization: `Bearer ${aliceViewer.token}` },
      });
      ws.once("unexpected-response", (_req, res) => {
        res.resume();
        resolveStatus(res.statusCode ?? 0);
      });
      ws.once("open", () => {
        ws.close();
        resolveStatus(101);
      });
      ws.once("error", () => {});
      setTimeout(() => rejectStatus(new Error("timeout waiting for 429 WS rejection")), 5_000).unref?.();
    });
    assert.equal(fifthStatus, 429, "5th concurrent WS from same IP must be rejected with 429");

    // Closing 4th socket frees the slot cleanly (no counter leak)
    await fourthWs.close();
    const retryFourthWs = await openRelayWs(`${relay.wsBaseUrl}/v1/ws`, rawHost.token);
    await retryFourthWs.waitForFrame((f) => f.type === "snapshot");

    // (c) Expired `oauth_sessions` rows are automatically pruned in SQLite on new OAuth activity
    const dbCheck = new DatabaseSync(relay.dbPath);
    try {
      const expiredHash = createHash("sha256").update("ps_expired_test_row").digest("hex");
      dbCheck
        .prepare(
          `INSERT INTO oauth_sessions (token_hash, account_id, tenant_id, provider, created_at, expires_at, revoked_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(expiredHash, "acc_expired", alice.tenantId, "github", 1_000, 2_000);
      const before = dbCheck
        .prepare("SELECT COUNT(*) AS n FROM oauth_sessions WHERE token_hash = ?")
        .get(expiredHash) as { n: number };
      assert.equal(before.n, 1);

      // Trigger OAuth start on real Relay process -> invokes pruneExpiredSessions
      const triggerStart = await fetch(`${relay.baseUrl}/v1/auth/oauth/github/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(triggerStart.status, 200);

      const after = dbCheck
        .prepare("SELECT COUNT(*) AS n FROM oauth_sessions WHERE token_hash = ?")
        .get(expiredHash) as { n: number };
      assert.equal(after.n, 0, "expired oauth_sessions row must be pruned automatically");
    } finally {
      dbCheck.close();
    }
  });
});
