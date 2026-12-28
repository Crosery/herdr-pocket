/**
 * Zero-Knowledge End-to-End Encrypted Envelope Protocol (`atmamis.e2ee.v1`).
 *
 * Pure zero-dependency TypeScript cryptography (AGPL-3.0 compatible, runs identically on
 * Node 22+, Desktop WebView/Browser, HarmonyOS WebView, and Mobile Hermes):
 * - HChaCha20 + XChaCha20-Poly1305 AEAD (draft-irtf-cfrg-xchacha + RFC 8439)
 * - HKDF-SHA256 tenant/resource/version-scoped data-encryption & blind-index subkey derivation
 * - Canonical length-prefixed AAD binding `(version, tenantId, resourceKind, resourceId, keyVersion)`
 *   to block ciphertext substitution, cross-tenant replay, and key-version downgrade
 * - HMAC-SHA256 tenant-scoped Blind Index tokens for encrypted search without exposing plaintext
 * - Strict zero-knowledge shape guard rejecting plaintext or key-material fields
 */
import {
  base64UrlToBytes,
  bytesToBase64Url,
  bytesToHex,
  concatBytes,
  constantTimeEqual,
  hkdfSha256,
  hmacSha256,
  sha256,
  teaRandomBytes,
  teaUtf8Encode,
} from "./teaCrypto.ts";

export const E2EE_ENVELOPE_VERSION = "atmamis.e2ee.v1" as const;
export const E2EE_CIPHER_SUITE = "xchacha20-poly1305" as const;
export const E2EE_KEY_BYTES = 32;
export const E2EE_NONCE_BYTES = 24;
export const E2EE_TAG_BYTES = 16;
export const E2EE_MAX_BLIND_INDEXES = 64;

export const E2EE_RESOURCE_KINDS = [
  "conversation",
  "file",
  "memory",
  "credential",
  "attachment",
  "media",
] as const;

export type E2eeResourceKind = (typeof E2EE_RESOURCE_KINDS)[number];

/** Field names that MUST NEVER appear anywhere in an E2EE envelope submitted to Relay. */
export const E2EE_FORBIDDEN_PLAINTEXT_OR_KEY_FIELDS = new Set<string>([
  "plaintext",
  "plain",
  "text",
  "body",
  "content",
  "message",
  "decrypted",
  "raw",
  "masterkey",
  "master_key",
  "privatekey",
  "private_key",
  "secretkey",
  "secret_key",
  "decryptionkey",
  "decryption_key",
  "datakey",
  "data_key",
  "rawkey",
  "raw_key",
  "keymaterial",
  "key_material",
  "passphrase",
  "recoveryphrase",
  "recovery_phrase",
  "mnemonic",
  "secret",
]);

export type E2eeEnvelopeErrorCode =
  | "invalid_key"
  | "invalid_nonce"
  | "invalid_envelope"
  | "forbidden_plaintext_or_key"
  | "tenant_mismatch"
  | "resource_mismatch"
  | "auth_tag_failed";

export class E2eeEnvelopeError extends Error {
  readonly code: E2eeEnvelopeErrorCode;
  constructor(code: E2eeEnvelopeErrorCode, message: string) {
    super(message);
    this.name = "E2eeEnvelopeError";
    this.code = code;
  }
}

export interface E2eeEnvelopeAadParams {
  readonly version?: typeof E2EE_ENVELOPE_VERSION;
  readonly tenantId: string;
  readonly resourceKind: E2eeResourceKind;
  readonly resourceId: string;
  readonly keyVersion: number;
}

export interface E2eeCipherEnvelopeV1 {
  readonly v: typeof E2EE_ENVELOPE_VERSION;
  readonly alg: typeof E2EE_CIPHER_SUITE;
  readonly tenantId: string;
  readonly resourceKind: E2eeResourceKind;
  readonly resourceId: string;
  readonly keyVersion: number;
  /** 24-byte XChaCha20 nonce encoded as base64url (no padding). */
  readonly nonce: string;
  /** XChaCha20 ciphertext concatenated with 16-byte Poly1305 tag, encoded as base64url. */
  readonly ciphertext: string;
  /** SHA-256 hex digest of the raw `ciphertext || tag` bytes (never plaintext), for OSS/CDN integrity. */
  readonly contentSha256: string;
  /** Optional tenant-scoped HMAC-SHA256 blind index tokens for zero-knowledge lookup. */
  readonly blindIndexes?: readonly string[];
}

