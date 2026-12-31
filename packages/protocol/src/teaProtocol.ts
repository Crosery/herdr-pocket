/**
 * Shared wire contracts, named constants, and ephemeral invite link helpers for
 * Herdr Pocket Tea House (Experimental Multi-Device E2EE Social Network).
 */
import type { TeaSealedVaultEnvelope, TeaSenderKeyWrapEnvelope } from "./teaCrypto.ts";
import type { TeaDeviceGrantRequestRecord, TeaDeviceKeyGrantEnvelope } from "./teaDeviceGrant.ts";

/** Ephemeral single-use invite TTL: strictly 15 minutes. */
export const TEA_INVITE_TTL_MS = 15 * 60 * 1000;
/** Minimum allowed custom TTL for automated expiry testing (1 second). */
export const TEA_INVITE_MIN_TTL_MS = 1_000;
/** Offline encrypted mailbox retention on Relay: strictly 7 days. */
export const TEA_MESSAGE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Maximum encrypted ciphertext string length accepted per message (64 KiB). */
export const TEA_MAX_CIPHERTEXT_BYTES = 64 * 1024;
/** Maximum members in a Tea House group room. */
export const TEA_MAX_GROUP_MEMBERS = 64;
/** Default catch-up batch size for `sinceSeq` incremental sync. */
export const TEA_DEFAULT_CATCHUP_LIMIT = 200;
/** Hard upper bound for a single `sinceSeq` catch-up query. */
export const TEA_MAX_CATCHUP_LIMIT = 500;
/** Maximum display name length for a Tea House identity or group room title. */
export const TEA_MAX_TITLE_LEN = 60;
/** Maximum length of a user's personal Tea House status / signature line (`statusText`). */
export const TEA_MAX_STATUS_LEN = 80;
/** Maximum number of public capability / specialty tags advertised on a Tea House profile card. */
export const TEA_MAX_SPECIALTIES = 6;
/** Maximum length of a single specialty tag. */
export const TEA_MAX_SPECIALTY_LEN = 24;
/** Maximum length of a public Tea House bio / introduction line. */
export const TEA_MAX_BIO_LEN = 120;
/** Default specialty suggestions offered in the profile editor (free text is always allowed). */
export const TEA_SPECIALTY_PRESETS = [
  "前端与交互",
  "后端与接口",
  "部署与排障",
  "设计评审",
  "日常效率",
] as const;
/**
 * Display name assigned to a brand-new Tea House identity when the client did not supply one
 * and the Relay has no paired-device name to fall back to. The user edits it in「我的账号」.
 */
export const TEA_FALLBACK_DISPLAY_NAME = "新成员";
/** One-tap status suggestions offered by the「我的账号」card (free text is always allowed). */
export const TEA_STATUS_PRESETS = ["在线 · 专注开发中", "空闲可聊", "忙碌 · 稍后回复"] as const;
/**
 * Built-in companion portraits shipped by BOTH the desktop and mobile clients. A user's own
 * Tea House avatar is restricted to this allowlist so peers on any platform can render it
 * without fetching untrusted images.
 */
export const TEA_PROFILE_AVATAR_IDS = [
  "xiaoyang-color",
  "xiaoyang-night",
  "kuro-cat",
  "shiba-dev",
  "fox-architect",
  "panda-ops",
] as const;
export type TeaProfileAvatarId = (typeof TEA_PROFILE_AVATAR_IDS)[number];
/** Default account vault scope on a personal Relay. */
export const TEA_DEFAULT_ACCOUNT_ID = "default";
/** Forbidden plaintext fields that zero-knowledge Relay message endpoints must reject. */
export const TEA_FORBIDDEN_PLAINTEXT_FIELDS = [
  "text",
  "body",
  "content",
  "plaintext",
  "message",
  "plain",
] as const;

