/**
 * Zero-Knowledge E2EE cross-host account pool sync, owner-only email reveal,
 * canonical deduplication, and truthful account-switch receipt contracts.
 *
 * Security invariants:
 * - Zero plaintext credentials or raw emails ever transit Relay/RPC unencrypted.
 * - Cross-host sync uses ephemeral X25519 ECDH + HKDF-SHA256 + `atmamis.e2ee.v1`
 *   XChaCha20-Poly1305 (`resourceKind: "credential"`) with canonical AAD binding
 *   `atmamis.account-sync.v1|sourceHostId|targetHostId|sessionId`.
 * - Owner-only email reveal uses ephemeral viewer X25519 ECDH + HKDF-SHA256 +
 *   `atmamis.e2ee.v1` (`resourceKind: "credential"`) with canonical AAD binding
 *   `atmamis.account-reveal.v1|hostId|sessionId`.
 */
import type { ManagedAccountProvider, RegisteredAccountView } from "./accountRegistry.ts";
import { E2EE_KEY_BYTES, E2eeEnvelopeError, openE2eeEnvelope, sealE2eeEnvelope, type E2eeCipherEnvelopeV1 } from "./e2eeEnvelope.ts";
import {
  base64UrlToBytes, bytesToBase64Url, bytesToHex, hkdfSha256, sha256,
  TEA_X25519_KEY_BYTES, teaRandomBytes, teaUtf8Decode, teaUtf8Encode,
  x25519GetPublicKey, x25519SharedSecret,
} from "./teaCrypto.ts";

export const ACCOUNT_SYNC_AAD_DOMAIN = "atmamis.account-sync.v1" as const;
export const ACCOUNT_REVEAL_AAD_DOMAIN = "atmamis.account-reveal.v1" as const;
/** Default ephemeral receive session TTL on target hostd (60 seconds). */
export const ACCOUNT_SYNC_SESSION_TTL_MS = 60_000;
/** Maximum credential entries carried in a single sealed account-sync bundle. */
export const ACCOUNT_SYNC_MAX_ITEMS = 64;
/** Canonical email hash hex length (16 lowercase hex chars = 64 bits). */
export const CANONICAL_EMAIL_HASH_HEX_LEN = 16;

/** Controls which running provider sessions are restarted/recovered when switching accounts. */
export type AccountSwitchScope =
  | "quota_stuck_only"
  | "stuck_and_idle"
  | "all_provider_agents"
  | "credentials_only";

export interface AccountSwitchManualActionItem {
  reason: string;
  agentKeys?: string[];
  hint?: string;
}

/** Truthful switch effect receipt shared across `accounts.switch` and `accounts.switchAndRecover`. */
export interface AccountSwitchReceiptFields {
  verifiedLiveIdentity?: boolean;
  runningAgentsAffected?: number;
  restartedAgentKeys?: string[];
  stillOnOldAccountKeys?: string[];
  manualActionRequired?: AccountSwitchManualActionItem[];
  keychainAclBlocked?: boolean;
}

export interface EphemeralX25519Keypair {
  readonly privateKey: Uint8Array;
  readonly publicKey: Uint8Array;
  readonly publicKeyB64: string;
}

export function generateAccountSyncKeypair(): EphemeralX25519Keypair {
  const privateKey = teaRandomBytes(TEA_X25519_KEY_BYTES);
  const publicKey = x25519GetPublicKey(privateKey);
  return { privateKey, publicKey, publicKeyB64: bytesToBase64Url(publicKey) };
}

/** Computes a deterministic non-secret 16-hex canonical email hash (`provider:email:<lower>`). */
export function computeCanonicalEmailHash(provider: ManagedAccountProvider, rawEmail: string): string {
  const normalized = rawEmail.trim().toLowerCase();
  if (!normalized || !normalized.includes("@")) {
    throw new Error("computeCanonicalEmailHash requires a valid email address");
  }
  return bytesToHex(sha256(teaUtf8Encode(`${provider}:email:${normalized}`))).slice(0, CANONICAL_EMAIL_HASH_HEX_LEN);
}

