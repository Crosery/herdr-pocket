import assert from "node:assert/strict";
import { createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { sealE2eeEnvelope, teaUtf8Encode } from "@herdr-pocket/protocol";
import { computePkceS256Challenge } from "../src/oauthAccounts.ts";
import { Relay } from "../src/server.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

const rsaKeyPair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const publicJwk = {
  ...(rsaKeyPair.publicKey.export({ format: "jwk" }) as Record<string, unknown>),
  kid: "test-google-kid-1",
  alg: "RS256",
  use: "sig",
};

function signMockGoogleIdToken(payload: Record<string, unknown>, alg: "RS256" | "none" = "RS256"): string {
  const header = Buffer.from(JSON.stringify({ alg, typ: "JWT", kid: "test-google-kid-1" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  if (alg === "none") return `${header}.${body}.`;
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${body}`);
  signer.end();
  const sig = signer.sign(rsaKeyPair.privateKey).toString("base64url");
  return `${header}.${body}.${sig}`;
}

interface MockOAuthFixture {
  expectedChallenges: Map<string, { challenge: string; nonce: string }>;
  nextGoogleClaims?: Partial<Record<string, unknown>>;
  nextGoogleAlg?: "RS256" | "none";
  nextGitHubUser?: { id: number; login: string; name: string; email?: string | null; verifiedEmail?: string };
  forcePkceReject?: boolean;
}

function createMockOAuthFetch(fixture: MockOAuthFixture): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

    if (url.includes("/github/token")) {
      const params = new URLSearchParams(String(init?.body ?? ""));
      const code = params.get("code") ?? "";
      const verifier = params.get("code_verifier") ?? "";
      const rec = fixture.expectedChallenges.get(code);
      if (fixture.forcePkceReject || !rec || computePkceS256Challenge(verifier) !== rec.challenge) {
        return new Response(JSON.stringify({ error: "pkce_verification_failed", error_description: "PKCE mismatch" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ access_token: `gho_ephemeral_${code}`, token_type: "bearer" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (url.includes("/github/user/emails")) {
      const u = fixture.nextGitHubUser ?? { id: 1001, login: "octo", name: "Octo Dev", verifiedEmail: "octo@example.com" };
      const list = u.verifiedEmail ? [{ email: u.verifiedEmail, primary: true, verified: true }] : [];
      return new Response(JSON.stringify(list), { status: 200, headers: { "Content-Type": "application/json" } });
    }

    if (url.includes("/github/user")) {
      const u = fixture.nextGitHubUser ?? { id: 1001, login: "octo", name: "Octo Dev", verifiedEmail: "octo@example.com" };
      return new Response(
        JSON.stringify({ id: u.id, login: u.login, name: u.name, email: u.email ?? null, avatar_url: "https://pocket.example.com/avatar.png" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    if (url.includes("/google/jwks")) {
      return new Response(JSON.stringify({ keys: [publicJwk] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (url.includes("/google/token")) {
      const params = new URLSearchParams(String(init?.body ?? ""));
      const code = params.get("code") ?? "";
      const verifier = params.get("code_verifier") ?? "";
      const rec = fixture.expectedChallenges.get(code);
      if (fixture.forcePkceReject || !rec || computePkceS256Challenge(verifier) !== rec.challenge) {
        return new Response(JSON.stringify({ error: "pkce_verification_failed", error_description: "PKCE mismatch" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      const nowSec = Math.floor(Date.now() / 1000);
      const claims = {
        iss: "https://accounts.google.com",
        aud: "test-google-client-id",
        sub: "google-sub-9001",
        exp: nowSec + 3600,
        nonce: rec.nonce,
        email: "guser@example.com",
        email_verified: true,
        name: "Google User",
        ...fixture.nextGoogleClaims,
      };
      const idToken = signMockGoogleIdToken(claims, fixture.nextGoogleAlg ?? "RS256");
      return new Response(
        JSON.stringify({ access_token: `ya29_ephemeral_${code}`, refresh_token: `1//refresh_${code}`, id_token: idToken }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

async function startOAuthRelay(opts?: { enabled?: boolean; fixture?: MockOAuthFixture }) {
  const dir = mkdtempSync(join(tmpdir(), "hp-w2-oauth-"));
  const dbPath = join(dir, "relay.db");
  const fixture: MockOAuthFixture = opts?.fixture ?? { expectedChallenges: new Map() };
  const enabled = opts?.enabled !== false;
  const relay = new Relay({
    dbPath,
    log: () => {},
    releasePollIntervalMs: 0,
    official: enabled
      ? {
          oauthFetch: createMockOAuthFetch(fixture),
          oauth: {
            github: { clientId: "test-gh-client-id", clientSecret: "test-gh-secret" },
            google: { clientId: "test-google-client-id", clientSecret: "test-google-secret" },
            allowedRedirectUris: ["https://pocket.example.com/v1/auth/oauth/github/callback", "https://pocket.example.com/v1/auth/oauth/google/callback"],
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
        }
      : {},
  });
  const port = await relay.listen(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;
  relay.setPublicUrl(baseUrl);
  cleanups.push(async () => {
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { relay, baseUrl, dbPath, fixture };
}

describe("T-033 GitHub & Google OAuth 2.0 / OIDC Login & Security Hardening", () => {
  it("degrades cleanly when OAuth env credentials are not configured", async () => {
    const { baseUrl } = await startOAuthRelay({ enabled: false });
    const providers = (await (await fetch(`${baseUrl}/v1/auth/providers`)).json()) as {
      enabled: boolean;
      providers: { github: { enabled: boolean }; google: { enabled: boolean } };
      boundary: { authPlane: string; canDecryptE2eeContent: boolean };
    };
    assert.equal(providers.enabled, false);
    assert.equal(providers.providers.github.enabled, false);
    assert.equal(providers.providers.google.enabled, false);
    assert.equal(providers.boundary.authPlane, "control_plane");
    assert.equal(providers.boundary.canDecryptE2eeContent, false);

    const startRes = await fetch(`${baseUrl}/v1/auth/oauth/github/start`, { method: "POST", body: "{}" });
    assert.equal(startRes.status, 503);
  });

  it("completes GitHub OAuth 2.0 PKCE S256 login, /v1/auth/me, logout, and leaves zero raw tokens in SQLite", async () => {
    const { baseUrl, dbPath, fixture } = await startOAuthRelay();

    const startRes = await fetch(`${baseUrl}/v1/auth/oauth/github/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(startRes.status, 200);
    const started = (await startRes.json()) as { authorizeUrl: string; state: string; codeChallenge: string; codeChallengeMethod: string };
    assert.equal(started.codeChallengeMethod, "S256");
    const authUrl = new URL(started.authorizeUrl);
    assert.equal(authUrl.searchParams.get("code_challenge"), started.codeChallenge);
    assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authUrl.searchParams.get("state"), started.state);

    fixture.expectedChallenges.set("gh-code-1", { challenge: started.codeChallenge, nonce: "" });

    const cbRes = await fetch(`${baseUrl}/v1/auth/oauth/github/callback?code=gh-code-1&state=${encodeURIComponent(started.state)}`);
    assert.equal(cbRes.status, 200);
    const login = (await cbRes.json()) as {
      sessionToken: string;
      tenantId: string;
      provider: string;
      authPlane: string;
      canDecryptE2eeContent: boolean;
    };
    assert.ok(login.sessionToken.startsWith("ps_"));
    assert.ok(login.tenantId.startsWith("t_"));
    assert.equal(login.provider, "github");
    assert.equal(login.authPlane, "control_plane");
    assert.equal(login.canDecryptE2eeContent, false);

    // /v1/auth/me succeeds and declares strict control-plane separation
    const meRes = await fetch(`${baseUrl}/v1/auth/me`, {
      headers: { Authorization: `Bearer ${login.sessionToken}` },
    });
    assert.equal(meRes.status, 200);
    const me = (await meRes.json()) as { tenantId: string; canDecryptE2eeContent: boolean };
    assert.equal(me.tenantId, login.tenantId);
    assert.equal(me.canDecryptE2eeContent, false);

    // OAuth session CANNOT request E2EE decryption keys
    const keyAttempt = await fetch(`${baseUrl}/v1/e2ee/keys`, {
      headers: { Authorization: `Bearer ${login.sessionToken}` },
    });
    assert.equal(keyAttempt.status, 403);

    // Raw SQLite audit: zero plaintext sessionToken, zero GitHub access_token
    const rawDb = new DatabaseSync(dbPath, { readOnly: true });
    const dump = JSON.stringify({
      accounts: rawDb.prepare("SELECT * FROM oauth_accounts").all(),
      identities: rawDb.prepare("SELECT * FROM oauth_identities").all(),
      sessions: rawDb.prepare("SELECT * FROM oauth_sessions").all(),
      states: rawDb.prepare("SELECT * FROM oauth_states").all(),
    });
    rawDb.close();
    assert.ok(!dump.includes(login.sessionToken), "plaintext session token must never be stored in SQLite");
    assert.ok(!dump.includes("gho_ephemeral_"), "GitHub access_token must never be persisted in SQLite");

    // Replaying the same state MUST be rejected (one-time state)
    const replayRes = await fetch(`${baseUrl}/v1/auth/oauth/github/callback?code=gh-code-1&state=${encodeURIComponent(started.state)}`);
    assert.equal(replayRes.status, 401);
    assert.equal(((await replayRes.json()) as { error: { code: string } }).error.code, "invalid_or_replayed_state");

    // Logout revokes session
    const logoutRes = await fetch(`${baseUrl}/v1/auth/logout`, {
      method: "POST",
      headers: { Authorization: `Bearer ${login.sessionToken}` },
    });
    assert.equal(logoutRes.status, 200);
    const meAfterLogout = await fetch(`${baseUrl}/v1/auth/me`, {
      headers: { Authorization: `Bearer ${login.sessionToken}` },
    });
    assert.equal(meAfterLogout.status, 401);
  });

  it("completes Google OAuth 2.0 / OIDC login with real RS256 JWKS verification and rejects unverified emails & OIDC tampering", async () => {
    const { baseUrl, dbPath, fixture } = await startOAuthRelay();

    // First create an existing verified GitHub account for victim@example.com
    fixture.nextGitHubUser = { id: 2002, login: "victim", name: "Victim User", verifiedEmail: "victim@example.com" };
    const ghStart = (await (await fetch(`${baseUrl}/v1/auth/oauth/github/start`, { method: "POST", body: "{}" })).json()) as {
      state: string;
      codeChallenge: string;
    };
    fixture.expectedChallenges.set("gh-victim", { challenge: ghStart.codeChallenge, nonce: "" });
    const ghLogin = (await (
      await fetch(`${baseUrl}/v1/auth/oauth/github/callback?code=gh-victim&state=${encodeURIComponent(ghStart.state)}`)
    ).json()) as { sessionToken: string; tenantId: string };

    // 1. Adversarial: Google login with UNVERIFIED victim@example.com MUST be rejected (403) and NEVER merge!
    const gStartUnverified = (await (await fetch(`${baseUrl}/v1/auth/oauth/google/start`, { method: "POST", body: "{}" })).json()) as {
      authorizeUrl: string;
      state: string;
      codeChallenge: string;
    };
    const nonce1 = new URL(gStartUnverified.authorizeUrl).searchParams.get("nonce")!;
    fixture.expectedChallenges.set("g-unverified", { challenge: gStartUnverified.codeChallenge, nonce: nonce1 });
    fixture.nextGoogleClaims = { sub: "google-attacker-1", email: "victim@example.com", email_verified: false };

    const unverifiedCb = await fetch(
      `${baseUrl}/v1/auth/oauth/google/callback?code=g-unverified&state=${encodeURIComponent(gStartUnverified.state)}`,
    );
    assert.equal(unverifiedCb.status, 403);
    assert.equal(((await unverifiedCb.json()) as { error: { code: string } }).error.code, "email_not_verified");

    // 2. Adversarial: OIDC alg=none, wrong nonce, wrong aud, wrong iss -> ALL rejected 401
    for (const badCase of [
      { code: "g-none", alg: "none" as const, claims: { email: "g@example.com", email_verified: true } },
      { code: "g-bad-nonce", alg: "RS256" as const, claims: { nonce: "tampered-nonce", email: "g@example.com", email_verified: true } },
      { code: "g-bad-aud", alg: "RS256" as const, claims: { aud: "wrong-client-id", email: "g@example.com", email_verified: true } },
      { code: "g-bad-iss", alg: "RS256" as const, claims: { iss: "https://evil.example.com", email: "g@example.com", email_verified: true } },
    ]) {
      const s = (await (await fetch(`${baseUrl}/v1/auth/oauth/google/start`, { method: "POST", body: "{}" })).json()) as {
        authorizeUrl: string;
        state: string;
        codeChallenge: string;
      };
      const n = new URL(s.authorizeUrl).searchParams.get("nonce")!;
      fixture.expectedChallenges.set(badCase.code, { challenge: s.codeChallenge, nonce: n });
      fixture.nextGoogleAlg = badCase.alg;
      fixture.nextGoogleClaims = badCase.claims;
      const r = await fetch(`${baseUrl}/v1/auth/oauth/google/callback?code=${badCase.code}&state=${encodeURIComponent(s.state)}`);
      assert.equal(r.status, 401, `OIDC case ${badCase.code} must fail with 401`);
    }

    // 3. Valid Google OIDC login succeeds with RS256 JWKS verification
    const gStartOk = (await (await fetch(`${baseUrl}/v1/auth/oauth/google/start`, { method: "POST", body: "{}" })).json()) as {
      authorizeUrl: string;
      state: string;
      codeChallenge: string;
    };
    const nonceOk = new URL(gStartOk.authorizeUrl).searchParams.get("nonce")!;
    fixture.expectedChallenges.set("g-ok", { challenge: gStartOk.codeChallenge, nonce: nonceOk });
    fixture.nextGoogleAlg = "RS256";
    fixture.nextGoogleClaims = { sub: "google-sub-ok-88", email: "clean-google@example.com", email_verified: true, name: "Clean Google" };

    const gOkRes = await fetch(`${baseUrl}/v1/auth/oauth/google/callback?code=g-ok&state=${encodeURIComponent(gStartOk.state)}`);
    assert.equal(gOkRes.status, 200);
    const gLogin = (await gOkRes.json()) as { sessionToken: string; tenantId: string; provider: string };
    assert.equal(gLogin.provider, "google");
    assert.notEqual(gLogin.tenantId, ghLogin.tenantId, "distinct users must get isolated tenantIds");

    // Verify Google access/refresh tokens were NEVER written to SQLite
    const rawDb = new DatabaseSync(dbPath, { readOnly: true });
    const dump = JSON.stringify(rawDb.prepare("SELECT * FROM oauth_sessions").all());
    rawDb.close();
    assert.ok(!dump.includes("ya29_ephemeral_"));
    assert.ok(!dump.includes("1//refresh_"));
  });

  it("blocks PKCE failures, open redirect_uri attacks, and last-identity self-lockout while supporting dual linking", async () => {
    const { baseUrl, fixture } = await startOAuthRelay();

    // 1. Open redirect_uri attack vectors -> ALL 400 rejected
    for (const badUri of [
      "https://evil.example.com/steal",
      "https://pocket.example.com.evil.com/v1/auth/oauth/github/callback",
      "https://pocket.example.com@evil.com/cb",
      "javascript:alert(1)",
      "https://pocket.example.com/v1/auth/oauth/github/callback?next=https://evil.example.com",
    ]) {
      const r = await fetch(`${baseUrl}/v1/auth/oauth/github/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ redirectUri: badUri }),
      });
      assert.equal(r.status, 400, `open redirect "${badUri}" must be rejected`);
    }

    // Controlled deep link & loopback redirects ARE allowed
    const deepRes = await fetch(`${baseUrl}/v1/auth/oauth/github/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirectUri: "herdr-pocket://auth/callback" }),
    });
    assert.equal(deepRes.status, 200);

    // 2. PKCE verification failure rejected with 401
    const pkceStart = (await (await fetch(`${baseUrl}/v1/auth/oauth/github/start`, { method: "POST", body: "{}" })).json()) as {
      state: string;
      codeChallenge: string;
    };
    fixture.expectedChallenges.set("gh-pkce-fail", { challenge: pkceStart.codeChallenge, nonce: "" });
    fixture.forcePkceReject = true;
    const pkceFailRes = await fetch(
      `${baseUrl}/v1/auth/oauth/github/callback?code=gh-pkce-fail&state=${encodeURIComponent(pkceStart.state)}`,
    );
    assert.equal(pkceFailRes.status, 401);
    assert.equal(((await pkceFailRes.json()) as { error: { code: string } }).error.code, "pkce_verification_failed");
    fixture.forcePkceReject = false;

    // 3. Account link (GitHub + Google on same tenantId) + unlink + prevent unlinking last identity
    fixture.nextGitHubUser = { id: 3003, login: "dualuser", name: "Dual User", verifiedEmail: "dual@example.com" };
    const gh1 = (await (await fetch(`${baseUrl}/v1/auth/oauth/github/start`, { method: "POST", body: "{}" })).json()) as {
      state: string;
      codeChallenge: string;
    };
    fixture.expectedChallenges.set("gh-dual", { challenge: gh1.codeChallenge, nonce: "" });
    const session1 = (await (
      await fetch(`${baseUrl}/v1/auth/oauth/github/callback?code=gh-dual&state=${encodeURIComponent(gh1.state)}`)
    ).json()) as { sessionToken: string; tenantId: string };

    // Attempting to unlink the ONLY identity -> 409 last_identity_lockout
    const lockoutRes = await fetch(`${baseUrl}/v1/auth/identities/github`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${session1.sessionToken}` },
    });
    assert.equal(lockoutRes.status, 409);
    assert.equal(((await lockoutRes.json()) as { error: { code: string } }).error.code, "last_identity_lockout");

    // Link Google identity to the same account
    const linkStart = (await (
      await fetch(`${baseUrl}/v1/auth/oauth/google/start`, {
        method: "POST",
        headers: { Authorization: `Bearer ${session1.sessionToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "link" }),
      })
    ).json()) as { authorizeUrl: string; state: string; codeChallenge: string };
    const linkNonce = new URL(linkStart.authorizeUrl).searchParams.get("nonce")!;
    fixture.expectedChallenges.set("g-link", { challenge: linkStart.codeChallenge, nonce: linkNonce });
    fixture.nextGoogleAlg = "RS256";
    fixture.nextGoogleClaims = { sub: "google-dual-sub", email: "dual-google@example.com", email_verified: true };

    const linkedRes = await fetch(`${baseUrl}/v1/auth/oauth/google/callback?code=g-link&state=${encodeURIComponent(linkStart.state)}`);
    assert.equal(linkedRes.status, 200);
    const linked = (await linkedRes.json()) as { tenantId: string; identities: Array<{ provider: string }> };
    assert.equal(linked.tenantId, session1.tenantId);
    assert.equal(linked.identities.length, 2);

    // Now unlinking Google succeeds (GitHub remains), then unlinking GitHub is blocked
    const unlinkGoogle = await fetch(`${baseUrl}/v1/auth/identities/google`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${session1.sessionToken}` },
    });
    assert.equal(unlinkGoogle.status, 200);

    const unlinkLast = await fetch(`${baseUrl}/v1/auth/identities/github`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${session1.sessionToken}` },
    });
    assert.equal(unlinkLast.status, 409);
  });

  it("blocks cross-tenant OAuth session IDOR and enforces control-plane vs E2EE separation", async () => {
    const { baseUrl, fixture } = await startOAuthRelay();

    // User A signs in via GitHub OAuth
    fixture.nextGitHubUser = { id: 5001, login: "tenant_a", name: "Tenant A", verifiedEmail: "a@example.com" };
    const startA = (await (await fetch(`${baseUrl}/v1/auth/oauth/github/start`, { method: "POST", body: "{}" })).json()) as {
      state: string;
      codeChallenge: string;
    };
    fixture.expectedChallenges.set("code-a", { challenge: startA.codeChallenge, nonce: "" });
    const loginA = (await (
      await fetch(`${baseUrl}/v1/auth/oauth/github/callback?code=code-a&state=${encodeURIComponent(startA.state)}`)
    ).json()) as { sessionToken: string; tenantId: string };

    // User B signs in via Google OAuth
    const startB = (await (await fetch(`${baseUrl}/v1/auth/oauth/google/start`, { method: "POST", body: "{}" })).json()) as {
      authorizeUrl: string;
      state: string;
      codeChallenge: string;
    };
    const nonceB = new URL(startB.authorizeUrl).searchParams.get("nonce")!;
    fixture.expectedChallenges.set("code-b", { challenge: startB.codeChallenge, nonce: nonceB });
    fixture.nextGoogleAlg = "RS256";
    fixture.nextGoogleClaims = { sub: "google-tenant-b", email: "b@example.com", email_verified: true };
    const loginB = (await (
      await fetch(`${baseUrl}/v1/auth/oauth/google/callback?code=code-b&state=${encodeURIComponent(startB.state)}`)
    ).json()) as { sessionToken: string; tenantId: string };
    assert.notEqual(loginA.tenantId, loginB.tenantId);

    // User A stores an E2EE blob & binds a host device
    const envA = sealE2eeEnvelope({
      masterKey: new Uint8Array(randomBytes(32)),
      tenantId: loginA.tenantId,
      resourceKind: "conversation",
      resourceId: "conv-a-1",
      keyVersion: 1,
      plaintext: teaUtf8Encode("User A secret"),
    });
    const storedA = (await (
      await fetch(`${baseUrl}/v1/e2ee/blobs`, {
        method: "POST",
        headers: { Authorization: `Bearer ${loginA.sessionToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ envelope: envA }),
      })
    ).json()) as { id: string };
    assert.equal(
      (
        await fetch(`${baseUrl}/v1/tenant/devices/bind`, {
          method: "POST",
          headers: { Authorization: `Bearer ${loginA.sessionToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ deviceId: "host-tenant-a-01" }),
        })
      ).status,
      200,
    );

    // User B's valid Google OAuth Session tries cross-tenant IDOR on User A's blob, device, and E2EE keys -> ALL denied!
    assert.equal(
      (await fetch(`${baseUrl}/v1/e2ee/blobs/${storedA.id}`, { headers: { Authorization: `Bearer ${loginB.sessionToken}` } })).status,
      404,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/v1/tenant/devices/bind`, {
          method: "POST",
          headers: { Authorization: `Bearer ${loginB.sessionToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ deviceId: "host-tenant-a-01" }),
        })
      ).status,
      403,
    );
    assert.equal(
      (await fetch(`${baseUrl}/v1/e2ee/keys`, { headers: { Authorization: `Bearer ${loginB.sessionToken}` } })).status,
      403,
    );
  });
});
