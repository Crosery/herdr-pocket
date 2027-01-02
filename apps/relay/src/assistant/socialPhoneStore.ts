/**
 * SQLite WAL-backed isolated store for the Assistant External IM Phone ("助理的手机").
 *
 * Isolation & Integrity Invariants:
 * - Threads & messages live exclusively in `social_phone_threads` and `social_phone_messages`,
 *   partitioned by `(assistant_id, binding_id, channel, room_id, external_thread_id)`.
 * - NEVER writes to `assistant_items`, main model context, or `assistant_memories`.
 * - Pure-image/media messages (`text === ""` with non-empty `attachments`) are persisted cleanly.
 * - `unread_count` is decoupled from `status` (`unreplied | replied | pending_approval | taken_over`).
 * - Takeover (`taken_over`) persists across restarts so auto-reply stays paused per thread.
 * - Approval resolution uses atomic SQLite `BEGIN IMMEDIATE` CAS unified with `feishu_pending_approvals`.
 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildSocialPhoneThreadKey,
  socialPhoneChannelLabel,
  type SocialPhoneApproval,
  type SocialPhoneApprovalResolution,
  type SocialPhoneChannel,
  type SocialPhoneDeliveryState,
  type SocialPhoneMessage,
  type SocialPhoneMessageAttachment,
  type SocialPhoneThread,
  type SocialPhoneThreadStatus,
} from "@herdr-pocket/protocol";
import type { Store } from "../store.ts";
import {
  SOCIAL_PHONE_RECALLED_STATUS_TAG,
  applyMessageRecallInTx,
  checkApprovalRecalledInTx,
  insertRecalledPlaceholderInTx,
  isRecallTombstoneInTx,
  type SocialPhoneRecallScope,
} from "./feishuRecallLedger.ts";
import {
  SOCIAL_PHONE_SCHEMA_DDL, SocialPhoneStoreError, digestDraftText, ensureSocialPhoneAvatarColumns,
  isGenericSocialPhoneTitle, mapSocialPhoneApprovalRow, mapSocialPhoneMessageRow, resolveSocialPhoneDatabase,
  sanitizeSocialPhoneAttachments, summarizeSocialPhoneSnippet, updateExternalSenderProfileInDb,
  updateThreadPresentationInDb, withSqliteBusyRetry,
} from "./socialPhoneStoreSchema.ts";

export { SocialPhoneStoreError } from "./socialPhoneStoreSchema.ts";

import {
  acknowledgePhoneMessages, ensurePhoneUnreadLedger, hydratePhoneRoom, phoneRooms,
  PHONE_MESSAGE_PAGE, remainingPhoneRooms, type PhoneThreadFilter,
} from "./socialPhonePages.ts";

export interface RecordSocialPhoneMessageInput {
  threadId?: string;
  assistantId?: string;
  bindingId?: string;
  connectorId?: string;
  channel: SocialPhoneChannel;
  roomId: string;
  externalThreadId?: string;
  chatType?: "group" | "dm" | "thread"; title?: string; avatarUrl?: string;
  senderKind: "external" | "assistant" | "owner_takeover";
  senderId?: string; senderName: string; senderAvatarUrl?: string; text?: string;
  attachments?: SocialPhoneMessageAttachment[];
  externalMessageId?: string;
  replyToMessageId?: string;
  quote?: string;
  deliveryState?: SocialPhoneDeliveryState;
  /** Internal processing state for inbound messages so failed attempts remain retryable across restarts. */
  inboundPending?: boolean;
  deliveryError?: string;
  statusTag?: string;
  createdAt?: number;
  setTakenOver?: boolean;
  takenOverBy?: string;
}

export interface CreateSocialPhoneApprovalInput {
  approvalId?: string;
  source?: "feishu_pending" | "social_phone";
  threadId?: string;
  assistantId?: string;
  bindingId: string;
  connectorId?: string;
  channel: SocialPhoneChannel;
  roomId: string;
  externalThreadId?: string;
  chatType?: "group" | "dm" | "thread";
  title?: string;
  targetMessageId?: string;
  actionKind: string;
  identityLine?: string;
  draftText: string;
  reason: string;
  expiresAt?: number;
  ttlMs?: number;
  createdAt?: number;
}

export interface ClaimApprovalResult {
  claimed: boolean;
  idempotent?: boolean;
  approval: SocialPhoneApproval;
}

export interface SocialPhonePromotionRecord {
  promotionId: string;
  threadId: string;
  assistantItemId: string;
  excerpt: string;
  promotedBy: string;
  createdAt: number;
}

export class SocialPhoneStore {
  private readonly db: DatabaseSync;
  private readonly owned: boolean;
  private readonly now: () => number;
  private txDepth = 0;

  constructor(source: DatabaseSync | Store | string, opts: { now?: () => number } = {}) {
    const resolved = resolveSocialPhoneDatabase(source);
    this.db = resolved.db;
    this.owned = resolved.owned;
    this.now = opts.now ?? Date.now;
    withSqliteBusyRetry(() => { this.db.exec(SOCIAL_PHONE_SCHEMA_DDL); ensureSocialPhoneAvatarColumns(this.db); });
    this.atomic(() => ensurePhoneUnreadLedger(this.db, SOCIAL_PHONE_RECALLED_STATUS_TAG));
  }

  close(): void {
    if (this.owned) this.db.close();
  }

