import assert from "node:assert/strict";
import { createHash, createSign, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, it } from "node:test";
import { Relay, type RelayOptions } from "../src/server.ts";
import {
  MediaOffloadService,
  OSS_E2EE_CIPHERTEXT_MIME,
  loadMediaOffloadConfig,
} from "../src/mediaOffload.ts";
import {
  CANONICAL_DEEP_LINK_CALLBACK,
  DEFAULT_GOOGLE_JWKS_FETCH_TIMEOUT_MS,
  computePkceS256Challenge,
} from "../src/oauthAccounts.ts";
import {
  OPAQUE_TENANT_DENIAL_MESSAGE,
  createOAuthTenantContext,
} from "../src/tenantIsolation.ts";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function startTestRelay(opts?: Partial<RelayOptions>) {
  const dir = mkdtempSync(join(tmpdir(), "hp-hk-hardening-"));
  const dbPath = join(dir, "relay.db");
  const logs: string[] = [];
  const relay = new Relay({
    dbPath,
    log: (msg) => logs.push(msg),
    releasePollIntervalMs: 0,
    ...opts,
  });
  const port = await relay.listen(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;
  relay.setPublicUrl(baseUrl);
  cleanups.push(async () => {
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { relay, baseUrl, dbPath, logs };
}

function createOAuthSession(relay: Relay, providerUserId: string, email: string) {
  const { account } = relay.official.oauthStore.upsertAccountForIdentity({
    provider: "github",
    providerUserId,
    displayName: `User ${providerUserId}`,
    email,
    emailVerified: true,
    username: `user_${providerUserId}`,
  });
  const { sessionToken } = relay.official.oauthStore.issueSession(account, "github", 3600);
  return { account, sessionToken };
}

function makeRsaKey(kid: string) {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = {
    ...(pair.publicKey.export({ format: "jwk" }) as Record<string, unknown>),
    kid,
    alg: "RS256",
    use: "sig",
  };
  const sign = (payload: Record<string, unknown>): string => {
    const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid })).toString("base64url");
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const signer = createSign("RSA-SHA256");
    signer.update(`${header}.${body}`);
    signer.end();
    return `${header}.${body}.${signer.sign(pair.privateKey).toString("base64url")}`;
  };
  return { jwk, sign };
}

