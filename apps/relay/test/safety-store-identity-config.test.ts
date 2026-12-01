import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { ConfigError, ConfigStore, Sealer } from "../src/assistant/configstore.ts";
import { loadModelSetup, RESERVED, urlOk } from "../src/config.ts";
import { clipText, EventLog, levelsFrom, parseSince, redact } from "../src/eventlog.ts";
import {
  ChallengeStore,
  formatAnchorCookieHeader,
  parseAnchorCookies,
  parseSpkiEcP256,
  signAnchorToken,
  verifyAnchorToken,
  verifyDeviceIdentityProof,
  verifyEcdsaP256Signature,
  verifyPasskeyAssertion,
  verifyPasskeyRegistration,
  verifyReconfirmEcdsa,
} from "../src/identity.ts";
import { hashToken, Store } from "../src/store.ts";

/** Deterministic Mulberry32 PRNG — fully seeded, zero unseeded randomness. */
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randString(rng: () => number, alphabet: string, len: number): string {
  const chars = Array.from(alphabet);
  let out = "";
  for (let i = 0; i < len; i++) {
    out += chars[Math.floor(rng() * chars.length)]!;
  }
  return out;
}

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

describe("Store & token hashing invariants", () => {
  test("hashToken is deterministic SHA-256 hex across 200 seeded adversarial strings", () => {
    const rng = createRng(0x51a70001);
    const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_./:\u200b\ufeff中文";
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const len = i === 0 ? 0 : 1 + Math.floor(rng() * 80);
      const token = randString(rng, alphabet, len);
      const h1 = hashToken(token);
      const h2 = hashToken(token);
      assert.equal(h1, h2);
      assert.match(h1, /^[0-9a-f]{64}$/);
      assert.equal(h1, createHash("sha256").update(token).digest("hex"));
      if (len >= 12) {
        assert.equal(seen.has(h1), false, `unexpected hash collision at iter ${i}`);
        seen.add(h1);
      }
    }
  });

  test("device tokens are never stored plaintext; rotation preserves id & invalidates old token", () => {
    const dir = makeTempDir("pocket-store-");
    const dbPath = join(dir, "relay.db");
    const store = new Store(dbPath);
    try {
      const { device, token } = store.createDevice({ name: "Workstation", kind: "host", platform: "darwin" });
      assert.match(token, /^hp_[A-Za-z0-9_-]+$/);
      assert.equal(store.deviceByToken(token)?.id, device.id);
      assert.equal(store.deviceByToken(`${token}x`), null);
      assert.equal(store.deviceByToken(""), null);

      // Raw token bytes must never appear anywhere in the SQLite file.
      const dbRaw = readFileSync(dbPath);
      assert.equal(dbRaw.includes(Buffer.from(token, "utf8")), false, "plaintext token leaked to SQLite");

      // Bind passkey, then rotate token: id, createdAt, passkeyLinked must survive; old token dies.
      store.setDevicePasskey(device.id, "cred-alpha", "spki-placeholder");
      const rotated = store.rotateDeviceToken(device.id, { name: "Workstation Pro", platform: "linux" });
      assert.ok(rotated);
      assert.equal(rotated.device.id, device.id);
      assert.equal(rotated.device.createdAt, device.createdAt);
      assert.equal(rotated.device.name, "Workstation Pro");
      assert.equal(rotated.device.platform, "linux");
      assert.equal(rotated.device.passkeyLinked, true);
      assert.notEqual(rotated.token, token);
      assert.equal(store.deviceByToken(token), null, "old token must stop working immediately after rotation");
      assert.equal(store.deviceByToken(rotated.token)?.id, device.id);
      assert.equal(store.rotateDeviceToken("nonexistent-id"), null);
    } finally {
      store.close();
    }
  });

  test("pair codes enforce single-use, kind isolation, TTL/digit clamping, and setupCode lifecycle", () => {
    const store = new Store(":memory:");
    try {
      // First-run setup code exists only while deviceCount === 0.
      const setup1 = store.setupCode({ ttlSec: 600, minLeftMs: 60_000 });
      assert.ok(setup1);
      assert.match(setup1.code, /^[A-Z]{4}-\d{6}$/);
      const setupReuse = store.setupCode({ ttlSec: 600, minLeftMs: 60_000 });
      assert.equal(setupReuse?.code, setup1.code, "setupCode reuses unexpired code with enough time left");
      const setupFresh = store.setupCode({ ttlSec: 600, minLeftMs: 60_000, fresh: true });
      assert.ok(setupFresh);
      assert.notEqual(setupFresh.code, setup1.code, "fresh: true replaces prior setup code");
      assert.equal(store.consumePairCode(setup1.code, "viewer"), "missing");

      // Clamping: ttlSec clamped to [60, 3600], digits clamped to [4, 8].
      const low = store.createPairCode({ kind: "host", ttlSec: 5, digits: 1 });
      assert.match(low.code, /^[A-Z]{4}-\d{4}$/);
      assert.ok(low.expiresAt - Date.now() >= 55_000 && low.expiresAt - Date.now() <= 65_000);

      const high = store.createPairCode({ kind: "viewer", ttlSec: 99_999, digits: 20 });
      assert.match(high.code, /^[A-Z]{4}-\d{8}$/);
      assert.ok(high.expiresAt - Date.now() >= 3_590_000 && high.expiresAt - Date.now() <= 3_605_000);

      // Wrong kind must NOT burn the code.
      assert.equal(store.consumePairCode(`  ${low.code.toLowerCase()}  `, "viewer"), "wrong_kind");
      const ok = store.consumePairCode(` ${low.code.toLowerCase()} `, "host");
      assert.equal(typeof ok, "object");
      // Second consumption fails.
      assert.equal(store.consumePairCode(low.code, "host"), "missing");

      // Creating any device drops remaining setup codes and disables setupCode().
      store.createDevice({ name: "Phone", kind: "viewer" });
      assert.equal(store.setupCode({ ttlSec: 600, minLeftMs: 60_000 }), null);
      assert.equal(store.consumePairCode(setupFresh.code, "viewer"), "missing");
    } finally {
      store.close();
    }
  });

  test("uniqueName deduplicates cleanly including 60-char truncation boundaries", () => {
    const store = new Store(":memory:");
    try {
      const longName = "X".repeat(80);
      assert.equal(store.uniqueName("Alpha"), "Alpha");
      store.createDevice({ name: "Alpha", kind: "viewer" });
      assert.equal(store.uniqueName("Alpha"), "Alpha 2");
      store.createDevice({ name: "Alpha 2", kind: "viewer" });
      assert.equal(store.uniqueName("Alpha"), "Alpha 3");

      store.createDevice({ name: longName, kind: "host" });
      const second = store.uniqueName(longName);
      assert.equal(second, `${"X".repeat(60)} 2`);
      store.createDevice({ name: second, kind: "host" });
      assert.equal(store.uniqueName(longName), `${"X".repeat(60)} 3`);
    } finally {
      store.close();
    }
  });

  test("queryEvents and pruneEvents respect exact N-1/N/N+1 boundaries and ordering", () => {
    const store = new Store(":memory:");
    try {
      store.putEvents([
        { ts: 1000, source: "relay", kind: "rpc", level: "info", msg: "ev-1" },
        { ts: 2000, source: "host", device: "d1", kind: "rpc.read", level: "warn", msg: "ev-2" },
        { ts: 3000, source: "viewer", device: "d2", kind: "pair", level: "error", msg: "ev-3" },
        { ts: 4000, source: "relay", kind: "rpc", level: "info", msg: "ev-4" },
      ]);

      // Latest-N mode returns oldest-first slice of newest rows.
      const last2 = store.queryEvents({ limit: 2 });
      assert.deepEqual(
        last2.map((e) => e.msg),
        ["ev-3", "ev-4"],
      );
      // Following mode (`after`) reads forward strictly after id.
      const after1 = store.queryEvents({ after: last2[0]!.id - 2, limit: 2 });
      assert.deepEqual(
        after1.map((e) => e.msg),
        ["ev-2", "ev-3"],
      );
      // Kind matches itself and dotted children.
      const rpcOnly = store.queryEvents({ kind: "rpc" });
      assert.deepEqual(
        rpcOnly.map((e) => e.msg),
        ["ev-1", "ev-2", "ev-4"],
      );
      // Limit clamps below 1 to 1.
      assert.equal(store.queryEvents({ limit: 0 }).length, 1);
      assert.equal(store.queryEvents({ limit: -50 }).length, 1);

      // Prune by timestamp then keep newest 2 (N-1 / N / N+1).
      store.pruneEvents(1500, 3);
      assert.deepEqual(
        store.queryEvents({}).map((e) => e.msg),
        ["ev-2", "ev-3", "ev-4"],
      );
      store.pruneEvents(0, 2);
      assert.deepEqual(
        store.queryEvents({}).map((e) => e.msg),
        ["ev-3", "ev-4"],
      );
      store.pruneEvents(0, 0);
      assert.equal(store.queryEvents({}).length, 0);
    } finally {
      store.close();
    }
  });
});