export interface SealE2eeEnvelopeParams {
  readonly masterKey: Uint8Array;
  readonly tenantId: string;
  readonly resourceKind: E2eeResourceKind;
  readonly resourceId: string;
  readonly keyVersion: number;
  readonly plaintext: Uint8Array;
  readonly blindTerms?: readonly { readonly field: string; readonly value: string }[];
  /** Optional 24-byte nonce override for deterministic RFC/unit tests; random by default. */
  readonly nonce?: Uint8Array;
}

export interface OpenE2eeEnvelopeParams {
  readonly masterKey: Uint8Array;
  readonly envelope: E2eeCipherEnvelopeV1;
  readonly expectedTenantId: string;
  readonly expectedResourceKind?: E2eeResourceKind;
  readonly expectedResourceId?: string;
}

const TENANT_ID_RE = /^[a-z0-9][a-z0-9_.:-]{2,63}$/i;
const RESOURCE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const BLIND_TOKEN_RE = /^[A-Za-z0-9_-]{32,64}$/;
const RESOURCE_KIND_SET = new Set<string>(E2EE_RESOURCE_KINDS);

// ---------------------------------------------------------------------------
// ChaCha20 / HChaCha20 / Poly1305 / XChaCha20-Poly1305 (RFC 8439 + draft-irtf-cfrg-xchacha)
// ---------------------------------------------------------------------------

const CHACHA_C0 = 0x61707865;
const CHACHA_C1 = 0x3320646e;
const CHACHA_C2 = 0x79622d32;
const CHACHA_C3 = 0x6b206574;
const POLY1305_P = (1n << 130n) - 5n;
const MASK_128 = (1n << 128n) - 1n;

