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

export function withSqliteBusyRetry<T>(fn: () => T): T {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= SQLITE_BUSY_MAX_RETRIES; attempt += 1) {
    try {
      return fn();
    } catch (err) {
      if (!isSqliteBusyError(err) || attempt === SQLITE_BUSY_MAX_RETRIES) throw err;
      lastErr = err;
      Atomics.wait(RETRY_WAIT_ARRAY, 0, 0, Math.min(SQLITE_BUSY_MAX_DELAY_MS, SQLITE_BUSY_BASE_DELAY_MS * (attempt + 1)));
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

export function mapSocialPhoneMessageRow(r: Record<string, unknown>): SocialPhoneMessage {
  const ch = isSocialPhoneChannel(r.channel) ? r.channel : "feishu";
  const attachments = parseJsonSafe<SocialPhoneMessageAttachment[]>(r.attachments_json, []);
  const senderKind =
    r.sender_kind === "assistant" || r.sender_kind === "owner_takeover" ? r.sender_kind : "external";
  const deliveryState =
    r.delivery_state === "sent" || r.delivery_state === "failed" || r.delivery_state === "unverified"
      ? r.delivery_state
      : undefined;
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
