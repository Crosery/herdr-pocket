/**
 * Pure asymmetric (X25519 ECDH + HKDF-SHA256 + AES-256-GCM + Ed25519) zero-knowledge
 * device key grant primitives for Herdr Pocket Tea House multi-device zero-init sync.
 * Reuses `teaCrypto.ts` zero-dep core across Node, Desktop, HarmonyOS, and Mobile Hermes.
 */
import {
  TEA_AES_IV_BYTES, TEA_AES_KEY_BYTES, TEA_AES_TAG_BYTES, TEA_ED25519_PUBLIC_BYTES,
  TEA_ED25519_SIG_BYTES, TEA_X25519_KEY_BYTES, aes256GcmDecrypt, aes256GcmEncrypt,
  base64UrlToBytes, bytesToBase64Url, computeTeaFingerprint, deriveTeaIdentityId,
  ed25519GetPublicKey, ed25519Sign, ed25519Verify, hkdfSha256, teaRandomBytes,
  teaUtf8Decode, teaUtf8Encode, x25519GetPublicKey, x25519SharedSecret, type TeaIdentityKeys,
} from "./teaCrypto.ts";

export const TEA_DEVICE_GRANT_VERSION = 1 as const;
/** Ephemeral device key grant TTL on Relay (10 minutes). */
export const TEA_DEVICE_GRANT_TTL_MS = 10 * 60 * 1000;
/** Minimum custom TTL accepted by Relay (for deterministic expiry tests). */
export const TEA_DEVICE_GRANT_MIN_TTL_MS = 1_000;
/** Fast-wait window for an online sibling device to fulfill an X25519 key grant. */
export const TEA_DEVICE_GRANT_FAST_WAIT_MS = 2_500;
/** Short poll interval while awaiting grant fulfillment alongside live WS push. */
export const TEA_DEVICE_GRANT_POLL_INTERVAL_MS = 200;
/** Hard upper bound on simultaneous pending grant requests per account on Relay. */
export const TEA_DEVICE_GRANT_MAX_PENDING_PER_ACCOUNT = 16;
/** Maximum serialized envelope payload size accepted by Relay (16 KiB). */
export const TEA_DEVICE_GRANT_MAX_ENVELOPE_BYTES = 16 * 1024;
/** Plaintext secret fields rejected at top-level of zero-knowledge Relay grant endpoints. */
export const TEA_DEVICE_GRANT_FORBIDDEN_FIELDS = [
  "signPrivateKey", "dhPrivateKey", "vaultSyncKey", "pairSecret", "privateKey", "identityKeys",
] as const;

export interface TeaDeviceGrantKeypair { dhPublicKey: string; dhPrivateKey: string; }
export interface TeaDeviceGrantPayload { identityKeys: TeaIdentityKeys; vaultSyncKey: string; }

export interface TeaDeviceKeyGrantEnvelope {
  version: typeof TEA_DEVICE_GRANT_VERSION;
  requestId: string;
  accountId: string;
  requesterDeviceId: string;
  requesterDhPublicKey: string;
  granterIdentityId: string;
  ephemeralDhPublicKey: string;
  nonce: string;
  ciphertext: string;
  aad: string;
  signature: string;
}

export interface TeaDeviceGrantRequestRecord {
  requestId: string;
  accountId: string;
  identityId: string;
  requesterDeviceId: string;
  requesterDeviceName?: string;
  requesterDhPublicKey: string;
  createdAt: number;
  expiresAt: number;
}

export interface TeaDeviceGrantRequestResponse {
  requestId: string;
  expiresAt: number;
  onlineBoundDeviceCount: number;
  onlineBoundDeviceNames: string[];
}

export interface TeaDeviceGrantPendingResponse { grants: TeaDeviceGrantRequestRecord[]; }

export interface TeaDeviceGrantStatusResponse {
  requestId: string;
  status: "pending" | "fulfilled" | "consumed" | "expired";
  expiresAt: number;
  envelope?: TeaDeviceKeyGrantEnvelope;
}

export interface TeaPendingDeviceGrantState {
  requestId: string;
  expiresAt: number;
  onlineBoundDeviceCount: number;
  onlineBoundDeviceNames: string[];
}

