/**
 * Unified 5-tier Asset Sharing & Fine-Grained Authorization Wire Contract.
 *
 * Hierarchy: Server -> Account -> Device -> Space -> Agent / Assistant
 * Canonical URI: asset://<serverId>/<accountId>/<deviceId>[/<spaceId>[/<agentOrAssistantId>]]
 * (Plus server/account roots: asset://<serverId> and asset://<serverId>/<accountId>.)
 *
 * Security invariants:
 * 1. Control-plane Cedar PDP evaluates `permit` + `forbid` (forbid always wins), 5-tier `in`,
 *    `datetime` TTL, and `revocationEpoch`.
 * 2. Clients consume compiled CASL `CaslRawRule[]` snapshots; real enforcement & redaction run
 *    in `hostd` BEFORE encryption so the zero-knowledge Relay boundary stays intact.
 * 3. Every asset node owns an independent random 32-byte AES-256-GCM DEK (`DEK_node`).
 *    Child DEKs are NEVER HKDF-derived from parent DEKs, preventing excluded-subtree leaks.
 */
import {
  TEA_AES_IV_BYTES,
  TEA_AES_KEY_BYTES,
  TEA_X25519_KEY_BYTES,
  aes256GcmDecryptSync,
  aes256GcmEncryptSync,
  base64UrlToBytes,
  bytesToBase64Url,
  ed25519GetPublicKey,
  ed25519Sign,
  ed25519Verify,
  hkdfSha256,
  sha256,
  teaUtf8Decode,
  teaUtf8Encode,
  x25519GetPublicKey,
  x25519SharedSecret,
} from "./teaCrypto.ts";

/** Branded 5-tier asset URI string. */
export type AssetUri = string & { readonly __brand: "AssetUri" };

/** Branded federated principal URI (`<serverId>:<accountId>`). */
export type SharePrincipalUri = string & { readonly __brand: "SharePrincipalUri" };

/** 5-tier asset node kinds in the unified topology tree. */
export type AssetNodeKind = "server" | "account" | "device" | "space" | "agent" | "assistant";

/** Canonical authorization actions for shared assets. */
export type ShareAction = "asset.view" | "agent.observe" | "agent.chat" | "agent.operate";

/** High-level UI/CLI sharing roles mapped to explicit `ShareAction` sets. */
export type ShareRole = "observe" | "collaborate" | "operate";

/** Policy effect (Cedar semantics: `forbid` mathematically always overrides `permit`). */
export type ShareEffect = "permit" | "forbid";

/** 4-tier source-side redaction profiles applied in `hostd` before encryption. */
export type RedactionProfile = "metadata_only" | "summary_only" | "masked_secrets" | "full";

export const SHARE_ALL_ACTIONS: readonly ShareAction[] = Object.freeze([
  "asset.view",
  "agent.observe",
  "agent.chat",
  "agent.operate",
]);

export const SHARE_ROLE_ACTIONS: Readonly<Record<ShareRole, readonly ShareAction[]>> = Object.freeze({
  observe: Object.freeze(["asset.view", "agent.observe"] as const),
  collaborate: Object.freeze(["asset.view", "agent.observe", "agent.chat"] as const),
  operate: Object.freeze(["asset.view", "agent.observe", "agent.chat", "agent.operate"] as const),
});

export const SHARE_ROLE_LABELS: Readonly<Record<ShareRole, string>> = Object.freeze({
  observe: "仅观察",
  collaborate: "可对话协作",
  operate: "可操作控制",
});

export const REDACTION_PROFILES: readonly RedactionProfile[] = Object.freeze([
  "metadata_only",
  "summary_only",
  "masked_secrets",
  "full",
]);

export const REDACTION_PROFILE_LABELS: Readonly<Record<RedactionProfile, string>> = Object.freeze({
  metadata_only: "仅元数据",
  summary_only: "仅摘要",
  masked_secrets: "隐藏密钥",
  full: "完整内容",
});