/** Maximum acceptable clock skew (5 minutes) for Ed25519-signed cross-Relay federation requests. */
export const TEA_FEDERATION_MAX_CLOCK_SKEW_MS = 300_000;
/** Replay-cache nonce retention TTL (10 minutes = 2x clock skew tolerance) in Relay SQLite. */
export const TEA_FEDERATION_NONCE_TTL_MS = 600_000;
/** Bounded HTTP timeout (10 seconds) for outbound cross-Relay federation requests. */
export const TEA_FEDERATION_HTTP_TIMEOUT_MS = 10_000;
/** Hard upper bound (192 KiB) for cross-Relay federation JSON request/response payloads. */
export const TEA_FEDERATION_MAX_BODY_BYTES = 192 * 1024;
/** Minimum per-room interval (2 seconds) between outbound federation pull catch-up requests. */
export const TEA_FEDERATION_PULL_COOLDOWN_MS = 2_000;
/** Background pull interval (3.5 seconds) while local viewer devices are online on a non-public Relay. */
export const TEA_FEDERATION_ACTIVE_POLL_INTERVAL_MS = 3_500;
/** Per-IP sliding window duration (60 seconds) for public federation endpoint rate limiting. */
export const TEA_FEDERATION_RATE_LIMIT_WINDOW_MS = 60_000;
/** Maximum requests per IP per minute on public federation endpoints. */
export const TEA_FEDERATION_RATE_LIMIT_MAX_REQUESTS = 120;
/** Upper bound on tracked client IP buckets in the in-memory federation rate limiter. */
export const TEA_FEDERATION_RATE_LIMIT_MAX_ENTRIES = 4_096;
/** Maximum concurrent outbound federation HTTP fan-out pushes per message or key update. */
export const TEA_FEDERATION_FANOUT_CONCURRENCY = 4;
/** Maximum federated rooms synchronized in a single background catch-up sweep. */
export const TEA_FEDERATION_MAX_SYNC_ROOMS = 32;
/**
 * Discovery retention window (7 days, matching offline ciphertext retention) for local/private
 * Relay Hub invite watches so a sleeping local Relay still discovers accepted friends and
 * pending encrypted messages after the 15-minute invite TTL expires.
 */
export const TEA_FEDERATION_HUB_WATCH_RETENTION_MS = TEA_MESSAGE_RETENTION_MS;
/** Standard lowercase HTTP header names carrying Ed25519 cross-Relay authentication metadata. */
export const TEA_FEDERATION_HEADERS = {
  pubKey: "x-tea-fed-pubkey",
  timestamp: "x-tea-fed-ts",
  nonce: "x-tea-fed-nonce",
  signature: "x-tea-fed-sig",
} as const;

export type TeaRoomKind = "dm" | "group";
export type TeaInviteKind = "dm" | "group";
export type TeaMessageKind = "dm" | "group" | "sender_key_dist";
export type TeaMemberRole = "owner" | "member";

export interface TeaPublicIdentity {
  identityId: string;
  accountId: string;
  displayName: string;
  avatarId?: string;
  /** User-authored personal status / signature line (empty or absent = none set). */
  statusText?: string;
  /** Privacy-safe public capability / specialty tags so peer assistants know who is good at what. */
  specialties?: string[];
  /** Privacy-safe short public profile bio / introduction. */
  bio?: string;
  /** Normalized HTTP(S) home Relay base URL when this identity belongs to a remote Relay. */
  homeRelayUrl?: string;
  signPublicKey: string;
  dhPublicKey: string;
  fingerprint: string;
  createdAt: number;
  updatedAt: number;
}

export interface TeaFederationDelegationCert {
  identityId: string;
  signPublicKey: string;
  relayFedSignPublicKey: string;
  homeRelayUrl?: string;
  issuedAt: number;
  signature: string;
}

export interface TeaFederationLocalInfo {
  federationSignPublicKey: string;
  publicBaseUrl: string;
  isLocalOrPrivate: boolean;
  federationHubUrl: string;
}

export interface TeaFederationConfigResponse {
  federationHubUrl: string;
  isLocalOrPrivate: boolean;
  publicBaseUrl: string;
  federationSignPublicKey: string;
}

export interface TeaDeviceVaultRecord extends TeaSealedVaultEnvelope {
  accountId: string;
  updatedAt: number;
}

/**
 * Non-sensitive metadata about an account's cloud Tea House vault returned by `GET /v1/tea/vault`.
 * Contains strictly counts and paired device display names — NEVER ciphertexts, tokens, or keys.
 */