function assertBindingPart(value: string, name: string): string {
  const clean = value.trim();
  if (!clean || clean.includes("|") || clean.includes("..")) {
    throw new E2eeEnvelopeError("invalid_envelope", `invalid ${name} binding segment`);
  }
  return clean;
}

/** Canonical AAD binding `atmamis.account-sync.v1|sourceHostId|targetHostId|sessionId`. */
export function buildAccountSyncAadString(params: {
  readonly sourceHostId: string;
  readonly targetHostId: string;
  readonly sessionId: string;
}): string {
  return `${ACCOUNT_SYNC_AAD_DOMAIN}|${assertBindingPart(params.sourceHostId, "sourceHostId")}|${assertBindingPart(params.targetHostId, "targetHostId")}|${assertBindingPart(params.sessionId, "sessionId")}`;
}

/** Canonical AAD binding `atmamis.account-reveal.v1|hostId|sessionId`. */
export function buildAccountRevealAadString(params: {
  readonly hostId: string;
  readonly sessionId: string;
}): string {
  return `${ACCOUNT_REVEAL_AAD_DOMAIN}|${assertBindingPart(params.hostId, "hostId")}|${assertBindingPart(params.sessionId, "sessionId")}`;
}

function decodeX25519PubKey(b64: string, label: string): Uint8Array {
  let bytes: Uint8Array;
  try {
    bytes = base64UrlToBytes(b64);
  } catch {
    throw new E2eeEnvelopeError("invalid_key", `malformed ${label} base64url`);
  }
  if (bytes.length !== TEA_X25519_KEY_BYTES) {
    throw new E2eeEnvelopeError("invalid_key", `${label} must be ${TEA_X25519_KEY_BYTES} bytes`);
  }
  return bytes;
}

function deriveEphemeralMasterKey(
  sharedSecret: Uint8Array,
  canonicalAad: string,
  senderPub: Uint8Array,
  recipientPub: Uint8Array,
): Uint8Array {
  const aadBytes = teaUtf8Encode(canonicalAad);
  const info = new Uint8Array(aadBytes.length + senderPub.length + recipientPub.length);
  info.set(aadBytes, 0);
  info.set(senderPub, aadBytes.length);
  info.set(recipientPub, aadBytes.length + senderPub.length);
  return hkdfSha256(sharedSecret, sha256(aadBytes), info, E2EE_KEY_BYTES);
}

const toTenantId = (raw: string, prefix: string): string =>
  `${prefix}.${raw.replace(/[^a-zA-Z0-9_.:-]/g, "_").slice(0, 48) || "default"}`;

function toResourceId(sessionId: string): string {
  const clean = sessionId.replace(/[^a-zA-Z0-9_.:/-]/g, "_").slice(0, 96);
  if (!clean || clean.includes("..")) {
    throw new E2eeEnvelopeError("invalid_envelope", "invalid sessionId for E2EE resourceId");
  }
  return `sess/${clean}`;
}

export interface SealedAccountSyncItemPayload {
  provider: ManagedAccountProvider;
  accountKey: string;
  canonicalEmailHash?: string;
  label?: string;
  maskedEmail?: string;
  plan?: string;
  capturedAt: number;
  snapshot: Record<string, unknown>;
}

export interface AccountSyncBundlePayload {
  v: 1;
  exportedAt: number;
  sourceHostId: string;
  items: SealedAccountSyncItemPayload[];
}

export interface AccountRevealLabelsPayload {
  v: 1;
  hostId: string;
  revealedAt: number;
  emailsByAccountId: Record<string, string>;
}

export interface AccountE2eeWireEnvelope {
  readonly senderPublicKeyB64: string;
  readonly envelope: E2eeCipherEnvelopeV1;
}

