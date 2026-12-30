/**
 * Persistent Scoped Recall Tombstone & Atomic Redaction Ledger for External Social Channels.
 *
 * Enforces all 4 recall invariants at the storage & runtime boundary:
 * 1. Tombstones are strictly scoped to `(channel, bindingId/connectorId, roomId, externalMessageId)`
 *    and persisted in SQLite across restarts & redeliveries (unrelated rooms/accounts never affected).
 * 2. Original inbound content, attachments, quotes, and thread snippets are immediately redacted
 *    while preserving already-sent historical assistant/owner replies verbatim.
 * 3. Pending approvals targeting a recalled message are immediately invalidated in both
 *    `social_phone_approvals` and `feishu_pending_approvals`, preventing post-recall sends.
 * 4. Out-of-order recalls (`recall-before`) silently store a redacted placeholder with zero generation.
 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { SocialPhoneChannel, SocialPhoneMessageAttachment } from "@herdr-pocket/protocol";

export const SOCIAL_PHONE_RECALLED_PLACEHOLDER = "[消息已撤回]";
export const SOCIAL_PHONE_RECALLED_STATUS_TAG = "已撤回";
export const SOCIAL_PHONE_RECALLED_APPROVAL_BY = "source_recalled";
export const SOCIAL_PHONE_RECALLED_APPROVAL_REASON = "原消息已撤回，该待确认回复已自动取消";

export const SOCIAL_PHONE_RECALL_SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS social_phone_recalled_messages (
    scope_key TEXT PRIMARY KEY,
    channel TEXT NOT NULL,
    binding_id TEXT NOT NULL,
    connector_id TEXT NOT NULL DEFAULT '',
    room_id TEXT NOT NULL,
    external_message_id TEXT NOT NULL,
    recall_type TEXT NOT NULL DEFAULT '',
    recalled_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_sp_recalled_binding
    ON social_phone_recalled_messages (channel, binding_id, room_id, external_message_id);
  CREATE INDEX IF NOT EXISTS idx_sp_recalled_connector
    ON social_phone_recalled_messages (channel, connector_id, room_id, external_message_id);
`;

export interface DecodedFeishuRecalledEvent {
  chatId: string;
  messageId: string;
  recallType?: string;
  recallTimeMs?: number;
}

export interface SocialPhoneRecallScope {
  channel: SocialPhoneChannel;
  bindingId?: string;
  connectorId?: string;
  roomId: string;
  externalMessageId: string;
}

function cleanStr(value: unknown, maxLen = 128): string {
  return typeof value === "string" ? value.trim().slice(0, maxLen) : "";
}

/** Decodes official Feishu `im.message.recalled_v1` event payload fields safely. */
export function decodeFeishuRecalledEvent(payload: Record<string, unknown>): DecodedFeishuRecalledEvent | null {
  const msgObj =
    payload.message && typeof payload.message === "object" && !Array.isArray(payload.message)
      ? (payload.message as Record<string, unknown>)
      : null;
  const chatId = cleanStr(payload.chat_id, 128) || cleanStr(msgObj?.chat_id, 128);
  const messageId = cleanStr(payload.message_id, 128) || cleanStr(msgObj?.message_id, 128);
  if (!chatId || !messageId) return null;
  const recallType = cleanStr(payload.recall_type, 64) || undefined;
  const rawTime = payload.recall_time;
  const parsedTime = typeof rawTime === "number" ? rawTime : typeof rawTime === "string" ? Number(rawTime) : NaN;
  const recallTimeMs = Number.isFinite(parsedTime) && parsedTime > 0 ? Math.trunc(parsedTime) : undefined;
  return {
    chatId,
    messageId,
    ...(recallType ? { recallType } : {}),
    ...(recallTimeMs !== undefined ? { recallTimeMs } : {}),
  };
}

export function buildSocialPhoneRecallScopeKey(scope: SocialPhoneRecallScope): string {
  const primaryId = (scope.bindingId?.trim() || scope.connectorId?.trim() || "default").trim();
  return `${scope.channel}\0${primaryId}\0${scope.roomId.trim()}\0${scope.externalMessageId.trim()}`;
}

