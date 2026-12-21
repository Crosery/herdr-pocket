/**
 * Shared wire contracts, named constants, and ephemeral invite link helpers for
 * Herdr Pocket Tea House (Experimental Multi-Device E2EE Social Network).
 */
import type { TeaSealedVaultEnvelope, TeaSenderKeyWrapEnvelope } from "./teaCrypto.ts";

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
  signPublicKey: string;
  dhPublicKey: string;
  fingerprint: string;
  createdAt: number;
  updatedAt: number;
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
  vault: TeaDeviceVaultRecord | null;
  identity: TeaPublicIdentity | null;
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
        ? `检测到你在「${deviceLabel}」开启过茶话会，目前暂无好友与聊天记录`
        : "检测到云端有一个空的茶话会记录，目前暂无好友与聊天记录",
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
      ? `已在 ${deviceLabel} 初始化过茶话会${countsSuffix}`
      : `已在其他设备初始化过茶话会${countsSuffix}`,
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
  | { kind: "invite_consumed"; roomId: string; inviteKind: TeaInviteKind; peerIdentityId: string }
  | { kind: "peer_updated"; peerIdentityId: string; pinned: boolean }
  | { kind: "peer_removed"; peerIdentityId: string; roomId?: string }
  | { kind: "profile_updated"; identityId: string }
  | {
      kind: "peer_consult_request";
      consultId: string;
      roomId: string;
      requesterIdentityId: string;
      requesterDisplayName: string;
      targetIdentityId: string;
      question: string;
      createdAt: number;
    }
  | {
      kind: "peer_consult_reply";
      consultId: string;
      roomId: string;
      requesterIdentityId: string;
      responderIdentityId: string;
      responderDisplayName: string;
      reply: string;
      repliedAt: number;
    };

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
 * Parses any Tea House invite link or bare invite token:
 * - `https://example.com/tea/invite/<token>#k=<secret>` (and sub-path prefixes)
 * - `https://example.com/?teaInvite=<token>#k=<secret>`
 * - `https://example.com/#tea=<token>&k=<secret>`
 * - `herdrpocket://tea/invite/<token>#k=<secret>`
 * - `herdr://tea/invite/<token>#k=<secret>`
 * - bare token `t_...`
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

  // Custom schemes: herdrpocket://tea/invite/<token> or herdr://tea/invite/<token>
  const schemeMatch = /^(?:herdrpocket|herdr):\/\/tea\/invite\/([A-Za-z0-9_-]{12,96})\/?(?:\?.*)?$/i.exec(beforeHash);
  if (schemeMatch) {
    return { token: schemeMatch[1]!, ...(handshakeKey ? { handshakeKey } : {}) };
  }

  // HTTP/HTTPS URL with ?teaInvite=<token>, .../tea/invite/<token>, .../tea/<token>, or #tea=<token>
  try {
    const url = new URL(beforeHash);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const queryToken = url.searchParams.get("teaInvite")?.trim();
    if (queryToken && /^[A-Za-z0-9_-]{12,96}$/.test(queryToken)) {
      return { token: queryToken, ...(handshakeKey ? { handshakeKey } : {}) };
    }
    const pathMatch = /(?:^|\/)tea(?:\/invite)?\/([A-Za-z0-9_-]{12,96})\/?$/i.exec(url.pathname);
    if (pathMatch) {
      return { token: pathMatch[1]!, ...(handshakeKey ? { handshakeKey } : {}) };
    }
    if (hashToken) {
      return { token: hashToken, ...(handshakeKey ? { handshakeKey } : {}) };
    }
  } catch {
    return null;
  }

  return null;
}

/** Deterministic DM room ID derived from two sorted Tea House identity IDs. */
export function deterministicTeaDmRoomId(idA: string, idB: string): string {
  const [first, second] = idA <= idB ? [idA, idB] : [idB, idA];
  return `dm_${first}__${second}`;
}
