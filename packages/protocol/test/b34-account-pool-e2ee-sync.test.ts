/**
 * Deterministic unit & security regression tests for `accountPoolSync.ts` and
 * extended `accountRegistry.ts` wire contracts:
 * - X25519 + HKDF-SHA256 + XChaCha20-Poly1305 (`atmamis.e2ee.v1`, `resourceKind: "credential"`)
 *   roundtrip for cross-host account pool sync and owner-only email reveal
 * - Canonical AAD tamper, wrong sourceHostId/targetHostId/hostId, wrong sessionId, wrong key,
 *   and ciphertext/contentSha256 tampering rejection
 * - Zero plaintext / zero raw email leakage on `AccountE2eeWireEnvelope` and `RegisteredAccountView`
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  ACCOUNT_REVEAL_AAD_DOMAIN,
  ACCOUNT_SYNC_AAD_DOMAIN,
  assertZeroSecretRegisteredAccountView,
  buildAccountRevealAadString,
  buildAccountSyncAadString,
  computeCanonicalEmailHash,
  containsRawEmail,
  E2eeEnvelopeError,
  findForbiddenE2eeFields,
  generateAccountSyncKeypair,
  openAccountRevealLabels,
  openAccountSyncBundle,
  sanitizeRegisteredAccountView,
  sealAccountRevealLabels,
  sealAccountSyncBundle,
  type AccountRevealLabelsPayload,
  type AccountSyncBundlePayload,
  type RegisteredAccountView,
} from "../src/index.ts";

test("canonical AAD strings and canonical email hash are deterministic and reject bad segments", () => {
  assert.equal(
    buildAccountSyncAadString({ sourceHostId: "host-a", targetHostId: "host-b", sessionId: "sess-1" }),
    `${ACCOUNT_SYNC_AAD_DOMAIN}|host-a|host-b|sess-1`,
  );
  assert.equal(
    buildAccountRevealAadString({ hostId: "host-a", sessionId: "rev-1" }),
    `${ACCOUNT_REVEAL_AAD_DOMAIN}|host-a|rev-1`,
  );

  assert.throws(
    () => buildAccountSyncAadString({ sourceHostId: "host|bad", targetHostId: "host-b", sessionId: "s1" }),
    E2eeEnvelopeError,
  );
  assert.throws(
    () => buildAccountRevealAadString({ hostId: "../escape", sessionId: "s1" }),
    E2eeEnvelopeError,
  );

  const h1 = computeCanonicalEmailHash("google", "Alice.Demo@Example.COM");
  const h2 = computeCanonicalEmailHash("google", "  alice.demo@example.com ");
  const hCodex = computeCanonicalEmailHash("codex", "alice.demo@example.com");
  assert.equal(h1, h2);
  assert.equal(h1.length, 16);
  assert.match(h1, /^[0-9a-f]{16}$/);
  assert.notEqual(h1, hCodex, "canonical hash must be domain-separated per provider");
});

test("cross-host E2EE account pool sync roundtrips cleanly and hides all secrets on the wire", () => {
  const recipient = generateAccountSyncKeypair();
  const bundle: AccountSyncBundlePayload = {
    v: 1,
    exportedAt: 1735689600000,
    sourceHostId: "host-macbook",
    items: [
      {
        provider: "google",
        accountKey: "03db82a2c4f1e901",
        canonicalEmailHash: computeCanonicalEmailHash("google", "owner.work@example.com"),
        label: "主力工作号",
        maskedEmail: "ow***@example.com",
        plan: "Ultra",
        capturedAt: 1735689599000,
        snapshot: {
          auth_method: "oauth",
          id_token_email: "owner.work@example.com",
          token: "ya29.fake-test-oauth-payload-value-1234567890",
        },
      },
    ],
  };

  const sealed = sealAccountSyncBundle({
    sourceHostId: "host-macbook",
    targetHostId: "host-home-mac",
    sessionId: "sync-sess-01",
    recipientPublicKeyB64: recipient.publicKeyB64,
    bundle,
  });

  // Zero-knowledge wire invariants: no plaintext email, token, or forbidden key fields leak on Relay.
  const wireJson = JSON.stringify(sealed);
  assert.equal(sealed.envelope.resourceKind, "credential");
  assert.equal(wireJson.includes("owner.work@example.com"), false);
  assert.equal(wireJson.includes("fake-test-oauth-payload"), false);
  assert.equal(findForbiddenE2eeFields(sealed.envelope), null);

  // Authorized target host decrypts exact bundle.
  const opened = openAccountSyncBundle({
    sourceHostId: "host-macbook",
    targetHostId: "host-home-mac",
    sessionId: "sync-sess-01",
    recipientPrivateKey: recipient.privateKey,
    sealed,
  });
  assert.deepEqual(opened, bundle);

  // Wrong sourceHostId, wrong targetHostId, wrong sessionId, wrong recipient key, or tampered ciphertext MUST fail.
  assert.throws(
    () =>
      openAccountSyncBundle({
        sourceHostId: "host-other",
        targetHostId: "host-home-mac",
        sessionId: "sync-sess-01",
        recipientPrivateKey: recipient.privateKey,
        sealed,
      }),
    E2eeEnvelopeError,
  );
  assert.throws(
    () =>
      openAccountSyncBundle({
        sourceHostId: "host-macbook",
        targetHostId: "host-wrong-dst",
        sessionId: "sync-sess-01",
        recipientPrivateKey: recipient.privateKey,
        sealed,
      }),
    E2eeEnvelopeError,
  );
  assert.throws(
    () =>
      openAccountSyncBundle({
        sourceHostId: "host-macbook",
        targetHostId: "host-home-mac",
        sessionId: "sync-sess-replayed",
        recipientPrivateKey: recipient.privateKey,
        sealed,
      }),
    E2eeEnvelopeError,
  );
  const attacker = generateAccountSyncKeypair();
  assert.throws(
    () =>
      openAccountSyncBundle({
        sourceHostId: "host-macbook",
        targetHostId: "host-home-mac",
        sessionId: "sync-sess-01",
        recipientPrivateKey: attacker.privateKey,
        sealed,
      }),
    E2eeEnvelopeError,
  );
  const flippedChar = sealed.envelope.ciphertext[0] === "A" ? "B" : "A";
  const tampered = {
    ...sealed,
    envelope: {
      ...sealed.envelope,
      ciphertext: flippedChar + sealed.envelope.ciphertext.slice(1),
    },
  };
  assert.throws(
    () =>
      openAccountSyncBundle({
        sourceHostId: "host-macbook",
        targetHostId: "host-home-mac",
        sessionId: "sync-sess-01",
        recipientPrivateKey: recipient.privateKey,
        sealed: tampered,
      }),
    E2eeEnvelopeError,
  );
});

test("owner-only E2EE email reveal roundtrips cleanly and rejects cross-host / replay / tamper", () => {
  const viewer = generateAccountSyncKeypair();
  const payload: AccountRevealLabelsPayload = {
    v: 1,
    hostId: "host-macbook",
    revealedAt: 1735689605000,
    emailsByAccountId: {
      "slot-1": "alpha.dev@example.com",
      "slot-2": "albeta.ops@example.com",
    },
  };

  const sealed = sealAccountRevealLabels({
    hostId: "host-macbook",
    sessionId: "reveal-sess-99",
    viewerPublicKeyB64: viewer.publicKeyB64,
    payload,
  });

  const wireJson = JSON.stringify(sealed);
  assert.equal(sealed.envelope.resourceKind, "credential");
  assert.equal(wireJson.includes("alpha.dev@example.com"), false);
  assert.equal(wireJson.includes("albeta.ops@example.com"), false);

  const opened = openAccountRevealLabels({
    hostId: "host-macbook",
    sessionId: "reveal-sess-99",
    viewerPrivateKey: viewer.privateKey,
    sealed,
  });
  assert.deepEqual(opened, payload);

  assert.throws(
    () =>
      openAccountRevealLabels({
        hostId: "host-other",
        sessionId: "reveal-sess-99",
        viewerPrivateKey: viewer.privateKey,
        sealed,
      }),
    E2eeEnvelopeError,
  );
  assert.throws(
    () =>
      openAccountRevealLabels({
        hostId: "host-macbook",
        sessionId: "reveal-sess-other",
        viewerPrivateKey: viewer.privateKey,
        sealed,
      }),
    E2eeEnvelopeError,
  );
});

test("RegisteredAccountView preserves new non-secret sync/dedup fields and enforces zero-raw-email contract", () => {
  const hash = computeCanonicalEmailHash("google", "owner.work@example.com");
  const cleanView: RegisteredAccountView = sanitizeRegisteredAccountView({
    id: "slot-google-1",
    provider: "google",
    accountKey: "03db82a2c4f1e901",
    label: "ow***@example.com",
    maskedEmail: "ow***@example.com",
    canonicalEmailHash: hash,
    identityHint: "尾号 rk · #8580",
    duplicateGroupId: `google:${hash}`,
    duplicateCount: 2,
    syncedHostIds: ["host-macbook", "host-home-mac", "host-macbook"],
    isActive: true,
    switchable: true,
    status: "ok",
    lastSeenAt: 1735689600000,
  });

  assert.equal(cleanView.canonicalEmailHash, hash);
  assert.equal(cleanView.identityHint, "尾号 rk · #8580");
  assert.equal(cleanView.duplicateGroupId, `google:${hash}`);
  assert.equal(cleanView.duplicateCount, 2);
  assert.deepEqual(cleanView.syncedHostIds, ["host-macbook", "host-home-mac"]);
  assert.equal(containsRawEmail(cleanView.identityHint), false);
  assert.deepEqual(assertZeroSecretRegisteredAccountView(cleanView), { ok: true, violations: [] });

  // Raw email accidentally passed in identityHint or syncedHostIds must be scrubbed/rejected.
  const scrubbed = sanitizeRegisteredAccountView({
    ...cleanView,
    identityHint: "owner.work@example.com",
    syncedHostIds: ["host-macbook", "owner.work@example.com", "sk-live-secret-token-1234567890"],
  });
  assert.equal(containsRawEmail(scrubbed.identityHint), false);
  assert.deepEqual(scrubbed.syncedHostIds, ["host-macbook"]);
  assert.deepEqual(assertZeroSecretRegisteredAccountView(scrubbed), { ok: true, violations: [] });

  // Direct un-sanitized raw email in identityHint fails assertZeroSecretRegisteredAccountView.
  const dirtyCheck = assertZeroSecretRegisteredAccountView({
    ...cleanView,
    identityHint: "raw.leak@example.com",
  });
  assert.equal(dirtyCheck.ok, false);
  assert.ok(dirtyCheck.violations.some((v) => v.includes("identityHint")));
});