export interface TeaVaultMeta {
  hasSocialData: boolean;
  peerCount: number;
  roomCount: number;
  groupCount?: number;
  messageCount: number;
  boundDeviceNames: string[];
}

export interface TeaVaultGetResponse extends TeaVaultMeta {
  vault: TeaDeviceVaultRecord | null; identity: TeaPublicIdentity | null;
  accountId?: string; staleDeviceBinding?: boolean;
}

export interface TeaIdentityResetResponse {
  ok: true;
  accountId: string;
  cleared: {
    identities: number;
    vaults: number;
    bindings: number;
    peers: number;
    rooms: number;
    roomMembers: number;
    messages: number;
    invites: number;
    consults: number;
  };
}

export interface TeaVaultSummaryText {
  isEmptyShell: boolean;
  deviceLabel: string;
  summaryLine: string;
}

/**
 * Formats non-sensitive cloud vault metadata into plain Chinese summary copy shared by Desktop & Mobile.
 * Fail-safe: when `meta` is null/undefined (e.g. older Relay), treats it as non-empty so confirmation is required.
 */
export function formatTeaVaultSummary(meta: TeaVaultMeta | null | undefined): TeaVaultSummaryText {
  const isEmptyShell = Boolean(meta && !meta.hasSocialData);
  const deviceLabel = meta?.boundDeviceNames?.length ? meta.boundDeviceNames.join("、") : "";
  if (isEmptyShell) {
    return {
      isEmptyShell: true,
      deviceLabel,
      summaryLine: deviceLabel
        ? `检测到你在「${deviceLabel}」开启过伙伴，目前暂无好友与聊天记录`
        : "检测到云端有一个空的伙伴记录，目前暂无好友与聊天记录",
    };
  }
  const parts: string[] = [];
  if (meta) {
    if (meta.peerCount > 0) parts.push(`${meta.peerCount} 位好友`);
    const groupCount = meta.groupCount !== undefined ? meta.groupCount : meta.roomCount;
    if (groupCount > 0) {
      parts.push(`${groupCount} 个群聊`);
    } else if (meta.peerCount === 0 && meta.roomCount > 0) {
      parts.push(`${meta.roomCount} 个会话`);
    }
    if (meta.messageCount > 0) parts.push(`${meta.messageCount} 条聊天记录`);
  }
  const countsSuffix = parts.length > 0 ? `（含 ${parts.join("、")}）` : "";
  return {
    isEmptyShell: false,
    deviceLabel,
    summaryLine: deviceLabel
      ? `已在 ${deviceLabel} 使用过伙伴${countsSuffix}`
      : `已在其他设备使用过伙伴${countsSuffix}`,
  };
}

export interface TeaPeerView {
  peerIdentityId: string;
  displayName: string;
  avatarId?: string;
  /** The peer's own personal status / signature line, as authored on their device. */
  statusText?: string;
  /** Privacy-safe public capability / specialty tags advertised by this peer. */
  specialties?: string[];
  /** Privacy-safe short public bio advertised by this peer. */
  bio?: string;
  /** Normalized HTTP(S) home Relay base URL when this peer lives on a remote Relay. */
  homeRelayUrl?: string;
  signPublicKey: string;
  dhPublicKey: string;
  fingerprint: string;
  pinned: boolean;
  status: string;
  createdAt: number;
  updatedAt: number;
}

export interface TeaRoomMemberView {
  identityId: string;
  displayName: string;
  avatarId?: string;
  specialties?: string[];
  bio?: string;
  /** Normalized HTTP(S) home Relay base URL when this member belongs to a remote Relay. */
  homeRelayUrl?: string;
  signPublicKey: string;
  dhPublicKey: string;
  fingerprint: string;
  role: TeaMemberRole;
  joinedAt: number;
  leftAt: number | null;
  keyEpoch: number;
  /** All active Sender Key wraps authored by this member addressed to the requesting member (epoch -> wrap + exact wrapped recipients). */
  senderKeyWraps?: Array<{
    keyEpoch: number;
    wrap: TeaSenderKeyWrapEnvelope;
    recipientIdentityIds: string[];
  }>;
}

