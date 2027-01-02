/**
 * SQLite schema DDL, sanitization helpers, and row mappers for `SocialPhoneStore`.
 *
 * Extracted to keep `socialPhoneStore.ts` focused and well under the 800-line ceiling.
 */
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  isSocialPhoneChannel,
  socialPhoneChannelLabel,
  type RpcErrorCode,
  type SocialPhoneApproval,
  type SocialPhoneApprovalResolution,
  type SocialPhoneMessage,
  type SocialPhoneMessageAttachment,
  type SocialPhoneThread,
} from "@herdr-pocket/protocol";
import type { Store } from "../store.ts";
import { sanitizeAvatarUrl } from "./feishuAvatarProfile.ts";
import { SOCIAL_PHONE_RECALL_SCHEMA_DDL } from "./feishuRecallAndContent.ts";

export const SQLITE_BUSY_TIMEOUT_MS = 5_000;
const SQLITE_BUSY_MAX_RETRIES = 16;
const SQLITE_BUSY_BASE_DELAY_MS = 4;
const SQLITE_BUSY_MAX_DELAY_MS = 60;
const RETRY_WAIT_ARRAY = new Int32Array(new SharedArrayBuffer(4));

export class SocialPhoneStoreError extends Error {
  readonly status: number;
  readonly code: RpcErrorCode;
  constructor(status: number, code: RpcErrorCode, message: string) {
    super(message);
    this.name = "SocialPhoneStoreError";
    this.status = status;
    this.code = code;
  }
}

export function isSqliteBusyError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err);
  return /SQLITE_BUSY|database is locked|database table is locked/i.test(msg);
}

let sqliteBusyRetryObserver: ((info: { retries: number; waitedMs: number; exhausted: boolean }) => void) | null = null;

/** Registers an optional Relay telemetry observer for `SQLITE_BUSY` retry stalls. */
export function setSqliteBusyRetryObserver(
  fn: ((info: { retries: number; waitedMs: number; exhausted: boolean }) => void) | null,
): void {
  sqliteBusyRetryObserver = fn;
}

export function withSqliteBusyRetry<T>(fn: () => T): T {
  let lastErr: unknown;
  let waitedMs = 0;
  for (let attempt = 0; attempt <= SQLITE_BUSY_MAX_RETRIES; attempt += 1) {
    try {
      const out = fn();
      if (attempt > 0) {
        try { sqliteBusyRetryObserver?.({ retries: attempt, waitedMs, exhausted: false }); } catch { /* ignore */ }
      }
      return out;
    } catch (err) {
      if (!isSqliteBusyError(err) || attempt === SQLITE_BUSY_MAX_RETRIES) {
        if (attempt > 0) {
          try { sqliteBusyRetryObserver?.({ retries: attempt, waitedMs, exhausted: isSqliteBusyError(err) }); } catch { /* ignore */ }
        }
        throw err;
      }
      lastErr = err;
      const delayMs = Math.min(SQLITE_BUSY_MAX_DELAY_MS, SQLITE_BUSY_BASE_DELAY_MS * (attempt + 1));
      waitedMs += delayMs;
      Atomics.wait(RETRY_WAIT_ARRAY, 0, 0, delayMs);
    }
  }
  throw lastErr;
}

export function resolveSocialPhoneDatabase(source: DatabaseSync | Store | string): { db: DatabaseSync; owned: boolean } {
  if (typeof source === "string") return { db: new DatabaseSync(source), owned: true };
  if (typeof (source as DatabaseSync).prepare === "function" && typeof (source as DatabaseSync).exec === "function") {
    return { db: source as DatabaseSync, owned: false };
  }
  const inner = source as unknown as { db?: DatabaseSync; database?: () => DatabaseSync };
  if (typeof inner.database === "function") return { db: inner.database(), owned: false };
  if (inner.db && typeof inner.db.prepare === "function") return { db: inner.db, owned: false };
  throw new Error("SocialPhoneStore requires a SQLite path, DatabaseSync, or Relay Store");
}

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function digestDraftText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 24);
}