  hasConnectorHistory(id: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM social_phone_threads WHERE connector_id = ? OR binding_id = ? LIMIT 1").get(id, id);
  }

  atomic<T>(fn: () => T): T {
    return withSqliteBusyRetry(() => {
      const top = this.txDepth === 0;
      const sp = top ? null : `sp_sp_${this.txDepth}`;
      this.db.exec(top ? "BEGIN IMMEDIATE" : `SAVEPOINT ${sp}`);
      this.txDepth += 1;
      try {
        const res = fn();
        this.txDepth -= 1;
        this.db.exec(top ? "COMMIT" : `RELEASE SAVEPOINT ${sp}`);
        return res;
      } catch (err) {
        this.txDepth -= 1;
        try {
          this.db.exec(top ? "ROLLBACK" : `ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}`);
        } catch {
          // ignore rollback error
        }
        throw err;
      }
    });
  }

  ensureThread(input: {
    threadId?: string; assistantId?: string; bindingId?: string; connectorId?: string;
    channel: SocialPhoneChannel; roomId: string; externalThreadId?: string;
    chatType?: "group" | "dm" | "thread"; title?: string; avatarUrl?: string; nowMs?: number;
  }): SocialPhoneThread {
    const assistantId = (input.assistantId ?? "main").trim() || "main";
    const bindingId = (input.bindingId ?? input.connectorId ?? "default").trim() || "default";
    const connectorId = (input.connectorId ?? "").trim();
    const roomId = input.roomId.trim();
    if (!roomId) throw new SocialPhoneStoreError(400, "bad_request", "roomId 不能为空");
    const externalThreadId = (input.externalThreadId ?? "").trim();
    const chatType = input.chatType === "group" || input.chatType === "thread" ? input.chatType : "dm";
    const threadId =
      input.threadId?.trim() ||
      buildSocialPhoneThreadKey({ assistantId, bindingId, channel: input.channel, roomId, externalThreadId });
    const now = input.nowMs ?? this.now();

    return this.atomic(() => {
      const existing = this.db
        .prepare("SELECT * FROM social_phone_threads WHERE thread_id = ?")
        .get(threadId) as Record<string, unknown> | undefined;
      if (existing) {
        const nextTitle = input.title?.trim();
        const curTitle = String(existing.title ?? "");
        const shouldUpdateTitle = Boolean(nextTitle && nextTitle !== curTitle && (!isGenericSocialPhoneTitle(nextTitle) || isGenericSocialPhoneTitle(curTitle)));
        if (shouldUpdateTitle || input.avatarUrl?.trim()) {
          updateThreadPresentationInDb(this.db, {
            threadId, ...(shouldUpdateTitle ? { title: nextTitle } : {}),
            ...(input.avatarUrl?.trim() ? { avatarUrl: input.avatarUrl } : {}), now,
          });
        }
        if (connectorId && !String(existing.connector_id ?? "")) {
          this.db.prepare("UPDATE social_phone_threads SET connector_id = ?, updated_at = ? WHERE thread_id = ?").run(connectorId, now, threadId);
        }
        return this.getThread(threadId)!;
      }
      const defaultTitle = input.title?.trim() || `${socialPhoneChannelLabel(input.channel)}${chatType === "dm" ? "私聊" : "群聊"}`;
      this.db.prepare(
        `INSERT INTO social_phone_threads
          (thread_id, assistant_id, binding_id, connector_id, channel, room_id, external_thread_id, chat_type,
           title, avatar_url, sender_summary, snippet, unread_count, status, taken_over, last_message_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', 0, 'unreplied', 0, ?, ?, ?)`,
      ).run(threadId, assistantId, bindingId, connectorId, input.channel, roomId, externalThreadId, chatType, defaultTitle.slice(0, 128), input.avatarUrl?.trim() || null, now, now, now);
      return this.getThread(threadId)!;
    });
  }