/** Rank order from most restrictive (0) to least restrictive (3). */
export const REDACTION_PROFILE_RANK: Readonly<Record<RedactionProfile, number>> = Object.freeze({
  metadata_only: 0,
  summary_only: 1,
  masked_secrets: 2,
  full: 3,
});

/** CLI alias map for `--redact <metadata|summary|masked|full>`. */
export const REDACTION_PROFILE_ALIASES: Readonly<Record<string, RedactionProfile>> = Object.freeze({
  metadata: "metadata_only",
  metadata_only: "metadata_only",
  summary: "summary_only",
  summary_only: "summary_only",
  masked: "masked_secrets",
  masked_secrets: "masked_secrets",
  full: "full",
});

/** Explicit field visibility contract shared by Cedar-to-CASL projection and `hostd` RedactionPipeline. */
export const REDACTION_PROFILE_FIELDS: Readonly<
  Record<RedactionProfile, { readonly allowed: readonly string[]; readonly denied: readonly string[] }>
> = Object.freeze({
  metadata_only: Object.freeze({
    allowed: Object.freeze(["id", "uri", "kind", "name", "status", "online", "updatedAt"]),
    denied: Object.freeze(["summary", "messages", "terminalRaw", "cwd", "env", "apiKeys", "tokens", "fileContents"]),
  }),
  summary_only: Object.freeze({
    allowed: Object.freeze(["id", "uri", "kind", "name", "status", "online", "updatedAt", "summary", "lastEvent"]),
    denied: Object.freeze(["messages", "terminalRaw", "cwd", "env", "apiKeys", "tokens", "fileContents"]),
  }),
  masked_secrets: Object.freeze({
    allowed: Object.freeze(["id", "uri", "kind", "name", "status", "online", "updatedAt", "summary", "lastEvent", "messages", "terminalRaw", "fileContents"]),
    denied: Object.freeze(["env", "apiKeys", "tokens", "privateKeys"]),
  }),
  full: Object.freeze({
    allowed: Object.freeze(["id", "uri", "kind", "name", "status", "online", "updatedAt", "summary", "lastEvent", "messages", "terminalRaw", "cwd", "fileContents"]),
    denied: Object.freeze([]),
  }),
});

/** Plaintext key names strictly forbidden in Relay share envelope payloads (zero-knowledge boundary). */
export const SHARE_FORBIDDEN_PLAINTEXT_FIELDS: readonly string[] = Object.freeze([
  "dek",
  "nodeDek",
  "plaintextDek",
  "privateKey",
  "dhPrivateKey",
  "signPrivateKey",
  "vaultSyncKey",
  "masterKey",
  "secretKey",
  "rawKey",
]);

/** Default capability ticket lifetime (15 minutes) for low-latency offline verification. */
export const SHARE_CAPABILITY_TICKET_TTL_MS = 15 * 60 * 1000;
/** Default maximum serialized size of a wrapped per-node DEK envelope. */
export const SHARE_MAX_ENVELOPE_BYTES = 16 * 1024;
/** Domain separation tags for HKDF & Ed25519 signing. */
export const SHARE_DEK_WRAP_INFO = "atmamis-share-node-dek-wrap-v1";
export const SHARE_TICKET_DOMAIN = "atmamis-share-cap-ticket-v1";

const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PRINCIPAL_RE = /^([A-Za-z0-9][A-Za-z0-9._-]{0,63}):([A-Za-z0-9][A-Za-z0-9._-]{0,95})$/;
const ASSISTANT_PREFIX = "assistant:";
const TTL_DURATION_RE = /^(\d+)(s|m|h|d)$/i;

export interface ParsedAssetUri {
  readonly uri: AssetUri;
  readonly kind: AssetNodeKind;
  readonly serverId: string;
  readonly accountId?: string;
  readonly deviceId?: string;
  readonly spaceId?: string;
  readonly leafId?: string;
}

export interface ParsedSharePrincipal {
  readonly uri: SharePrincipalUri;
  readonly serverId: string;
  readonly accountId: string;
}

function isSafeSegment(seg: string): boolean {
  return SEGMENT_RE.test(seg) && !seg.includes("..") && !seg.includes("/");
}