function sealJsonToRecipient(params: {
  readonly canonicalAad: string;
  readonly tenantId: string;
  readonly sessionId: string;
  readonly recipientPublicKeyB64: string;
  readonly payload: unknown;
  readonly senderKeypair?: EphemeralX25519Keypair;
  readonly nonce?: Uint8Array;
}): AccountE2eeWireEnvelope {
  const sender = params.senderKeypair ?? generateAccountSyncKeypair();
  const recipientPub = decodeX25519PubKey(params.recipientPublicKeyB64, "recipientPublicKeyB64");
  const masterKey = deriveEphemeralMasterKey(
    x25519SharedSecret(sender.privateKey, recipientPub),
    params.canonicalAad,
    sender.publicKey,
    recipientPub,
  );
  const envelope = sealE2eeEnvelope({
    masterKey,
    tenantId: params.tenantId,
    resourceKind: "credential",
    resourceId: toResourceId(params.sessionId),
    keyVersion: 1,
    plaintext: teaUtf8Encode(JSON.stringify(params.payload)),
    nonce: params.nonce,
  });
  return { senderPublicKeyB64: sender.publicKeyB64, envelope };
}

function openJsonFromSender(params: {
  readonly canonicalAad: string;
  readonly tenantId: string;
  readonly sessionId: string;
  readonly recipientPrivateKey: Uint8Array;
  readonly sealed: AccountE2eeWireEnvelope;
}): unknown {
  if (params.recipientPrivateKey.length !== TEA_X25519_KEY_BYTES) {
    throw new E2eeEnvelopeError("invalid_key", "recipientPrivateKey must be 32 bytes");
  }
  const recipientPub = x25519GetPublicKey(params.recipientPrivateKey);
  const senderPub = decodeX25519PubKey(params.sealed.senderPublicKeyB64, "senderPublicKeyB64");
  const masterKey = deriveEphemeralMasterKey(
    x25519SharedSecret(params.recipientPrivateKey, senderPub),
    params.canonicalAad,
    senderPub,
    recipientPub,
  );
  const plain = openE2eeEnvelope({
    masterKey,
    envelope: params.sealed.envelope,
    expectedTenantId: params.tenantId,
    expectedResourceKind: "credential",
    expectedResourceId: toResourceId(params.sessionId),
  });
  return JSON.parse(teaUtf8Decode(plain));
}

export function sealAccountSyncBundle(params: {
  readonly sourceHostId: string;
  readonly targetHostId: string;
  readonly sessionId: string;
  readonly recipientPublicKeyB64: string;
  readonly bundle: AccountSyncBundlePayload;
  readonly senderKeypair?: EphemeralX25519Keypair;
  readonly nonce?: Uint8Array;
}): AccountE2eeWireEnvelope {
  return sealJsonToRecipient({
    canonicalAad: buildAccountSyncAadString(params),
    tenantId: toTenantId(params.targetHostId, "sync"),
    sessionId: params.sessionId,
    recipientPublicKeyB64: params.recipientPublicKeyB64,
    payload: params.bundle,
    senderKeypair: params.senderKeypair,
    nonce: params.nonce,
  });
}

export function openAccountSyncBundle(params: {
  readonly sourceHostId: string;
  readonly targetHostId: string;
  readonly sessionId: string;
  readonly recipientPrivateKey: Uint8Array;
  readonly sealed: AccountE2eeWireEnvelope;
}): AccountSyncBundlePayload {
  const parsed = openJsonFromSender({
    canonicalAad: buildAccountSyncAadString(params),
    tenantId: toTenantId(params.targetHostId, "sync"),
    sessionId: params.sessionId,
    recipientPrivateKey: params.recipientPrivateKey,
    sealed: params.sealed,
  }) as AccountSyncBundlePayload;
  if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.items)) {
    throw new E2eeEnvelopeError("invalid_envelope", "invalid decrypted account sync bundle payload");
  }
  return parsed;
}

export function sealAccountRevealLabels(params: {
  readonly hostId: string;
  readonly sessionId: string;
  readonly viewerPublicKeyB64: string;
  readonly payload: AccountRevealLabelsPayload;
  readonly senderKeypair?: EphemeralX25519Keypair;
  readonly nonce?: Uint8Array;
}): AccountE2eeWireEnvelope {
  return sealJsonToRecipient({
    canonicalAad: buildAccountRevealAadString(params),
    tenantId: toTenantId(params.hostId, "reveal"),
    sessionId: params.sessionId,
    recipientPublicKeyB64: params.viewerPublicKeyB64,
    payload: params.payload,
    senderKeypair: params.senderKeypair,
    nonce: params.nonce,
  });
}

