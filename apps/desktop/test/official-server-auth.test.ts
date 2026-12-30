import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { test, type TestContext } from "node:test";
import { isPairCode } from "@herdr-pocket/protocol";
import { OAuthAccountsService, loadOAuthConfig } from "../../relay/src/oauthAccounts.ts";
import { OAuthDeviceBridge } from "../../relay/src/oauthDeviceBridge.ts";
import { OAuthStore } from "../../relay/src/oauthStore.ts";
import { Store } from "../../relay/src/store.ts";
import { TenantOwnershipStore } from "../../relay/src/tenantIsolation.ts";
import {
  OfficialServerAuth, appAuthReturn, officialProviders, officialServerAddress, type OfficialProvider,
} from "../src/lib/officialServerAuth.ts";

// Exercise the relay protocol and its SQLite state machine. Only the external identity exchanges are simulated.
async function fixture(t: TestContext, enabled = true) {
  const store = new Store(":memory:");
  const db = store.database(), tenants = new TenantOwnershipStore(db), oauthStore = new OAuthStore(db);
  const owner = Symbol();
  let clock = Date.now();
  const now = () => clock;
  const getPublicUrl = () => server;
  const oauth = new OAuthAccountsService({
    store: oauthStore, getPublicUrl, now,
    config: {
      ...loadOAuthConfig({}),
      ...(enabled && {
        github: { clientId: "local-app", clientSecret: randomUUID() },
        google: { clientId: "local-app", clientSecret: randomUUID() },
      }),
    },
    fetchImpl: async input => {
      const route = new URL(String(input)).pathname;
      if (route === "/user") return Response.json({ id: "member", name: "林间" });
      if (route === "/user/emails") return Response.json([]);
      if (route.endsWith("/token") || route.endsWith("/access_token"))
        return Response.json({ access_token: randomUUID(), id_token: randomUUID() });
      throw new Error("unexpected exchange");
    },
    googleIdTokenVerifier: (_, { audience, nonce, nowMs }) => ({
      iss: "https://accounts.google.com", aud: audience, nonce, sub: "member",
      exp: Math.ceil((nowMs + loadOAuthConfig({}).stateTtlMs) / 1000),
      email: "member@pocket.example.com", email_verified: true, name: "林间",
    }),
  });
  const bridge = new OAuthDeviceBridge({ db, store, oauth, oauthStore, tenants, getPublicUrl, now });
  const listener = createServer(async (req, res) => {
    const url = new URL(req.url!, server);
    if (await bridge.handleHttp(req, res, url.pathname) || await oauth.handleHttp(req, res, url.pathname, url)) return;
    res.writeHead(404).end();
  });
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const addr = listener.address();
  assert.ok(addr && typeof addr === "object");
  const server = "http://127.0.0.1:" + addr.port;
  const calls: string[] = [];
  const redirect = { value: "" };
  let unsafe = false;
  const transport = {
    send: async (url: URL, init: RequestInit) => fetch(url, init),
  };
  const auth = new OfficialServerAuth(async (input, init) => {
    const url = new URL(String(input));
    const bearer = new Headers(init?.headers).get("Authorization");
    const authenticated = ["/v1/auth/me", "/v1/auth/device", "/v1/auth/pair-code", "/v1/auth/logout"].includes(url.pathname);
    if (!init || url.origin !== server || url.search || url.hash || init.redirect !== "error" ||
        init.referrerPolicy !== "no-referrer" || init.credentials !== "omit" || init.cache !== "no-store" ||
        authenticated !== Boolean(bearer) || (bearer && !bearer.startsWith("Bearer ps_"))) {
      unsafe = true;
      throw new Error();
    }
    calls.push(init.method + " " + url.pathname);
    return transport.send(url, init);
  }, now);
  t.after(async () => {
    clock = Number.MAX_SAFE_INTEGER;
    auth.checkExpiry();
    auth.cancel();
    await new Promise<void>(resolve => listener.close(() => resolve()));
    store.close();
    assert.equal(unsafe, false);
  });
  async function start(provider: OfficialProvider = "github") {
    await auth.probe(server, owner);
    await auth.start(provider, () => ({
      callback: appAuthReturn,
      open: async url => { redirect.value = url; },
      close() {},
    }));
  }
  async function callback() {
    const query = new URL(redirect.value).searchParams;
    const url = new URL(query.get("redirect_uri")!);
    assert.ok(url.origin === server);
    url.searchParams.set("state", query.get("state")!);
    url.searchParams.set("code", randomUUID());
    const result = await fetch(url, { redirect: "manual" });
    assert.equal(result.status, 302);
    const raw = result.headers.get("location");
    assert.ok(raw?.startsWith(appAuthReturn + "#"));
    return raw!;
  }
  return { auth, owner, start, callback, store, tenants, server, calls, redirect, transport,
    setClock(value: number) { clock = value; } };
}