/** Validates and parses a 5-tier `asset://...` URI. Throws on malformed input or traversal. */
export function parseAssetUri(raw: string): ParsedAssetUri {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("asset://")) {
    throw new Error(`Invalid AssetUri (missing asset:// scheme): ${trimmed}`);
  }
  const body = trimmed.slice("asset://".length).replace(/\/+$/, "");
  const parts = body.split("/");
  if (parts.length < 1 || parts.length > 5) {
    throw new Error(`Invalid AssetUri segment count (${parts.length}): ${trimmed}`);
  }
  for (const part of parts) {
    if (!part || !isSafeSegment(part)) {
      throw new Error(`Invalid AssetUri segment "${part}": ${trimmed}`);
    }
  }
  const [serverId, accountId, deviceId, spaceId, leafId] = parts as [string, string?, string?, string?, string?];
  if (parts.length === 1) {
    return { uri: `asset://${serverId}` as AssetUri, kind: "server", serverId };
  }
  if (parts.length === 2) {
    return { uri: `asset://${serverId}/${accountId}` as AssetUri, kind: "account", serverId, accountId };
  }
  if (parts.length === 3) {
    if (deviceId!.startsWith(ASSISTANT_PREFIX)) {
      return {
        uri: `asset://${serverId}/${accountId}/${deviceId}` as AssetUri,
        kind: "assistant",
        serverId,
        accountId,
        leafId: deviceId!.slice(ASSISTANT_PREFIX.length),
      };
    }
    return {
      uri: `asset://${serverId}/${accountId}/${deviceId}` as AssetUri,
      kind: "device",
      serverId,
      accountId,
      deviceId,
    };
  }
  if (parts.length === 4) {
    return {
      uri: `asset://${serverId}/${accountId}/${deviceId}/${spaceId}` as AssetUri,
      kind: "space",
      serverId,
      accountId,
      deviceId,
      spaceId,
    };
  }
  const isAssistant = leafId!.startsWith(ASSISTANT_PREFIX);
  return {
    uri: `asset://${serverId}/${accountId}/${deviceId}/${spaceId}/${leafId}` as AssetUri,
    kind: isAssistant ? "assistant" : "agent",
    serverId,
    accountId,
    deviceId,
    spaceId,
    leafId: isAssistant ? leafId!.slice(ASSISTANT_PREFIX.length) : leafId,
  };
}

/** Builds a canonical validated `AssetUri` from typed segments. */
export function buildAssetUri(parts: {
  serverId: string;
  accountId?: string;
  deviceId?: string;
  spaceId?: string;
  agentId?: string;
  assistantId?: string;
}): AssetUri {
  const segs: string[] = [parts.serverId];
  if (parts.accountId) {
    segs.push(parts.accountId);
    if (parts.assistantId && !parts.deviceId) {
      segs.push(`${ASSISTANT_PREFIX}${parts.assistantId}`);
    } else if (parts.deviceId) {
      segs.push(parts.deviceId);
      if (parts.spaceId) {
        segs.push(parts.spaceId);
        if (parts.assistantId) segs.push(`${ASSISTANT_PREFIX}${parts.assistantId}`);
        else if (parts.agentId) segs.push(parts.agentId);
      }
    }
  }
  return parseAssetUri(`asset://${segs.join("/")}`).uri;
}

/** Returns the immediate parent `AssetUri`, or `null` for a `server` root. */
export function parentAssetUri(uri: AssetUri | string): AssetUri | null {
  const parsed = parseAssetUri(uri);
  const segs = parsed.uri.slice("asset://".length).split("/");
  if (segs.length <= 1) return null;
  return `asset://${segs.slice(0, -1).join("/")}` as AssetUri;
}

/** Returns true if `candidate` equals `ancestor` or lies strictly beneath it in the tree. */
export function isAssetUriDescendantOrEqual(candidate: string, ancestor: string): boolean {
  const c = parseAssetUri(candidate).uri;
  const a = parseAssetUri(ancestor).uri;
  return c === a || c.startsWith(`${a}/`);
}