function readU32le(b: Uint8Array, o: number): number {
  return (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;
}

function writeU32le(b: Uint8Array, o: number, v: number): void {
  b[o] = v & 0xff;
  b[o + 1] = (v >>> 8) & 0xff;
  b[o + 2] = (v >>> 16) & 0xff;
  b[o + 3] = (v >>> 24) & 0xff;
}

function writeU64le(b: Uint8Array, o: number, v: number): void {
  const lo = v >>> 0;
  const hi = Math.floor(v / 0x100000000) >>> 0;
  writeU32le(b, o, lo);
  writeU32le(b, o + 4, hi);
}

function chacha20Rounds(s: Uint32Array): void {
  let x0 = s[0]!, x1 = s[1]!, x2 = s[2]!, x3 = s[3]!;
  let x4 = s[4]!, x5 = s[5]!, x6 = s[6]!, x7 = s[7]!;
  let x8 = s[8]!, x9 = s[9]!, x10 = s[10]!, x11 = s[11]!;
  let x12 = s[12]!, x13 = s[13]!, x14 = s[14]!, x15 = s[15]!;

  for (let i = 0; i < 10; i += 1) {
    // Column rounds
    x0 = (x0 + x4) | 0; x12 ^= x0; x12 = (x12 << 16) | (x12 >>> 16);
    x8 = (x8 + x12) | 0; x4 ^= x8; x4 = (x4 << 12) | (x4 >>> 20);
    x0 = (x0 + x4) | 0; x12 ^= x0; x12 = (x12 << 8) | (x12 >>> 24);
    x8 = (x8 + x12) | 0; x4 ^= x8; x4 = (x4 << 7) | (x4 >>> 25);

    x1 = (x1 + x5) | 0; x13 ^= x1; x13 = (x13 << 16) | (x13 >>> 16);
    x9 = (x9 + x13) | 0; x5 ^= x9; x5 = (x5 << 12) | (x5 >>> 20);
    x1 = (x1 + x5) | 0; x13 ^= x1; x13 = (x13 << 8) | (x13 >>> 24);
    x9 = (x9 + x13) | 0; x5 ^= x9; x5 = (x5 << 7) | (x5 >>> 25);

    x2 = (x2 + x6) | 0; x14 ^= x2; x14 = (x14 << 16) | (x14 >>> 16);
    x10 = (x10 + x14) | 0; x6 ^= x10; x6 = (x6 << 12) | (x6 >>> 20);
    x2 = (x2 + x6) | 0; x14 ^= x2; x14 = (x14 << 8) | (x14 >>> 24);
    x10 = (x10 + x14) | 0; x6 ^= x10; x6 = (x6 << 7) | (x6 >>> 25);

    x3 = (x3 + x7) | 0; x15 ^= x3; x15 = (x15 << 16) | (x15 >>> 16);
    x11 = (x11 + x15) | 0; x7 ^= x11; x7 = (x7 << 12) | (x7 >>> 20);
    x3 = (x3 + x7) | 0; x15 ^= x3; x15 = (x15 << 8) | (x15 >>> 24);
    x11 = (x11 + x15) | 0; x7 ^= x11; x7 = (x7 << 7) | (x7 >>> 25);

    // Diagonal rounds
    x0 = (x0 + x5) | 0; x15 ^= x0; x15 = (x15 << 16) | (x15 >>> 16);
    x10 = (x10 + x15) | 0; x5 ^= x10; x5 = (x5 << 12) | (x5 >>> 20);
    x0 = (x0 + x5) | 0; x15 ^= x0; x15 = (x15 << 8) | (x15 >>> 24);
    x10 = (x10 + x15) | 0; x5 ^= x10; x5 = (x5 << 7) | (x5 >>> 25);

    x1 = (x1 + x6) | 0; x12 ^= x1; x12 = (x12 << 16) | (x12 >>> 16);
    x11 = (x11 + x12) | 0; x6 ^= x11; x6 = (x6 << 12) | (x6 >>> 20);
    x1 = (x1 + x6) | 0; x12 ^= x1; x12 = (x12 << 8) | (x12 >>> 24);
    x11 = (x11 + x12) | 0; x6 ^= x11; x6 = (x6 << 7) | (x6 >>> 25);

    x2 = (x2 + x7) | 0; x13 ^= x2; x13 = (x13 << 16) | (x13 >>> 16);
    x8 = (x8 + x13) | 0; x7 ^= x8; x7 = (x7 << 12) | (x7 >>> 20);
    x2 = (x2 + x7) | 0; x13 ^= x2; x13 = (x13 << 8) | (x13 >>> 24);
    x8 = (x8 + x13) | 0; x7 ^= x8; x7 = (x7 << 7) | (x7 >>> 25);

    x3 = (x3 + x4) | 0; x14 ^= x3; x14 = (x14 << 16) | (x14 >>> 16);
    x9 = (x9 + x14) | 0; x4 ^= x9; x4 = (x4 << 12) | (x4 >>> 20);
    x3 = (x3 + x4) | 0; x14 ^= x3; x14 = (x14 << 8) | (x14 >>> 24);
    x9 = (x9 + x14) | 0; x4 ^= x9; x4 = (x4 << 7) | (x4 >>> 25);
  }

  s[0] = x0 >>> 0; s[1] = x1 >>> 0; s[2] = x2 >>> 0; s[3] = x3 >>> 0;
  s[4] = x4 >>> 0; s[5] = x5 >>> 0; s[6] = x6 >>> 0; s[7] = x7 >>> 0;
  s[8] = x8 >>> 0; s[9] = x9 >>> 0; s[10] = x10 >>> 0; s[11] = x11 >>> 0;
  s[12] = x12 >>> 0; s[13] = x13 >>> 0; s[14] = x14 >>> 0; s[15] = x15 >>> 0;
}

/** HChaCha20 subkey derivation (draft-irtf-cfrg-xchacha Section 2.2). */
export function hchacha20(key32: Uint8Array, nonce16: Uint8Array): Uint8Array {
  if (key32.length !== 32) throw new E2eeEnvelopeError("invalid_key", "HChaCha20 key must be 32 bytes");
  if (nonce16.length !== 16) throw new E2eeEnvelopeError("invalid_nonce", "HChaCha20 nonce must be 16 bytes");
  const s = new Uint32Array(16);
  s[0] = CHACHA_C0; s[1] = CHACHA_C1; s[2] = CHACHA_C2; s[3] = CHACHA_C3;
  for (let i = 0; i < 8; i += 1) s[4 + i] = readU32le(key32, i * 4);
  for (let i = 0; i < 4; i += 1) s[12 + i] = readU32le(nonce16, i * 4);
  chacha20Rounds(s);
  const out = new Uint8Array(32);
  writeU32le(out, 0, s[0]!);
  writeU32le(out, 4, s[1]!);
  writeU32le(out, 8, s[2]!);
  writeU32le(out, 12, s[3]!);
  writeU32le(out, 16, s[12]!);
  writeU32le(out, 20, s[13]!);
  writeU32le(out, 24, s[14]!);
  writeU32le(out, 28, s[15]!);
  return out;
}

function chacha20Block(key32: Uint8Array, counter: number, nonce12: Uint8Array, out: Uint8Array): void {
  const init = new Uint32Array(16);
  init[0] = CHACHA_C0; init[1] = CHACHA_C1; init[2] = CHACHA_C2; init[3] = CHACHA_C3;
  for (let i = 0; i < 8; i += 1) init[4 + i] = readU32le(key32, i * 4);
  init[12] = counter >>> 0;
  init[13] = readU32le(nonce12, 0);
  init[14] = readU32le(nonce12, 4);
  init[15] = readU32le(nonce12, 8);
  const work = new Uint32Array(init);
  chacha20Rounds(work);
  for (let i = 0; i < 16; i += 1) {
    writeU32le(out, i * 4, (work[i]! + init[i]!) >>> 0);
  }
}

function chacha20Xor(key32: Uint8Array, counterStart: number, nonce12: Uint8Array, input: Uint8Array): Uint8Array {
  const out = new Uint8Array(input.length);
  const block = new Uint8Array(64);
  let counter = counterStart >>> 0;
  for (let offset = 0; offset < input.length; offset += 64) {
    chacha20Block(key32, counter, nonce12, block);
    counter = (counter + 1) >>> 0;
    const take = Math.min(64, input.length - offset);
    for (let i = 0; i < take; i += 1) {
      out[offset + i] = input[offset + i]! ^ block[i]!;
    }
  }
  return out;
}

function leBytesToBigInt(bytes: Uint8Array, offset: number, length: number): bigint {
  let n = 0n;
  for (let i = length - 1; i >= 0; i -= 1) {
    n = (n << 8n) | BigInt(bytes[offset + i]!);
  }
  return n;
}

function poly1305AeadTag(otk32: Uint8Array, aad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
  const rBytes = new Uint8Array(16);
  rBytes.set(otk32.subarray(0, 16));
  rBytes[3]! &= 15;
  rBytes[7]! &= 15;
  rBytes[11]! &= 15;
  rBytes[15]! &= 15;
  rBytes[4]! &= 252;
  rBytes[8]! &= 252;
  rBytes[12]! &= 252;

  const r = leBytesToBigInt(rBytes, 0, 16);
  const s = leBytesToBigInt(otk32, 16, 16);

  const aadPad = (16 - (aad.length % 16)) % 16;
  const ctPad = (16 - (ciphertext.length % 16)) % 16;
  const macData = new Uint8Array(aad.length + aadPad + ciphertext.length + ctPad + 16);
  let pos = 0;
  macData.set(aad, pos);
  pos += aad.length + aadPad;
  macData.set(ciphertext, pos);
  pos += ciphertext.length + ctPad;
  writeU64le(macData, pos, aad.length);
  writeU64le(macData, pos + 8, ciphertext.length);

  let acc = 0n;
  for (let offset = 0; offset < macData.length; offset += 16) {
    const len = Math.min(16, macData.length - offset);
    const blockVal = leBytesToBigInt(macData, offset, len) + (1n << BigInt(len * 8));
    acc = ((acc + blockVal) * r) % POLY1305_P;
  }

  const tagVal = (acc + s) & MASK_128;
  const tag = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    tag[i] = Number((tagVal >> BigInt(i * 8)) & 0xffn);
  }
  return tag;
}