export function sanitizeSocialPhoneAttachments(raw?: readonly SocialPhoneMessageAttachment[]): SocialPhoneMessageAttachment[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: SocialPhoneMessageAttachment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const kind = item.kind === "image" || item.kind === "file" || item.kind === "audio" || item.kind === "video" ? item.kind : "image";
    const id = typeof item.id === "string" && item.id.trim() ? item.id.trim().slice(0, 96) : `att_${randomUUID().slice(0, 10)}`;
    out.push({
      id,
      kind,
      ...(typeof item.mimeType === "string" && item.mimeType.trim() ? { mimeType: item.mimeType.trim().slice(0, 64) } : {}),
      ...(typeof item.url === "string" && item.url.trim() ? { url: item.url.trim().slice(0, 1024) } : {}),
      ...(typeof item.fileKey === "string" && item.fileKey.trim() ? { fileKey: item.fileKey.trim().slice(0, 256) } : {}),
      ...(typeof item.name === "string" && item.name.trim() ? { name: item.name.trim().slice(0, 128) } : {}),
      ...(typeof item.width === "number" && Number.isFinite(item.width) && item.width > 0 ? { width: Math.round(item.width) } : {}),
      ...(typeof item.height === "number" && Number.isFinite(item.height) && item.height > 0 ? { height: Math.round(item.height) } : {}),
      ...(typeof item.sizeBytes === "number" && Number.isFinite(item.sizeBytes) && item.sizeBytes >= 0 ? { sizeBytes: Math.round(item.sizeBytes) } : {}),
      ...(typeof item.caption === "string" && item.caption.trim() ? { caption: item.caption.trim().slice(0, 200) } : {}),
    });
    if (out.length >= 12) break;
  }
  return out;
}

export function summarizeSocialPhoneSnippet(text: string, attachments: readonly SocialPhoneMessageAttachment[]): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean) return clean.slice(0, 88);
  if (attachments.length > 0) {
    const imgCount = attachments.filter((a) => a.kind === "image").length;
    if (imgCount === attachments.length) {
      return imgCount === 1 ? "[图片]" : `[图片 x${imgCount}]`;
    }
    const first = attachments[0]!;
    const tag = first.kind === "image" ? "图片" : first.kind === "audio" ? "语音" : first.kind === "video" ? "视频" : "文件";
    return first.name ? `[${tag}] ${first.name}`.slice(0, 88) : `[${tag}]`;
  }
  return "";
}

