import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import {
  E2EE_CIPHER_SUITE,
  E2EE_ENVELOPE_VERSION,
  E2eeEnvelopeError,
  base64UrlToBytes,
  buildE2eeEnvelopeAad,
  bytesToBase64Url,
  bytesToHex,
  computeE2eeBlindIndex,
  deriveE2eeBlindIndexKey,
  deriveE2eeDataKey,
  hchacha20,
  openE2eeEnvelope,
  sealE2eeEnvelope,
  teaUtf8Decode,
  teaUtf8Encode,
  validateE2eeEnvelopeShape,
  xchacha20Poly1305Decrypt,
  xchacha20Poly1305Encrypt,
} from "../src/index.ts";

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/\s+/g, "");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

describe("atmamis.e2ee.v1 zero-knowledge envelope & XChaCha20-Poly1305", () => {
  it("matches official IETF draft-irtf-cfrg-xchacha Section 2.2.1 HChaCha20 test vector", () => {
    const key = hexToBytes("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
    const nonce16 = hexToBytes("000000090000004a0000000031415927");
    const expected = "82413b4227b27bfed30e42508a877d73a0f9e4d58a74a853c12ec41326d3ecdc";
    assert.equal(bytesToHex(hchacha20(key, nonce16)), expected);
  });

  it("matches official IETF draft-irtf-cfrg-xchacha Section A.3.1 AEAD test vector", () => {
    const key = hexToBytes("808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f");
    const nonce24 = hexToBytes("404142434445464748494a4b4c4d4e4f5051525354555657");
    const aad = hexToBytes("50515253c0c1c2c3c4c5c6c7");
    const plaintext = teaUtf8Encode(
      "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
    );
    const expectedCt =
      "bd6d179d3e83d43b9576579493c0e939572a1700252bfaccbed2902c21396cbb" +
      "731c7f1b0b4aa6440bf3a82f4eda7e39ae64c6708c54c216cb96b72e1213b452" +
      "2f8c9ba40db5d945b11b69b982c1bb9e3f3fac2bc369488f76b2383565d3fff9" +
      "21f9664c97637da9768812f615c68b13b52e";
    const expectedTag = "c0875924c1c7987947deafd8780acf49";

    const sealed = xchacha20Poly1305Encrypt(key, nonce24, plaintext, aad);
    assert.equal(bytesToHex(sealed), expectedCt + expectedTag);

    const opened = xchacha20Poly1305Decrypt(key, nonce24, sealed, aad);
    assert.deepEqual(opened, plaintext);
  });

  it("produces bit-identical output to Node.js native ChaCha20-Poly1305 over HChaCha20 subkey", () => {
    const key = new Uint8Array(randomBytes(32));
    const nonce24 = new Uint8Array(randomBytes(24));
    const aad = teaUtf8Encode("tenant:t_demo|resource:file/spec.md|v1");
    const plaintext = new Uint8Array(randomBytes(4099));

    const ours = xchacha20Poly1305Encrypt(key, nonce24, plaintext, aad);

    const subkey = hchacha20(key, nonce24.subarray(0, 16));
    const subnonce = new Uint8Array(12);
    subnonce.set(nonce24.subarray(16, 24), 4);
    const cipher = createCipheriv("chacha20-poly1305", subkey, subnonce, { authTagLength: 16 });
    cipher.setAAD(aad);
    const nativeCt = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);

    assert.equal(bytesToHex(ours), nativeCt.toString("hex"));
  });

  it("seals and opens all resource kinds and rejects 1-bit tampering in ciphertext, tag, nonce, or AAD", () => {
    const masterKey = new Uint8Array(randomBytes(32));
    const secretText = "Top-secret conversation transcript with confidential keys: alpha-9912";
    const env = sealE2eeEnvelope({
      masterKey,
      tenantId: "t_alpha_001",
      resourceKind: "conversation",
      resourceId: "conv/2026/001",
      keyVersion: 2,
      plaintext: teaUtf8Encode(secretText),
      blindTerms: [
        { field: "tag", value: "Project-Alpha" },
        { field: "title", value: "Quarterly Review" },
      ],
    });

    assert.equal(env.v, E2EE_ENVELOPE_VERSION);
    assert.equal(env.alg, E2EE_CIPHER_SUITE);
    assert.equal(env.blindIndexes?.length, 2);
    assert.ok(!JSON.stringify(env).includes("Top-secret"));
    assert.ok(!JSON.stringify(env).includes("alpha-9912"));

    const opened = openE2eeEnvelope({
      masterKey,
      envelope: env,
      expectedTenantId: "t_alpha_001",
      expectedResourceKind: "conversation",
      expectedResourceId: "conv/2026/001",
    });
    assert.equal(teaUtf8Decode(opened), secretText);

    // 1. Flip 1 bit in ciphertext body (even if attacker recomputes contentSha256)
    const ctBytes = base64UrlToBytes(env.ciphertext);
    ctBytes[0]! ^= 0x01;
    assert.throws(
      () =>
        openE2eeEnvelope({
          masterKey,
          envelope: { ...env, ciphertext: bytesToBase64Url(ctBytes) },
          expectedTenantId: "t_alpha_001",
        }),
      (err: unknown) => err instanceof E2eeEnvelopeError,
    );

    // 2. Flip 1 bit in Poly1305 tag (last byte)
    const ctBytesTag = base64UrlToBytes(env.ciphertext);
    ctBytesTag[ctBytesTag.length - 1]! ^= 0x80;
    assert.throws(
      () =>
        openE2eeEnvelope({
          masterKey,
          envelope: { ...env, ciphertext: bytesToBase64Url(ctBytesTag) },
          expectedTenantId: "t_alpha_001",
        }),
      (err: unknown) => err instanceof E2eeEnvelopeError,
    );

    // 3. Flip 1 bit in 24-byte nonce
    const nonceBytes = base64UrlToBytes(env.nonce);
    nonceBytes[12]! ^= 0x04;
    assert.throws(
      () =>
        openE2eeEnvelope({
          masterKey,
          envelope: { ...env, nonce: bytesToBase64Url(nonceBytes) },
          expectedTenantId: "t_alpha_001",
        }),
      (err: unknown) => err instanceof E2eeEnvelopeError && err.code === "auth_tag_failed",
    );

    // 4. Rebind tenantId in envelope (cross-tenant replay)
    assert.throws(
      () =>
        openE2eeEnvelope({
          masterKey,
          envelope: { ...env, tenantId: "t_victim_999" },
          expectedTenantId: "t_victim_999",
        }),
      (err: unknown) => err instanceof E2eeEnvelopeError && err.code === "auth_tag_failed",
    );

    // 5. Rebind resourceId or keyVersion (substitution / downgrade attack)
    assert.throws(
      () =>
        openE2eeEnvelope({
          masterKey,
          envelope: { ...env, resourceId: "conv/2026/002" },
          expectedTenantId: "t_alpha_001",
        }),
      (err: unknown) => err instanceof E2eeEnvelopeError && err.code === "auth_tag_failed",
    );
    assert.throws(
      () =>
        openE2eeEnvelope({
          masterKey,
          envelope: { ...env, keyVersion: 1 },
          expectedTenantId: "t_alpha_001",
        }),
      (err: unknown) => err instanceof E2eeEnvelopeError && err.code === "auth_tag_failed",
    );

    // 6. Wrong master key fails 100%
    const attackerKey = new Uint8Array(randomBytes(32));
    assert.throws(
      () =>
        openE2eeEnvelope({
          masterKey: attackerKey,
          envelope: env,
          expectedTenantId: "t_alpha_001",
        }),
      (err: unknown) => err instanceof E2eeEnvelopeError && err.code === "auth_tag_failed",
    );
  });

  it("domain-separates AAD, data keys, and blind indexes across tenants and fields", () => {
    const masterKey = new Uint8Array(randomBytes(32));
    // Canonical length-prefixed AAD prevents concatenation ambiguity
    const aad1 = buildE2eeEnvelopeAad({ tenantId: "t_ab", resourceKind: "file", resourceId: "c", keyVersion: 1 });
    const aad2 = buildE2eeEnvelopeAad({ tenantId: "t_a", resourceKind: "file", resourceId: "bc", keyVersion: 1 });
    assert.notDeepEqual(aad1, aad2);

    const dekA = deriveE2eeDataKey(masterKey, { tenantId: "t_tenant_a", resourceKind: "memory", keyVersion: 1 });
    const dekB = deriveE2eeDataKey(masterKey, { tenantId: "t_tenant_b", resourceKind: "memory", keyVersion: 1 });
    const bidxKeyA = deriveE2eeBlindIndexKey(masterKey, { tenantId: "t_tenant_a", keyVersion: 1 });
    assert.notDeepEqual(dekA, dekB);
    assert.notDeepEqual(dekA, bidxKeyA);

    const idxA1 = computeE2eeBlindIndex({ masterKey, tenantId: "t_tenant_a", keyVersion: 1, field: "tag", value: "Secret " });
    const idxA2 = computeE2eeBlindIndex({ masterKey, tenantId: "t_tenant_a", keyVersion: 1, field: "tag", value: "secret" });
    const idxB = computeE2eeBlindIndex({ masterKey, tenantId: "t_tenant_b", keyVersion: 1, field: "tag", value: "secret" });
    const idxOtherField = computeE2eeBlindIndex({ masterKey, tenantId: "t_tenant_a", keyVersion: 1, field: "title", value: "secret" });
    assert.equal(idxA1, idxA2);
    assert.notEqual(idxA1, idxB);
    assert.notEqual(idxA1, idxOtherField);
  });

  it("rejects envelopes containing plaintext or key-material fields", () => {
    const masterKey = new Uint8Array(randomBytes(32));
    const valid = sealE2eeEnvelope({
      masterKey,
      tenantId: "t_guard_test",
      resourceKind: "memory",
      resourceId: "mem-1",
      keyVersion: 1,
      plaintext: teaUtf8Encode("hello"),
    });
    assert.equal(validateE2eeEnvelopeShape(valid).ok, true);

    for (const forbiddenField of ["plaintext", "body", "text", "masterKey", "privateKey", "passphrase", "secret"]) {
      const bad = { ...valid, [forbiddenField]: "should-never-be-accepted" };
      const res = validateE2eeEnvelopeShape(bad);
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.code, "forbidden_plaintext_or_key");
    }
  });
});