/** RFC 8439 ChaCha20-Poly1305 AEAD encrypt (returns `ciphertext || 16-byte tag`). */
export function chacha20Poly1305Encrypt(
  key32: Uint8Array,
  nonce12: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array = new Uint8Array(0),
): Uint8Array {
  if (key32.length !== E2EE_KEY_BYTES) throw new E2eeEnvelopeError("invalid_key", "key must be 32 bytes");
  if (nonce12.length !== 12) throw new E2eeEnvelopeError("invalid_nonce", "ChaCha20 nonce must be 12 bytes");
  const block0 = new Uint8Array(64);
  chacha20Block(key32, 0, nonce12, block0);
  const otk = block0.subarray(0, 32);
  const ciphertext = chacha20Xor(key32, 1, nonce12, plaintext);
  const tag = poly1305AeadTag(otk, aad, ciphertext);
  return concatBytes(ciphertext, tag);
}

/** RFC 8439 ChaCha20-Poly1305 AEAD decrypt; throws `E2eeEnvelopeError("auth_tag_failed")` on tampering. */
export function chacha20Poly1305Decrypt(
  key32: Uint8Array,
  nonce12: Uint8Array,
  ciphertextWithTag: Uint8Array,
  aad: Uint8Array = new Uint8Array(0),
): Uint8Array {
  if (key32.length !== E2EE_KEY_BYTES) throw new E2eeEnvelopeError("invalid_key", "key must be 32 bytes");
  if (nonce12.length !== 12) throw new E2eeEnvelopeError("invalid_nonce", "ChaCha20 nonce must be 12 bytes");
  if (ciphertextWithTag.length < E2EE_TAG_BYTES) {
    throw new E2eeEnvelopeError("auth_tag_failed", "ciphertext shorter than Poly1305 tag");
  }
  const ctLen = ciphertextWithTag.length - E2EE_TAG_BYTES;
  const ciphertext = ciphertextWithTag.subarray(0, ctLen);
  const providedTag = ciphertextWithTag.subarray(ctLen);
  const block0 = new Uint8Array(64);
  chacha20Block(key32, 0, nonce12, block0);
  const otk = block0.subarray(0, 32);
  const expectedTag = poly1305AeadTag(otk, aad, ciphertext);
  if (!constantTimeEqual(expectedTag, providedTag)) {
    throw new E2eeEnvelopeError("auth_tag_failed", "XChaCha20-Poly1305 authentication tag mismatch");
  }
  return chacha20Xor(key32, 1, nonce12, ciphertext);
}