export function isRecallTombstoneInTx(db: DatabaseSync, scope: SocialPhoneRecallScope): boolean {
  const roomId = scope.roomId.trim();
  const extId = scope.externalMessageId.trim();
  if (!roomId || !extId) return false;
  const bindingId = scope.bindingId?.trim() || "";
  const connectorId = scope.connectorId?.trim() || "";
  if (bindingId) {
    const byBinding = db
      .prepare(
        `SELECT 1 FROM social_phone_recalled_messages
         WHERE channel = ? AND binding_id = ? AND room_id = ? AND external_message_id = ?
         LIMIT 1`,
      )
      .get(scope.channel, bindingId, roomId, extId);
    if (byBinding) return true;
  }
  if (connectorId) {
    const byConn = db
      .prepare(
        `SELECT 1 FROM social_phone_recalled_messages
         WHERE channel = ? AND (connector_id = ? OR binding_id = ?) AND room_id = ? AND external_message_id = ?
         LIMIT 1`,
      )
      .get(scope.channel, connectorId, connectorId, roomId, extId);
    if (byConn) return true;
  }
  return false;
}

/** Inserts a quiet redacted placeholder when `im.message.recalled_v1` arrived before the original message. */
export function insertRecalledPlaceholderInTx(
  db: DatabaseSync,
  input: {
    threadId: string;
    assistantId: string;
    bindingId: string;
    channel: SocialPhoneChannel;
    roomId: string;
    senderId?: string;
    senderName: string;
    externalMessageId?: string;
    now: number;
  },
  refreshThreadStatusInTx: (threadId: string, now: number) => Record<string, unknown>,
): Record<string, unknown> {
  const id = `spm_${input.now.toString(36)}_${randomUUID().slice(0, 8)}`;
  const senderName = (input.senderName || "联系人").trim().slice(0, 96);
  db.prepare(
    `INSERT INTO social_phone_messages
      (id, thread_id, assistant_id, binding_id, channel, room_id, sender_kind, sender_id, sender_name,
       text, attachments_json, external_message_id, reply_to_message_id, quote, delivery_state, delivery_error, status_tag, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'external', ?, ?, ?, '[]', ?, NULL, NULL, NULL, NULL, ?, ?)`,
  ).run(
    id,
    input.threadId,
    input.assistantId,
    input.bindingId,
    input.channel,
    input.roomId,
    input.senderId?.trim() || null,
    senderName,
    SOCIAL_PHONE_RECALLED_PLACEHOLDER,
    input.externalMessageId ?? null,
    SOCIAL_PHONE_RECALLED_STATUS_TAG,
    input.now,
  );
  db.prepare(
    `UPDATE social_phone_threads
       SET snippet = CASE WHEN snippet = '' THEN ? ELSE snippet END,
           sender_summary = CASE WHEN sender_summary = '' THEN ? ELSE sender_summary END,
           updated_at = ?
     WHERE thread_id = ?`,
  ).run(SOCIAL_PHONE_RECALLED_PLACEHOLDER, senderName, input.now, input.threadId);
  refreshThreadStatusInTx(input.threadId, input.now);
  return db.prepare("SELECT * FROM social_phone_messages WHERE id = ?").get(id) as Record<string, unknown>;
}