export interface TeaRoomSummary {
  id: string;
  kind: TeaRoomKind;
  title: string;
  createdBy: string;
  lastSeq: number;
  createdAt: number;
  updatedAt: number;
  /** Normalized HTTP(S) Relay URL hosting the canonical federated room (if remote/hub-hosted). */
  originRelayUrl?: string;
  /** True when this room spans multiple Relays or uses a zero-knowledge rendezvous Relay. */
  federated?: boolean;
  members: TeaRoomMemberView[];
}

export interface TeaEncryptedMessageEnvelope {
  roomId: string;
  roomSeq: number;
  msgId: string;
  senderIdentityId: string;
  senderDeviceId: string;
  kind: TeaMessageKind;
  keyEpoch: number;
  nonce: string;
  ciphertext: string;
  signature: string;
  aad: string;
  createdAt: number;
  expiresAt: number;
}

export interface TeaDecryptedMessage {
  roomId: string;
  roomSeq: number;
  msgId: string;
  senderIdentityId: string;
  senderDeviceId: string;
  senderDisplayName: string;
  senderAvatarId?: string;
  kind: TeaMessageKind;
  keyEpoch: number;
  text: string;
  verified: boolean;
  decryptError?: string;
  createdAt: number;
}

export interface TeaInviteCreated {
  token: string;
  kind: TeaInviteKind;
  roomId?: string;
  roomTitle?: string;
  handshakeMac: string;
  createdAt: number;
  expiresAt: number;
  ttlMs: number;
  /** Public zero-knowledge rendezvous Relay URL when issued via a configured hub. */
  hubRelayUrl?: string;
  /** True when issued on a local/private Relay without a configured public rendezvous hub. */
  localOnlyWarning?: boolean;
  creator: TeaPublicIdentity;
}

export interface TeaInvitePreview {
  token: string;
  kind: TeaInviteKind;
  roomId?: string;
  roomTitle?: string;
  handshakeMac: string;
  createdAt: number;
  expiresAt: number;
  /** Normalized HTTP(S) Relay base URL hosting this invite. */
  homeRelayUrl?: string;
  /** Origin Relay's Ed25519 federation public key (returned by cross-Relay preview). */
  federationSignPublicKey?: string;
  creator: TeaPublicIdentity;
}

export interface TeaBootstrapResponse {
  identity: TeaPublicIdentity | null;
  peers: TeaPeerView[];
  rooms: TeaRoomSummary[];
}

export interface TeaCatchupResponse {
  roomId: string;
  messages: TeaEncryptedMessageEnvelope[];
  lastSeq: number;
  hasMore: boolean;
}

export type TeaRoomUpdateReason =
  | "created"
  | "member_joined"
  | "member_left"
  | "sender_key_rotated"
  | "peer_accepted";

export type TeaRelayEvent =
  | { kind: "vault_updated"; accountId: string; identityId: string; version: number; byDeviceId: string }
  | { kind: "identity_reset"; accountId: string; byDeviceId: string; resetAt: number }
  | { kind: "device_key_grant_requested"; grant: TeaDeviceGrantRequestRecord }
  | { kind: "device_key_grant_fulfilled"; requestId: string; envelope: TeaDeviceKeyGrantEnvelope }
  | { kind: "invite_consumed"; roomId: string; inviteKind: TeaInviteKind; peerIdentityId: string }
  | { kind: "peer_updated"; peerIdentityId: string; pinned: boolean }
  | { kind: "peer_removed"; peerIdentityId: string; roomId?: string }
  | { kind: "profile_updated"; identityId: string }
  | { kind: "peer_consult_request"; consultId: string; roomId: string; requesterIdentityId: string; requesterDisplayName: string; targetIdentityId: string; question: string; createdAt: number }
  | { kind: "peer_consult_reply"; consultId: string; roomId: string; requesterIdentityId: string; responderIdentityId: string; responderDisplayName: string; reply: string; repliedAt: number };

/**
 * Partial user profile update accepted by `PATCH /v1/tea/identity`. Omitted fields are kept;
 * at least one field must be present.
 */
export interface TeaProfilePatch {
  displayName?: string;
  statusText?: string;
  avatarId?: string;
  specialties?: string[];
  bio?: string;
}