describe("EventLog redaction, clipping, parsing, and ingest bounds", () => {
  test("redact strips Bearer/Basic, hp_/sk- tokens, query secrets, and JSON key/value credentials", () => {
    const rng = createRng(0x51a70002);
    const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
    for (let i = 0; i < 60; i++) {
      const hp = `hp_${randString(rng, alpha, 16)}`;
      const sk = `sk-${randString(rng, alpha, 20)}`;
      const bearer = randString(rng, alpha, 24);
      const qsec = randString(rng, alpha, 14);
      const line = `Authorization: Bearer ${bearer} tok=${hp} llm=${sk} https://pocket.example.com/ws?ok=1&token=${qsec} {"apiKey":"${qsec}"}`;
      const out = redact(line);
      assert.equal(out.includes(hp), false, "hp_ token leaked");
      assert.equal(out.includes(sk), false, "sk- token leaked");
      assert.equal(out.includes(bearer), false, "Bearer token leaked");
      assert.equal(out.includes(qsec), false, "query/json secret leaked");
      assert.ok(out.includes("ok=1"), "non-secret query parameter preserved");
    }
  });

  test("clipText respects codepoint boundaries (surrogate pairs, CJK) at N-1, N, N+1", () => {
    const s = "a🎉中b"; // 4 code points, 5 UTF-16 code units
    assert.equal(clipText(s, 3), "a🎉中…");
    assert.equal(clipText(s, 4), s);
    assert.equal(clipText(s, 5), s);
    assert.equal(clipText(s, 0), "…");
    assert.equal(clipText("", 0), "");
  });

  test("parseSince and levelsFrom handle valid units, dates, and adversarial inputs", () => {
    const now = 1_700_000_000_000;
    assert.equal(parseSince("30s", now), now - 30_000);
    assert.equal(parseSince("1.5m", now), now - 90_000);
    assert.equal(parseSince("2H", now), now - 7_200_000);
    assert.equal(parseSince("1d", now), now - 86_400_000);
    assert.equal(parseSince(String(now - 500), now), now - 500);
    assert.equal(parseSince("2026-01-01T00:00:00Z", now), Date.parse("2026-01-01T00:00:00Z"));
    assert.equal(parseSince("", now), undefined);
    assert.equal(parseSince(null, now), undefined);
    assert.equal(parseSince(undefined, now), undefined);
    assert.equal(parseSince("NaN", now), undefined);
    assert.equal(parseSince("Infinity", now), undefined);
    assert.equal(parseSince("not-a-date", now), undefined);
    assert.equal(parseSince("-5s", now), undefined);

    assert.equal(levelsFrom("debug"), undefined);
    assert.deepEqual(levelsFrom("info"), ["info", "warn", "error"]);
    assert.deepEqual(levelsFrom("warn"), ["warn", "error"]);
    assert.deepEqual(levelsFrom("error"), ["error"]);
    assert.equal(levelsFrom("fatal"), undefined);
    assert.equal(levelsFrom(null), undefined);
  });

  test("EventLog.ingest rejects non-arrays, clamps skewed timestamps, caps batch at 500, and redacts data", () => {
    const store = new Store(":memory:");
    const journal: string[] = [];
    const fixedNow = 1_750_000_000_000;
    const log = new EventLog(store, { journal: (l) => journal.push(l), now: () => fixedNow });
    const dev = store.createDevice({ name: "TestHost", kind: "host" }).device;
    try {
      assert.equal(log.ingest(dev, null), 0);
      assert.equal(log.ingest(dev, "bad"), 0);
      assert.equal(log.ingest(dev, [null, 42, {}, { msg: "   " }]), 0);

      // Batch cap: 550 valid entries -> max 500 stored.
      const bigBatch = Array.from({ length: 550 }, (_, i) => ({
        ts: i === 0 ? fixedNow - 30 * 86_400_000 : fixedNow - 1000,
        level: i === 0 ? "warn" : "info",
        kind: "NET/Check!!",
        msg: `line ${i} token=hp_SecretTokenValue123456`,
        data: { secret: "mysecretvalue999", huge: "z".repeat(600) },
      }));
      const kept = log.ingest(dev, bigBatch);
      assert.equal(kept, 500);

      const rows = log.query({ device: dev.id, limit: 600 });
      assert.equal(rows.length, 500);
      // Skewed >7d timestamp replaced with `fixedNow`.
      assert.equal(rows[0]!.ts, fixedNow);
      assert.equal(rows[1]!.ts, fixedNow - 1000);
      assert.equal(rows[0]!.kind, "netcheck");
      assert.equal(rows[0]!.msg.includes("SecretTokenValue123456"), false);
      assert.equal(JSON.stringify(rows[0]!.data).includes("mysecretvalue999"), false);
      assert.ok(journal.some((l) => l.includes("host.netcheck WARN")));
    } finally {
      store.close();
    }
  });
});