const PUBLIC_RELAY_DEFAULT_SECRET_RE = /^herdr-tea-vault-default::/i;
const CURVE25519_P = (1n << 255n) - 19n;
const CURVE25519_LOW_ORDER_U = new Set<bigint>([
  0n,
  1n,
  325606250916557431795983626356110631294008115727848805560023387167927233504n,
  39382357235489614581723060781553021112529911719440698176882885853963445705823n,
  CURVE25519_P - 1n,
]);

function isCanonicalValidX25519PubBytes(bytes: Uint8Array): boolean {
  if (bytes.length !== TEA_X25519_KEY_BYTES) return false;
  if ((bytes[31]! & 0x80) !== 0) return false;
  let u = 0n;
  for (let i = 31; i >= 0; i -= 1) u = (u << 8n) | BigInt(bytes[i]!);
  if (u >= CURVE25519_P) return false;
  return !CURVE25519_LOW_ORDER_U.has(u);
}

/** Checks that a base64url string encodes a canonical, non-low-order 32-byte X25519 public key (RFC 7748). */
export function isValidTeaX25519PublicKey(key: unknown): key is string {
  if (typeof key !== "string" || key.length !== 43 || !/^[A-Za-z0-9_-]{43}$/.test(key)) return false;
  try {
    const bytes = base64UrlToBytes(key);
    return bytesToBase64Url(bytes) === key && isCanonicalValidX25519PubBytes(bytes);
  } catch { return false; }
}

/** Validates a candidate `TeaIdentityKeys` object cryptographically (pub/priv & identityId match). */
export function validateTeaIdentityKeys(raw: unknown): TeaIdentityKeys | null {
  if (!raw || typeof raw !== "object") return null;
  const k = raw as Partial<TeaIdentityKeys>;
  if (
    typeof k.signPublicKey !== "string" || typeof k.signPrivateKey !== "string" ||
    typeof k.dhPublicKey !== "string" || typeof k.dhPrivateKey !== "string"
  ) return null;
  try {
    const derivedId = deriveTeaIdentityId(k.signPublicKey, k.dhPublicKey);
    if (typeof k.identityId === "string" && k.identityId !== derivedId) return null;
    const checkSignPub = bytesToBase64Url(ed25519GetPublicKey(base64UrlToBytes(k.signPrivateKey)));
    const checkDhPub = bytesToBase64Url(x25519GetPublicKey(base64UrlToBytes(k.dhPrivateKey)));
    if (checkSignPub !== k.signPublicKey || checkDhPub !== k.dhPublicKey) return null;
    return {
      identityId: derivedId,
      signPublicKey: k.signPublicKey, signPrivateKey: k.signPrivateKey,
      dhPublicKey: k.dhPublicKey, dhPrivateKey: k.dhPrivateKey,
      fingerprint: computeTeaFingerprint(k.signPublicKey, k.dhPublicKey),
    };
  } catch { return null; }
}

/** Generates a one-time ephemeral X25519 keypair for asymmetric device key transfer. */
export function generateTeaDeviceGrantKeypair(): TeaDeviceGrantKeypair {
  const priv = teaRandomBytes(TEA_X25519_KEY_BYTES);
  priv[0] = (priv[0] ?? 0) & 248;
  priv[31] = ((priv[31] ?? 0) & 127) | 64;
  return { dhPublicKey: bytesToBase64Url(x25519GetPublicKey(priv)), dhPrivateKey: bytesToBase64Url(priv) };
}

export function buildTeaDeviceGrantAad(p: {
  requestId: string; accountId: string; requesterDeviceId: string;
  granterIdentityId: string; ephemeralDhPublicKey: string; requesterDhPublicKey: string;
}): string {
  return `devgrant:v1:${p.requestId}:${p.accountId}:${p.requesterDeviceId}:${p.granterIdentityId}:${p.ephemeralDhPublicKey}:${p.requesterDhPublicKey}`;
}

function buildGrantSigInput(aad: string, nonce: string, ciphertext: string): Uint8Array {
  return teaUtf8Encode(`${aad}||${nonce}||${ciphertext}`);
}