export function normalizeTeaStatusText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/\s+/g, " ").slice(0, TEA_MAX_STATUS_LEN);
}

export function normalizeTeaBio(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/\s+/g, " ").slice(0, TEA_MAX_BIO_LEN);
}

export function normalizeTeaSpecialties(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  const items: string[] = Array.isArray(raw)
    ? raw.filter((x): x is string => typeof x === "string")
    : typeof raw === "string"
      ? raw.split(/[、,，·/|]+/)
      : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const clean = item.trim().replace(/\s+/g, " ").slice(0, TEA_MAX_SPECIALTY_LEN);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= TEA_MAX_SPECIALTIES) break;
  }
  return out;
}

export function isTeaProfileAvatarId(raw: unknown): raw is TeaProfileAvatarId {
  return typeof raw === "string" && (TEA_PROFILE_AVATAR_IDS as readonly string[]).includes(raw);
}

/**
 * Validates and normalizes a profile patch. Returns `null` when nothing valid would change
 * (empty patch, blank display name, or a non-allowlisted avatar).
 */
export function normalizeTeaProfilePatch(raw: unknown): TeaProfilePatch | null {
  if (!raw || typeof raw !== "object") return null;
  const src = raw as Record<string, unknown>;
  const out: TeaProfilePatch = {};
  if (src.displayName !== undefined) {
    const name = normalizeTeaTitle(src.displayName);
    if (!name) return null;
    out.displayName = name;
  }
  if (src.statusText !== undefined) {
    if (typeof src.statusText !== "string") return null;
    out.statusText = normalizeTeaStatusText(src.statusText);
  }
  if (src.avatarId !== undefined) {
    if (!isTeaProfileAvatarId(src.avatarId)) return null;
    out.avatarId = src.avatarId;
  }
  if (src.specialties !== undefined) {
    if (!Array.isArray(src.specialties) && typeof src.specialties !== "string") return null;
    out.specialties = normalizeTeaSpecialties(src.specialties) ?? [];
  }
  if (src.bio !== undefined) {
    if (typeof src.bio !== "string") return null;
    out.bio = normalizeTeaBio(src.bio);
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function normalizeTeaHouseEnabled(raw: unknown): boolean | undefined {
  if (typeof raw === "boolean") return raw;
  return undefined;
}

export function normalizeTeaTitle(raw: unknown, fallback = ""): string {
  if (typeof raw !== "string") return fallback;
  return raw.trim().replace(/\s+/g, " ").slice(0, TEA_MAX_TITLE_LEN);
}

export function normalizeTeaAccountId(raw: unknown): string {
  if (typeof raw !== "string") return TEA_DEFAULT_ACCOUNT_ID;
  const clean = raw.trim().replace(/[^A-Za-z0-9._-]/g, "").slice(0, 64);
  return clean || TEA_DEFAULT_ACCOUNT_ID;
}

export interface ParsedTeaInviteLink {
  token: string;
  handshakeKey?: string;
  relayBaseUrl?: string;
}

export interface ParsedTeaInviteLinkWithRelay {
  token: string;
  handshakeKey?: string;
  relayBaseUrl?: string;
}

/**
 * Normalizes an HTTP(S) Relay base URL to `<origin>[<pathPrefix>]` without trailing slashes,
 * rejecting non-HTTP(S) schemes and embedded credentials.
 */
export function normalizeTeaRelayBaseUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${cleanPath === "/" ? "" : cleanPath}`;
  } catch {
    return null;
  }
}

/** Compares two Relay base URLs after canonical origin + path normalization. */
export function isSameTeaRelayBaseUrl(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const na = normalizeTeaRelayBaseUrl(a);
  const nb = normalizeTeaRelayBaseUrl(b);
  return Boolean(na && nb && na === nb);
}

/** Extracts a clean lowercase hostname (no scheme, port, or path) for subtle UI display. */
export function extractTeaRelayHostname(raw: string | null | undefined): string | null {
  const normalized = normalizeTeaRelayBaseUrl(raw);
  if (!normalized) return null;
  try {
    const host = new URL(normalized).hostname.replace(/^\[|\]$/g, "").trim().toLowerCase();
    return host || null;
  } catch {
    return null;
  }
}

function isBlockedIpv4Octets(a: number, b: number, c: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function parseIpv6HextetsForLocalCheck(raw: string): number[] | null {
  let addr = raw.toLowerCase();
  const lastColon = addr.lastIndexOf(":");
  if (lastColon >= 0 && addr.includes(".")) {
    const v4Part = addr.slice(lastColon + 1);
    const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v4Part);
    if (!v4) return null;
    const octets = [Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4])];
    if (octets.some((n) => n > 255)) return null;
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const segs = part.split(":");
    const out: number[] = [];
    for (const seg of segs) {
      if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
      out.push(parseInt(seg, 16));
    }
    return out;
  };
  const left = parsePart(halves[0] ?? "");
  const right = halves.length === 2 ? parsePart(halves[1] ?? "") : [];
  if (!left || !right) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

/**
 * Runtime-agnostic check indicating whether a Relay base URL points to localhost, loopback,
 * link-local, or private intranet address space (non-reachable from the public internet).
 */
export function isLocalOrPrivateTeaRelayUrl(raw: string | null | undefined): boolean {
  const normalized = normalizeTeaRelayBaseUrl(raw);
  if (!normalized) return true;
  let host: string;
  try {
    host = new URL(normalized).hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").trim().toLowerCase();
  } catch {
    return true;
  }
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".lan") ||
    host.endsWith(".home") ||
    host.endsWith(".arpa")
  ) {
    return true;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    const c = Number(v4[3]);
    const d = Number(v4[4]);
    if (a > 255 || b > 255 || c > 255 || d > 255) return true;
    return isBlockedIpv4Octets(a, b, c);
  }
  if (host.includes(":")) {
    const clean = host.split("%")[0] ?? host;
    const h = parseIpv6HextetsForLocalCheck(clean);
    if (!h) return true;
    const [h0, h1, h2, h3, h4, h5, h6, h7] = h as [number, number, number, number, number, number, number, number];
    // Unspecified (::/128), loopback (::1/128), and deprecated IPv4-compatible IPv6 (::/96)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return true;
    // IPv4-mapped IPv6 (::ffff:0:0/96)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
      return isBlockedIpv4Octets((h6 >>> 8) & 0xff, h6 & 0xff, (h7 >>> 8) & 0xff);
    }
    // IPv4-translated IPv6 (::ffff:0:0:0/96)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) {
      return isBlockedIpv4Octets((h6 >>> 8) & 0xff, h6 & 0xff, (h7 >>> 8) & 0xff);
    }
    // NAT64 well-known prefix (64:ff9b::/96, non-BGP-routable synthesis prefix) & local-use (64:ff9b:1::/48)
    if (h0 === 0x0064 && h1 === 0xff9b) {
      if (h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return true;
      if (h2 === 0x0001) return true;
    }
    // Discard-only (100::/64)
    if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true;
    // 6to4 (2002::/16) carrying embedded private IPv4
    if (h0 === 0x2002 && isBlockedIpv4Octets((h1 >>> 8) & 0xff, h1 & 0xff, (h2 >>> 8) & 0xff)) return true;
    // Unique local (fc00::/7), link-local (fe80::/10), deprecated site-local (fec0::/10), multicast (ff00::/8)
    if ((h0 & 0xfe00) === 0xfc00) return true;
    if ((h0 & 0xffc0) === 0xfe80) return true;
    if ((h0 & 0xffc0) === 0xfec0) return true;
    if ((h0 & 0xff00) === 0xff00) return true;
  }
  return false;
}

/**
 * Builds an ephemeral Tea House invite link putting the client-only handshake secret `k`
 * strictly in the URL `#fragment` so it is never transmitted in HTTP paths or server logs.
 */
export function buildTeaInviteUrl(token: string, handshakeKey: string, webOrigin?: string): string {
  const safeToken = encodeURIComponent(token.trim());
  const safeKey = encodeURIComponent(handshakeKey.trim());
  if (webOrigin && /^https?:\/\//i.test(webOrigin)) {
    const base = webOrigin.replace(/\/+$/, "");
    return `${base}/?teaInvite=${safeToken}#k=${safeKey}`;
  }
  return `herdr://tea/invite/${safeToken}#k=${safeKey}`;
}

/**
 * Builds a custom-scheme Tea House deep link preserving the originating Relay base URL in
 * `?relay=` (whenever valid HTTP(S)) while keeping `#k=` strictly in the client-only fragment.
 */
export function buildTeaDeepLinkUrl(
  token: string,
  handshakeKey?: string,
  relayBaseUrl?: string,
  scheme: "herdrpocket" | "herdr" = "herdrpocket",
): string {
  const safeToken = encodeURIComponent(token.trim());
  const normalizedRelay = normalizeTeaRelayBaseUrl(relayBaseUrl);
  const query = normalizedRelay ? `?relay=${encodeURIComponent(normalizedRelay)}` : "";
  const cleanKey = typeof handshakeKey === "string" ? handshakeKey.trim() : "";
  const frag = cleanKey ? `#k=${encodeURIComponent(cleanKey)}` : "";
  return `${scheme}://tea/invite/${safeToken}${query}${frag}`;
}

/**
 * Extracts and normalizes the originating HTTP(S) Relay base URL from any Tea House invite link,
 * or returns `null` when the link carries no Relay origin (e.g. bare token or legacy deep link).
 */
export function extractTeaInviteRelayBaseUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /^[A-Za-z0-9_-]{12,96}$/.test(trimmed)) return null;

  const hashIdx = trimmed.indexOf("#");
  const beforeHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;

  const schemeMatch = /^(?:herdrpocket|herdr):\/\/tea\/invite\/[A-Za-z0-9_-]{12,96}\/?(?:\?(.*))?$/i.exec(beforeHash);
  if (schemeMatch) {
    const queryStr = schemeMatch[1];
    if (!queryStr) return null;
    const relayParam = new URLSearchParams(queryStr).get("relay");
    return normalizeTeaRelayBaseUrl(relayParam);
  }

  try {
    const url = new URL(beforeHash);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const explicitRelay = normalizeTeaRelayBaseUrl(url.searchParams.get("relay"));
    if (explicitRelay) return explicitRelay;

    const pathMatch = /^(.*?)(?:\/|^)tea(?:\/invite)?\/([A-Za-z0-9_-]{12,96})\/?$/i.exec(url.pathname);
    if (pathMatch) {
      const prefix = (pathMatch[1] ?? "").replace(/\/+$/, "");
      return normalizeTeaRelayBaseUrl(`${url.origin}${prefix}`);
    }

    const queryToken = url.searchParams.get("teaInvite")?.trim();
    if (queryToken && /^[A-Za-z0-9_-]{12,96}$/.test(queryToken)) {
      const cleanPath = url.pathname.replace(/\/+$/, "");
      return normalizeTeaRelayBaseUrl(`${url.origin}${cleanPath}`);
    }

    const hashPart = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : "";
    if (hashPart) {
      const hashParams = new URLSearchParams(hashPart);
      const teaInHash = (hashParams.get("tea") ?? hashParams.get("teaInvite"))?.trim();
      if (teaInHash && /^[A-Za-z0-9_-]{12,96}$/.test(teaInHash)) {
        const cleanPath = url.pathname.replace(/\/+$/, "");
        return normalizeTeaRelayBaseUrl(`${url.origin}${cleanPath}`);
      }
    }
  } catch {
    return null;
  }
  return null;
}