describe("Identity crypto, anchor cookies, ChallengeStore, and WebAuthn verification", () => {
  function genP256() {
    const kp = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const spkiB64u = kp.publicKey.export({ type: "spki", format: "der" }).toString("base64url");
    return { ...kp, spkiB64u };
  }

  test("parseSpkiEcP256 accepts P-256 and rejects RSA, P-384, Ed25519, and malformed buffers", () => {
    const p256 = genP256();
    assert.ok(parseSpkiEcP256(p256.spkiB64u));

    const p384 = generateKeyPairSync("ec", { namedCurve: "secp384r1" }).publicKey.export({ type: "spki", format: "der" }).toString("base64url");
    const ed = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64url");
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "der" }).toString("base64url");
    assert.equal(parseSpkiEcP256(p384), null);
    assert.equal(parseSpkiEcP256(ed), null);
    assert.equal(parseSpkiEcP256(rsa), null);
    assert.equal(parseSpkiEcP256(""), null);
    assert.equal(parseSpkiEcP256("A".repeat(600)), null);
    assert.equal(parseSpkiEcP256("not-valid-der"), null);
  });

  test("verifyDeviceIdentityProof enforces ±5min skew triple (300000ms vs 300001ms) and signature integrity", () => {
    const { privateKey, spkiB64u } = genP256();
    const other = genP256();
    const now = 1_760_000_000_000;

    const makeProof = (ts: number, key = privateKey, pub = spkiB64u, fp?: string) => {
      const msg = `herdr-pocket-id-v1:${ts}:${pub}`;
      const sig = sign("sha256", Buffer.from(msg, "utf8"), { key, dsaEncoding: "ieee-p1363" }).toString("base64url");
      return { identityPubKey: pub, proofSignature: sig, proofTimestamp: ts, ...(fp ? { fingerprintHash: fp } : {}) };
    };

    // Exact boundary: ±300_000ms accepted, ±300_001ms rejected.
    const okCenter = verifyDeviceIdentityProof(makeProof(now, privateKey, spkiB64u, "  fp-" + "a".repeat(200)), now);
    assert.ok(okCenter);
    assert.equal(okCenter.identityPubKey, spkiB64u);
    assert.equal(okCenter.fingerprintHash?.length, 128);

    assert.ok(verifyDeviceIdentityProof(makeProof(now - 300_000), now));
    assert.ok(verifyDeviceIdentityProof(makeProof(now + 300_000), now));
    assert.equal(verifyDeviceIdentityProof(makeProof(now - 300_001), now), null);
    assert.equal(verifyDeviceIdentityProof(makeProof(now + 300_001), now), null);

    // Wrong signing key, NaN/Infinity timestamps, non-object inputs.
    assert.equal(verifyDeviceIdentityProof(makeProof(now, other.privateKey, spkiB64u), now), null);
    assert.equal(verifyDeviceIdentityProof({ identityPubKey: spkiB64u, proofSignature: "aa", proofTimestamp: Number.NaN }, now), null);
    assert.equal(verifyDeviceIdentityProof({ identityPubKey: spkiB64u, proofSignature: "aa", proofTimestamp: Number.POSITIVE_INFINITY }, now), null);
    assert.equal(verifyDeviceIdentityProof(null, now), null);
    assert.equal(verifyDeviceIdentityProof([], now), null);

    // Reconfirm ECDSA verification.
    const ch = "challenge-xyz-123";
    const recSig = sign("sha256", Buffer.from(`herdr-pocket-reconfirm-v1:${ch}:${spkiB64u}`, "utf8"), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
    assert.equal(verifyReconfirmEcdsa(ch, spkiB64u, recSig), true);
    assert.equal(verifyReconfirmEcdsa("wrong-ch", spkiB64u, recSig), false);
    assert.equal(verifyReconfirmEcdsa("", spkiB64u, recSig), false);
    assert.equal(verifyEcdsaP256Signature(spkiB64u, "msg", "short"), false);
  });

  test("anchor token roundtrip, tamper resistance, cookie parsing, and ChallengeStore TTL", () => {
    const sealer = new Sealer(null);
    const hmac = (d: string) => sealer.hmacSha256(d);
    const rng = createRng(0x51a70003);
    const idChars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";

    for (let i = 0; i < 60; i++) {
      const devId = randString(rng, idChars, 6 + (i % 27));
      const tok = signAnchorToken(devId, hmac, 1_760_000_000 + i);
      assert.equal(verifyAnchorToken(tok, hmac), devId);
      // Flip last char of MAC -> must fail.
      const last = tok.at(-1)!;
      const tampered = tok.slice(0, -1) + (last === "a" ? "b" : "a");
      assert.equal(verifyAnchorToken(tampered, hmac), null);
    }

    // Invalid deviceId shapes / malformed token parts.
    assert.equal(verifyAnchorToken(undefined, hmac), null);
    assert.equal(verifyAnchorToken("short.123.mac", hmac), null);
    assert.equal(verifyAnchorToken(`${"a".repeat(33)}.123.mac`, hmac), null);
    assert.equal(verifyAnchorToken("valid123.notnum.mac", hmac), null);
    assert.equal(verifyAnchorToken("a.b.c.d", hmac), null);

    // Cookie parsing & header formatting.
    const fakeReq = { headers: { cookie: "a=1; hp_anchor=dev123.100.sig=pad; invalid; =empty" } } as unknown as IncomingMessage;
    assert.deepEqual(parseAnchorCookies(fakeReq), { a: "1", hp_anchor: "dev123.100.sig=pad" });
    assert.equal(formatAnchorCookieHeader("v", true).endsWith("; Secure"), true);
    assert.equal(formatAnchorCookieHeader("v", false).includes("Secure"), false);

    // ChallengeStore: exact 120_000ms expiry boundary & single-use.
    const cs = new ChallengeStore();
    const c1 = cs.issue("pocket.example.com", 10_000);
    assert.deepEqual(cs.consume(c1.challenge, 10_000 + 120_000), { rpId: "pocket.example.com" });
    assert.equal(cs.consume(c1.challenge, 10_000 + 120_000), null, "single-use challenge cannot be replayed");

    const c2 = cs.issue("pocket.example.com", 10_000);
    assert.equal(cs.consume(c2.challenge, 10_000 + 120_001), null, "challenge expired by 1ms must be rejected");
  });

  test("WebAuthn passkey registration & assertion enforce origin, rpIdHash, UP bit, and signCount monotonicity", () => {
    const { privateKey, spkiB64u } = genP256();
    const rpId = "pocket.example.com";
    const challenge = "ch-0123456789abcdef";

    const regCd = (obj: object) => Buffer.from(JSON.stringify(obj)).toString("base64url");
    // Valid exact host and valid subdomain accepted.
    assert.ok(verifyPasskeyRegistration({ challenge, rpId, credId: "c1", publicKeySpki: spkiB64u, clientDataJSON: regCd({ type: "webauthn.create", challenge, origin: "https://pocket.example.com" }) }));
    assert.ok(verifyPasskeyRegistration({ challenge, rpId, credId: "c1", publicKeySpki: spkiB64u, clientDataJSON: regCd({ type: "webauthn.create", challenge, origin: "https://sub.pocket.example.com" }) }));
    // Lookalike suffix host MUST be rejected!
    assert.equal(verifyPasskeyRegistration({ challenge, rpId, credId: "c1", publicKeySpki: spkiB64u, clientDataJSON: regCd({ type: "webauthn.create", challenge, origin: "https://evilpocket.example.com" }) }), null);
    assert.equal(verifyPasskeyRegistration({ challenge, rpId, credId: "c1", publicKeySpki: spkiB64u, clientDataJSON: regCd({ type: "webauthn.get", challenge, origin: "https://pocket.example.com" }) }), null);
    assert.equal(verifyPasskeyRegistration({ challenge, rpId, credId: "", publicKeySpki: spkiB64u, clientDataJSON: regCd({ type: "webauthn.create", challenge, origin: "https://pocket.example.com" }) }), null);

    const makeAssertion = (opts: { origin?: string; flags?: number; signCount?: number; rpForHash?: string; type?: string; ch?: string }) => {
      const authData = Buffer.alloc(37);
      createHash("sha256").update(opts.rpForHash ?? rpId, "utf8").digest().copy(authData, 0);
      authData[32] = opts.flags ?? 0x05; // UP | UV
      authData.writeUInt32BE(opts.signCount ?? 1, 33);
      const cdBuf = Buffer.from(JSON.stringify({ type: opts.type ?? "webauthn.get", challenge: opts.ch ?? challenge, origin: opts.origin ?? "https://pocket.example.com" }));
      const clientHash = createHash("sha256").update(cdBuf).digest();
      const sig = sign("sha256", Buffer.concat([authData, clientHash]), privateKey);
      return {
        id: "c1",
        rawId: Buffer.from("c1").toString("base64url"),
        authenticatorData: authData.toString("base64url"),
        clientDataJSON: cdBuf.toString("base64url"),
        signature: sig.toString("base64url"),
      };
    };

    // Valid assertion increments signCount.
    assert.deepEqual(verifyPasskeyAssertion({ challenge, rpId, publicKeySpki: spkiB64u, prevSignCount: 5, assertion: makeAssertion({ signCount: 6 }) }), { ok: true, nextSignCount: 6 });
    // Replayed or lower non-zero signCount rejected.
    assert.deepEqual(verifyPasskeyAssertion({ challenge, rpId, publicKeySpki: spkiB64u, prevSignCount: 5, assertion: makeAssertion({ signCount: 5 }) }), { ok: false });
    assert.deepEqual(verifyPasskeyAssertion({ challenge, rpId, publicKeySpki: spkiB64u, prevSignCount: 5, assertion: makeAssertion({ signCount: 4 }) }), { ok: false });
    // Missing UP bit (0x00) rejected.
    assert.deepEqual(verifyPasskeyAssertion({ challenge, rpId, publicKeySpki: spkiB64u, prevSignCount: 0, assertion: makeAssertion({ flags: 0x00 }) }), { ok: false });
    // Wrong rpIdHash rejected.
    assert.deepEqual(verifyPasskeyAssertion({ challenge, rpId, publicKeySpki: spkiB64u, prevSignCount: 0, assertion: makeAssertion({ rpForHash: "evil.example.com" }) }), { ok: false });
    // Lookalike origin rejected.
    assert.deepEqual(verifyPasskeyAssertion({ challenge, rpId, publicKeySpki: spkiB64u, prevSignCount: 0, assertion: makeAssertion({ origin: "https://notpocket.example.com" }) }), { ok: false });
    // Truncated authData (<37 bytes) rejected.
    const shortA = makeAssertion({ signCount: 1 });
    shortA.authenticatorData = Buffer.alloc(36).toString("base64url");
    assert.deepEqual(verifyPasskeyAssertion({ challenge, rpId, publicKeySpki: spkiB64u, prevSignCount: 0, assertion: shortA }), { ok: false });
  });
});