for (const provider of officialProviders) {
  test("account, explicit viewer and host enrollment, logout: " + provider, async t => {
    const f = await fixture(t);
    const { auth, owner, calls } = f;
    await f.start(provider);
    assert.equal(auth.snapshot().phase, "waiting");
    const raw = await f.callback();
    await Promise.all([auth.receive(raw), auth.receive(raw)]);
    const view = auth.snapshot();
    assert.ok(view.phase === "signedIn");
    assert.equal(view.account.name, "林间");
    assert.deepEqual(view.account.linked, [provider]);
    assert.equal(view.account.provider, provider);
    assert.equal(/ps_|hp_|sessionToken|tenantId|state/.test(JSON.stringify([view, auth])), false);
    assert.deepEqual(calls, ["GET /v1/auth/providers", "POST /v1/auth/oauth/" + provider + "/start", "GET /v1/auth/me"]);
    const fields = new URL(raw).hash.slice(1);
    const tenant = new URLSearchParams(fields).get("tenantId");
    let enrolled = false, invited = false;
    await auth.enrollViewer(owner, "阅览端", async (server, pair) => {
      enrolled = server === f.server && pair.device.kind === "viewer" && pair.device.name === "阅览端" &&
        f.store.deviceByToken(pair.token)?.id === pair.device.id && f.tenants.getDeviceTenant(pair.device.id) === tenant;
    });
    assert.equal(enrolled, true);
    await auth.issueHostCode(owner, code => { invited = isPairCode(code); });
    assert.equal(invited, true);
    await auth.logout();
    assert.equal(auth.snapshot().phase, "idle");
    await auth.receive(raw);
    assert.deepEqual(calls.slice(3), ["POST /v1/auth/device", "POST /v1/auth/pair-code", "POST /v1/auth/logout"]);
  });
}

test("disabled login remains optional; malformed or insecure public URLs never trigger a probe", async t => {
  const { auth, server, calls, owner } = await fixture(t, false);
  for (const address of [
    "http://pocket.example.com", "https://name@pocket.example.com", "https://pocket.example.com?pair=invite",
    "https://pocket.example.com/p/invite", "https://pocket.example.com#other", "file:///local", "javascript:void(0)",
    "https://pocket.example.com\\@other.example.com", "http://localhost.example.com",
  ]) await auth.probe(address, owner);
  assert.equal(calls.length, 0);
  assert.equal(officialServerAddress("https://pocket.example.com/relay/"), "https://pocket.example.com/relay");
  await auth.probe(server, owner);
  for (const provider of officialProviders) await auth.start(provider, () => { throw new Error(); });
  assert.deepEqual(calls, ["GET /v1/auth/providers"]);
  assert.deepEqual(auth.snapshot(), { phase: "ready", server, providers: [] });
});

test("never open a substituted authorization, callback, permission scope or verifier", async t => {
  const f = await fixture(t);
  for (const mutate of [
    (url: URL) => { url.host += ".example.com"; },
    (url: URL) => { url.protocol = "http:"; },
    (url: URL) => { url.username = "user"; },
    (url: URL) => { url.searchParams.set("redirect_uri", "https://pocket.example.com/"); },
    (url: URL) => { url.searchParams.append("redirect_uri", "https://pocket.example.com/"); },
    (url: URL) => { url.searchParams.set("state", randomUUID()); },
    (url: URL) => { url.searchParams.set("scope", "admin"); },
    (url: URL) => { url.searchParams.set("code_challenge", randomUUID()); },
    (url: URL) => { url.searchParams.set("code_challenge_method", "plain"); },
  ]) {
    f.transport.send = async (input, init) => {
      const result = await fetch(input, init);
      if (!input.pathname.endsWith("/start")) return result;
      const data = await result.json();
      const url = new URL(data.authorizeUrl);
      mutate(url);
      return Response.json({ ...data, authorizeUrl: url.href });
    };
    await f.start();
    assert.equal(f.auth.snapshot().phase, "idle");
    assert.ok(!f.redirect.value);
  }
});