/** Validates and parses a federated principal URI (`<serverId>:<accountId>`). */
export function parseSharePrincipal(raw: string): ParsedSharePrincipal {
  const trimmed = raw.trim();
  const match = PRINCIPAL_RE.exec(trimmed);
  if (!match || trimmed.includes("..")) {
    throw new Error(`Invalid SharePrincipalUri: ${trimmed}`);
  }
  return { uri: trimmed as SharePrincipalUri, serverId: match[1]!, accountId: match[2]! };
}

/** Builds a canonical federated principal URI. */
export function buildSharePrincipal(serverId: string, accountId: string): SharePrincipalUri {
  return parseSharePrincipal(`${serverId}:${accountId}`).uri;
}

/** Normalizes a CLI/UI redaction string into a canonical `RedactionProfile`. */
export function normalizeRedactionProfile(raw: string | undefined | null, fallback: RedactionProfile = "masked_secrets"): RedactionProfile {
  if (!raw) return fallback;
  const mapped = REDACTION_PROFILE_ALIASES[raw.trim().toLowerCase()];
  if (!mapped) {
    throw new Error(`Invalid redaction profile "${raw}". Expected metadata|summary|masked|full.`);
  }
  return mapped;
}

/** Returns the stricter (lower rank) of two redaction profiles. */
export function stricterRedactionProfile(a: RedactionProfile, b: RedactionProfile): RedactionProfile {
  return REDACTION_PROFILE_RANK[a] <= REDACTION_PROFILE_RANK[b] ? a : b;
}