describe("Sealer, ConfigStore security invariants, and loadModelSetup", () => {
  test("Sealer AES-256-GCM roundtrips, uses unique IVs, rejects tampering/wrong key, and sets 0600 file mode", () => {
    const dir = makeTempDir("pocket-sealer-");
    const keyPath = join(dir, "relay.db.key");
    const s1 = new Sealer(keyPath);
    const s2 = new Sealer(keyPath); // reopens same key file
    const sWrong = new Sealer(null); // distinct random key

    if (process.platform !== "win32") {
      assert.equal(statSync(keyPath).mode & 0o777, 0o600);
    }

    const rng = createRng(0x51a70004);
    const chars = "abcXYZ0123!@#\n\t\u200b你好🚀";
    for (let i = 0; i < 60; i++) {
      const plain = i === 0 ? "" : randString(rng, chars, 1 + (i * 13) % 200);
      const a = s1.seal(plain);
      const b = s1.seal(plain);
      assert.notEqual(a.iv, b.iv, "distinct random IVs required per seal");
      assert.equal(s2.open(a), plain);
      assert.equal(sWrong.open(a), undefined);

      // Tampering auth tag or ciphertext fails closed to undefined.
      const tagBuf = Buffer.from(a.tag, "base64");
      tagBuf[0]! ^= 0xff;
      assert.equal(s2.open({ ...a, tag: tagBuf.toString("base64") }), undefined);
      if (plain.length > 0) {
        const dataBuf = Buffer.from(a.data, "base64");
        dataBuf[0]! ^= 0x01;
        assert.equal(s2.open({ ...a, data: dataBuf.toString("base64") }), undefined);
      }
    }

    // Corrupt key file throws explicitly on construction.
    const badKeyPath = join(dir, "bad.key");
    writeFileSync(badKeyPath, "too-short\n");
    chmodSync(badKeyPath, 0o600);
    assert.throws(() => new Sealer(badKeyPath), /32-byte key/);
  });

  test("ConfigStore enforces rev CAS, origin-bound key isolation, masked key views, and prompt limits", () => {
    const store = new Store(":memory:");
    const sealer = new Sealer(null);
    const cfg = new ConfigStore(store, sealer, {
      targets: [
        {
          provider: "acme",
          protocol: "openai",
          baseUrl: "https://api.example.com/v1",
          apiKey: "sk-server-secret-9999",
          model: "acme-1",
        },
      ],
      name: "Helper",
    });
    try {
      const eff0 = cfg.effective();
      assert.equal(eff0.view.rev, 0);
      assert.equal(eff0.view.providers[0]!.key.set, true);
      assert.equal(eff0.view.providers[0]!.key.hint, "9999");
      assert.equal(eff0.view.providers[0]!.key.from, "server");
      assert.equal(JSON.stringify(eff0.view).includes("sk-server-secret"), false, "raw server key never in view");

      // Stale rev throws 409 conflict.
      assert.throws(() => cfg.apply({ rev: 99, name: "New" }, "phone"), (e: unknown) => e instanceof ConfigError && e.status === 409);

      // Changing provider baseUrl origin MUST drop the server key so it never leaks to the new host.
      cfg.apply(
        {
          rev: 0,
          providers: [{ id: "acme", baseUrl: "https://other.example.net/v1" }],
        },
        "phone",
      );
      const eff1 = cfg.effective();
      assert.equal(eff1.targets.length, 0, "target disabled after origin move without new key");
      assert.equal(eff1.view.providers[0]!.key.set, false, "server key must NOT be bound to moved origin");

      // Setting a phone key binds it strictly to the new origin; moving origin again drops the phone key too.
      cfg.apply(
        {
          rev: 1,
          providers: [{ id: "acme", apiKey: "sk-phone-secret-4321" }],
        },
        "phone",
      );
      const eff2 = cfg.effective();
      assert.equal(eff2.targets.length, 1);
      assert.equal(eff2.targets[0]!.apiKey, "sk-phone-secret-4321");
      assert.equal(eff2.view.providers[0]!.key.hint, "4321");
      assert.equal(JSON.stringify(eff2.view).includes("sk-phone-secret"), false);

      cfg.apply(
        {
          rev: 2,
          providers: [{ id: "acme", baseUrl: "https://third.example.org/v1" }],
        },
        "phone",
      );
      const eff3 = cfg.effective();
      assert.equal(eff3.targets.length, 0, "phone key must be dropped when moving to third origin");

      // Short key (<= 8 chars) hides hint as null.
      cfg.apply({ rev: 3, providers: [{ id: "acme", apiKey: "12345678" }] }, "phone");
      assert.equal(cfg.effective().view.providers[0]!.key.hint, null);

      // Reserved provider IDs & bad schemes rejected.
      for (const badId of [...RESERVED, "BadUpper", "1digit", "../x", "__proto__"]) {
        assert.throws(
          () => cfg.apply({ rev: cfg.rev(), providers: [{ id: badId, protocol: "openai", baseUrl: "https://a.example.com" }] }, "phone"),
          (e: unknown) => e instanceof ConfigError && e.status === 400,
        );
      }

      // Prompt length off-by-one boundary (20_000 ok, 20_001 rejected, whitespace-only rejected).
      cfg.setPrompt("base", "a".repeat(20_000), "phone");
      assert.equal(cfg.promptEdits().base?.text.length, 20_000);
      assert.throws(() => cfg.setPrompt("base", "a".repeat(20_001), "phone"), (e: unknown) => e instanceof ConfigError && e.status === 400);
      assert.throws(() => cfg.setPrompt("base", "   \n\t  ", "phone"), (e: unknown) => e instanceof ConfigError && e.status === 400);
      cfg.setPrompt("base", null, "phone");
      assert.equal(cfg.promptEdits().base, undefined);
    } finally {
      store.close();
    }
  });

  test("loadModelSetup and urlOk enforce scheme allowlist, config error isolation, and env precedence", () => {
    assert.equal(urlOk("https://api.example.com/v1", ["http:", "https:"]), true);
    assert.equal(urlOk("javascript:alert(1)", ["http:", "https:"]), false);
    assert.equal(urlOk("file:///etc/passwd", ["http:", "https:"]), false);
    assert.equal(urlOk("wss://voice.example.com/live", ["ws:", "wss:"]), true);
    assert.equal(urlOk("https://voice.example.com/live", ["ws:", "wss:"]), false);

    // Malformed / non-object POCKET_CONFIG produces fatal errors without throwing.
    const badJson = loadModelSetup({ POCKET_CONFIG: "/fake/bad.json" }, () => "{not-json");
    assert.equal(badJson.errors.length, 1);
    const arrJson = loadModelSetup({ POCKET_CONFIG: "/fake/arr.json" }, () => "[]");
    assert.equal(arrJson.errors.length, 1);

    // Env overrides file, invalid timezone warns and falls back to Asia/Shanghai.
    const ok = loadModelSetup(
      {
        POCKET_CONFIG: "/fake/ok.json",
        POCKET_TIMEZONE: "Mars/Olympus",
        POCKET_DEEPSEEK_API_KEY: "sk-test-env-wins-123456",
        POCKET_ASSISTANT_MODELS: "deepseek:deepseek-chat",
      },
      () =>
        JSON.stringify({
          timeZone: "UTC",
          assistant: { providers: { deepseek: { apiKey: "sk-test-file-loses" } } },
        }),
    );
    assert.equal(ok.errors.length, 0);
    assert.equal(ok.timeZone, "Asia/Shanghai");
    assert.ok(ok.warnings.some((w) => w.includes("Mars/Olympus")));
    assert.equal(ok.assistant?.targets[0]?.apiKey, "sk-test-env-wins-123456");
  });
});