describe("T-048 Official HK Server Security & Deployment Template Hardening", () => {
  it("blocks P0 cross-tenant device bind hijacking and requires cryptographic device ownership proof", async () => {
    const adminToken = "a".repeat(32);
    const { relay, baseUrl } = await startTestRelay({ adminToken });

    // Pair two real hosts via Relay's pairing endpoints so they exist in SQLite `devices`.
    const setupCode = relay.setupCode();
    assert.ok(setupCode, "fresh relay must issue a setup code");
    const pairVictimRes = await fetch(`${baseUrl}/v1/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: setupCode.code, name: "Victim Host", kind: "host", platform: "darwin" }),
    });
    assert.equal(pairVictimRes.status, 200);
    const victimPair = (await pairVictimRes.json()) as { device: { id: string }; token: string };

    const code2Res = await fetch(`${baseUrl}/v1/pair/codes`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "host" }),
    });
    assert.equal(code2Res.status, 200);
    const code2 = (await code2Res.json()) as { code: string };
    const pairMalloryRes = await fetch(`${baseUrl}/v1/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: code2.code, name: "Mallory Host", kind: "host", platform: "linux" }),
    });
    assert.equal(pairMalloryRes.status, 200);
    const malloryPair = (await pairMalloryRes.json()) as { device: { id: string }; token: string };

    const code3Res = await fetch(`${baseUrl}/v1/pair/codes`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "host" }),
    });
    assert.equal(code3Res.status, 200);
    const code3 = (await code3Res.json()) as { code: string };
    const pairSelfRes = await fetch(`${baseUrl}/v1/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: code3.code, name: "Self Host", kind: "host", platform: "darwin" }),
    });
    assert.equal(pairSelfRes.status, 200);
    const selfPair = (await pairSelfRes.json()) as { device: { id: string }; token: string };

    const victim = createOAuthSession(relay, "gh-victim-hk", "victim@example.com");
    const mallory = createOAuthSession(relay, "gh-mallory-hk", "mallory@example.com");

    // 1. Mallory attempts unproven bind against Victim's registered host -> 403 opaque denial
    const hijackNoProof = await fetch(`${baseUrl}/v1/tenant/devices/bind`, {
      method: "POST",
      headers: { Authorization: `Bearer ${mallory.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: victimPair.device.id }),
    });
    assert.equal(hijackNoProof.status, 403);
    const hijackNoProofBody = (await hijackNoProof.json()) as { error: { code: string; message: string } };
    assert.equal(hijackNoProofBody.error.message, OPAQUE_TENANT_DENIAL_MESSAGE);

    // 2. Mallory attempts bind with wrong token OR with her own host's token (cross-device swap) -> 403
    for (const forgedToken of ["hp_wrong_token_000", malloryPair.token]) {
      const r = await fetch(`${baseUrl}/v1/tenant/devices/bind`, {
        method: "POST",
        headers: { Authorization: `Bearer ${mallory.sessionToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId: victimPair.device.id, deviceToken: forgedToken }),
      });
      assert.equal(r.status, 403);
      assert.equal(((await r.json()) as { error: { message: string } }).error.message, OPAQUE_TENANT_DENIAL_MESSAGE);
    }

    // 3. Mallory's device bearer token cannot bind Victim's deviceId -> 403
    const crossDeviceSelf = await fetch(`${baseUrl}/v1/tenant/devices/bind`, {
      method: "POST",
      headers: { Authorization: `Bearer ${malloryPair.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: victimPair.device.id }),
    });
    assert.equal(crossDeviceSelf.status, 403);

    // 4. Oracle-free check: probing a nonexistent deviceId returns identical 403 payload
    const probeGhost = await fetch(`${baseUrl}/v1/tenant/devices/bind`, {
      method: "POST",
      headers: { Authorization: `Bearer ${mallory.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: "ghost-device-999999" }),
    });
    assert.equal(probeGhost.status, 403);
    assert.deepEqual(await probeGhost.json(), hijackNoProofBody);

    // 5. Victim binds their own host using matching deviceToken -> 200
    const bindVictim = await fetch(`${baseUrl}/v1/tenant/devices/bind`, {
      method: "POST",
      headers: { Authorization: `Bearer ${victim.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: victimPair.device.id, deviceToken: victimPair.token }),
    });
    assert.equal(bindVictim.status, 200);
    const boundVictim = (await bindVictim.json()) as { deviceId: string; tenantId: string };
    assert.equal(boundVictim.deviceId, victimPair.device.id);
    assert.equal(boundVictim.tenantId, victim.account.tenantId);

    // 6. Header-based `X-Pocket-Device-Token` proof also succeeds for Mallory's own host
    const bindMalloryHeader = await fetch(`${baseUrl}/v1/tenant/devices/bind`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${mallory.sessionToken}`,
        "X-Pocket-Device-Token": malloryPair.token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ deviceId: malloryPair.device.id }),
    });
    assert.equal(bindMalloryHeader.status, 200);

    // 7. Device self-bind using its own bearer token succeeds -> 200
    const selfBind = await fetch(`${baseUrl}/v1/tenant/devices/bind`, {
      method: "POST",
      headers: { Authorization: `Bearer ${selfPair.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: selfPair.device.id }),
    });
    assert.equal(selfBind.status, 200);

    // 8. Once bound to Victim, even presenting the token from another tenant is rejected (403)
    const stealBound = await fetch(`${baseUrl}/v1/tenant/devices/bind`, {
      method: "POST",
      headers: { Authorization: `Bearer ${mallory.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: victimPair.device.id, deviceToken: victimPair.token }),
    });
    assert.equal(stealBound.status, 403);
  });

  it("enforces requireDeviceBindProof even on empty device registry and supports explicit authorizeDeviceBind callback", async () => {
    // Strict mode on empty DB refuses unproven binds
    const strict = await startTestRelay({ official: { requireDeviceBindProof: true } });
    const aliceStrict = createOAuthSession(strict.relay, "gh-strict-1", "strict@example.com");
    const denied = await fetch(`${strict.baseUrl}/v1/tenant/devices/bind`, {
      method: "POST",
      headers: { Authorization: `Bearer ${aliceStrict.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: "unregistered-host-01" }),
    });
    assert.equal(denied.status, 403);

    // Explicit `authorizeDeviceBind` callback controls authorization cleanly
    const approvedDevices = new Set(["approved-host-42"]);
    const custom = await startTestRelay({
      official: {
        authorizeDeviceBind: ({ deviceId }) => approvedDevices.has(deviceId),
      },
    });
    const aliceCustom = createOAuthSession(custom.relay, "gh-custom-a", "custom-a@example.com");
    const bobCustom = createOAuthSession(custom.relay, "gh-custom-b", "custom-b@example.com");

    const rej = await fetch(`${custom.baseUrl}/v1/tenant/devices/bind`, {
      method: "POST",
      headers: { Authorization: `Bearer ${aliceCustom.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: "unapproved-host-99" }),
    });
    assert.equal(rej.status, 403);

    const ok = await fetch(`${custom.baseUrl}/v1/tenant/devices/bind`, {
      method: "POST",
      headers: { Authorization: `Bearer ${aliceCustom.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: "approved-host-42" }),
    });
    assert.equal(ok.status, 200);

    // Even if callback returns true, another tenant STILL cannot steal an already-bound device
    const steal = await fetch(`${custom.baseUrl}/v1/tenant/devices/bind`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bobCustom.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: "approved-host-42" }),
    });
    assert.equal(steal.status, 403);
  });

  it("supports herdrpocket://auth/callback, fragment-only client redirects, Google JWKS TTL cache, key rotation, and 8s timeout", async () => {
    assert.equal(CANONICAL_DEEP_LINK_CALLBACK, "herdrpocket://auth/callback");
    assert.equal(DEFAULT_GOOGLE_JWKS_FETCH_TIMEOUT_MS, 8_000);

    let nowMs = 1_770_000_000_000;
    const key1 = makeRsaKey("google-kid-v1");
    const key2 = makeRsaKey("google-kid-v2");
    let activeKey = key1;
    let activeJwksKeys: Array<Record<string, unknown>> = [key1.jwk];
    let jwksFetches = 0;
    let hangJwks = false;
    let observedAbort = false;
    const expectedChallenges = new Map<string, { challenge: string; nonce: string }>();

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/github/token")) {
        const params = new URLSearchParams(String(init?.body ?? ""));
        const code = params.get("code") ?? "";
        const verifier = params.get("code_verifier") ?? "";
        const rec = expectedChallenges.get(code);
        if (!rec || computePkceS256Challenge(verifier) !== rec.challenge) {
          return new Response(JSON.stringify({ error: "pkce_verification_failed" }), { status: 400 });
        }
        return new Response(JSON.stringify({ access_token: `gho_test_${code}` }), { status: 200 });
      }
      if (url.includes("/github/user/emails")) {
        return new Response(JSON.stringify([{ email: "scheme@example.com", primary: true, verified: true }]), { status: 200 });
      }
      if (url.includes("/github/user")) {
        return new Response(JSON.stringify({ id: 7701, login: "schemeuser", name: "Scheme User" }), { status: 200 });
      }
      if (url.includes("/google/jwks")) {
        jwksFetches += 1;
        if (hangJwks) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              observedAbort = true;
              const err = new Error("aborted");
              err.name = "AbortError";
              reject(err);
            });
          });
        }
        return new Response(JSON.stringify({ keys: activeJwksKeys }), {
          status: 200,
          headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=300" },
        });
      }
      if (url.includes("/google/token")) {
        const params = new URLSearchParams(String(init?.body ?? ""));
        const code = params.get("code") ?? "";
        const rec = expectedChallenges.get(code)!;
        const idToken = activeKey.sign({
          iss: "https://accounts.google.com",
          aud: "test-g-cid",
          sub: `google-sub-${code}`,
          exp: Math.floor(nowMs / 1000) + 3600,
          nonce: rec.nonce,
          email: `${code}@example.com`,
          email_verified: true,
          name: "Google JWKS User",
        });
        return new Response(JSON.stringify({ id_token: idToken }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const { baseUrl, logs } = await startTestRelay({
      official: {
        now: () => nowMs,
        oauthFetch: mockFetch,
        oauthJwksCacheTtlMs: 600_000,
        oauthJwksFetchTimeoutMs: 60,
        oauth: {
          github: { clientId: "test-gh-cid", clientSecret: "test-gh-sec" },
          google: { clientId: "test-g-cid", clientSecret: "test-g-sec" },
          allowedRedirectUris: ["https://official.atmamis.example/auth/done"],
          endpoints: {
            githubAuthorize: "https://github.com/login/oauth/authorize",
            githubToken: "https://mock.oauth.example/github/token",
            githubUser: "https://mock.oauth.example/github/user",
            githubEmails: "https://mock.oauth.example/github/user/emails",
            googleAuthorize: "https://accounts.google.com/o/oauth2/v2/auth",
            googleToken: "https://mock.oauth.example/google/token",
            googleJwks: "https://mock.oauth.example/google/jwks",
          },
        },
      },
    });

    // 1. Canonical `herdrpocket://auth/callback` & legacy `herdr-pocket://auth/callback` both allowed; spoofed schemes blocked
    for (const okUri of ["herdrpocket://auth/callback", "herdr-pocket://auth/callback"]) {
      const r = await fetch(`${baseUrl}/v1/auth/oauth/github/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ redirectUri: okUri }),
      });
      assert.equal(r.status, 200, `expected ${okUri} to be allowed`);
    }
    for (const badUri of ["herdrpocket://evil/callback", "herdrpocket://auth/callback?next=evil", "https://evil.example/cb"]) {
      const r = await fetch(`${baseUrl}/v1/auth/oauth/github/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ redirectUri: badUri }),
      });
      assert.equal(r.status, 400, `expected ${badUri} to be rejected`);
    }

    // 2. Callback redirect via allowlisted `redirect_uri` delivers session in URL #fragment only + blocks open redirect
    const ghStart = (await (
      await fetch(`${baseUrl}/v1/auth/oauth/github/start`, { method: "POST", body: "{}" })
    ).json()) as { state: string; codeChallenge: string };
    expectedChallenges.set("gh-redir-1", { challenge: ghStart.codeChallenge, nonce: "" });

    // Open redirect on callback rejected 400 BEFORE consuming state!
    const evilCb = await fetch(
      `${baseUrl}/v1/auth/oauth/github/callback?code=gh-redir-1&state=${encodeURIComponent(ghStart.state)}&redirect_uri=${encodeURIComponent("https://evil.example.com/steal")}`,
      { redirect: "manual" },
    );
    assert.equal(evilCb.status, 400);

    // Same state still works for allowlisted `herdrpocket://auth/callback` and returns 302 with #fragment
    const okCb = await fetch(
      `${baseUrl}/v1/auth/oauth/github/callback?code=gh-redir-1&state=${encodeURIComponent(ghStart.state)}&redirect_uri=${encodeURIComponent("herdrpocket://auth/callback")}`,
      { redirect: "manual" },
    );
    assert.equal(okCb.status, 302);
    assert.equal(okCb.headers.get("cache-control"), "no-store");
    assert.equal(okCb.headers.get("referrer-policy"), "no-referrer");
    const loc = okCb.headers.get("location") ?? "";
    assert.ok(loc.startsWith("herdrpocket://auth/callback#"), `expected fragment redirect, got ${loc}`);
    assert.ok(!loc.split("#")[0]!.includes("sessionToken"), "token must never appear in query string");
    const fragParams = new URLSearchParams(loc.slice(loc.indexOf("#") + 1));
    const sessionToken = fragParams.get("sessionToken") ?? "";
    assert.ok(sessionToken.startsWith("ps_"));
    assert.ok(!logs.join("\n").includes(sessionToken), "session token must never be logged");

    const meRes = await fetch(`${baseUrl}/v1/auth/me`, { headers: { Authorization: `Bearer ${sessionToken}` } });
    assert.equal(meRes.status, 200);

    // 3. Stored `clientRedirectUri` on `/start` triggers 302 fragment bounce without query param on `/callback`
    const ghStartClient = (await (
      await fetch(`${baseUrl}/v1/auth/oauth/github/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientRedirectUri: "herdrpocket://auth/callback" }),
      })
    ).json()) as { state: string; codeChallenge: string };
    expectedChallenges.set("gh-redir-2", { challenge: ghStartClient.codeChallenge, nonce: "" });
    const bounceCb = await fetch(
      `${baseUrl}/v1/auth/oauth/github/callback?code=gh-redir-2&state=${encodeURIComponent(ghStartClient.state)}`,
      { redirect: "manual" },
    );
    assert.equal(bounceCb.status, 302);
    assert.ok((bounceCb.headers.get("location") ?? "").startsWith("herdrpocket://auth/callback#"));

    // 4. Google JWKS memory cache: 2 logins within Cache-Control max-age=300s => only 1 JWKS fetch!
    const runGoogleLogin = async (code: string) => {
      const s = (await (await fetch(`${baseUrl}/v1/auth/oauth/google/start`, { method: "POST", body: "{}" })).json()) as {
        authorizeUrl: string;
        state: string;
        codeChallenge: string;
      };
      const nonce = new URL(s.authorizeUrl).searchParams.get("nonce")!;
      expectedChallenges.set(code, { challenge: s.codeChallenge, nonce });
      return fetch(`${baseUrl}/v1/auth/oauth/google/callback?code=${code}&state=${encodeURIComponent(s.state)}`);
    };

    assert.equal((await runGoogleLogin("g-cache-1")).status, 200);
    assert.equal(jwksFetches, 1);

    nowMs += 60_000; // still within 300s Cache-Control max-age
    assert.equal((await runGoogleLogin("g-cache-2")).status, 200);
    assert.equal(jwksFetches, 1, "second Google OIDC login within TTL must reuse cached JWKS");

    // Key rotation (new kid) refreshes cache automatically even inside TTL
    activeKey = key2;
    activeJwksKeys = [key1.jwk, key2.jwk];
    assert.equal((await runGoogleLogin("g-rotate-3")).status, 200);
    assert.equal(jwksFetches, 2, "kid miss must trigger one JWKS refresh for key rotation");

    // Advance past TTL -> cache expires and re-fetches; hung upstream triggers AbortController 504 timeout
    nowMs += 350_000;
    hangJwks = true;
    const timeoutRes = await runGoogleLogin("g-timeout-4");
    assert.equal(timeoutRes.status, 504);
    assert.equal(((await timeoutRes.json()) as { error: { code: string } }).error.code, "oidc_jwks_timeout");
    assert.equal(observedAbort, true, "AbortController signal must abort hung JWKS fetch");
  });

  it("isolates private E2EE OSS bucket from public release 302 redirects and bounds quotas Map memory", async () => {
    const cipherSha = createHash("sha256").update("e2ee-payload").digest("hex");

    // 1. Private E2EE bucket configured WITHOUT `RELAY_OSS_RELEASE_PUBLIC_BASE_URL` -> NEVER 302s release downloads
    const privateOnlyCfg = loadMediaOffloadConfig({
      RELAY_OSS_PROVIDER: "qiniu",
      RELAY_OSS_ACCESS_KEY: "test_priv_ak",
      RELAY_OSS_SECRET_KEY: "test_priv_sk",
      RELAY_OSS_BUCKET: "example-private-bucket",
      RELAY_OSS_PRIVATE_CDN_ORIGIN: "https://private-cdn.official.atmamis.example",
      RELAY_OSS_KEY_PREFIX: "herdr-pocket",
    });
    const privSvc = new MediaOffloadService(privateOnlyCfg);
    assert.equal(privSvc.enabled, true);
    assert.equal(privSvc.publicStatus().releaseCdnRedirectEnabled, false);
    assert.equal(privSvc.resolvePublicReleaseCdnUrl("v0.3.47", "herdr-pocket-arm64.apk"), null);

    // Verify private E2EE download URL signs strictly against `privateCdnOrigin`
    const tenantCtx = createOAuthTenantContext({ tenantId: "t_priv_bucket_01", accountId: "acct_1", provider: "github" });
    const upGrant = privSvc.issueUploadGrant(tenantCtx, {
      filename: "chunk.enc",
      sizeBytes: 4096,
      mimeType: OSS_E2EE_CIPHERTEXT_MIME,
      ciphertextSha256: cipherSha,
    });
    const dlGrant = privSvc.issuePrivateDownloadUrl(tenantCtx, upGrant.objectKey);
    assert.ok(dlGrant.downloadUrl.startsWith("https://private-cdn.official.atmamis.example/"));
    assert.ok(dlGrant.downloadUrl.includes("&token="));

    // Verify HTTP /v1/releases/download falls through to Relay's release cache (200) instead of 302 when only private E2EE bucket is configured
    const releaseBytes = Buffer.from("hermetic-official-apk-bytes");
    const releaseDigest = createHash("sha256").update(releaseBytes).digest("hex");
    const releaseUpstream = createServer((req, res) => {
      if (req.url === "/v0.3.47/SHA256SUMS") {
        res.writeHead(200).end(`${releaseDigest}  herdr-pocket-arm64.apk\n`);
        return;
      }
      if (req.url === "/v0.3.47/herdr-pocket-arm64.apk") {
        res.writeHead(200, { "Content-Length": releaseBytes.length }).end(releaseBytes);
        return;
      }
      res.writeHead(404).end();
    });
    const upstreamPort = await new Promise<number>((resPort) =>
      releaseUpstream.listen(0, "127.0.0.1", () => resPort((releaseUpstream.address() as { port: number }).port)),
    );
    const cacheDir = mkdtempSync(join(tmpdir(), "hp-hk-relcache-"));
    cleanups.push(async () => {
      await new Promise<void>((done) => releaseUpstream.close(() => done()));
      rmSync(cacheDir, { recursive: true, force: true });
    });

    const privRelay = await startTestRelay({
      official: { oss: privateOnlyCfg },
      releaseCacheDir: cacheDir,
      releaseUpstreamBases: [`http://127.0.0.1:${upstreamPort}`],
    });
    const ossCfgRes = (await (await fetch(`${privRelay.baseUrl}/v1/oss/config`)).json()) as {
      enabled: boolean;
      releaseCdnRedirectEnabled: boolean;
    };
    assert.equal(ossCfgRes.enabled, true);
    assert.equal(ossCfgRes.releaseCdnRedirectEnabled, false);
    const relNoRedirect = await fetch(
      `${privRelay.baseUrl}/v1/releases/download/v0.3.47/herdr-pocket-arm64.apk`,
      { redirect: "manual" },
    );
    assert.equal(relNoRedirect.status, 200, "private E2EE bucket must fall through to local release download instead of 302");
    assert.deepEqual(Buffer.from(await relNoRedirect.arrayBuffer()), releaseBytes);

    // 2. Explicit `RELAY_OSS_RELEASE_PUBLIC_BASE_URL` enables release 302 separately from private E2EE bucket
    const splitBucketCfg = loadMediaOffloadConfig({
      RELAY_OSS_PROVIDER: "qiniu",
      RELAY_OSS_ACCESS_KEY: "test_priv_ak",
      RELAY_OSS_SECRET_KEY: "test_priv_sk",
      RELAY_OSS_BUCKET: "example-private-bucket",
      RELAY_OSS_PRIVATE_CDN_ORIGIN: "https://private-cdn.official.atmamis.example",
      RELAY_OSS_RELEASE_PUBLIC_BASE_URL: "https://releases-cdn.official.atmamis.example/releases",
    });
    const splitSvc = new MediaOffloadService(splitBucketCfg);
    assert.equal(splitSvc.publicStatus().releaseCdnRedirectEnabled, true);
    assert.equal(
      splitSvc.resolvePublicReleaseCdnUrl("v0.3.47", "herdr-pocket-arm64.apk"),
      "https://releases-cdn.official.atmamis.example/releases/v0.3.47/herdr-pocket-arm64.apk",
    );

    // 3. Explicit kill-switch `RELAY_OSS_RELEASE_REDIRECT_ENABLED=0` disables 302 even when URLs are set
    const killSwitchCfg = loadMediaOffloadConfig({
      RELAY_OSS_PROVIDER: "qiniu",
      RELAY_OSS_ACCESS_KEY: "test_priv_ak",
      RELAY_OSS_SECRET_KEY: "test_priv_sk",
      RELAY_OSS_BUCKET: "example-bucket",
      RELAY_OSS_PUBLIC_CDN_ORIGIN: "https://cdn.official.atmamis.example",
      RELAY_OSS_RELEASE_PUBLIC_BASE_URL: "https://releases-cdn.official.atmamis.example/releases",
      RELAY_OSS_RELEASE_REDIRECT_ENABLED: "0",
    });
    const killedSvc = new MediaOffloadService(killSwitchCfg);
    assert.equal(killedSvc.publicStatus().releaseCdnRedirectEnabled, false);
    assert.equal(killedSvc.resolvePublicReleaseCdnUrl("v0.3.47", "herdr-pocket-arm64.apk"), null);

    // 4. Bounded `quotas` Map eviction prevents memory leak under high tenant churn
    let nowMs = 1_770_000_000_000;
    const boundedSvc = new MediaOffloadService({
      ...privateOnlyCfg,
      maxTrackedQuotaTenants: 8,
    });
    for (let i = 0; i < 40; i += 1) {
      const ctx = createOAuthTenantContext({
        tenantId: `t_churn_${String(i).padStart(3, "0")}`,
        accountId: `acct_${i}`,
        provider: "github",
      });
      boundedSvc.issueUploadGrant(
        ctx,
        { filename: `blob-${i}.enc`, sizeBytes: 1024, mimeType: OSS_E2EE_CIPHERTEXT_MIME, ciphertextSha256: cipherSha },
        nowMs,
      );
      assert.ok(boundedSvc.trackedQuotaTenantCount <= 8, `quotas map must stay <= 8, got ${boundedSvc.trackedQuotaTenantCount}`);
    }
    assert.equal(boundedSvc.trackedQuotaTenantCount, 8);

    // Advancing past 1h allows expired buckets to be reclaimed cleanly when a new tenant arrives
    nowMs += 3_700_000;
    const freshCtx = createOAuthTenantContext({ tenantId: "t_fresh_after_hour", accountId: "acct_fresh", provider: "google" });
    boundedSvc.issueUploadGrant(
      freshCtx,
      { filename: "fresh.enc", sizeBytes: 1024, mimeType: OSS_E2EE_CIPHERTEXT_MIME, ciphertextSha256: cipherSha },
      nowMs,
    );
    assert.equal(boundedSvc.trackedQuotaTenantCount, 1, "all expired quota buckets should be reclaimed on eviction sweep");
  });

  it("verifies deploy/official-hk templates fix UID, Caddy upstream, STUN UDP, Nginx coexistence, systemd HOME, and scheme", () => {
    const deployDir = join(REPO_ROOT, "deploy", "official-hk");
    const compose = readFileSync(join(deployDir, "docker-compose.official.yml"), "utf8");
    const caddy = readFileSync(join(deployDir, "Caddyfile.official"), "utf8");
    const nginx = readFileSync(join(deployDir, "nginx.official-coexist.conf"), "utf8");
    const service = readFileSync(join(deployDir, "herdr-pocket-relay.official.service"), "utf8");
    const envExample = readFileSync(join(deployDir, "relay.official.env.example"), "utf8");
    const readme = readFileSync(join(deployDir, "README.md"), "utf8");

    // 1. Docker Compose: UID 1000:1000 (not 10001), loopback 7420, STUN 3478/udp, opt-in caddy profile, writable HOME
    assert.match(compose, /user:\s*"1000:1000"/);
    assert.doesNotMatch(compose, /10001/);
    assert.match(compose, /127\.0\.0\.1:\$\{RELAY_PORT:-7420\}:7420/);
    assert.match(compose, /3478.*\/udp/);
    assert.match(compose, /profiles:\s*\[caddy\]/);
    assert.match(compose, /HOME:\s*\/data/);

    // 2. Caddyfile: uses `relay:7420` for Compose bridge (never active `reverse_proxy 127.0.0.1:7420`)
    assert.match(caddy, /reverse_proxy\s+relay:7420/);
    assert.doesNotMatch(caddy, /^\s*reverse_proxy\s+127\.0\.0\.1:7420/m);
    assert.match(caddy, /127\.0\.0\.1:7420/); // documented in comment for host mode

    // 3. Nginx coexistence config: zero-conflict prefixed zones, WS Upgrade, unbuffered portal-fs stream, 32m cap, headers, rate limits
    assert.match(nginx, /server_name\s+official\.atmamis\.example;/);
    assert.match(nginx, /proxy_set_header\s+Upgrade\s+\$http_upgrade;/);
    assert.match(nginx, /proxy_set_header\s+Connection\s+\$herdr_pocket_connection_upgrade;/);
    assert.match(nginx, /location\s+\^~\s+\/v1\/portal-fs\/stream/);
    assert.match(nginx, /proxy_buffering\s+off;/);
    assert.match(nginx, /client_max_body_size\s+32m;/);
    assert.match(nginx, /Strict-Transport-Security/);
    assert.match(nginx, /limit_req_zone\s+\$binary_remote_addr\s+zone=herdr_pocket_auth/);
    assert.match(nginx, /limit_conn\s+herdr_pocket_conn\s+24;/);

    // 4. systemd unit: ProtectHome=true aligned with StateDirectory & HOME=/var/lib/herdr-pocket
    assert.match(service, /^ProtectHome=true$/m);
    assert.match(service, /^StateDirectory=herdr-pocket$/m);
    assert.match(service, /^Environment=HOME=\/var\/lib\/herdr-pocket$/m);
    assert.match(service, /^ReadWritePaths=\/var\/lib\/herdr-pocket$/m);

    // 5. Env template: canonical herdrpocket:// scheme, STUN port, private bucket + disabled release redirect, strict device bind
    assert.match(envExample, /herdrpocket:\/\/auth\/callback/);
    assert.doesNotMatch(envExample, /herdr-pocket:\/\/auth\/callback/);
    assert.match(envExample, /^POCKET_STUN_PORT=3478$/m);
    assert.match(envExample, /^RELAY_REQUIRE_DEVICE_BIND_PROOF=1$/m);
    assert.match(envExample, /^RELAY_OSS_PRIVATE_CDN_ORIGIN=/m);
    assert.match(envExample, /^RELAY_OSS_RELEASE_REDIRECT_ENABLED=0$/m);

    // 6. README & placeholder hygiene: only neutral `official.atmamis.example`, zero real public/private IPs
    assert.match(readme, /nginx\.official-coexist\.conf/);
    assert.match(readme, /official\.atmamis\.example/);
    for (const [name, text] of [
      ["docker-compose.official.yml", compose],
      ["Caddyfile.official", caddy],
      ["nginx.official-coexist.conf", nginx],
      ["herdr-pocket-relay.official.service", service],
      ["relay.official.env.example", envExample],
      ["README.md", readme],
    ] as const) {
      // No non-loopback / non-unspecified hardcoded IPv4 addresses
      const ips = text.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) ?? [];
      for (const ip of ips) {
        assert.ok(ip === "127.0.0.1" || ip === "0.0.0.0", `${name} must not contain non-placeholder IP ${ip}`);
      }
    }
  });
});