export function openAccountRevealLabels(params: {
  readonly hostId: string;
  readonly sessionId: string;
  readonly viewerPrivateKey: Uint8Array;
  readonly sealed: AccountE2eeWireEnvelope;
}): AccountRevealLabelsPayload {
  const parsed = openJsonFromSender({
    canonicalAad: buildAccountRevealAadString(params),
    tenantId: toTenantId(params.hostId, "reveal"),
    sessionId: params.sessionId,
    recipientPrivateKey: params.viewerPrivateKey,
    sealed: params.sealed,
  }) as AccountRevealLabelsPayload;
  if (!parsed || parsed.v !== 1 || !parsed.emailsByAccountId || typeof parsed.emailsByAccountId !== "object") {
    throw new E2eeEnvelopeError("invalid_envelope", "invalid decrypted account reveal payload");
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// Wire RPC Params & Results
// ---------------------------------------------------------------------------

export interface AccountsDedupParams { provider?: ManagedAccountProvider; dryRun?: boolean; }
export interface AccountsDedupMergedGroup {
  provider: ManagedAccountProvider;
  canonicalEmailHash: string;
  keptAccountId: string;
  removedAccountIds: string[];
}
export interface AccountsDedupResult {
  ok: boolean;
  mergedCount: number;
  mergedGroups: AccountsDedupMergedGroup[];
  accounts: RegisteredAccountView[];
  error?: string;
}

export interface AccountsRevealLabelsParams {
  provider?: ManagedAccountProvider;
  accountIds?: string[];
  sessionId: string;
  viewerPublicKeyB64: string;
}
export interface AccountsRevealLabelsResult {
  ok: boolean;
  hostId: string;
  sessionId: string;
  sealed?: AccountE2eeWireEnvelope;
  revealedCount: number;
  error?: string;
  errorCode?: "forbidden" | "invalid_key" | "unsupported";
}

export interface AccountsSyncBeginReceiveParams { sourceHostId: string; provider?: ManagedAccountProvider; }
export interface AccountsSyncBeginReceiveResult {
  ok: boolean;
  sessionId: string;
  targetHostId: string;
  recipientPublicKeyB64: string;
  expiresAt: number;
  error?: string;
}

export interface AccountsSyncExportSealedParams {
  targetHostId: string;
  sessionId: string;
  recipientPublicKeyB64: string;
  provider?: ManagedAccountProvider;
  accountIds?: string[];
}
export interface AccountsSyncExportSealedResult {
  ok: boolean;
  sourceHostId: string;
  targetHostId: string;
  sessionId: string;
  itemCount: number;
  sealed?: AccountE2eeWireEnvelope;
  error?: string;
}

export interface AccountsSyncImportSealedParams {
  sourceHostId: string;
  sessionId: string;
  sealed: AccountE2eeWireEnvelope;
  overwriteActive?: boolean;
}
export interface AccountsSyncImportSealedResult {
  ok: boolean;
  imported: number;
  updated: number;
  skipped: number;
  accounts: RegisteredAccountView[];
  error?: string;
}

export interface AccountsDedupRpc { params: AccountsDedupParams; result: AccountsDedupResult; }
export interface AccountsRevealLabelsRpc { params: AccountsRevealLabelsParams; result: AccountsRevealLabelsResult; }
export interface AccountsSyncBeginReceiveRpc { params: AccountsSyncBeginReceiveParams; result: AccountsSyncBeginReceiveResult; }
export interface AccountsSyncExportSealedRpc { params: AccountsSyncExportSealedParams; result: AccountsSyncExportSealedResult; }
export interface AccountsSyncImportSealedRpc { params: AccountsSyncImportSealedParams; result: AccountsSyncImportSealedResult; }