function deriveGrantWrapKey(
  shared: Uint8Array, requestId: string, accountId: string, requesterDeviceId: string, granterIdentityId: string,
): Uint8Array {
  return hkdfSha256(
    shared,
    teaUtf8Encode(`herdr-tea-devgrant-salt-v1:${requestId}`),
    teaUtf8Encode(`herdr-tea-devgrant-v1:${accountId}:${requesterDeviceId}:${granterIdentityId}`),
    TEA_AES_KEY_BYTES,
  );
}

/** Zero-knowledge verification of a grant envelope's bindings and Ed25519 signature (Relay & clients). */
export function verifyTeaDeviceKeyGrantSignature(params: {
  requestId: string; accountId: string; requesterDeviceId: string; requesterDhPublicKey: string;
  expectedGranterIdentityId: string; expectedGranterSignPublicKey: string;
  envelope: Partial<TeaDeviceKeyGrantEnvelope> | null | undefined;
}): boolean {
  const env = params.envelope;
  if (!env || typeof env !== "object") return false;
  if (
    env.version !== TEA_DEVICE_GRANT_VERSION || env.requestId !== params.requestId ||
    env.accountId !== params.accountId || env.requesterDeviceId !== params.requesterDeviceId ||
    env.requesterDhPublicKey !== params.requesterDhPublicKey ||
    env.granterIdentityId !== params.expectedGranterIdentityId ||
    typeof env.ephemeralDhPublicKey !== "string" || typeof env.nonce !== "string" ||
    typeof env.ciphertext !== "string" || typeof env.aad !== "string" || typeof env.signature !== "string"
  ) return false;
  const expectedAad = buildTeaDeviceGrantAad({
    requestId: params.requestId, accountId: params.accountId, requesterDeviceId: params.requesterDeviceId,
    granterIdentityId: params.expectedGranterIdentityId,
    ephemeralDhPublicKey: env.ephemeralDhPublicKey, requesterDhPublicKey: params.requesterDhPublicKey,
  });
  if (env.aad !== expectedAad) return false;
  try {
    if (!isValidTeaX25519PublicKey(env.ephemeralDhPublicKey) || !isValidTeaX25519PublicKey(params.requesterDhPublicKey)) {
      return false;
    }
    const nonce = base64UrlToBytes(env.nonce);
    const ct = base64UrlToBytes(env.ciphertext);
    const sig = base64UrlToBytes(env.signature);
    const signPub = base64UrlToBytes(params.expectedGranterSignPublicKey);
    if (
      nonce.length !== TEA_AES_IV_BYTES || ct.length < TEA_AES_TAG_BYTES ||
      sig.length !== TEA_ED25519_SIG_BYTES || signPub.length !== TEA_ED25519_PUBLIC_BYTES
    ) return false;
    return ed25519Verify(sig, buildGrantSigInput(env.aad, env.nonce, env.ciphertext), signPub);
  } catch { return false; }
}