export const SOCIAL_PHONE_SCHEMA_DDL = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};
  CREATE TABLE IF NOT EXISTS social_phone_threads (
    thread_id TEXT PRIMARY KEY,
    assistant_id TEXT NOT NULL,
    binding_id TEXT NOT NULL,
    connector_id TEXT NOT NULL DEFAULT '',
    channel TEXT NOT NULL,
    room_id TEXT NOT NULL,
    external_thread_id TEXT NOT NULL DEFAULT '',
    chat_type TEXT NOT NULL DEFAULT 'dm',
    title TEXT NOT NULL,
    avatar_url TEXT,
    sender_summary TEXT NOT NULL DEFAULT '',
    snippet TEXT NOT NULL DEFAULT '',
    unread_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'unreplied',
    taken_over INTEGER NOT NULL DEFAULT 0,
    taken_over_at INTEGER,
    taken_over_by TEXT,
    last_message_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_sp_threads_scope
    ON social_phone_threads (assistant_id, binding_id, channel, room_id, external_thread_id);
  CREATE INDEX IF NOT EXISTS idx_sp_threads_updated
    ON social_phone_threads (assistant_id, channel, last_message_at DESC);
  CREATE TABLE IF NOT EXISTS social_phone_messages (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    assistant_id TEXT NOT NULL,
    binding_id TEXT NOT NULL,
    channel TEXT NOT NULL,
    room_id TEXT NOT NULL,
    sender_kind TEXT NOT NULL,
    sender_id TEXT,
    sender_name TEXT NOT NULL,
    sender_avatar_url TEXT,
    text TEXT NOT NULL DEFAULT '',
    attachments_json TEXT NOT NULL DEFAULT '[]',
    external_message_id TEXT,
    reply_to_message_id TEXT,
    quote TEXT,
    delivery_state TEXT,
    delivery_error TEXT,
    status_tag TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_sp_messages_thread
    ON social_phone_messages (thread_id, created_at ASC);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_sp_messages_ext_dedup
    ON social_phone_messages (thread_id, external_message_id)
    WHERE external_message_id IS NOT NULL AND external_message_id != '';
  CREATE TABLE IF NOT EXISTS social_phone_approvals (
    approval_id TEXT PRIMARY KEY,
    source TEXT NOT NULL DEFAULT 'social_phone',
    thread_id TEXT NOT NULL,
    assistant_id TEXT NOT NULL,
    binding_id TEXT NOT NULL,
    channel TEXT NOT NULL,
    room_id TEXT NOT NULL,
    target_message_id TEXT,
    action_kind TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    content_digest TEXT NOT NULL,
    identity_line TEXT NOT NULL DEFAULT '',
    draft_text TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    expires_at INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',
    resolved_at INTEGER,
    resolved_by TEXT,
    delivery_state TEXT,
    external_message_id TEXT,
    final_text TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_sp_approvals_thread ON social_phone_approvals (thread_id, created_at DESC);
  CREATE TABLE IF NOT EXISTS social_phone_promotions (
    promotion_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    assistant_item_id TEXT NOT NULL,
    excerpt TEXT NOT NULL,
    promoted_by TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  ${SOCIAL_PHONE_RECALL_SCHEMA_DDL}
`;

export function ensureSocialPhoneAvatarColumns(db: DatabaseSync): void {
  const threadCols = new Set(
    (db.prepare("PRAGMA table_info(social_phone_threads)").all() as Array<{ name?: string }>).map((c) => String(c.name ?? "")),
  );
  if (!threadCols.has("avatar_url")) db.exec("ALTER TABLE social_phone_threads ADD COLUMN avatar_url TEXT");
  const msgCols = new Set(
    (db.prepare("PRAGMA table_info(social_phone_messages)").all() as Array<{ name?: string }>).map((c) => String(c.name ?? "")),
  );
  if (!msgCols.has("sender_avatar_url")) db.exec("ALTER TABLE social_phone_messages ADD COLUMN sender_avatar_url TEXT");
}

export function isGenericSocialPhoneTitle(title: string): boolean {
  const t = title.trim();
  if (!t) return true;
  return /^(?:(?:飞书|微信|QQ|钉钉|企微)(?:群聊|私聊|会话|群\s+\S+)|oc_[a-zA-Z0-9_-]+|ou_[a-zA-Z0-9_-]+)$/.test(t);
}

export function updateThreadPresentationInDb(
  db: DatabaseSync,
  input: { threadId: string; title?: string; avatarUrl?: string; now: number },
): void {
  const cleanTitle = input.title?.trim().slice(0, 128) || "";
  const cleanAvatar = sanitizeAvatarUrl(input.avatarUrl) || "";
  if (!cleanTitle && !cleanAvatar) return;
  if (cleanTitle && cleanAvatar) {
    db.prepare("UPDATE social_phone_threads SET title = ?, avatar_url = ?, updated_at = MAX(updated_at, ?) WHERE thread_id = ?")
      .run(cleanTitle, cleanAvatar, input.now, input.threadId);
  } else if (cleanTitle) {
    db.prepare("UPDATE social_phone_threads SET title = ?, updated_at = MAX(updated_at, ?) WHERE thread_id = ?")
      .run(cleanTitle, input.now, input.threadId);
  } else {
    db.prepare("UPDATE social_phone_threads SET avatar_url = ?, updated_at = MAX(updated_at, ?) WHERE thread_id = ?")
      .run(cleanAvatar, input.now, input.threadId);
  }
}

export function updateExternalSenderProfileInDb(
  db: DatabaseSync,
  input: {
    threadId: string;
    senderId: string;
    senderName?: string;
    senderAvatarUrl?: string;
    threadTitle?: string;
    threadAvatarUrl?: string;
    now: number;
  },
): void {
  const cleanAvatar = sanitizeAvatarUrl(input.senderAvatarUrl) || "";
  const cleanName = input.senderName?.trim().slice(0, 96) || "";
  if (cleanAvatar && cleanName) {
    db.prepare(
      `UPDATE social_phone_messages SET sender_avatar_url = ?, sender_name = CASE WHEN sender_name IN ('联系人', '外部用户', '未知用户') OR sender_name LIKE '群成员(%' THEN ? ELSE sender_name END WHERE thread_id = ? AND sender_kind = 'external' AND sender_id = ?`,
    ).run(cleanAvatar, cleanName, input.threadId, input.senderId);
  } else if (cleanAvatar) {
    db.prepare("UPDATE social_phone_messages SET sender_avatar_url = ? WHERE thread_id = ? AND sender_kind = 'external' AND sender_id = ?")
      .run(cleanAvatar, input.threadId, input.senderId);
  } else if (cleanName) {
    db.prepare(
      `UPDATE social_phone_messages SET sender_name = CASE WHEN sender_name IN ('联系人', '外部用户', '未知用户') OR sender_name LIKE '群成员(%' THEN ? ELSE sender_name END WHERE thread_id = ? AND sender_kind = 'external' AND sender_id = ?`,
    ).run(cleanName, input.threadId, input.senderId);
  }
  if (input.threadTitle || input.threadAvatarUrl) {
    updateThreadPresentationInDb(db, { threadId: input.threadId, title: input.threadTitle, avatarUrl: input.threadAvatarUrl, now: input.now });
  }
}

export function mapSocialPhoneMessageRow(r: Record<string, unknown>): SocialPhoneMessage {
  const ch = isSocialPhoneChannel(r.channel) ? r.channel : "feishu";
  const attachments = parseJsonSafe<SocialPhoneMessageAttachment[]>(r.attachments_json, []);
  const senderKind =
    r.sender_kind === "assistant" || r.sender_kind === "owner_takeover" ? r.sender_kind : "external";
  const deliveryState =
    r.delivery_state === "sent" || r.delivery_state === "failed" || r.delivery_state === "unverified"
      ? r.delivery_state
      : undefined;
  const senderAvatarUrl = typeof r.sender_avatar_url === "string" ? sanitizeAvatarUrl(r.sender_avatar_url) : undefined;
  return {
    id: String(r.id),
    threadId: String(r.thread_id),
    assistantId: String(r.assistant_id),
    bindingId: String(r.binding_id),
    channel: ch,
    roomId: String(r.room_id),
    senderKind,
    ...(typeof r.sender_id === "string" && r.sender_id ? { senderId: r.sender_id } : {}),
    senderName: String(r.sender_name ?? ""),
    ...(senderAvatarUrl ? { senderAvatarUrl } : {}),
    text: String(r.text ?? ""),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(typeof r.external_message_id === "string" && r.external_message_id ? { externalMessageId: r.external_message_id } : {}),
    ...(typeof r.reply_to_message_id === "string" && r.reply_to_message_id ? { replyToMessageId: r.reply_to_message_id } : {}),
    ...(typeof r.quote === "string" && r.quote ? { quote: r.quote } : {}),
    ...(deliveryState ? { deliveryState } : {}),
    ...(typeof r.delivery_error === "string" && r.delivery_error ? { deliveryError: r.delivery_error } : {}),
    ...(typeof r.status_tag === "string" && r.status_tag ? { statusTag: r.status_tag } : {}),
    createdAt: Number(r.created_at ?? 0),
  };
}

export function mapSocialPhoneApprovalRow(r: Record<string, unknown>): SocialPhoneApproval {
  const ch = isSocialPhoneChannel(r.channel) ? r.channel : "feishu";
  const state = String(r.state ?? "pending");
  const resolved: SocialPhoneApprovalResolution | undefined =
    state === "approved" || state === "edited_and_sent" || state === "rejected" || state === "expired" || state === "unverified"
      ? state
      : undefined;
  const deliveryState =
    r.delivery_state === "sent" || r.delivery_state === "failed" || r.delivery_state === "unverified"
      ? r.delivery_state
      : undefined;
  return {
    approvalId: String(r.approval_id),
    source: r.source === "feishu_pending" ? "feishu_pending" : "social_phone",
    threadId: String(r.thread_id),
    assistantId: String(r.assistant_id),
    bindingId: String(r.binding_id),
    channel: ch,
    roomId: String(r.room_id),
    ...(typeof r.target_message_id === "string" && r.target_message_id ? { targetMessageId: r.target_message_id } : {}),
    actionKind: String(r.action_kind ?? "group_reply_commitment"),
    version: Number(r.version ?? 1),
    contentDigest: String(r.content_digest ?? ""),
    identityLine: String(r.identity_line ?? ""),
    draftText: String(r.draft_text ?? ""),
    reason: String(r.reason ?? ""),
    expiresAt: Number(r.expires_at ?? 0),
    createdAt: Number(r.created_at ?? 0),
    ...(resolved ? { resolved } : {}),
    ...(typeof r.resolved_at === "number" ? { resolvedAt: r.resolved_at } : {}),
    ...(typeof r.resolved_by === "string" && r.resolved_by ? { resolvedBy: r.resolved_by } : {}),
    ...(deliveryState ? { deliveryState } : {}),
    ...(typeof r.external_message_id === "string" && r.external_message_id ? { externalMessageId: r.external_message_id } : {}),
    ...(typeof r.final_text === "string" && r.final_text ? { finalText: r.final_text } : {}),
  };
}

export function mapSocialPhoneThreadRow(
  r: Record<string, unknown>,
  messages: SocialPhoneMessage[],
  pendingApproval?: SocialPhoneApproval,
): SocialPhoneThread {
  const ch = isSocialPhoneChannel(r.channel) ? r.channel : "feishu";
  const title = String(r.title ?? "");
  const status =
    r.status === "replied" || r.status === "pending_approval" || r.status === "taken_over"
      ? r.status
      : "unreplied";
  const chatType = r.chat_type === "group" || r.chat_type === "thread" ? r.chat_type : "dm";
  const groupAvatarUrl = typeof r.avatar_url === "string" ? sanitizeAvatarUrl(r.avatar_url) : undefined;
  return {
    id: String(r.thread_id),
    assistantId: String(r.assistant_id),
    bindingId: String(r.binding_id),
    ...(typeof r.connector_id === "string" && r.connector_id ? { connectorId: r.connector_id } : {}),
    channel: ch,
    channelLabel: socialPhoneChannelLabel(ch),
    roomId: String(r.room_id),
    ...(typeof r.external_thread_id === "string" && r.external_thread_id ? { externalThreadId: r.external_thread_id } : {}),
    chatType,
    title,
    avatarInitial: (title.trim().slice(0, 1) || socialPhoneChannelLabel(ch).slice(0, 1)).toUpperCase(),
    ...(groupAvatarUrl ? { groupAvatarUrl } : {}),
    senderSummary: String(r.sender_summary ?? ""),
    snippet: String(r.snippet ?? ""),
    unreadCount: Number(r.unread_count ?? 0),
    status,
    takenOver: Number(r.taken_over ?? 0) !== 0,
    ...(typeof r.taken_over_at === "number" ? { takenOverAt: r.taken_over_at } : {}),
    ...(typeof r.taken_over_by === "string" && r.taken_over_by ? { takenOverBy: r.taken_over_by } : {}),
    lastMessageAt: Number(r.last_message_at ?? 0),
    updatedAt: Number(r.updated_at ?? 0),
    messages,
    ...(pendingApproval ? { pendingApproval } : {}),
  };
}