function attachNonEnumerableRelayBaseUrl(
  parsed: ParsedTeaInviteLink,
  relayBaseUrl: string | null,
): ParsedTeaInviteLink {
  if (relayBaseUrl) {
    Object.defineProperty(parsed, "relayBaseUrl", {
      value: relayBaseUrl,
      enumerable: false,
      configurable: true,
      writable: false,
    });
  }
  return parsed;
}

/**
 * Parses any Tea House invite link or bare invite token:
 * - `https://example.com/tea/invite/<token>#k=<secret>` (and sub-path prefixes)
 * - `https://example.com/?teaInvite=<token>#k=<secret>`
 * - `https://example.com/#tea=<token>&k=<secret>`
 * - `herdrpocket://tea/invite/<token>[?relay=<encoded>]#k=<secret>`
 * - `herdr://tea/invite/<token>[?relay=<encoded>]#k=<secret>`
 * - bare token `t_...`
 *
 * Preserves the exact enumerable `{ token, handshakeKey? }` shape for legacy callers while exposing
 * `relayBaseUrl` non-enumerably; prefer `parseTeaInviteLinkWithRelay` when serializing `relayBaseUrl`.
 */
export function parseTeaInviteLink(raw: string): ParsedTeaInviteLink | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Bare token (no URL scheme/slash)
  if (/^[A-Za-z0-9_-]{12,96}$/.test(trimmed)) {
    return { token: trimmed };
  }

  let hashPart = "";
  let beforeHash = trimmed;
  const hashIdx = trimmed.indexOf("#");
  if (hashIdx >= 0) {
    beforeHash = trimmed.slice(0, hashIdx);
    hashPart = trimmed.slice(hashIdx + 1);
  }

  let handshakeKey: string | undefined;
  let hashToken: string | undefined;
  if (hashPart) {
    const hashParams = new URLSearchParams(hashPart);
    const k = hashParams.get("k")?.trim();
    if (k && /^[A-Za-z0-9_-]{8,128}$/.test(k)) {
      handshakeKey = k;
    }
    const teaInHash = (hashParams.get("tea") ?? hashParams.get("teaInvite"))?.trim();
    if (teaInHash && /^[A-Za-z0-9_-]{12,96}$/.test(teaInHash)) {
      hashToken = teaInHash;
    }
  }

  const relayBaseUrl = extractTeaInviteRelayBaseUrl(trimmed);

  // Custom schemes: herdrpocket://tea/invite/<token> or herdr://tea/invite/<token>
  const schemeMatch = /^(?:herdrpocket|herdr):\/\/tea\/invite\/([A-Za-z0-9_-]{12,96})\/?(?:\?.*)?$/i.exec(beforeHash);
  if (schemeMatch) {
    return attachNonEnumerableRelayBaseUrl(
      { token: schemeMatch[1]!, ...(handshakeKey ? { handshakeKey } : {}) },
      relayBaseUrl,
    );
  }

  // HTTP/HTTPS URL with ?teaInvite=<token>, .../tea/invite/<token>, .../tea/<token>, or #tea=<token>
  try {
    const url = new URL(beforeHash);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const queryToken = url.searchParams.get("teaInvite")?.trim();
    if (queryToken && /^[A-Za-z0-9_-]{12,96}$/.test(queryToken)) {
      return attachNonEnumerableRelayBaseUrl(
        { token: queryToken, ...(handshakeKey ? { handshakeKey } : {}) },
        relayBaseUrl,
      );
    }
    const pathMatch = /(?:^|\/)tea(?:\/invite)?\/([A-Za-z0-9_-]{12,96})\/?$/i.exec(url.pathname);
    if (pathMatch) {
      return attachNonEnumerableRelayBaseUrl(
        { token: pathMatch[1]!, ...(handshakeKey ? { handshakeKey } : {}) },
        relayBaseUrl,
      );
    }
    if (hashToken) {
      return attachNonEnumerableRelayBaseUrl(
        { token: hashToken, ...(handshakeKey ? { handshakeKey } : {}) },
        relayBaseUrl,
      );
    }
  } catch {
    return null;
  }

  return null;
}

/**
 * Parses a Tea House invite link and returns an enumerable `{ token, handshakeKey?, relayBaseUrl? }`
 * object for cross-Relay routing and deep-link propagation.
 */
export function parseTeaInviteLinkWithRelay(raw: string): ParsedTeaInviteLinkWithRelay | null {
  const base = parseTeaInviteLink(raw);
  if (!base) return null;
  const relayBaseUrl = extractTeaInviteRelayBaseUrl(raw);
  return {
    token: base.token,
    ...(base.handshakeKey ? { handshakeKey: base.handshakeKey } : {}),
    ...(relayBaseUrl ? { relayBaseUrl } : {}),
  };
}

/** Deterministic DM room ID derived from two sorted Tea House identity IDs. */
export function deterministicTeaDmRoomId(idA: string, idB: string): string {
  const [first, second] = idA <= idB ? [idA, idB] : [idB, idA];
  return `dm_${first}__${second}`;
}