/** XChaCha20-Poly1305 AEAD encrypt (24-byte extended nonce, arbitrary AAD). */
export function xchacha20Poly1305Encrypt(
  key32: Uint8Array,
  nonce24: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array = new Uint8Array(0),
): Uint8Array {
  if (key32.length !== E2EE_KEY_BYTES) throw new E2eeEnvelopeError("invalid_key", "key must be 32 bytes");
  if (nonce24.length !== E2EE_NONCE_BYTES) throw new E2eeEnvelopeError("invalid_nonce", "XChaCha20 nonce must be 24 bytes");
  const subkey = hchacha20(key32, nonce24.subarray(0, 16));
  const subnonce = new Uint8Array(12);
  subnonce.set(nonce24.subarray(16, 24), 4);
  return chacha20Poly1305Encrypt(subkey, subnonce, plaintext, aad);
}

/** XChaCha20-Poly1305 AEAD decrypt (24-byte extended nonce, arbitrary AAD). */
export function xchacha20Poly1305Decrypt(
  key32: Uint8Array,
  nonce24: Uint8Array,
  ciphertextWithTag: Uint8Array,
  aad: Uint8Array = new Uint8Array(0),
): Uint8Array {
  if (key32.length !== E2EE_KEY_BYTES) throw new E2eeEnvelopeError("invalid_key", "key must be 32 bytes");
  if (nonce24.length !== E2EE_NONCE_BYTES) throw new E2eeEnvelopeError("invalid_nonce", "XChaCha20 nonce must be 24 bytes");
  const subkey = hchacha20(key32, nonce24.subarray(0, 16));
  const subnonce = new Uint8Array(12);
  subnonce.set(nonce24.subarray(16, 24), 4);
  return chacha20Poly1305Decrypt(subkey, subnonce, ciphertextWithTag, aad);
}

// ---------------------------------------------------------------------------
// Envelope Key Derivation, Canonical AAD, Blind Index & Validation (`atmamis.e2ee.v1`)
// ---------------------------------------------------------------------------

function assertValidMetadata(tenantId: string, resourceKind: string, resourceId: string, keyVersion: number): void {
  if (!TENANT_ID_RE.test(tenantId)) {
    throw new E2eeEnvelopeError("invalid_envelope", "invalid tenantId format");
  }
  if (!RESOURCE_KIND_SET.has(resourceKind)) {
    throw new E2eeEnvelopeError("invalid_envelope", "unsupported resourceKind");
  }
  if (!RESOURCE_ID_RE.test(resourceId) || resourceId.includes("..")) {
    throw new E2eeEnvelopeError("invalid_envelope", "invalid resourceId format");
  }
  if (!Number.isInteger(keyVersion) || keyVersion < 1 || keyVersion > 0x7fffffff) {
    throw new E2eeEnvelopeError("invalid_envelope", "keyVersion must be a positive 32-bit integer");
  }
}

