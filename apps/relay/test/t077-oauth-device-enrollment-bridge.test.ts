import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { WebSocket } from "ws";
import {
  CANONICAL_DEEP_LINK_CALLBACK,
  computePkceS256Challenge,
  validateOAuthRedirectUri,
  type OAuthConfig,
} from "../src/oauthAccounts.ts";
import { Relay, type RelayOptions } from "../src/server.ts";
import { OPAQUE_TENANT_DENIAL_MESSAGE } from "../src/tenantIsolation.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

interface MockGitHubUser {
  readonly id: number;
  readonly login: string;
  readonly name: string;
  readonly verifiedEmail: string;
}

interface MockOAuthFixture {
  readonly expectedChallenges: Map<string, string>;
  nextUser: MockGitHubUser;
}

function createMockGitHubFetch(fixture: MockOAuthFixture): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/github/token")) {
      const params = new URLSearchParams(String(init?.body ?? ""));
      const code = params.get("code") ?? "";
      const verifier = params.get("code_verifier") ?? "";
      const expected = fixture.expectedChallenges.get(code);
      if (!expected || computePkceS256Challenge(verifier) !== expected) {
        return new Response(JSON.stringify({ error: "pkce_verification_failed" }), { status: 400 });
      }
      return new Response(JSON.stringify({ access_token: `gho_ephemeral_${code}` }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("/github/user/emails")) {
      return new Response(
        JSON.stringify([{ email: fixture.nextUser.verifiedEmail, primary: true, verified: true }]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.includes("/github/user")) {
      return new Response(
        JSON.stringify({
          id: fixture.nextUser.id,
          login: fixture.nextUser.login,
          name: fixture.nextUser.name,
          email: fixture.nextUser.verifiedEmail,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

async function startOfficialTestRelay(opts?: {
  relayOpts?: Partial<RelayOptions>;
  officialOpts?: RelayOptions["official"];
}) {
  const dir = mkdtempSync(join(tmpdir(), "hp-t077-oauth-bridge-"));
  const dbPath = join(dir, "relay.db");
  const logs: string[] = [];
  const fixture: MockOAuthFixture = {
    expectedChallenges: new Map(),
    nextUser: { id: 8801, login: "alice", name: "Alice Dev", verifiedEmail: "alice@example.com" },
  };
  const { oauth: oauthOverrides, ...restOfficialOpts } = opts?.officialOpts ?? {};
  const relay = new Relay({
    dbPath,
    log: (msg) => logs.push(msg),
    releasePollIntervalMs: 0,
    ...opts?.relayOpts,
    official: {
      requireDeviceBindProof: true,
      oauthFetch: createMockGitHubFetch(fixture),
      ...restOfficialOpts,
      oauth: {
        github: { clientId: "test-gh-cid", clientSecret: "test-gh-secret" },
        endpoints: {
          githubAuthorize: "https://github.com/login/oauth/authorize",
          githubToken: "https://mock.oauth.example/github/token",
          githubUser: "https://mock.oauth.example/github/user",
          githubEmails: "https://mock.oauth.example/github/user/emails",
        },
        ...oauthOverrides,
      },
    },
  });
  const port = await relay.listen(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;
  relay.setPublicUrl(baseUrl);
  cleanups.push(async () => {
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { relay, baseUrl, port, logs, fixture };
}

async function runGitHubOAuthCallback(
  baseUrl: string,
  fixture: MockOAuthFixture,
  code: string,
  clientRedirectUri: string,
) {
  const startRes = await fetch(`${baseUrl}/v1/auth/oauth/github/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clientRedirectUri }),
  });
  assert.equal(startRes.status, 200, `start failed for ${clientRedirectUri}`);
  const started = (await startRes.json()) as {
    authorizeUrl: string;
    state: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    expiresAt: number;
  };
  assert.equal(started.codeChallengeMethod, "S256");
  fixture.expectedChallenges.set(code, started.codeChallenge);

  const cbRes = await fetch(
    `${baseUrl}/v1/auth/oauth/github/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(started.state)}`,
    { redirect: "manual" },
  );
  assert.equal(cbRes.status, 302);
  assert.equal(cbRes.headers.get("cache-control"), "no-store");
  assert.equal(cbRes.headers.get("referrer-policy"), "no-referrer");
  const location = cbRes.headers.get("location") ?? "";
  assert.ok(location.startsWith(`${clientRedirectUri}#`), `expected fragment redirect to ${clientRedirectUri}, got ${location}`);
  assert.ok(!location.split("#")[0]!.includes("sessionToken"), "sessionToken must never appear in query string");
  const frag = new URLSearchParams(location.slice(location.indexOf("#") + 1));
  return {
    started,
    location,
    sessionToken: frag.get("sessionToken") ?? "",
    state: frag.get("state") ?? "",
    provider: frag.get("provider") ?? "",
    tenantId: frag.get("tenantId") ?? "",
    expiresAt: Number(frag.get("expiresAt") ?? "0"),
  };
}

async function openWsAndReadFrames(wsUrl: string, count: number): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const frames: Array<Record<string, unknown>> = [];
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`timed out waiting for ${count} ws frames (got ${frames.length})`));
    }, 5_000);
    ws.on("message", (raw) => {
      frames.push(JSON.parse(raw.toString()) as Record<string, unknown>);
      if (frames.length >= count) {
        clearTimeout(timer);
        ws.close();
        resolve(frames);
      }
    });
    ws.on("unexpected-response", (_req, res) => {
      clearTimeout(timer);
      reject(new Error(`unexpected ws status ${res.statusCode}`));
    });
    ws.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe("T-077 Official Server OAuth-to-Device Enrollment Bridge & Deep-Link Alignment", () => {
  it("completes full OAuth -> POST /v1/auth/device -> live /v1/ws welcome+snapshot and never logs secrets", async () => {
    const { baseUrl, port, logs, fixture } = await startOfficialTestRelay();

    // 1. Verify /v1/auth/providers advertises GitHub OAuth under control-plane boundary
    const providersRes = await fetch(`${baseUrl}/v1/auth/providers`);
    assert.equal(providersRes.status, 200);
    const providers = (await providersRes.json()) as {
      enabled: boolean;
      providers: { github: { enabled: boolean }; google: { enabled: boolean } };
      boundary: { authPlane: string; canDecryptE2eeContent: boolean };
    };
    assert.equal(providers.enabled, true);
    assert.equal(providers.providers.github.enabled, true);
    assert.equal(providers.boundary.authPlane, "control_plane");
    assert.equal(providers.boundary.canDecryptE2eeContent, false);

    // 2. Complete GitHub OAuth via `atmamis://auth/callback` and verify fragment parameters
    const cb = await runGitHubOAuthCallback(baseUrl, fixture, "gh-e2e-1", "atmamis://auth/callback");
    assert.ok(cb.sessionToken.startsWith("ps_"));
    assert.equal(cb.state, cb.started.state);
    assert.equal(cb.provider, "github");
    assert.ok(cb.tenantId.startsWith("t_"));
    assert.ok(Number.isSafeInteger(cb.expiresAt) && cb.expiresAt > Date.now());

    // 3. Raw OAuth session token `ps_...` cannot connect directly to /v1/ws
    await assert.rejects(
      () => openWsAndReadFrames(`ws://127.0.0.1:${port}/v1/ws?token=${encodeURIComponent(cb.sessionToken)}`, 1),
      /unexpected ws status 401/,
    );

    // 4. Enroll a viewer device via POST /v1/auth/device
    const enrollRes = await fetch(`${baseUrl}/v1/auth/device`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cb.sessionToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "  Alice's   MacBook\n", platform: "darwin" }),
    });
    assert.equal(enrollRes.status, 201);
    assert.equal(enrollRes.headers.get("cache-control"), "no-store");
    const enrolled = (await enrollRes.json()) as {
      ok: boolean;
      device: { id: string; name: string; kind: string; platform?: string };
      token: string;
      tenantId: string;
      account: { id: string; tenantId: string; displayName: string };
      provider: string;
    };
    assert.equal(enrolled.ok, true);
    assert.equal(enrolled.device.kind, "viewer");
    assert.equal(enrolled.device.name, "Alice's MacBook");
    assert.equal(enrolled.device.platform, "darwin");
    assert.ok(enrolled.token.startsWith("hp_"));
    assert.equal(enrolled.tenantId, cb.tenantId);
    assert.equal(enrolled.account.tenantId, cb.tenantId);
    assert.equal(enrolled.provider, "github");

    // 5. Device is atomically bound to the OAuth tenant in `tenant_device_bindings`
    const tenantDevicesRes = await fetch(`${baseUrl}/v1/tenant/devices`, {
      headers: { Authorization: `Bearer ${cb.sessionToken}` },
    });
    assert.equal(tenantDevicesRes.status, 200);
    const tenantDevices = (await tenantDevicesRes.json()) as { tenantId: string; deviceIds: string[] };
    assert.equal(tenantDevices.tenantId, cb.tenantId);
    assert.ok(tenantDevices.deviceIds.includes(enrolled.device.id));

    // Device bearer token resolves to the exact same tenant context
    const tenantViaDeviceRes = await fetch(`${baseUrl}/v1/tenant/devices`, {
      headers: { Authorization: `Bearer ${enrolled.token}` },
    });
    assert.equal(tenantViaDeviceRes.status, 200);
    const tenantViaDevice = (await tenantViaDeviceRes.json()) as { tenantId: string; deviceIds: string[] };
    assert.equal(tenantViaDevice.tenantId, cb.tenantId);

    // 6. Open a REAL WebSocket to /v1/ws?token=<mintedDeviceToken> and receive welcome + snapshot
    const frames = await openWsAndReadFrames(
      `ws://127.0.0.1:${port}/v1/ws?token=${encodeURIComponent(enrolled.token)}`,
      2,
    );
    assert.equal(frames[0]!.type, "welcome");
    assert.equal((frames[0]!.device as { id: string }).id, enrolled.device.id);
    assert.equal(frames[1]!.type, "snapshot");
    const snapDevices = frames[1]!.devices as Array<{ id: string }>;
    assert.ok(snapDevices.some((d) => d.id === enrolled.device.id));

    // 7. Reject invalid kind with 400
    const badKindRes = await fetch(`${baseUrl}/v1/auth/device`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cb.sessionToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "Bad Kind", kind: "admin" }),
    });
    assert.equal(badKindRes.status, 400);
    assert.equal(((await badKindRes.json()) as { error: { code: string } }).error.code, "invalid_device_kind");

    // 8. Re-enrolling own `deviceId` rotates token cleanly while preserving device id
    const rotateRes = await fetch(`${baseUrl}/v1/auth/device`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cb.sessionToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ deviceId: enrolled.device.id, name: "Alice's MacBook Pro", platform: "darwin" }),
    });
    assert.equal(rotateRes.status, 201);
    const rotated = (await rotateRes.json()) as { device: { id: string; name: string }; token: string };
    assert.equal(rotated.device.id, enrolled.device.id);
    assert.equal(rotated.device.name, "Alice's MacBook Pro");
    assert.notEqual(rotated.token, enrolled.token);

    // Old device token is revoked; rotated token connects to /v1/ws
    await assert.rejects(
      () => openWsAndReadFrames(`ws://127.0.0.1:${port}/v1/ws?token=${encodeURIComponent(enrolled.token)}`, 1),
      /unexpected ws status 401/,
    );
    const rotatedFrames = await openWsAndReadFrames(
      `ws://127.0.0.1:${port}/v1/ws?token=${encodeURIComponent(rotated.token)}`,
      2,
    );
    assert.equal(rotatedFrames[0]!.type, "welcome");

    // 9. Secret-leak check: neither sessionToken nor minted device tokens appear in Relay logs
    const joinedLogs = logs.join("\n");
    assert.ok(!joinedLogs.includes(cb.sessionToken), "sessionToken must never be logged");
    assert.ok(!joinedLogs.includes(enrolled.token), "minted device token must never be logged");
    assert.ok(!joinedLogs.includes(rotated.token), "rotated device token must never be logged");
  });

  it("mints one-time host pair code via POST /v1/auth/pair-code without admin token, pairs via POST /v1/pair, and binds tenant", async () => {
    // Notice: NO adminToken configured on Relay!
    const { baseUrl, port, logs, fixture } = await startOfficialTestRelay();
    const cb = await runGitHubOAuthCallback(baseUrl, fixture, "gh-pair-1", CANONICAL_DEEP_LINK_CALLBACK);

    // Reject non-host kind on /v1/auth/pair-code
    const badPairKind = await fetch(`${baseUrl}/v1/auth/pair-code`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cb.sessionToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ kind: "viewer" }),
    });
    assert.equal(badPairKind.status, 400);

    // Mint host pair code
    const codeRes = await fetch(`${baseUrl}/v1/auth/pair-code`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cb.sessionToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ttlSec: 300 }),
    });
    assert.equal(codeRes.status, 200);
    assert.equal(codeRes.headers.get("cache-control"), "no-store");
    const minted = (await codeRes.json()) as {
      ok: boolean;
      code: string;
      kind: string;
      expiresAt: number;
      tenantId: string;
      link: string;
    };
    assert.equal(minted.ok, true);
    assert.equal(minted.kind, "host");
    assert.equal(minted.tenantId, cb.tenantId);
    assert.match(minted.code, /^[A-Z]+-\d{4,}$/);
    assert.ok(minted.expiresAt > Date.now());
    assert.ok(minted.link.includes(minted.code));

    // Trying to consume the host pair code as a viewer fails 400 without burning it
    const wrongKindPair = await fetch(`${baseUrl}/v1/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: minted.code, name: "Phone", kind: "viewer", platform: "ios" }),
    });
    assert.equal(wrongKindPair.status, 400);

    // Consuming as a host succeeds against POST /v1/pair
    const pairRes = await fetch(`${baseUrl}/v1/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: minted.code, name: "Office Mac Studio", kind: "host", platform: "darwin" }),
    });
    assert.equal(pairRes.status, 200);
    const paired = (await pairRes.json()) as { device: { id: string; kind: string; name: string }; token: string };
    assert.equal(paired.device.kind, "host");
    assert.equal(paired.device.name, "Office Mac Studio");
    assert.ok(paired.token.startsWith("hp_"));

    // Replaying the consumed one-time code fails 401
    const replayPair = await fetch(`${baseUrl}/v1/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: minted.code, name: "Rogue Host", kind: "host", platform: "linux" }),
    });
    assert.equal(replayPair.status, 401);

    // Paired host connects to /v1/ws and is automatically bound to the OAuth user's tenant
    const hostFrames = await openWsAndReadFrames(
      `ws://127.0.0.1:${port}/v1/ws?token=${encodeURIComponent(paired.token)}`,
      2,
    );
    assert.equal(hostFrames[0]!.type, "welcome");
    assert.equal(hostFrames[1]!.type, "snapshot");

    const tenantDevices = (await (
      await fetch(`${baseUrl}/v1/tenant/devices`, {
        headers: { Authorization: `Bearer ${cb.sessionToken}` },
      })
    ).json()) as { tenantId: string; deviceIds: string[] };
    assert.ok(tenantDevices.deviceIds.includes(paired.device.id));

    const joinedLogs = logs.join("\n");
    assert.ok(!joinedLogs.includes(cb.sessionToken));
    assert.ok(!joinedLogs.includes(paired.token));
  });

  it("blocks unauthenticated, expired, revoked, tampered sessions and prevents cross-tenant device hijacking", async () => {
    let nowMs = 1_780_000_000_000;
    const adminToken = "b".repeat(32);
    const { baseUrl, fixture } = await startOfficialTestRelay({
      relayOpts: { adminToken },
      officialOpts: { now: () => nowMs, oauth: { sessionTtlSec: 600 } },
    });

    // 1. Missing, malformed, query-string, admin, or tampered tokens -> 401
    for (const endpoint of ["/v1/auth/device", "/v1/auth/pair-code"]) {
      assert.equal((await fetch(`${baseUrl}${endpoint}`, { method: "POST", body: "{}" })).status, 401);
      assert.equal(
        (await fetch(`${baseUrl}${endpoint}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${adminToken}` },
          body: "{}",
        })).status,
        401,
      );
      assert.equal(
        (await fetch(`${baseUrl}${endpoint}`, {
          method: "POST",
          headers: { Authorization: "Bearer ps_tampered_invalid_token_value_1234567890" },
          body: "{}",
        })).status,
        401,
      );
    }

    // Wrong HTTP method -> 405
    assert.equal((await fetch(`${baseUrl}/v1/auth/device`, { method: "GET" })).status, 405);
    assert.equal((await fetch(`${baseUrl}/v1/auth/pair-code`, { method: "GET" })).status, 405);

    // 2. Alice signs in and enrolls a viewer device
    fixture.nextUser = { id: 9101, login: "alice_sec", name: "Alice Sec", verifiedEmail: "alice-sec@example.com" };
    const alice = await runGitHubOAuthCallback(baseUrl, fixture, "gh-sec-alice", CANONICAL_DEEP_LINK_CALLBACK);

    // Query-string ps_ token is NOT accepted (Bearer header only)
    const queryAuthAttempt = await fetch(
      `${baseUrl}/v1/auth/device?token=${encodeURIComponent(alice.sessionToken)}`,
      { method: "POST", body: "{}" },
    );
    assert.equal(queryAuthAttempt.status, 401);

    const aliceEnroll = (await (
      await fetch(`${baseUrl}/v1/auth/device`, {
        method: "POST",
        headers: { Authorization: `Bearer ${alice.sessionToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Alice Viewer" }),
      })
    ).json()) as { device: { id: string }; token: string };

    // Device token (`hp_...`) cannot impersonate an OAuth session on /v1/auth/device or /v1/auth/pair-code
    assert.equal(
      (await fetch(`${baseUrl}/v1/auth/device`, {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceEnroll.token}` },
        body: "{}",
      })).status,
      401,
    );

    // Also create a separate unbound legacy device via admin pair code
    const legacyCode = (await (
      await fetch(`${baseUrl}/v1/pair/codes`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "host" }),
      })
    ).json()) as { code: string };
    const legacyHost = (await (
      await fetch(`${baseUrl}/v1/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: legacyCode.code, name: "Legacy Host", kind: "host" }),
      })
    ).json()) as { device: { id: string }; token: string };

    // 3. Mallory (different OAuth account/tenant) tries cross-tenant hijacking -> ALL 403 opaque denial
    fixture.nextUser = { id: 9202, login: "mallory_sec", name: "Mallory Sec", verifiedEmail: "mallory-sec@example.com" };
    const mallory = await runGitHubOAuthCallback(baseUrl, fixture, "gh-sec-mallory", CANONICAL_DEEP_LINK_CALLBACK);
    assert.notEqual(mallory.tenantId, alice.tenantId);

    const hijackViaEnroll = await fetch(`${baseUrl}/v1/auth/device`, {
      method: "POST",
      headers: { Authorization: `Bearer ${mallory.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: aliceEnroll.device.id }),
    });
    assert.equal(hijackViaEnroll.status, 403);
    const hijackBody = (await hijackViaEnroll.json()) as { error: { code: string; message: string } };
    assert.equal(hijackBody.error.message, OPAQUE_TENANT_DENIAL_MESSAGE);

    // Probing an unbound legacy device or nonexistent device returns the identical opaque 403 (zero oracle)
    for (const probeId of [legacyHost.device.id, "nonexistent-device-000"]) {
      const probeRes = await fetch(`${baseUrl}/v1/auth/device`, {
        method: "POST",
        headers: { Authorization: `Bearer ${mallory.sessionToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId: probeId }),
      });
      assert.equal(probeRes.status, 403);
      assert.deepEqual(await probeRes.json(), hijackBody);
    }

    // Even presenting Alice's device token on /v1/tenant/devices/bind cannot steal Alice's bound device
    const stealBind = await fetch(`${baseUrl}/v1/tenant/devices/bind`, {
      method: "POST",
      headers: { Authorization: `Bearer ${mallory.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: aliceEnroll.device.id, deviceToken: aliceEnroll.token }),
    });
    assert.equal(stealBind.status, 403);

    // 4. Tampered sessionToken (1 char altered) -> 401
    const lastChar = alice.sessionToken.at(-1) === "A" ? "B" : "A";
    const tampered = `${alice.sessionToken.slice(0, -1)}${lastChar}`;
    assert.equal(
      (await fetch(`${baseUrl}/v1/auth/device`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tampered}` },
        body: "{}",
      })).status,
      401,
    );

    // 5. Revoked (logged-out) session -> 401
    const logoutRes = await fetch(`${baseUrl}/v1/auth/logout`, {
      method: "POST",
      headers: { Authorization: `Bearer ${mallory.sessionToken}` },
    });
    assert.equal(logoutRes.status, 200);
    assert.equal(
      (await fetch(`${baseUrl}/v1/auth/device`, {
        method: "POST",
        headers: { Authorization: `Bearer ${mallory.sessionToken}` },
        body: "{}",
      })).status,
      401,
    );
    assert.equal(
      (await fetch(`${baseUrl}/v1/auth/pair-code`, {
        method: "POST",
        headers: { Authorization: `Bearer ${mallory.sessionToken}` },
        body: "{}",
      })).status,
      401,
    );

    // 6. Expired session (clock past 600s TTL) -> 401
    nowMs += 601_000;
    assert.equal(
      (await fetch(`${baseUrl}/v1/auth/device`, {
        method: "POST",
        headers: { Authorization: `Bearer ${alice.sessionToken}` },
        body: "{}",
      })).status,
      401,
    );
    assert.equal(
      (await fetch(`${baseUrl}/v1/auth/pair-code`, {
        method: "POST",
        headers: { Authorization: `Bearer ${alice.sessionToken}` },
        body: "{}",
      })).status,
      401,
    );
  });

  it("enforces per-account active device cap and sliding-window rate limits", async () => {
    let nowMs = 1_781_000_000_000;
    const { baseUrl, fixture } = await startOfficialTestRelay({
      officialOpts: {
        now: () => nowMs,
        oauthDeviceBridge: {
          maxActiveDevicesPerAccount: 2,
          enrollRateLimit: 3,
          pairCodeRateLimit: 2,
          rateWindowMs: 60_000,
        },
      },
    });
    const cb = await runGitHubOAuthCallback(baseUrl, fixture, "gh-cap-1", CANONICAL_DEEP_LINK_CALLBACK);

    const d1 = (await (
      await fetch(`${baseUrl}/v1/auth/device`, {
        method: "POST",
        headers: { Authorization: `Bearer ${cb.sessionToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Cap Device 1" }),
      })
    ).json()) as { device: { id: string }; token: string };
    assert.ok(d1.device.id);

    const d2Res = await fetch(`${baseUrl}/v1/auth/device`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cb.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Cap Device 2" }),
    });
    assert.equal(d2Res.status, 201);

    // 3rd active device exceeds `maxActiveDevicesPerAccount: 2` -> 429 device_limit_exceeded
    const capHit = await fetch(`${baseUrl}/v1/auth/device`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cb.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Cap Device 3" }),
    });
    assert.equal(capHit.status, 429);
    assert.equal(((await capHit.json()) as { error: { code: string } }).error.code, "device_limit_exceeded");

    // Minting a host pair code also respects active device cap
    const pairCapHit = await fetch(`${baseUrl}/v1/auth/pair-code`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cb.sessionToken}` },
      body: "{}",
    });
    assert.equal(pairCapHit.status, 429);
    assert.equal(((await pairCapHit.json()) as { error: { code: string } }).error.code, "device_limit_exceeded");

    // Deleting one device frees an active slot, then hitting the sliding rate limit returns 429 rate_limited
    const delRes = await fetch(`${baseUrl}/v1/devices/${encodeURIComponent(d1.device.id)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${d1.token}` },
    });
    assert.equal(delRes.status, 200);

    // 4th enroll request inside 60s window hits `enrollRateLimit: 3`
    const rateHit = await fetch(`${baseUrl}/v1/auth/device`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cb.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Rate Limited Device" }),
    });
    assert.equal(rateHit.status, 429);
    assert.equal(((await rateHit.json()) as { error: { code: string } }).error.code, "rate_limited");
    assert.ok(Number(rateHit.headers.get("retry-after")) >= 1);

    // Advance past rateWindowMs -> enrollment succeeds into the freed slot
    nowMs += 61_000;
    const afterWindow = await fetch(`${baseUrl}/v1/auth/device`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cb.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Recovered Device" }),
    });
    assert.equal(afterWindow.status, 201);
  });

  it("allows atmamis://auth/callback and same-origin /app/auth-return & /h5/auth-return while blocking cross-origin & open redirects", async () => {
    assert.equal(CANONICAL_DEEP_LINK_CALLBACK, "herdrpocket://auth/callback");
    const { baseUrl, fixture } = await startOfficialTestRelay();

    // 1. Controlled app deep links all accepted
    for (const deepLink of [
      "herdrpocket://auth/callback",
      "herdr-pocket://auth/callback",
      "atmamis://auth/callback",
    ]) {
      const start = await fetch(`${baseUrl}/v1/auth/oauth/github/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientRedirectUri: deepLink }),
      });
      assert.equal(start.status, 200, `expected ${deepLink} to be accepted`);
    }

    // 2. Same-origin `/app/auth-return` and `/h5/auth-return` complete full fragment redirect AND serve SPA index.html
    for (const [idx, returnPath] of ["/app/auth-return", "/h5/auth-return"].entries()) {
      const returnUrl = `${baseUrl}${returnPath}`;
      const cb = await runGitHubOAuthCallback(baseUrl, fixture, `gh-web-return-${idx}`, returnUrl);
      assert.ok(cb.sessionToken.startsWith("ps_"));
      assert.equal(cb.state, cb.started.state);
      assert.equal(cb.provider, "github");
      assert.ok(cb.tenantId.startsWith("t_"));

      // Confirm Relay serves the SPA index.html cleanly when the browser navigates to /app/auth-return or /h5/auth-return
      const spaRes = await fetch(returnUrl);
      assert.equal(spaRes.status, 200, `GET ${returnPath} must serve SPA index.html`);
      assert.match(spaRes.headers.get("content-type") ?? "", /^text\/html/i);
      const html = await spaRes.text();
      assert.ok(html.includes('<div id="root"></div>'), `GET ${returnPath} must return the web SPA HTML shell`);
    }

    // 3. Subpath publicUrl unit check: same-origin subpath return allowed, mismatched base path blocked
    const subpathCfg: OAuthConfig = {
      github: { clientId: "cid", clientSecret: "sec" },
      allowedRedirectUris: [],
      allowLoopbackRedirect: true,
      sessionTtlSec: 3600,
      stateTtlMs: 600_000,
    };
    assert.equal(
      validateOAuthRedirectUri(
        "https://official.atmamis.example/pocket/app/auth-return",
        "github",
        subpathCfg,
        "https://official.atmamis.example/pocket/",
      ),
      "https://official.atmamis.example/pocket/app/auth-return",
    );
    assert.equal(
      validateOAuthRedirectUri(
        "https://official.atmamis.example/pocket/h5/auth-return",
        "github",
        subpathCfg,
        "https://official.atmamis.example/pocket",
      ),
      "https://official.atmamis.example/pocket/h5/auth-return",
    );
    assert.throws(
      () =>
        validateOAuthRedirectUri(
          "https://official.atmamis.example/app/auth-return",
          "github",
          subpathCfg,
          "https://official.atmamis.example/pocket",
        ),
      /allowlist/,
    );

    // 4. Cross-origin /app/auth-return, /h5/auth-return, spoofed atmamis:// paths, and open redirects -> ALL blocked 400
    for (const badUri of [
      "https://evil.example/app/auth-return",
      "https://evil.example/h5/auth-return",
      "http://127.0.0.1:1/app/auth-return",
      `${baseUrl}/app/auth-return/`,
      `${baseUrl}/app/auth-return/extra`,
      `${baseUrl}/app/auth-return?next=https://evil.example`,
      "atmamis://evil/callback",
      "atmamis://auth/callback?next=evil",
      "atmamis://auth/callback#frag",
      "https://evil.example/steal",
      "javascript:alert(1)",
    ]) {
      const res = await fetch(`${baseUrl}/v1/auth/oauth/github/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientRedirectUri: badUri }),
      });
      assert.equal(res.status, 400, `expected "${badUri}" to be blocked with 400`);
    }
  });
});