/** Checks and invalidates an approval row inside a transaction if its target message was recalled. */
export function checkApprovalRecalledInTx(
  db: DatabaseSync,
  row: Record<string, unknown>,
  now: number,
  markFeishuConsumedInTx: (approvalId: string) => void,
  refreshThreadStatusInTx: (threadId: string, now: number) => void,
): boolean {
  const targetMsgId = typeof row.target_message_id === "string" ? row.target_message_id.trim() : "";
  const sourceRecalled =
    String(row.resolved_by ?? "") === SOCIAL_PHONE_RECALLED_APPROVAL_BY ||
    Boolean(
      targetMsgId &&
        isRecallTombstoneInTx(db, {
          channel: String(row.channel) as SocialPhoneChannel,
          bindingId: String(row.binding_id ?? ""),
          roomId: String(row.room_id ?? ""),
          externalMessageId: targetMsgId,
        }),
    );
  if (!sourceRecalled) return false;
  const state = String(row.state ?? "");
  const approvalId = String(row.approval_id ?? "");
  if (state === "pending" || state === "sending") {
    db.prepare(
      `UPDATE social_phone_approvals
         SET state = 'expired', version = version + 1, resolved_at = ?, resolved_by = ?,
             reason = ?, updated_at = ?
       WHERE approval_id = ?`,
    ).run(now, SOCIAL_PHONE_RECALLED_APPROVAL_BY, SOCIAL_PHONE_RECALLED_APPROVAL_REASON, now, approvalId);
    markFeishuConsumedInTx(approvalId);
    refreshThreadStatusInTx(String(row.thread_id), now);
  }
  return true;
}

/**
 * Atomically persists a scoped recall tombstone, redacts the original inbound message(s) in
 * `social_phone_messages` (preserving already-sent assistant/owner replies verbatim!), refreshes
 * thread snippets/unread/status, and invalidates pending approvals targeting the recalled message.
 */