function encodeLengthPrefixedParts(parts: readonly string[]): Uint8Array {
  const encoded = parts.map((p) => teaUtf8Encode(p));
  let total = 0;
  for (const chunk of encoded) total += 4 + chunk.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of encoded) {
    writeU32le(out, offset, chunk.length);
    offset += 4;
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** Builds length-prefixed canonical AAD binding `version + tenantId + resourceKind + resourceId + keyVersion`. */
export function buildE2eeEnvelopeAad(params: E2eeEnvelopeAadParams): Uint8Array {
  assertValidMetadata(params.tenantId, params.resourceKind, params.resourceId, params.keyVersion);
  return encodeLengthPrefixedParts([
    params.version ?? E2EE_ENVELOPE_VERSION,
    E2EE_CIPHER_SUITE,
    params.tenantId,
    params.resourceKind,
    params.resourceId,
    String(params.keyVersion),
  ]);
}

/** Derives a 32-byte data-encryption subkey from the client device master key via HKDF-SHA256. */
export function deriveE2eeDataKey(
  masterKey: Uint8Array,
  scope: { readonly tenantId: string; readonly resourceKind: E2eeResourceKind; readonly keyVersion: number },
): Uint8Array {
  if (masterKey.length !== E2EE_KEY_BYTES) {
    throw new E2eeEnvelopeError("invalid_key", "masterKey must be 32 bytes");
  }
  assertValidMetadata(scope.tenantId, scope.resourceKind, "scope", scope.keyVersion);
  const salt = sha256(encodeLengthPrefixedParts([E2EE_ENVELOPE_VERSION, "dek-salt", scope.tenantId]));
  const info = encodeLengthPrefixedParts([
    E2EE_ENVELOPE_VERSION,
    "dek",
    scope.tenantId,
    scope.resourceKind,
    String(scope.keyVersion),
  ]);
  return hkdfSha256(masterKey, salt, info, E2EE_KEY_BYTES);
}

/** Derives a 32-byte blind-index HMAC key domain-separated from the data encryption key. */
export function deriveE2eeBlindIndexKey(
  masterKey: Uint8Array,
  scope: { readonly tenantId: string; readonly keyVersion: number },
): Uint8Array {
  if (masterKey.length !== E2EE_KEY_BYTES) {
    throw new E2eeEnvelopeError("invalid_key", "masterKey must be 32 bytes");
  }
  assertValidMetadata(scope.tenantId, "file", "scope", scope.keyVersion);
  const salt = sha256(encodeLengthPrefixedParts([E2EE_ENVELOPE_VERSION, "bidx-salt", scope.tenantId]));
  const info = encodeLengthPrefixedParts([E2EE_ENVELOPE_VERSION, "bidx", scope.tenantId, String(scope.keyVersion)]);
  return hkdfSha256(masterKey, salt, info, E2EE_KEY_BYTES);
}

/** Computes a deterministic, tenant-and-field-scoped HMAC-SHA256 blind index token (never leaks plaintext). */
export function computeE2eeBlindIndex(params: {
  readonly masterKey: Uint8Array;
  readonly tenantId: string;
  readonly keyVersion: number;
  readonly field: string;
  readonly value: string;
}): string {
  const field = params.field.trim().toLowerCase();
  const normalized = params.value.normalize("NFKC").trim().toLowerCase();
  if (!field || field.length > 48 || !normalized) {
    throw new E2eeEnvelopeError("invalid_envelope", "blind index field and value must be non-empty");
  }
  const key = deriveE2eeBlindIndexKey(params.masterKey, {
    tenantId: params.tenantId,
    keyVersion: params.keyVersion,
  });
  const mac = hmacSha256(key, encodeLengthPrefixedParts([params.tenantId, field, normalized]));
  return bytesToBase64Url(mac);
}

/** Seals plaintext client-side into an `atmamis.e2ee.v1` XChaCha20-Poly1305 ciphertext envelope. */
export function sealE2eeEnvelope(params: SealE2eeEnvelopeParams): E2eeCipherEnvelopeV1 {
  assertValidMetadata(params.tenantId, params.resourceKind, params.resourceId, params.keyVersion);
  const nonce = params.nonce ?? teaRandomBytes(E2EE_NONCE_BYTES);
  if (nonce.length !== E2EE_NONCE_BYTES) {
    throw new E2eeEnvelopeError("invalid_nonce", "nonce must be 24 bytes");
  }
  const dek = deriveE2eeDataKey(params.masterKey, {
    tenantId: params.tenantId,
    resourceKind: params.resourceKind,
    keyVersion: params.keyVersion,
  });
  const aad = buildE2eeEnvelopeAad({
    tenantId: params.tenantId,
    resourceKind: params.resourceKind,
    resourceId: params.resourceId,
    keyVersion: params.keyVersion,
  });
  const sealed = xchacha20Poly1305Encrypt(dek, nonce, params.plaintext, aad);
  const blindIndexes =
    params.blindTerms && params.blindTerms.length > 0
      ? [...new Set(params.blindTerms.map((t) =>
          computeE2eeBlindIndex({
            masterKey: params.masterKey,
            tenantId: params.tenantId,
            keyVersion: params.keyVersion,
            field: t.field,
            value: t.value,
          }),
        ))]
      : undefined;

  return {
    v: E2EE_ENVELOPE_VERSION,
    alg: E2EE_CIPHER_SUITE,
    tenantId: params.tenantId,
    resourceKind: params.resourceKind,
    resourceId: params.resourceId,
    keyVersion: params.keyVersion,
    nonce: bytesToBase64Url(nonce),
    ciphertext: bytesToBase64Url(sealed),
    contentSha256: bytesToHex(sha256(sealed)),
    ...(blindIndexes && blindIndexes.length > 0 ? { blindIndexes } : {}),
  };
}

/** Verifies AAD/tenant/resource bindings and decrypts an `atmamis.e2ee.v1` ciphertext envelope client-side. */
export function openE2eeEnvelope(params: OpenE2eeEnvelopeParams): Uint8Array {
  const checked = validateE2eeEnvelopeShape(params.envelope);
  if (!checked.ok) {
    throw new E2eeEnvelopeError(checked.code, checked.message);
  }
  const env = checked.envelope;
  if (env.tenantId !== params.expectedTenantId) {
    throw new E2eeEnvelopeError("tenant_mismatch", "envelope tenantId does not match expected tenant");
  }
  if (params.expectedResourceKind && env.resourceKind !== params.expectedResourceKind) {
    throw new E2eeEnvelopeError("resource_mismatch", "envelope resourceKind mismatch");
  }
  if (params.expectedResourceId && env.resourceId !== params.expectedResourceId) {
    throw new E2eeEnvelopeError("resource_mismatch", "envelope resourceId mismatch");
  }
  const nonce = base64UrlToBytes(env.nonce);
  const sealed = base64UrlToBytes(env.ciphertext);
  if (bytesToHex(sha256(sealed)) !== env.contentSha256) {
    throw new E2eeEnvelopeError("auth_tag_failed", "envelope ciphertext SHA-256 digest mismatch");
  }
  const dek = deriveE2eeDataKey(params.masterKey, {
    tenantId: env.tenantId,
    resourceKind: env.resourceKind,
    keyVersion: env.keyVersion,
  });
  const aad = buildE2eeEnvelopeAad({
    tenantId: env.tenantId,
    resourceKind: env.resourceKind,
    resourceId: env.resourceId,
    keyVersion: env.keyVersion,
  });
  return xchacha20Poly1305Decrypt(dek, nonce, sealed, aad);
}

/** Recursively detects forbidden plaintext or cryptographic key-material fields in an untrusted payload. */
export function findForbiddenE2eeFields(raw: unknown, depth = 0): string | null {
  if (depth > 8 || raw === null || typeof raw !== "object") return null;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const hit = findForbiddenE2eeFields(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (E2EE_FORBIDDEN_PLAINTEXT_OR_KEY_FIELDS.has(k.toLowerCase())) {
      return k;
    }
    const nested = findForbiddenE2eeFields(v, depth + 1);
    if (nested) return nested;
  }
  return null;
}

const ALLOWED_ENVELOPE_KEYS = new Set<string>([
  "v",
  "alg",
  "tenantId",
  "resourceKind",
  "resourceId",
  "keyVersion",
  "nonce",
  "ciphertext",
  "contentSha256",
  "blindIndexes",
]);

/** Validates that an untrusted JSON object is a strict, zero-knowledge `atmamis.e2ee.v1` ciphertext envelope. */
export function validateE2eeEnvelopeShape(
  raw: unknown,
): { readonly ok: true; readonly envelope: E2eeCipherEnvelopeV1; readonly ciphertextBytes: number } | { readonly ok: false; readonly code: E2eeEnvelopeErrorCode; readonly message: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, code: "invalid_envelope", message: "envelope must be a JSON object" };
  }
  const forbidden = findForbiddenE2eeFields(raw);
  if (forbidden) {
    return {
      ok: false,
      code: "forbidden_plaintext_or_key",
      message: `forbidden plaintext or key-material field "${forbidden}" rejected by zero-knowledge guard`,
    };
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_ENVELOPE_KEYS.has(key)) {
      return { ok: false, code: "invalid_envelope", message: `unknown envelope field "${key}"` };
    }
  }
  if (obj.v !== E2EE_ENVELOPE_VERSION || obj.alg !== E2EE_CIPHER_SUITE) {
    return { ok: false, code: "invalid_envelope", message: "unsupported envelope version or cipher suite" };
  }
  if (
    typeof obj.tenantId !== "string" ||
    typeof obj.resourceKind !== "string" ||
    typeof obj.resourceId !== "string" ||
    typeof obj.keyVersion !== "number" ||
    typeof obj.nonce !== "string" ||
    typeof obj.ciphertext !== "string" ||
    typeof obj.contentSha256 !== "string"
  ) {
    return { ok: false, code: "invalid_envelope", message: "missing required envelope fields" };
  }
  try {
    assertValidMetadata(obj.tenantId, obj.resourceKind, obj.resourceId, obj.keyVersion);
  } catch (err) {
    return { ok: false, code: "invalid_envelope", message: (err as Error).message };
  }
  if (!SHA256_HEX_RE.test(obj.contentSha256)) {
    return { ok: false, code: "invalid_envelope", message: "contentSha256 must be a lowercase 64-hex SHA-256 digest" };
  }
  let nonceBytes: Uint8Array;
  let ctBytes: Uint8Array;
  try {
    nonceBytes = base64UrlToBytes(obj.nonce);
    ctBytes = base64UrlToBytes(obj.ciphertext);
  } catch {
    return { ok: false, code: "invalid_envelope", message: "nonce or ciphertext is not valid base64url" };
  }
  if (nonceBytes.length !== E2EE_NONCE_BYTES) {
    return { ok: false, code: "invalid_nonce", message: `nonce must decode to ${E2EE_NONCE_BYTES} bytes` };
  }
  if (ctBytes.length < E2EE_TAG_BYTES) {
    return { ok: false, code: "invalid_envelope", message: "ciphertext shorter than authentication tag" };
  }
  if (bytesToHex(sha256(ctBytes)) !== obj.contentSha256) {
    return { ok: false, code: "invalid_envelope", message: "contentSha256 does not match ciphertext bytes" };
  }

  let blindIndexes: string[] | undefined;
  if (obj.blindIndexes !== undefined) {
    if (!Array.isArray(obj.blindIndexes) || obj.blindIndexes.length > E2EE_MAX_BLIND_INDEXES) {
      return { ok: false, code: "invalid_envelope", message: `blindIndexes must be an array of <= ${E2EE_MAX_BLIND_INDEXES} tokens` };
    }
    blindIndexes = [];
    for (const item of obj.blindIndexes) {
      if (typeof item !== "string" || !BLIND_TOKEN_RE.test(item)) {
        return { ok: false, code: "invalid_envelope", message: "invalid blindIndex token format" };
      }
      blindIndexes.push(item);
    }
  }

  return {
    ok: true,
    ciphertextBytes: ctBytes.length,
    envelope: {
      v: E2EE_ENVELOPE_VERSION,
      alg: E2EE_CIPHER_SUITE,
      tenantId: obj.tenantId,
      resourceKind: obj.resourceKind as E2eeResourceKind,
      resourceId: obj.resourceId,
      keyVersion: obj.keyVersion,
      nonce: obj.nonce,
      ciphertext: obj.ciphertext,
      contentSha256: obj.contentSha256,
      ...(blindIndexes && blindIndexes.length > 0 ? { blindIndexes } : {}),
    },
  };
}