test("a canceled, foreign, replayed or expired fragment never sends a credential", async t => {
  const f = await fixture(t);
  await f.start();
  const old = await f.callback();
  f.auth.cancel(f.owner);
  await f.start();
  const raw = await f.callback();
  for (const invalid of [
    old, raw.replace(appAuthReturn, "https://pocket.example.com/"), raw.replace("#", "?"),
    raw + "&sessionToken=duplicate", raw.replace("provider=github", "provider=google"),
    raw.replace("state=", "ignored="), raw.replace(/expiresAt=\d+/, "expiresAt=0"),
    raw.replace(/state=[^&]+/, "state=" + randomBytes(32).toString("base64url")),
  ]) await f.auth.receive(invalid);
  assert.equal(f.auth.snapshot().phase, "waiting");
  f.setClock(Number.MAX_SAFE_INTEGER);
  await f.auth.receive(raw);
  assert.equal(f.auth.snapshot().phase, "idle");
  assert.ok(!f.calls.includes("GET /v1/auth/me"));
});

test("an older reply cannot replace a new address or complete after detachment", async t => {
  const f = await fixture(t);
  await f.start();
  const raw = await f.callback();
  const stale = Promise.withResolvers<Response>();
  f.transport.send = () => stale.promise;
  const before = f.auth.receive(raw);
  assert.equal(f.auth.snapshot().phase, "checking");
  await f.auth.probe("https://pocket.example.com?bad", Symbol());
  stale.resolve(Response.json({}));
  await before;
  const view = f.auth.snapshot();
  assert.ok(view.phase === "idle" && view.issue?.includes("HTTPS"));
  assert.equal(f.calls.filter(call => call.endsWith("/me")).length, 1);
});

test("a different tenant, invalid account projection or old relay cannot fabricate a device", async t => {
  const f = await fixture(t);
  await f.start();
  const raw = await f.callback();
  await f.auth.receive(raw);
  let accepted = false;
  const commit = async () => { accepted = true; };
  f.transport.send = async () => new Response(null, { status: 404 });
  assert.match(String(await f.auth.enrollViewer(f.owner, "阅览端", commit)), /配对/);
  assert.equal(f.auth.snapshot().phase, "signedIn");
  f.transport.send = async (url, init) => {
    const response = await fetch(url, init);
    const data = await response.json();
    return Response.json({ ...data, tenantId: randomUUID() }, { status: response.status });
  };
  await f.auth.enrollViewer(f.owner, "阅览端", commit);
  await f.auth.issueHostCode(f.owner, () => { accepted = true; });
  assert.equal(accepted, false);
  const view = f.auth.snapshot();
  assert.ok(view.phase === "signedIn");
  f.setClock(view.account.expiresAt);
  f.auth.checkExpiry();
  assert.equal(f.auth.snapshot().phase, "idle");
});

test("a foreign client callback is not forwarded, and a mismatched /me cannot populate account controls", async t => {
  const f = await fixture(t);
  await f.auth.probe(f.server, f.owner);
  await f.auth.start("github", () => ({
    callback: "https://pocket.example.com/app/auth-return", open: async url => { f.redirect.value = url; }, close() {},
  }));
  assert.ok(!f.redirect.value);
  assert.deepEqual(f.calls, ["GET /v1/auth/providers"]);
  for (const mutate of [
    data => ({ ...data, canDecryptE2eeContent: true }),
    data => ({ ...data, tenantId: randomUUID() }),
    data => ({ ...data, identities: [{ ...data.identities[0], accountId: randomUUID() }] }),
    data => ({ ...data, provider: "google" }),
  ] as ((data: Record<string, any>) => Record<string, unknown>)[]) {
    await f.start();
    const raw = await f.callback();
    f.transport.send = async (url, init) => {
      const response = await fetch(url, init);
      return url.pathname === "/v1/auth/me" ? Response.json(mutate(await response.json())) : response;
    };
    await f.auth.receive(raw);
    assert.equal(f.auth.snapshot().phase, "idle");
  }
});

test("a late valid enrollment is discarded after the owning form closes, and logout failure is retryable", async t => {
  const f = await fixture(t);
  await f.start();
  await f.auth.receive(await f.callback());
  const waiting = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<Response>();
  f.transport.send = async (url, init) => {
    const response = await fetch(url, init);
    waiting.resolve();
    return reply.promise.then(() => response);
  };
  let installed = false;
  const enrollment = f.auth.enrollViewer(f.owner, "阅览端", async () => { installed = true; });
  await waiting.promise;
  f.auth.cancel(f.owner);
  reply.resolve(new Response());
  await enrollment;
  assert.equal(installed, false);
  f.transport.send = async () => { throw new Error("upstream diagnostic"); };
  await f.auth.logout();
  const view = f.auth.snapshot();
  assert.ok(view.phase === "signedIn" && view.issue && !view.issue.includes("upstream"));
  f.transport.send = fetch;
  await f.auth.logout();
  assert.equal(f.auth.snapshot().phase, "idle");
});