export function applyMessageRecallInTx(
  db: DatabaseSync,
  input: {
    channel: SocialPhoneChannel;
    bindingId: string;
    connectorId?: string;
    roomId: string;
    externalMessageId: string;
    recallType?: string;
    now: number;
  },
  refreshThreadStatusInTx: (threadId: string, now: number) => void,
): { affectedThreadIds: string[]; invalidatedApprovalIds: string[] } {
  const bindingId = input.bindingId.trim() || input.connectorId?.trim() || "default";
  const connectorId = input.connectorId?.trim() || "";
  const roomId = input.roomId.trim();
  const extId = input.externalMessageId.trim();
  if (!roomId || !extId) return { affectedThreadIds: [], invalidatedApprovalIds: [] };

  const scopeKey = buildSocialPhoneRecallScopeKey({
    channel: input.channel,
    bindingId,
    connectorId,
    roomId,
    externalMessageId: extId,
  });
  db.prepare(
    `INSERT INTO social_phone_recalled_messages
      (scope_key, channel, binding_id, connector_id, room_id, external_message_id, recall_type, recalled_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(scope_key) DO UPDATE SET
       connector_id = CASE WHEN excluded.connector_id != '' THEN excluded.connector_id ELSE social_phone_recalled_messages.connector_id END,
       recall_type = CASE WHEN excluded.recall_type != '' THEN excluded.recall_type ELSE social_phone_recalled_messages.recall_type END`,
  ).run(scopeKey, input.channel, bindingId, connectorId, roomId, extId, input.recallType?.trim() || "", input.now);

  const bindingSet = [...new Set([bindingId, ...(connectorId ? [connectorId] : [])])];
  const placeholders = bindingSet.map(() => "?").join(",");

  const matchedRows = db
    .prepare(
      `SELECT id, thread_id, status_tag FROM social_phone_messages
       WHERE channel = ? AND binding_id IN (${placeholders}) AND room_id = ?
         AND external_message_id = ? AND sender_kind = 'external'`,
    )
    .all(input.channel, ...bindingSet, roomId, extId) as Array<{
    id: string;
    thread_id: string;
    status_tag: string | null;
  }>;

  const affectedThreadSet = new Set<string>();
  const newlyRedactedByThread = new Map<string, number>();
  for (const row of matchedRows) {
    affectedThreadSet.add(row.thread_id);
    if (row.status_tag !== SOCIAL_PHONE_RECALLED_STATUS_TAG &&
      db.prepare("DELETE FROM social_phone_unread WHERE thread_id = ? AND message_id = ?").run(row.thread_id, row.id).changes) {
      newlyRedactedByThread.set(row.thread_id, (newlyRedactedByThread.get(row.thread_id) ?? 0) + 1);
    }
    db.prepare(
      `UPDATE social_phone_messages
         SET text = ?, attachments_json = '[]', quote = NULL, delivery_state = NULL,
             delivery_error = NULL, status_tag = ?
       WHERE id = ?`,
    ).run(SOCIAL_PHONE_RECALLED_PLACEHOLDER, SOCIAL_PHONE_RECALLED_STATUS_TAG, row.id);
  }

  const pendingApprovals = db
    .prepare(
      `SELECT approval_id, thread_id FROM social_phone_approvals
       WHERE channel = ? AND binding_id IN (${placeholders}) AND room_id = ?
         AND target_message_id = ? AND state IN ('pending', 'sending')`,
    )
    .all(input.channel, ...bindingSet, roomId, extId) as Array<{
    approval_id: string;
    thread_id: string;
  }>;
  const invalidatedApprovalIds: string[] = [];
  for (const ap of pendingApprovals) {
    invalidatedApprovalIds.push(ap.approval_id);
    affectedThreadSet.add(ap.thread_id);
    db.prepare(
      `UPDATE social_phone_approvals
         SET state = 'expired', version = version + 1, resolved_at = ?, resolved_by = ?,
             reason = ?, updated_at = ?
       WHERE approval_id = ?`,
    ).run(
      input.now,
      SOCIAL_PHONE_RECALLED_APPROVAL_BY,
      SOCIAL_PHONE_RECALLED_APPROVAL_REASON,
      input.now,
      ap.approval_id,
    );
  }

  const feishuApprovalsTable = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'feishu_pending_approvals'")
    .get() as { name?: string } | undefined;
  if (feishuApprovalsTable?.name && input.channel === "feishu") {
    db.prepare(
      `UPDATE feishu_pending_approvals SET consumed = 1
       WHERE binding_id IN (${placeholders}) AND room_id = ? AND target_message_id = ? AND consumed = 0`,
    ).run(...bindingSet, roomId, extId);
  }

  for (const threadId of affectedThreadSet) {
    const latest = db
      .prepare(
        `SELECT sender_kind, sender_name, text, attachments_json FROM social_phone_messages
         WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(threadId) as
      | { sender_kind: string; sender_name: string; text: string; attachments_json: string }
      | undefined;
    const decUnread = newlyRedactedByThread.get(threadId) ?? 0;
    let nextSnippet = SOCIAL_PHONE_RECALLED_PLACEHOLDER;
    if (latest) {
      const cleanLatest = latest.text.replace(/\s+/g, " ").trim();
      if (cleanLatest) {
        nextSnippet = cleanLatest.slice(0, 88);
      } else {
        try {
          const atts = JSON.parse(latest.attachments_json || "[]") as SocialPhoneMessageAttachment[];
          if (Array.isArray(atts) && atts.length > 0) {
            const first = atts[0]!;
            const tag = first.kind === "image" ? "图片" : first.kind === "audio" ? "语音" : first.kind === "video" ? "视频" : "文件";
            nextSnippet = first.name ? `[${tag}] ${first.name}`.slice(0, 88) : `[${tag}]`;
          }
        } catch {
          nextSnippet = SOCIAL_PHONE_RECALLED_PLACEHOLDER;
        }
      }
    }
    const nextSender = latest ? (latest.sender_kind === "owner_takeover" ? "你代发" : latest.sender_name) : "";
    db.prepare(
      `UPDATE social_phone_threads
         SET snippet = ?, sender_summary = CASE WHEN ? != '' THEN ? ELSE sender_summary END,
             unread_count = MAX(0, unread_count - ?), updated_at = ?
       WHERE thread_id = ?`,
    ).run(nextSnippet, nextSender, nextSender, decUnread, input.now, threadId);
    refreshThreadStatusInTx(threadId, input.now);
  }

  return {
    affectedThreadIds: [...affectedThreadSet],
    invalidatedApprovalIds,
  };
}