/** Resolves a TTL string (`1h`, `24h`, `7d`, `30m`, or ISO-8601 datetime) into epoch ms. */
export function parseShareTtlMs(raw: string | undefined | null, nowMs: number = Date.now()): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "none" || trimmed === "never") return null;
  const dur = TTL_DURATION_RE.exec(trimmed);
  if (dur) {
    const n = Number(dur[1]);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`Invalid TTL duration: ${trimmed}`);
    const unit = dur[2]!.toLowerCase();
    const mult = unit === "s" ? 1_000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
    return nowMs + n * mult;
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid TTL timestamp "${trimmed}". Expected 1h|24h|7d or ISO-8601.`);
  }
  return parsed;
}

/** Converts a `AssetUri` into its Cedar entity reference (`{ type, id }`). */
export function assetUriToCedarEntity(uri: string): { type: string; id: string } {
  const p = parseAssetUri(uri);
  switch (p.kind) {
    case "server":
      return { type: "Atmamis::Server", id: p.serverId };
    case "account":
      return { type: "Atmamis::Account", id: `${p.serverId}:${p.accountId}` };
    case "device":
      return { type: "Atmamis::Device", id: p.deviceId! };
    case "space":
      return { type: "Atmamis::Space", id: `${p.deviceId}/${p.spaceId}` };
    case "agent":
      return { type: "Atmamis::Agent", id: `${p.deviceId}/${p.spaceId}/${p.leafId}` };
    case "assistant":
      return {
        type: "Atmamis::Assistant",
        id: p.spaceId ? `${p.deviceId}/${p.spaceId}/assistant:${p.leafId}` : `${p.accountId}/assistant:${p.leafId}`,
      };
  }
}

/** Persistent share grant record stored in `share_grants`. */
export interface ShareGrant {
  readonly grantId: string;
  readonly ownerPrincipal: SharePrincipalUri;
  readonly granteePrincipal: SharePrincipalUri;
  readonly effect: ShareEffect;
  readonly resourceUri: AssetUri;
  readonly actions: readonly ShareAction[];
  readonly role?: ShareRole;
  readonly redactionProfile: RedactionProfile;
  readonly minRevocationEpoch: number;
  readonly expiresAtMs: number | null;
  readonly cedarPolicyText: string;
  readonly reason?: string;
  readonly createdAtMs: number;
  readonly revokedAtMs: number | null;
}

/** Opaque per-node wrapped AES-256-GCM DEK envelope (X25519 + Ed25519 signed). */
export interface ShareKeyEnvelope {
  readonly version: 1;
  readonly grantId: string;
  readonly resourceUri: AssetUri;
  readonly keyEpoch: number;
  readonly granteeDeviceId: string;
  readonly granteeDhPublicKey: string;
  readonly granterSignPublicKey: string;
  readonly ephemeralDhPublicKey: string;
  readonly nonce: string;
  readonly ciphertext: string;
  readonly aad: string;
  readonly signature: string;
}

/** Short-lived Ed25519-signed capability ticket for zero-latency P2P/`hostd` checks. */
export interface ShareCapabilityTicket {
  readonly version: 1;
  readonly ticketId: string;
  readonly grantId: string;
  readonly ownerPrincipal: SharePrincipalUri;
  readonly granteePrincipal: SharePrincipalUri;
  readonly resourceUri: AssetUri;
  readonly actions: readonly ShareAction[];
  readonly redactionProfile: RedactionProfile;
  readonly revocationEpoch: number;
  readonly cedarPolicyHash: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly issuerPublicKey: string;
  readonly signature: string;
}

/** Isomorphic CASL `RawRule` shape compiled from effective Cedar decisions. */
export interface CaslRawRule {
  readonly action: string | readonly string[];
  readonly subject: string;
  readonly fields?: readonly string[];
  readonly conditions?: Readonly<Record<string, unknown>>;
  readonly inverted?: boolean;
  readonly reason?: string;
}

/** Diagnostic explanation returned by Cedar PDP `explain`. */
export interface ShareExplainResult {
  readonly decision: "ALLOW" | "DENY";
  readonly resourceUri: AssetUri;
  readonly principal: SharePrincipalUri;
  readonly action: ShareAction;
  readonly matchedPolicyIds: readonly string[];
  readonly inheritedFromUri: AssetUri | null;
  readonly blockedByUri: AssetUri | null;
  readonly redactionProfile: RedactionProfile;
  readonly revocationEpoch: number;
  readonly keyEpoch: number;
  readonly allowedFields: readonly string[];
  readonly deniedFields: readonly string[];
  readonly caslRules: readonly CaslRawRule[];
  readonly expiresAtMs: number | null;
}

/** Immutable audit event stored in `share_audit_log`. */
export interface ShareAuditEntry {
  readonly seq: number;
  readonly tsMs: number;
  readonly actorPrincipal: SharePrincipalUri;
  readonly eventKind: "grant" | "deny" | "revoke" | "rotate_keys" | "ticket_issued" | "access_denied";
  readonly grantId: string | null;
  readonly resourceUri: AssetUri;
  readonly cedarPolicyIds: readonly string[];
  readonly decision: "ALLOW" | "DENY" | "APPLIED";
  readonly detail?: string;
}

/** Hierarchical node representation rendered by the Luminous Topology Tree & `atma share tree`. */
export interface ShareTreeNodeSnapshot {
  readonly uri: AssetUri;
  readonly kind: AssetNodeKind;
  readonly label: string;
  readonly subtitle?: string;
  readonly online?: boolean;
  readonly parentUri: AssetUri | null;
  readonly effectiveDecision: "ALLOW" | "DENY" | "NONE";
  readonly explicitEffect: ShareEffect | null;
  readonly inheritedFromUri: AssetUri | null;
  readonly blockedByPolicyId: string | null;
  readonly grantId: string | null;
  readonly role: ShareRole;
  readonly actions: readonly ShareAction[];
  readonly redactionProfile: RedactionProfile;
  readonly expiresAtMs: number | null;
  readonly revocationEpoch: number;
  readonly keyEpoch: number;
  readonly children: readonly ShareTreeNodeSnapshot[];
}

/** Single staged change shown inside the reversible bottom confirmation pill. */
export interface ShareDiffChange {
  readonly uri: AssetUri;
  readonly label: string;
  readonly changeKind: "add_permit" | "remove_permit" | "add_forbid" | "remove_forbid" | "update_policy";
  readonly role?: ShareRole;
  readonly redactionProfile?: RedactionProfile;
  readonly expiresAtMs?: number | null;
}

/** Summary payload emitted by `share.diff` and the UI confirmation pill. */
export interface ShareDiffSummary {
  readonly peerPrincipal: SharePrincipalUri;
  readonly changes: readonly ShareDiffChange[];
  readonly headline: string;
}

/** Wire frames broadcast on revoke/update for sub-500ms stream termination. */
export type ShareServerFrame =
  | {
      readonly type: "share.revoked";
      readonly grantId: string;
      readonly ownerPrincipal: SharePrincipalUri;
      readonly granteePrincipal: SharePrincipalUri;
      readonly resourceUri: AssetUri;
      readonly revocationEpoch: number;
      readonly rotatedResources: readonly AssetUri[];
      readonly tsMs: number;
    }
  | {
      readonly type: "share.updated";
      readonly ownerPrincipal: SharePrincipalUri;
      readonly granteePrincipal: SharePrincipalUri;
      readonly revocationEpoch: number;
      readonly tsMs: number;
    };

export type ShareRpcRequest =
  | { readonly method: "share.tree"; readonly peer?: SharePrincipalUri; readonly effective?: boolean }
  | {
      readonly method: "share.grant";
      readonly resourceUri: AssetUri;
      readonly to: SharePrincipalUri;
      readonly role: ShareRole;
      readonly redactionProfile: RedactionProfile;
      readonly expiresAtMs?: number | null;
      readonly exclude?: readonly AssetUri[];
    }
  | { readonly method: "share.deny"; readonly resourceUri: AssetUri; readonly to: SharePrincipalUri; readonly reason?: string; readonly rotateKeys?: boolean }
  | { readonly method: "share.revoke"; readonly grantId: string; readonly rotateKeys?: boolean }
  | { readonly method: "share.explain"; readonly resourceUri: AssetUri; readonly as: SharePrincipalUri; readonly action?: ShareAction }
  | { readonly method: "share.list"; readonly direction?: "in" | "out" | "all"; readonly peer?: SharePrincipalUri; readonly activeOnly?: boolean }
  | { readonly method: "share.audit"; readonly sinceMs?: number; readonly grantId?: string; readonly peer?: SharePrincipalUri; readonly limit?: number };

/** Canonical JSON signing payload for `ShareCapabilityTicket`. */
function ticketSignPayload(ticket: Omit<ShareCapabilityTicket, "signature">): Uint8Array {
  const canonical = JSON.stringify({
    d: SHARE_TICKET_DOMAIN,
    v: ticket.version,
    tid: ticket.ticketId,
    gid: ticket.grantId,
    own: ticket.ownerPrincipal,
    grt: ticket.granteePrincipal,
    res: ticket.resourceUri,
    act: [...ticket.actions].sort(),
    red: ticket.redactionProfile,
    ep: ticket.revocationEpoch,
    ph: ticket.cedarPolicyHash,
    iat: ticket.issuedAtMs,
    exp: ticket.expiresAtMs,
    pub: ticket.issuerPublicKey,
  });
  return teaUtf8Encode(canonical);
}

/** Signs a short-lived Ed25519 capability ticket using a 32-byte Ed25519 seed. */
export function signShareCapabilityTicket(
  fields: Omit<ShareCapabilityTicket, "version" | "issuerPublicKey" | "signature">,
  issuerSeed32: Uint8Array,
): ShareCapabilityTicket {
  const issuerPublicKey = bytesToBase64Url(ed25519GetPublicKey(issuerSeed32));
  const unsigned: Omit<ShareCapabilityTicket, "signature"> = {
    version: 1,
    ...fields,
    issuerPublicKey,
  };
  const signature = bytesToBase64Url(ed25519Sign(ticketSignPayload(unsigned), issuerSeed32));
  return { ...unsigned, signature };
}

/** Pure offline verification of an Ed25519 `ShareCapabilityTicket` with TTL and epoch guards. */
export function verifyShareCapabilityTicket(
  ticket: ShareCapabilityTicket,
  opts: {
    readonly expectedIssuerPublicKey?: string;
    readonly minRevocationEpoch: number;
    readonly nowMs?: number;
    readonly requiredAction?: ShareAction;
  },
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (ticket.version !== 1) return { ok: false, reason: "unsupported_version" };
  const nowMs = opts.nowMs ?? Date.now();
  if (nowMs >= ticket.expiresAtMs) return { ok: false, reason: "ticket_expired" };
  if (ticket.revocationEpoch < opts.minRevocationEpoch) return { ok: false, reason: "revocation_epoch_stale" };
  if (opts.expectedIssuerPublicKey && ticket.issuerPublicKey !== opts.expectedIssuerPublicKey) {
    return { ok: false, reason: "issuer_mismatch" };
  }
  if (opts.requiredAction && !ticket.actions.includes(opts.requiredAction)) {
    return { ok: false, reason: "action_not_granted" };
  }
  let sigBytes: Uint8Array;
  let pubBytes: Uint8Array;
  try {
    sigBytes = base64UrlToBytes(ticket.signature);
    pubBytes = base64UrlToBytes(ticket.issuerPublicKey);
  } catch {
    return { ok: false, reason: "malformed_encoding" };
  }
  const { signature: _sig, ...unsigned } = ticket;
  if (!ed25519Verify(sigBytes, ticketSignPayload(unsigned), pubBytes)) {
    return { ok: false, reason: "invalid_signature" };
  }
  return { ok: true };
}

/** Wraps an independent per-node 32-byte `DEK_node` for a single grantee device using X25519 + AES-256-GCM + Ed25519. */
export function wrapNodeDekEnvelope(params: {
  readonly grantId: string;
  readonly resourceUri: AssetUri;
  readonly keyEpoch: number;
  readonly granteeDeviceId: string;
  readonly granteeDhPublicKey32: Uint8Array;
  readonly nodeDek32: Uint8Array;
  readonly granterSignSeed32: Uint8Array;
  readonly ephemeralDhPrivateKey32: Uint8Array;
  readonly nonce12: Uint8Array;
}): ShareKeyEnvelope {
  if (params.nodeDek32.length !== TEA_AES_KEY_BYTES) throw new RangeError("DEK_node must be 32 bytes");
  if (params.granteeDhPublicKey32.length !== TEA_X25519_KEY_BYTES) throw new RangeError("grantee X25519 pub must be 32 bytes");
  if (params.ephemeralDhPrivateKey32.length !== TEA_X25519_KEY_BYTES) throw new RangeError("ephemeral X25519 priv must be 32 bytes");
  if (params.nonce12.length !== TEA_AES_IV_BYTES) throw new RangeError("AES-256-GCM nonce must be 12 bytes");

  const ephemeralPub = x25519GetPublicKey(params.ephemeralDhPrivateKey32);
  const shared = x25519SharedSecret(params.ephemeralDhPrivateKey32, params.granteeDhPublicKey32);
  const aadStr = `${SHARE_DEK_WRAP_INFO}|${params.grantId}|${params.resourceUri}|${params.keyEpoch}|${params.granteeDeviceId}`;
  const aadBytes = teaUtf8Encode(aadStr);
  const wrapKey = hkdfSha256(shared, sha256(aadBytes), teaUtf8Encode(SHARE_DEK_WRAP_INFO), TEA_AES_KEY_BYTES);
  const ct = aes256GcmEncryptSync(wrapKey, params.nonce12, params.nodeDek32, aadBytes);
  const granterSignPub = bytesToBase64Url(ed25519GetPublicKey(params.granterSignSeed32));
  const granteeDhPublicKey = bytesToBase64Url(params.granteeDhPublicKey32);
  const ephemeralDhPublicKey = bytesToBase64Url(ephemeralPub);
  const nonce = bytesToBase64Url(params.nonce12);
  const ciphertext = bytesToBase64Url(ct);
  const aad = bytesToBase64Url(aadBytes);

  const signInput = teaUtf8Encode(
    JSON.stringify([1, params.grantId, params.resourceUri, params.keyEpoch, params.granteeDeviceId, granteeDhPublicKey, granterSignPub, ephemeralDhPublicKey, nonce, ciphertext, aad]),
  );
  const signature = bytesToBase64Url(ed25519Sign(signInput, params.granterSignSeed32));

  return {
    version: 1,
    grantId: params.grantId,
    resourceUri: params.resourceUri,
    keyEpoch: params.keyEpoch,
    granteeDeviceId: params.granteeDeviceId,
    granteeDhPublicKey,
    granterSignPublicKey: granterSignPub,
    ephemeralDhPublicKey,
    nonce,
    ciphertext,
    aad,
    signature,
  };
}

/** Verifies Ed25519 signature and unwraps a per-node `DEK_node` using the grantee device's X25519 private key. */
export function unwrapNodeDekEnvelope(
  envelope: ShareKeyEnvelope,
  params: {
    readonly granteeDeviceId: string;
    readonly granteeDhPrivateKey32: Uint8Array;
    readonly expectedGranterSignPublicKey: string;
    readonly expectedResourceUri: AssetUri;
    readonly expectedKeyEpoch?: number;
  },
): Uint8Array | null {
  if (envelope.version !== 1) return null;
  if (envelope.granteeDeviceId !== params.granteeDeviceId) return null;
  if (envelope.resourceUri !== params.expectedResourceUri) return null;
  if (envelope.granterSignPublicKey !== params.expectedGranterSignPublicKey) return null;
  if (params.expectedKeyEpoch !== undefined && envelope.keyEpoch !== params.expectedKeyEpoch) return null;

  try {
    const sig = base64UrlToBytes(envelope.signature);
    const granterPub = base64UrlToBytes(envelope.granterSignPublicKey);
    const signInput = teaUtf8Encode(
      JSON.stringify([
        envelope.version,
        envelope.grantId,
        envelope.resourceUri,
        envelope.keyEpoch,
        envelope.granteeDeviceId,
        envelope.granteeDhPublicKey,
        envelope.granterSignPublicKey,
        envelope.ephemeralDhPublicKey,
        envelope.nonce,
        envelope.ciphertext,
        envelope.aad,
      ]),
    );
    if (!ed25519Verify(sig, signInput, granterPub)) return null;

    const myPub = bytesToBase64Url(x25519GetPublicKey(params.granteeDhPrivateKey32));
    if (myPub !== envelope.granteeDhPublicKey) return null;

    const ephemeralPub = base64UrlToBytes(envelope.ephemeralDhPublicKey);
    const nonce = base64UrlToBytes(envelope.nonce);
    const ct = base64UrlToBytes(envelope.ciphertext);
    const aadBytes = base64UrlToBytes(envelope.aad);
    const expectedAad = `${SHARE_DEK_WRAP_INFO}|${envelope.grantId}|${envelope.resourceUri}|${envelope.keyEpoch}|${envelope.granteeDeviceId}`;
    if (teaUtf8Decode(aadBytes) !== expectedAad) return null;

    const shared = x25519SharedSecret(params.granteeDhPrivateKey32, ephemeralPub);
    const wrapKey = hkdfSha256(shared, sha256(aadBytes), teaUtf8Encode(SHARE_DEK_WRAP_INFO), TEA_AES_KEY_BYTES);
    const dek = aes256GcmDecryptSync(wrapKey, nonce, ct, aadBytes);
    if (!dek || dek.length !== TEA_AES_KEY_BYTES) return null;
    return dek;
  } catch {
    return null;
  }
}

/** Convenience helper returning the SHA-256 hex digest of a sorted Cedar policy set. */
export function hashCedarPolicySet(policyTexts: readonly string[]): string {
  const joined = [...policyTexts].sort().join("\n---\n");
  const digest = sha256(teaUtf8Encode(joined));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Checks if a Cedar policy text is non-empty and references the `Atmamis::` namespace. */
export function isValidCedarPolicySnippet(text: string): boolean {
  const trimmed = text.trim();
  return (trimmed.startsWith("permit") || trimmed.startsWith("forbid") || trimmed.startsWith("@id(")) && trimmed.includes("Atmamis::");
}