/** Seals `{ identityKeys, vaultSyncKey }` to a requester's one-time X25519 public key and signs with Ed25519. */
export async function sealTeaDeviceKeyGrant(params: {
  requestId: string; accountId: string; requesterDeviceId: string;
  requesterDhPublicKey: string; granterKeys: TeaIdentityKeys; vaultSyncKey: string;
}): Promise<TeaDeviceKeyGrantEnvelope> {
  const cleanSyncKey = params.vaultSyncKey.trim();
  if (!params.requestId || !params.accountId || !params.requesterDeviceId) {
    throw new Error("Device key grant requires requestId, accountId, and requesterDeviceId");
  }
  if (cleanSyncKey.length < 8 || PUBLIC_RELAY_DEFAULT_SECRET_RE.test(cleanSyncKey)) {
    throw new Error("Refusing to seal device key grant with invalid vaultSyncKey");
  }
  if (!isValidTeaX25519PublicKey(params.requesterDhPublicKey)) {
    throw new Error("Invalid requester X25519 public key");
  }
  const granter = validateTeaIdentityKeys(params.granterKeys);
  if (!granter) throw new Error("Granter identity keys failed cryptographic validation");
  const ephemeral = generateTeaDeviceGrantKeypair();
  const shared = x25519SharedSecret(
    base64UrlToBytes(ephemeral.dhPrivateKey), base64UrlToBytes(params.requesterDhPublicKey),
  );
  const wrapKey = deriveGrantWrapKey(
    shared, params.requestId, params.accountId, params.requesterDeviceId, granter.identityId,
  );
  const aad = buildTeaDeviceGrantAad({
    requestId: params.requestId, accountId: params.accountId, requesterDeviceId: params.requesterDeviceId,
    granterIdentityId: granter.identityId,
    ephemeralDhPublicKey: ephemeral.dhPublicKey, requesterDhPublicKey: params.requesterDhPublicKey,
  });
  const iv = teaRandomBytes(TEA_AES_IV_BYTES);
  const payload: TeaDeviceGrantPayload = { identityKeys: granter, vaultSyncKey: cleanSyncKey };
  const ct = await aes256GcmEncrypt(wrapKey, iv, teaUtf8Encode(JSON.stringify(payload)), teaUtf8Encode(aad));
  const nonce = bytesToBase64Url(iv);
  const ciphertext = bytesToBase64Url(ct);
  const signature = bytesToBase64Url(
    ed25519Sign(buildGrantSigInput(aad, nonce, ciphertext), base64UrlToBytes(granter.signPrivateKey)),
  );
  return {
    version: TEA_DEVICE_GRANT_VERSION, requestId: params.requestId, accountId: params.accountId,
    requesterDeviceId: params.requesterDeviceId, requesterDhPublicKey: params.requesterDhPublicKey,
    granterIdentityId: granter.identityId, ephemeralDhPublicKey: ephemeral.dhPublicKey,
    nonce, ciphertext, aad, signature,
  };
}

/** Verifies Ed25519 signature, decrypts AES-256-GCM via X25519 ECDH, and validates inner keys. */
export async function openTeaDeviceKeyGrant(params: {
  requestId: string; accountId: string; requesterDeviceId: string;
  requesterDhPrivateKey: string; requesterDhPublicKey: string;
  expectedGranterIdentityId: string; expectedGranterSignPublicKey: string;
  envelope: Partial<TeaDeviceKeyGrantEnvelope> | null | undefined;
}): Promise<TeaDeviceGrantPayload | null> {
  if (!verifyTeaDeviceKeyGrantSignature(params) || !params.envelope) return null;
  const env = params.envelope as TeaDeviceKeyGrantEnvelope;
  try {
    const reqPriv = base64UrlToBytes(params.requesterDhPrivateKey);
    if (reqPriv.length !== TEA_X25519_KEY_BYTES) return null;
    if (bytesToBase64Url(x25519GetPublicKey(reqPriv)) !== params.requesterDhPublicKey) return null;
    const shared = x25519SharedSecret(reqPriv, base64UrlToBytes(env.ephemeralDhPublicKey));
    const wrapKey = deriveGrantWrapKey(
      shared, params.requestId, params.accountId, params.requesterDeviceId, params.expectedGranterIdentityId,
    );
    const plain = await aes256GcmDecrypt(
      wrapKey, base64UrlToBytes(env.nonce), base64UrlToBytes(env.ciphertext), teaUtf8Encode(env.aad),
    );
    if (!plain) return null;
    const parsed = JSON.parse(teaUtf8Decode(plain)) as Partial<TeaDeviceGrantPayload>;
    const vaultSyncKey = typeof parsed.vaultSyncKey === "string" ? parsed.vaultSyncKey.trim() : "";
    if (vaultSyncKey.length < 8 || PUBLIC_RELAY_DEFAULT_SECRET_RE.test(vaultSyncKey)) return null;
    const identityKeys = validateTeaIdentityKeys(parsed.identityKeys);
    if (
      !identityKeys || identityKeys.identityId !== params.expectedGranterIdentityId ||
      identityKeys.signPublicKey !== params.expectedGranterSignPublicKey
    ) return null;
    return { identityKeys, vaultSyncKey };
  } catch { return null; }
}