  recordMessage(input: RecordSocialPhoneMessageInput): { thread: SocialPhoneThread; message: SocialPhoneMessage; deduplicated: boolean } {
    const text = typeof input.text === "string" ? input.text.trim() : "";
    const attachments = sanitizeSocialPhoneAttachments(input.attachments);
    if (!text && attachments.length === 0) {
      throw new SocialPhoneStoreError(400, "bad_request", "消息内容与附件不能同时为空");
    }
    const now = input.createdAt ?? this.now();
    const assistantId = (input.assistantId ?? "main").trim() || "main";
    const bindingId = (input.bindingId ?? input.connectorId ?? "default").trim() || "default";
    const roomId = input.roomId.trim();
    const externalThreadId = (input.externalThreadId ?? "").trim();
    const threadId =
      input.threadId?.trim() ||
      buildSocialPhoneThreadKey({ assistantId, bindingId, channel: input.channel, roomId, externalThreadId });

    return this.atomic(() => {
      const thread = this.ensureThread({
        threadId, assistantId, bindingId, connectorId: input.connectorId, channel: input.channel,
        roomId, externalThreadId, chatType: input.chatType, title: input.title, avatarUrl: input.avatarUrl, nowMs: now,
      });
      const extId = input.externalMessageId?.trim() || undefined;
      const alreadyRecalled = Boolean(
        extId &&
          input.senderKind === "external" &&
          isRecallTombstoneInTx(this.db, {
            channel: input.channel,
            bindingId,
            connectorId: input.connectorId,
            roomId,
            externalMessageId: extId,
          }),
      );
      if (extId) {
        const dup = this.db
          .prepare("SELECT * FROM social_phone_messages WHERE thread_id = ? AND external_message_id = ?")
          .get(thread.id, extId) as Record<string, unknown> | undefined;
        if (dup) {
          const canReclaim =
            !alreadyRecalled &&
            String(dup.status_tag ?? "") !== SOCIAL_PHONE_RECALLED_STATUS_TAG &&
            String(dup.status_tag ?? "") !== "发送失败" &&
            input.inboundPending === true &&
            String(dup.sender_kind ?? "") === "external" &&
            (dup.delivery_state === "failed" || dup.delivery_state === "pending");
          if (canReclaim) {
            this.db.prepare("UPDATE social_phone_messages SET delivery_state = 'pending', delivery_error = NULL WHERE id = ?").run(String(dup.id));
            return { thread: this.getThread(thread.id)!, message: mapSocialPhoneMessageRow({ ...dup, delivery_state: "pending", delivery_error: null }), deduplicated: false };
          }
          return { thread: this.getThread(thread.id)!, message: mapSocialPhoneMessageRow(dup), deduplicated: true };
        }
      }
      if (alreadyRecalled) {
        const row = insertRecalledPlaceholderInTx(
          this.db,
          { threadId: thread.id, assistantId: thread.assistantId, bindingId: thread.bindingId, channel: thread.channel, roomId: thread.roomId, senderId: input.senderId, senderName: input.senderName, externalMessageId: extId, now },
          (tid, ts) => { this.refreshThreadStatusInTx(tid, ts); return {}; },
        );
        return { thread: this.getThread(thread.id)!, message: mapSocialPhoneMessageRow(row), deduplicated: true };
      }

      const id = `spm_${now.toString(36)}_${randomUUID().slice(0, 8)}`;
      const senderName = (input.senderName || (input.senderKind === "owner_takeover" ? "你" : "联系人")).trim().slice(0, 96);
      const snippet = summarizeSocialPhoneSnippet(text, attachments);
      const storedDeliveryState = input.deliveryState ?? (input.inboundPending ? "pending" : null);

      this.db
        .prepare(
          `INSERT INTO social_phone_messages
            (id, thread_id, assistant_id, binding_id, channel, room_id, sender_kind, sender_id, sender_name, sender_avatar_url,
             text, attachments_json, external_message_id, reply_to_message_id, quote, delivery_state, delivery_error, status_tag, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id, thread.id, thread.assistantId, thread.bindingId, thread.channel, thread.roomId, input.senderKind,
          input.senderId?.trim() || null, senderName, input.senderAvatarUrl?.trim() || null, text, JSON.stringify(attachments), extId ?? null,
          input.replyToMessageId?.trim() || null, input.quote?.trim().slice(0, 240) || null,
          storedDeliveryState, input.deliveryError?.trim().slice(0, 240) || null,
          input.statusTag?.trim().slice(0, 64) || null, now,
        );

      const nextTakenOver = input.setTakenOver === false
        ? thread.takenOver
        : (input.setTakenOver === true || input.senderKind === "owner_takeover" ? true : thread.takenOver);
      const hasPendingApproval = this.hasActivePendingApproval(thread.id, now);
      let nextStatus: SocialPhoneThreadStatus = thread.status;
      if (nextTakenOver) nextStatus = "taken_over";
      else if (hasPendingApproval) nextStatus = "pending_approval";
      else if (input.senderKind === "external") nextStatus = "unreplied";
      else if ((input.senderKind === "assistant" || input.senderKind === "owner_takeover") && input.deliveryState !== "failed" && input.deliveryState !== "unverified") {
        nextStatus = this.hasUnansweredLatestExternalMessage(thread.id) ? "unreplied" : "replied";
      }

      const nextUnread = input.senderKind === "external" ? thread.unreadCount + 1 : thread.unreadCount;
      if (input.senderKind === "external") {
        this.db.prepare("INSERT INTO social_phone_unread (thread_id, message_id) VALUES (?, ?)").run(thread.id, id);
      }
      const senderSummary = input.senderKind === "owner_takeover" ? "你代发" : senderName;
      const lastMessageAt = Math.max(thread.lastMessageAt, now);

      this.db
        .prepare(
          `UPDATE social_phone_threads
             SET sender_summary = ?, snippet = ?, unread_count = ?, status = ?,
                 taken_over = ?, taken_over_at = COALESCE(?, taken_over_at), taken_over_by = COALESCE(?, taken_over_by),
                 last_message_at = ?, updated_at = ?
           WHERE thread_id = ?`,
        )
        .run(
          senderSummary, snippet, nextUnread, nextStatus, nextTakenOver ? 1 : 0,
          nextTakenOver && !thread.takenOver ? now : null,
          nextTakenOver && !thread.takenOver ? (input.takenOverBy ?? "owner") : null,
          lastMessageAt, now, thread.id,
        );

      const row = this.db.prepare("SELECT * FROM social_phone_messages WHERE id = ?").get(id) as Record<string, unknown>;
      return { thread: this.getThread(thread.id)!, message: mapSocialPhoneMessageRow(row), deduplicated: false };
    });
  }

  /** Clears unread badge ONLY — strictly preserves `status` (`unreplied` remains `unreplied` until replied). */
  markThreadRead(threadId: string, visibleMessageIds?: readonly string[]): SocialPhoneThread {
    return this.atomic(() => {
      const page = this.getThread(threadId);
      if (!page) throw new SocialPhoneStoreError(404, "not_found", "未找到该外部会话");
      // Local callers may acknowledge their current page. HTTP always passes
      // an explicit array, including [] for clients without a read watermark.
      acknowledgePhoneMessages(this.db, threadId, visibleMessageIds ?? page.messages.map(m => m.id), this.now());
      return this.getThread(threadId)!;
    });
  }

  /** Toggles or sets persistent per-thread takeover state (pauses/resumes assistant auto-reply). */
  setTakeover(threadId: string, takenOver?: boolean, by = "owner"): SocialPhoneThread {
    return this.atomic(() => {
      const existing = this.getThread(threadId);
      if (!existing) throw new SocialPhoneStoreError(404, "not_found", "未找到该外部会话");
      const now = this.now();
      const next = typeof takenOver === "boolean" ? takenOver : !existing.takenOver;
      let nextStatus: SocialPhoneThreadStatus;
      if (next) nextStatus = "taken_over";
      else if (this.hasActivePendingApproval(threadId, now)) nextStatus = "pending_approval";
      else nextStatus = this.hasUnansweredLatestExternalMessage(threadId) || this.isLatestMessageUnconfirmed(threadId) ? "unreplied" : "replied";
      this.db
        .prepare("UPDATE social_phone_threads SET taken_over = ?, taken_over_at = ?, taken_over_by = ?, status = ?, updated_at = ? WHERE thread_id = ?")
        .run(next ? 1 : 0, next ? now : null, next ? by : null, nextStatus, now, threadId);
      return this.getThread(threadId)!;
    });
  }

  isThreadTakenOver(scope: {
    threadId?: string;
    assistantId?: string;
    bindingId?: string;
    channel?: SocialPhoneChannel;
    roomId?: string;
    externalThreadId?: string;
  }): boolean {
    if (scope.threadId) {
      const row = this.db.prepare("SELECT taken_over FROM social_phone_threads WHERE thread_id = ?").get(scope.threadId) as { taken_over?: number } | undefined;
      if (row) return Number(row.taken_over) !== 0;
    }
    if (scope.channel && scope.roomId) {
      const exactKey = buildSocialPhoneThreadKey({
        assistantId: scope.assistantId ?? "main",
        bindingId: scope.bindingId ?? "default",
        channel: scope.channel,
        roomId: scope.roomId,
        externalThreadId: scope.externalThreadId,
      });
      const exact = this.db.prepare("SELECT taken_over FROM social_phone_threads WHERE thread_id = ?").get(exactKey) as { taken_over?: number } | undefined;
      if (exact) return Number(exact.taken_over) !== 0;
      // A precise account/topic lookup must never inherit another account's or sibling topic's takeover.
      if (scope.bindingId || scope.externalThreadId) return false;
      const roomMatch = this.db
        .prepare("SELECT taken_over FROM social_phone_threads WHERE assistant_id = ? AND channel = ? AND room_id = ? AND taken_over = 1 LIMIT 1")
        .get(scope.assistantId ?? "main", scope.channel, scope.roomId) as { taken_over?: number } | undefined;
      return Boolean(roomMatch && Number(roomMatch.taken_over) !== 0);
    }
    return false;
  }

  createApproval(input: CreateSocialPhoneApprovalInput): SocialPhoneApproval {
    const now = input.createdAt ?? this.now();
    const approvalId = input.approvalId?.trim() || `spapr_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const expiresAt = input.expiresAt ?? now + (input.ttlMs ?? 30 * 60_000);
    const assistantId = (input.assistantId ?? "main").trim() || "main";
    const thread = this.ensureThread({
      threadId: input.threadId, assistantId, bindingId: input.bindingId, connectorId: input.connectorId,
      channel: input.channel, roomId: input.roomId, externalThreadId: input.externalThreadId,
      chatType: input.chatType ?? "group", title: input.title, nowMs: now,
    });
    const digest = digestDraftText(input.draftText);
    const identityLine = input.identityLine?.trim() || `${socialPhoneChannelLabel(input.channel)} · ${thread.title}`;

    return this.atomic(() => {
      const existing = this.db.prepare("SELECT * FROM social_phone_approvals WHERE approval_id = ?").get(approvalId) as Record<string, unknown> | undefined;
      if (existing) return mapSocialPhoneApprovalRow(existing);

      this.db
        .prepare(
          `INSERT INTO social_phone_approvals
            (approval_id, source, thread_id, assistant_id, binding_id, channel, room_id, target_message_id,
             action_kind, version, content_digest, identity_line, draft_text, reason, expires_at, state, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        )
        .run(
          approvalId, input.source ?? "social_phone", thread.id, assistantId, input.bindingId, input.channel,
          input.roomId, input.targetMessageId ?? null, input.actionKind, digest, identityLine, input.draftText,
          input.reason, expiresAt, now, now,
        );
      if (!thread.takenOver) {
        this.db.prepare("UPDATE social_phone_threads SET status = 'pending_approval', updated_at = ? WHERE thread_id = ?").run(now, thread.id);
      }
      return this.getApproval(approvalId)!;
    });
  }

  /** Unifies pending tickets from `feishu_pending_approvals` into `social_phone_approvals`. */
  syncFeishuPendingApprovals(resolveBindingMeta?: (bindingId: string) => {
    assistantId: string;
    connectorId?: string;
    botName?: string;
    roomName?: string;
  } | null): number {
    const tableExists = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'feishu_pending_approvals'")
      .get() as { name?: string } | undefined;
    if (!tableExists?.name) return 0;

    const rows = this.db.prepare("SELECT * FROM feishu_pending_approvals ORDER BY created_at DESC LIMIT 200").all() as Array<Record<string, unknown>>;
    let synced = 0;
    for (const r of rows) {
      const approvalId = String(r.approval_id ?? "");
      if (!approvalId) continue;
      const existing = this.db.prepare("SELECT approval_id, state FROM social_phone_approvals WHERE approval_id = ?").get(approvalId) as { approval_id: string; state: string } | undefined;
      const consumed = Number(r.consumed ?? 0) !== 0;
      if (existing) {
        if (consumed && existing.state === "pending") {
          this.db.prepare("UPDATE social_phone_approvals SET state = 'approved', updated_at = ? WHERE approval_id = ?").run(this.now(), approvalId);
        }
        continue;
      }
      if (consumed) continue;
      const bindingId = String(r.binding_id ?? "default");
      const roomId = String(r.room_id ?? "");
      if (!roomId) continue;
      const targetMsgId = typeof r.target_message_id === "string" ? r.target_message_id : undefined;
      if (targetMsgId && isRecallTombstoneInTx(this.db, { channel: "feishu", bindingId, roomId, externalMessageId: targetMsgId })) {
        this.db.prepare("UPDATE feishu_pending_approvals SET consumed = 1 WHERE approval_id = ?").run(approvalId);
        continue;
      }
      const meta = resolveBindingMeta?.(bindingId);
      if (resolveBindingMeta && !meta) continue;
      const source = targetMsgId ? this.db.prepare(`SELECT DISTINCT thread_id FROM social_phone_messages
        WHERE channel='feishu' AND sender_kind='external' AND binding_id=? AND room_id=? AND external_message_id=? LIMIT 2`)
        .all(bindingId,roomId,targetMsgId) : [];
      if (source.length > 1) continue;
      const thread = source.length ? this.getThread(String(source[0]!.thread_id)) : null;
      if (thread && thread.assistantId !== (meta?.assistantId || "main")) continue;
      this.createApproval({
        approvalId, source:"feishu_pending", assistantId:meta?.assistantId || "main",
        bindingId, connectorId:meta?.connectorId, channel:"feishu",roomId,
        threadId:thread?.id,externalThreadId:thread?.externalThreadId,
        chatType:thread?.chatType ?? (roomId.startsWith("oc_") ? "group" : "dm"),
        title:thread?.title || meta?.roomName || `飞书群 ${roomId.slice(0, 12)}`,
        targetMessageId: targetMsgId,
        actionKind: String(r.action_kind ?? "group_reply_commitment"),
        identityLine: meta?.botName ? `${meta.botName} · 飞书` : "飞书助理",
        draftText: String(r.draft_text ?? ""),
        reason: String(r.reason ?? ""),
        expiresAt: Number(r.expires_at ?? this.now() + 30 * 60_000),
        createdAt: Number(r.created_at ?? this.now()),
      });
      synced += 1;
    }
    return synced;
  }

  /** Atomically claims an approval ticket inside `BEGIN IMMEDIATE` (version + expiry + single-send lock). */
  claimApprovalForResolution(input: {
    approvalId: string;
    action: "approve" | "edit_and_send" | "reject";
    expectedVersion?: number;
    actor?: string;
    finalText?: string;
    beforeSend?: (approval:SocialPhoneApproval) => void;
  }): ClaimApprovalResult {
    const now = this.now();
    return this.atomic(() => {
      const row = this.db.prepare("SELECT * FROM social_phone_approvals WHERE approval_id = ?").get(input.approvalId) as Record<string, unknown> | undefined;
      if (!row) throw new SocialPhoneStoreError(404, "not_found", "未找到该待确认审批单");

      const state = String(row.state);
      const version = Number(row.version ?? 1);
      const expiresAt = Number(row.expires_at ?? 0);
      if (checkApprovalRecalledInTx(this.db, row, now, (aid) => this.markFeishuApprovalConsumedInTx(aid), (tid, ts) => this.refreshThreadStatusInTx(tid, ts))) {
        if (input.action !== "reject") {
          throw new SocialPhoneStoreError(410, "conflict", "原消息已撤回，该待确认回复已失效，已拒绝发送");
        }
        return { claimed: false, idempotent: true, approval: this.getApproval(input.approvalId)! };
      }

      if (state === "approved" || state === "edited_and_sent" || state === "rejected" || state === "unverified") {
        return { claimed: false, idempotent: true, approval: mapSocialPhoneApprovalRow(row) };
      }
      if (state === "sending") {
        throw new SocialPhoneStoreError(409, "conflict", "该审批正在发送中，请勿重复提交");
      }
      if (state === "expired" || (expiresAt > 0 && expiresAt <= now)) {
        this.db.prepare("UPDATE social_phone_approvals SET state = 'expired', resolved_at = ?, updated_at = ? WHERE approval_id = ?").run(now, now, input.approvalId);
        this.markFeishuApprovalConsumedInTx(input.approvalId);
        this.refreshThreadStatusInTx(String(row.thread_id), now);
        throw new SocialPhoneStoreError(410, "conflict", "该审批单已过期，请重新生成回复草稿");
      }
      if (input.expectedVersion !== undefined && version !== input.expectedVersion) {
        throw new SocialPhoneStoreError(409, "conflict", `审批版本已变更（期望 v${input.expectedVersion}，当前 v${version}）`);
      }

      const actor = (input.actor ?? "owner").trim() || "owner";
      if (input.action === "reject") {
        this.db
          .prepare("UPDATE social_phone_approvals SET state = 'rejected', version = version + 1, resolved_at = ?, resolved_by = ?, updated_at = ? WHERE approval_id = ? AND state = 'pending'")
          .run(now, actor, now, input.approvalId);
        this.markFeishuApprovalConsumedInTx(input.approvalId);
        this.refreshThreadStatusInTx(String(row.thread_id), now);
        return { claimed: true, approval: this.getApproval(input.approvalId)! };
      }

      const textToSend = (input.action === "edit_and_send" ? input.finalText : String(row.draft_text ?? ""))?.trim() ?? "";
      if (!textToSend) throw new SocialPhoneStoreError(400, "bad_request", "发送内容不能为空");
      input.beforeSend?.(mapSocialPhoneApprovalRow(row));
      const res = this.db
        .prepare("UPDATE social_phone_approvals SET state = 'sending', version = version + 1, final_text = ?, resolved_by = ?, updated_at = ? WHERE approval_id = ? AND state = 'pending'")
        .run(textToSend, actor, now, input.approvalId);
      if (Number(res.changes ?? 0) !== 1) throw new SocialPhoneStoreError(409, "conflict", "审批单已被其他请求处理");
      return { claimed: true, approval: this.getApproval(input.approvalId)! };
    });
  }

  finalizeApprovalDelivery(input: {
    approvalId: string;
    action: "approve" | "edit_and_send";
    deliveryState: SocialPhoneDeliveryState;
    externalMessageId?: string;
    error?: string;
    actor?: string;
  }): { approval: SocialPhoneApproval; thread: SocialPhoneThread; message?: SocialPhoneMessage } {
    const now = this.now();
    return this.atomic(() => {
      const row = this.db.prepare("SELECT * FROM social_phone_approvals WHERE approval_id = ?").get(input.approvalId) as Record<string, unknown> | undefined;
      if (!row) throw new SocialPhoneStoreError(404, "not_found", "未找到该待确认审批单");
      const threadId = String(row.thread_id);
      const finalText = String(row.final_text ?? row.draft_text ?? "").trim();

      if (input.deliveryState === "failed") {
        this.db.prepare("UPDATE social_phone_approvals SET state = 'pending', delivery_state = 'failed', updated_at = ? WHERE approval_id = ?").run(now, input.approvalId);
        this.setFeishuApprovalConsumedInTx(input.approvalId, false);
        this.refreshThreadStatusInTx(threadId, now);
        return { approval: this.getApproval(input.approvalId)!, thread: this.getThread(threadId)! };
      }

      const terminalState: SocialPhoneApprovalResolution =
        input.deliveryState === "unverified"
          ? "unverified"
          : input.action === "edit_and_send"
            ? "edited_and_sent"
            : "approved";
      this.db
        .prepare("UPDATE social_phone_approvals SET state = ?, resolved_at = ?, delivery_state = ?, external_message_id = ?, updated_at = ? WHERE approval_id = ?")
        .run(terminalState, now, input.deliveryState, input.externalMessageId ?? null, now, input.approvalId);
      this.setFeishuApprovalConsumedInTx(input.approvalId, input.deliveryState !== "unverified");

      const statusTag = input.deliveryState === "unverified" ? "发送结果待确认" : input.action === "edit_and_send" ? "修改后已发" : "已确认发出";
      const rec = this.recordMessage({
        threadId,
        assistantId: String(row.assistant_id),
        bindingId: String(row.binding_id),
        channel: String(row.channel) as SocialPhoneChannel,
        roomId: String(row.room_id),
        senderKind: input.action === "edit_and_send" ? "owner_takeover" : "assistant",
        senderName: input.action === "edit_and_send" ? (input.actor || "你") : String(row.identity_line || "助理"),
        text: finalText,
        externalMessageId: input.externalMessageId,
        replyToMessageId: typeof row.target_message_id === "string" ? row.target_message_id : undefined,
        deliveryState: input.deliveryState,
        deliveryError: input.error,
        statusTag,
        createdAt: now,
      });
      this.refreshThreadStatusInTx(threadId, now);
      return { approval: this.getApproval(input.approvalId)!, thread: this.getThread(threadId)!, message: rec.message };
    });
  }

  recordPromotion(input: { threadId: string; assistantItemId: string; excerpt: string; promotedBy: string }): SocialPhonePromotionRecord {
    const now = this.now();
    const promotionId = `sppro_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    withSqliteBusyRetry(() => {
      this.db
        .prepare("INSERT INTO social_phone_promotions (promotion_id, thread_id, assistant_item_id, excerpt, promoted_by, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(promotionId, input.threadId, input.assistantItemId, input.excerpt, input.promotedBy, now);
    });
    return { promotionId, threadId: input.threadId, assistantItemId: input.assistantItemId, excerpt: input.excerpt, promotedBy: input.promotedBy, createdAt: now };
  }

  getApproval(approvalId: string): SocialPhoneApproval | null {
    const row = this.db.prepare("SELECT * FROM social_phone_approvals WHERE approval_id = ?").get(approvalId) as Record<string, unknown> | undefined;
    return row ? mapSocialPhoneApprovalRow(row) : null;
  }

  listApprovals(filter?: { assistantId?: string; channel?: SocialPhoneChannel; pendingOnly?: boolean }): SocialPhoneApproval[] {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (filter?.assistantId) { clauses.push("assistant_id = ?"); args.push(filter.assistantId); }
    if (filter?.channel) { clauses.push("channel = ?"); args.push(filter.channel); }
    if (filter?.pendingOnly) clauses.push("state = 'pending'");
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db.prepare(`SELECT * FROM social_phone_approvals ${where} ORDER BY created_at DESC LIMIT 200`).all(...args) as Array<Record<string, unknown>>;
    return rows.map(mapSocialPhoneApprovalRow);
  }

  /** Returns true if the most recent non-recalled external message in `threadId` lacks a confirmed reply. */
  private hasUnansweredLatestExternalMessage(threadId: string): boolean {
    const latestExt = this.db
      .prepare(
        `SELECT rowid AS _rid, external_message_id FROM social_phone_messages
         WHERE thread_id = ? AND sender_kind = 'external' AND COALESCE(status_tag, '') <> ?
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(threadId, SOCIAL_PHONE_RECALLED_STATUS_TAG) as { _rid: number; external_message_id: string | null } | undefined;
    if (!latestExt) return false;
    const extId = typeof latestExt.external_message_id === "string" ? latestExt.external_message_id.trim() : "";
    if (extId) {
      const answered = this.db
        .prepare(
          `SELECT 1 FROM social_phone_messages
           WHERE thread_id = ? AND sender_kind IN ('assistant', 'owner_takeover')
             AND (delivery_state IS NULL OR delivery_state = 'sent')
             AND (reply_to_message_id = ? OR (reply_to_message_id IS NULL AND rowid > ?))
           LIMIT 1`,
        )
        .get(threadId, extId, latestExt._rid);
      return !answered;
    }
    const answered = this.db
      .prepare(
        `SELECT 1 FROM social_phone_messages
         WHERE thread_id = ? AND sender_kind IN ('assistant', 'owner_takeover')
           AND (delivery_state IS NULL OR delivery_state = 'sent') AND rowid > ?
         LIMIT 1`,
      )
      .get(threadId, latestExt._rid);
    return !answered;
  }

  /** Returns true if the latest recorded message in `threadId` is an unconfirmed (`unverified` / `failed`) outbound send. */
  private isLatestMessageUnconfirmed(threadId: string): boolean {
    const row = this.db
      .prepare("SELECT delivery_state FROM social_phone_messages WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(threadId) as { delivery_state?: string | null } | undefined;
    return row?.delivery_state === "unverified" || row?.delivery_state === "failed";
  }

  /** Verifies that `externalMessageId` belongs to `threadId` (prevents cross-topic/parent-group reply spoofing). */
  hasExternalMessageInThread(threadId: string, externalMessageId: string): boolean {
    const clean = externalMessageId.trim();
    if (!clean) return false;
    const row = this.db
      .prepare(
        `SELECT 1 FROM social_phone_messages
         WHERE thread_id = ? AND external_message_id = ?
           AND sender_kind = 'external' AND COALESCE(status_tag,'') <> ?
         LIMIT 1`,
      )
      .get(threadId, clean, SOCIAL_PHONE_RECALLED_STATUS_TAG);
    return Boolean(row);
  }

  /** Resolves the latest verified `externalMessageId` anchor within `threadId` (preferring inbound external asks). */
  resolveLatestExternalMessageAnchor(threadId: string): string | undefined {
    const row = this.db
      .prepare(
        `SELECT external_message_id FROM social_phone_messages
         WHERE thread_id = ? AND external_message_id IS NOT NULL AND external_message_id != ''
           AND sender_kind = 'external' AND COALESCE(status_tag,'') <> ?
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(threadId, SOCIAL_PHONE_RECALLED_STATUS_TAG) as { external_message_id: string } | undefined;
    const id = row?.external_message_id?.trim();
    return id || undefined;
  }

  /** Persists a scoped recall tombstone, redacts original inbound content, and invalidates pending approvals. */
  recordRecalledMessage(input: {
    channel: SocialPhoneChannel;
    bindingId: string;
    connectorId?: string;
    roomId: string;
    externalMessageId: string;
    recallType?: string;
    recalledAt?: number;
  }): { affectedThreadIds: string[]; invalidatedApprovalIds: string[] } {
    const now = input.recalledAt ?? this.now();
    return this.atomic(() => applyMessageRecallInTx(this.db, { ...input, now }, (tid, ts) => this.refreshThreadStatusInTx(tid, ts)));
  }

  /** Checks durable scoped recall tombstones across restarts and redeliveries. */
  isMessageRecalled(scope: SocialPhoneRecallScope): boolean {
    return isRecallTombstoneInTx(this.db, scope);
  }

  /** Updates processing status of a recorded inbound message; persists explicit delivery/model failures for reload localization. */
  setInboundProcessingState(messageId: string, state: "done" | "failed" | "delivery_failed" | "unverified", error?: string, statusTag?: string): void {
    const dbState = state === "done" ? null : state === "delivery_failed" ? "failed" : state;
    const tag = state === "done" ? null : statusTag?.trim().slice(0, 64) || (state === "delivery_failed" ? "发送失败" : state === "unverified" ? "发送结果待确认" : "生成失败");
    withSqliteBusyRetry(() => {
      this.db.prepare("UPDATE social_phone_messages SET delivery_state = ?, delivery_error = ?, status_tag = CASE WHEN ? = 'done' THEN NULL ELSE COALESCE(?, status_tag) END WHERE id = ? AND sender_kind = 'external'")
        .run(dbState, error?.trim().slice(0, 240) || null, state, tag, messageId);
    });
  }

  /** Persists delivery/model failure on an existing inbound message by `(threadId, externalMessageId)` so reopen locates it. */
  recordInboundFailureByExternalId(input: { threadId: string; externalMessageId: string; state: "failed" | "unverified"; error?: string; statusTag?: string }): boolean {
    const extId = input.externalMessageId.trim();
    if (!input.threadId.trim() || !extId) return false;
    const tag = input.statusTag?.trim().slice(0, 64) || (input.state === "unverified" ? "发送结果待确认" : "发送失败");
    return withSqliteBusyRetry(() => Number(
      this.db.prepare("UPDATE social_phone_messages SET delivery_state = ?, delivery_error = ?, status_tag = ? WHERE thread_id = ? AND external_message_id = ? AND sender_kind = 'external' AND COALESCE(status_tag, '') <> ?")
        .run(input.state, input.error?.trim().slice(0, 240) || input.state, tag, input.threadId, extId, SOCIAL_PHONE_RECALLED_STATUS_TAG).changes ?? 0,
    ) > 0);
  }

  updateThreadPresentation(input: { threadId: string; title?: string; avatarUrl?: string }): void {
    withSqliteBusyRetry(() => updateThreadPresentationInDb(this.db, { ...input, now: this.now() }));
  }
  updateExternalSenderProfile(input: { threadId: string; senderId: string; senderName?: string; senderAvatarUrl?: string; threadTitle?: string; threadAvatarUrl?: string }): void {
    withSqliteBusyRetry(() => updateExternalSenderProfileInDb(this.db, { ...input, now: this.now() }));
  }

  getThread(threadId: string, maxMessages = PHONE_MESSAGE_PAGE, beforeMessageId?: string): SocialPhoneThread | null {
    const row = this.db.prepare("SELECT * FROM social_phone_threads WHERE thread_id = ?").get(threadId);
    return row ? hydratePhoneRoom(this.db, row, maxMessages, beforeMessageId) : null;
  }

  listThreads(filter?: PhoneThreadFilter): SocialPhoneThread[] {
    return phoneRooms(this.db, filter);
  }

  nextThreadPages(first: readonly SocialPhoneThread[], filter?: PhoneThreadFilter) {
    return remainingPhoneRooms(this.db, first, filter);
  }

  private hasActivePendingApproval(threadId: string, now: number): boolean {
    const row = this.db.prepare("SELECT approval_id FROM social_phone_approvals WHERE thread_id = ? AND state = 'pending' AND expires_at > ? LIMIT 1").get(threadId, now) as { approval_id?: string } | undefined;
    return Boolean(row?.approval_id);
  }

  private refreshThreadStatusInTx(threadId: string, now: number): void {
    const row = this.db.prepare("SELECT taken_over FROM social_phone_threads WHERE thread_id = ?").get(threadId) as { taken_over?: number } | undefined;
    if (!row) return;
    if (Number(row.taken_over) !== 0) {
      this.db.prepare("UPDATE social_phone_threads SET status = 'taken_over', updated_at = ? WHERE thread_id = ?").run(now, threadId);
      return;
    }
    if (this.hasActivePendingApproval(threadId, now)) {
      this.db.prepare("UPDATE social_phone_threads SET status = 'pending_approval', updated_at = ? WHERE thread_id = ?").run(now, threadId);
      return;
    }
    const last = this.db
      .prepare(
        `SELECT sender_kind FROM social_phone_messages
         WHERE thread_id = ? AND ((sender_kind = 'external' AND COALESCE(status_tag, '') <> ?) OR (sender_kind <> 'external' AND COALESCE(delivery_state, 'sent') <> 'failed'))
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(threadId, SOCIAL_PHONE_RECALLED_STATUS_TAG) as { sender_kind?: string } | undefined;
    const status: SocialPhoneThreadStatus = last?.sender_kind === "external" ? "unreplied" : "replied";
    this.db.prepare("UPDATE social_phone_threads SET status = ?, updated_at = ? WHERE thread_id = ?").run(status, now, threadId);
  }

  private markFeishuApprovalConsumedInTx(approvalId: string): void {
    this.setFeishuApprovalConsumedInTx(approvalId, true);
  }

  private setFeishuApprovalConsumedInTx(approvalId: string, consumed: boolean): void {
    const tableExists = this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'feishu_pending_approvals'").get() as { name?: string } | undefined;
    if (!tableExists?.name) return;
    this.db.prepare("UPDATE feishu_pending_approvals SET consumed = ? WHERE approval_id = ?").run(consumed ? 1 : 0, approvalId);
  }
}
