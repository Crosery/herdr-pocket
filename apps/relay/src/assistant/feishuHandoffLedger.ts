/**
 * SQLite Ledger for T-072 Three-Layer Idempotency (Inbox Receipt / Domain Arbitration /
 * Public Publish Slot) and Causal Bot-to-Bot Chains with Atomic Single-Claim Handoffs.
 */
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  FEISHU_GROUP_MAX_BOT_CHAIN_DEPTH,
  FEISHU_REPLY_DEDUP_WINDOW_MS,
  clampFeishuBotChainDepth,
  type FeishuArbiterDecision,
  type FeishuBotHandoffRecord,
  type FeishuSenderKind,
} from "@herdr-pocket/protocol";

export interface FeishuPendingInboxCursor {
  receivedAt: number;
  receiptKey: string;
}

export interface FeishuArbitrationClaimRecord {
  arbKey: string;
  decisionId: string;
  authDomain: string;
  roomId: string;
  messageId: string;
  leaseToken: string;
  status: "pending" | "decided" | "completed" | "unknown" | "failed";
  candidateBindingIds: string[];
  decision?: FeishuArbiterDecision;
  createdAt: number;
  updatedAt: number;
}

export interface FeishuPublishSlotRecord {
  slotKey: string;
  decisionId: string;
  bindingId: string;
  roomId: string;
  targetMessageId: string;
  replyInThread: boolean;
  contentDigest: string;
  requestUuid: string;
  platformMessageId?: string;
  platformThreadId?: string;
  status: "reserved" | "sent" | "failed" | "unknown";
  createdAt: number;
  updatedAt: number;
}

export interface FeishuCausalChainRecord {
  chainId: string;
  authDomain: string;
  roomId: string;
  rootMessageId: string;
  threadId?: string;
  authorizedHumanId: string;
  stepsUsed: number;
  maxSteps: number;
  status: "active" | "exhausted" | "stopped";
  createdAt: number;
  updatedAt: number;
}

export function digestTextContent(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 32);
}

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

export const FEISHU_HANDOFF_LEDGER_DDL = `
  CREATE TABLE IF NOT EXISTS feishu_inbox_receipts (
    receipt_key TEXT PRIMARY KEY,
    auth_domain TEXT NOT NULL,
    binding_id TEXT NOT NULL,
    binding_version INTEGER NOT NULL,
    room_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    thread_id TEXT,
    sender_kind TEXT NOT NULL,
    sender_id TEXT,
    mentioned_bot INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending',
    pending_payload_json TEXT,
    no_blind_replay_reason TEXT,
    received_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_feishu_inbox_msg ON feishu_inbox_receipts (auth_domain, room_id, message_id);

  CREATE TABLE IF NOT EXISTS feishu_arbitration_claims (
    arb_key TEXT PRIMARY KEY,
    decision_id TEXT NOT NULL,
    auth_domain TEXT NOT NULL,
    room_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    lease_token TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    candidate_snapshot_json TEXT NOT NULL DEFAULT '[]',
    decision_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS feishu_public_publish_slots (
    slot_key TEXT PRIMARY KEY,
    decision_id TEXT NOT NULL,
    binding_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    target_message_id TEXT NOT NULL,
    reply_in_thread INTEGER NOT NULL DEFAULT 0,
    content_digest TEXT NOT NULL,
    request_uuid TEXT NOT NULL,
    platform_message_id TEXT,
    platform_thread_id TEXT,
    status TEXT NOT NULL DEFAULT 'reserved',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS feishu_causal_chains (
    chain_id TEXT PRIMARY KEY,
    auth_domain TEXT NOT NULL,
    room_id TEXT NOT NULL,
    root_message_id TEXT NOT NULL,
    thread_id TEXT,
    authorized_human_id TEXT NOT NULL,
    steps_used INTEGER NOT NULL DEFAULT 0,
    max_steps INTEGER NOT NULL DEFAULT ${FEISHU_GROUP_MAX_BOT_CHAIN_DEPTH},
    status TEXT NOT NULL DEFAULT 'active',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (auth_domain, room_id, root_message_id)
  );
  CREATE INDEX IF NOT EXISTS idx_feishu_chain_thread ON feishu_causal_chains (auth_domain, room_id, thread_id);

  CREATE TABLE IF NOT EXISTS feishu_bot_handoffs (
    handoff_id TEXT NOT NULL,
    recipient_binding_id TEXT NOT NULL,
    step INTEGER NOT NULL,
    input_version INTEGER NOT NULL,
    chain_id TEXT NOT NULL,
    root_message_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    thread_id TEXT,
    from_binding_id TEXT NOT NULL,
    platform_message_id TEXT,
    source TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    task_summary TEXT NOT NULL DEFAULT '',
    artifact_ref TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (handoff_id, recipient_binding_id, step, input_version)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS uq_feishu_handoff_platform_msg
    ON feishu_bot_handoffs (room_id, platform_message_id, recipient_binding_id)
    WHERE platform_message_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_feishu_handoff_thread
    ON feishu_bot_handoffs (room_id, thread_id, from_binding_id, recipient_binding_id, status);
`;

export class FeishuHandoffLedger {
  private readonly db: DatabaseSync;
  private readonly atomic: <T>(fn: () => T) => T;
  private readonly withRetry: <T>(fn: () => T) => T;
  private readonly now: () => number;
  private readonly inFlightReceipts = new Set<string>();
  private readonly inFlightArbClaims = new Set<string>();

  constructor(deps: {
    db: DatabaseSync;
    atomic: <T>(fn: () => T) => T;
    withRetry: <T>(fn: () => T) => T;
    now: () => number;
  }) {
    this.db = deps.db;
    this.atomic = deps.atomic;
    this.withRetry = deps.withRetry;
    this.now = deps.now;
    this.ensureReceiptStatusColumn();
  }

  private ensureReceiptStatusColumn(): void {
    const cols = this.db.prepare("PRAGMA table_info(feishu_inbox_receipts)").all() as Array<{ name?: string }>;
    if (cols.length > 0 && !cols.some((c) => c.name === "status")) {
      this.db.exec("ALTER TABLE feishu_inbox_receipts ADD COLUMN status TEXT NOT NULL DEFAULT 'processed'");
    }
    if (cols.length > 0 && !cols.some((c) => c.name === "pending_payload_json")) {
      this.db.exec("ALTER TABLE feishu_inbox_receipts ADD COLUMN pending_payload_json TEXT");
    }
    if (cols.length > 0 && !cols.some((c) => c.name === "no_blind_replay_reason")) {
      this.db.exec("ALTER TABLE feishu_inbox_receipts ADD COLUMN no_blind_replay_reason TEXT");
    }
  }

  recordInboxReceipt(input: {
    authDomain: string;
    bindingId: string;
    bindingVersion: number;
    roomId: string;
    messageId: string;
    threadId?: string;
    senderKind: FeishuSenderKind;
    senderId?: string;
    mentionedBot: boolean;
    pendingPayloadJson?: string;
  }): { inserted: boolean; receiptKey: string } {
    const receiptKey = `${input.authDomain}/${input.bindingId}@v${input.bindingVersion}/${input.messageId}`;
    const boundedPayload =
      typeof input.pendingPayloadJson === "string" && input.pendingPayloadJson.length <= 32 * 1024
        ? input.pendingPayloadJson
        : null;
    if (this.inFlightReceipts.has(receiptKey)) {
      return { inserted: false, receiptKey };
    }
    return this.atomic(() => {
      // Cross-version dedup: bumping bindingVersion (e.g. changing defaultScenario) MUST NOT cause
      // duplicate WS redelivery of an already processed/in-flight messageId on the same binding.
      const existing = this.db
        .prepare(
          `SELECT receipt_key, status FROM feishu_inbox_receipts
           WHERE receipt_key = ? OR (auth_domain = ? AND binding_id = ? AND room_id = ? AND message_id = ?)
           ORDER BY CASE WHEN status = 'processed' THEN 0 ELSE 1 END, received_at DESC LIMIT 1`,
        )
        .get(receiptKey, input.authDomain, input.bindingId, input.roomId, input.messageId) as
        | { receipt_key?: string; status?: string }
        | undefined;
      if (existing?.receipt_key) {
        if (existing.status === "pending" && !this.inFlightReceipts.has(existing.receipt_key)) {
          this.db
            .prepare("UPDATE feishu_inbox_receipts SET received_at = ?, pending_payload_json = COALESCE(?, pending_payload_json) WHERE receipt_key = ?")
            .run(this.now(), boundedPayload, existing.receipt_key);
          this.inFlightReceipts.add(existing.receipt_key);
          return { inserted: true, receiptKey: existing.receipt_key };
        }
        return { inserted: false, receiptKey: existing.receipt_key };
      }
      this.db
        .prepare(
          `INSERT INTO feishu_inbox_receipts (
            receipt_key, auth_domain, binding_id, binding_version, room_id, message_id,
            thread_id, sender_kind, sender_id, mentioned_bot, status, pending_payload_json, received_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        )
        .run(
          receiptKey, input.authDomain, input.bindingId, input.bindingVersion, input.roomId,
          input.messageId, input.threadId ?? null, input.senderKind, input.senderId ?? null,
          input.mentionedBot ? 1 : 0, boundedPayload, this.now(),
        );
      this.inFlightReceipts.add(receiptKey);
      return { inserted: true, receiptKey };
    });
  }

  markInboxReceiptProcessed(receiptKey: string): void {
    this.inFlightReceipts.delete(receiptKey);
    this.withRetry(() => {
      this.db.prepare("UPDATE feishu_inbox_receipts SET status = 'processed', pending_payload_json = NULL WHERE receipt_key = ?").run(receiptKey);
    });
  }

  listPendingInboxReceipts(
    limit = 64,
    opts?: { after?: FeishuPendingInboxCursor; bindingId?: string },
  ): Array<{ receiptKey: string; bindingId: string; roomId: string; messageId: string; pendingPayloadJson: string; receivedAt: number }> {
    const safeLimit = Math.max(1, Math.min(256, Math.trunc(limit)));
    const clauses = ["status = 'pending'", "pending_payload_json IS NOT NULL"];
    const params: Array<string | number> = [];
    if (opts?.bindingId) {
      clauses.push("binding_id = ?");
      params.push(opts.bindingId);
    }
    if (opts?.after) {
      clauses.push("(received_at > ? OR (received_at = ? AND receipt_key > ?))");
      params.push(opts.after.receivedAt, opts.after.receivedAt, opts.after.receiptKey);
    }
    params.push(safeLimit);
    const rows = this.db
      .prepare(
        `SELECT receipt_key, binding_id, room_id, message_id, pending_payload_json, received_at
         FROM feishu_inbox_receipts
         WHERE ${clauses.join(" AND ")}
         ORDER BY received_at ASC, receipt_key ASC LIMIT ?`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows
      .filter((r) => typeof r.receipt_key === "string" && typeof r.pending_payload_json === "string")
      .map((r) => ({
        receiptKey: String(r.receipt_key),
        bindingId: String(r.binding_id),
        roomId: String(r.room_id),
        messageId: String(r.message_id),
        pendingPayloadJson: String(r.pending_payload_json),
        receivedAt: Number(r.received_at ?? 0),
      }));
  }

  isInboxReceiptInFlight(receiptKey: string): boolean {
    return this.inFlightReceipts.has(receiptKey);
  }

  claimPendingInboxReceipt(receiptKey: string): boolean {
    if (this.inFlightReceipts.has(receiptKey)) return false;
    return this.atomic(() => {
      const row = this.db.prepare("SELECT status FROM feishu_inbox_receipts WHERE receipt_key = ?").get(receiptKey) as { status?: string } | undefined;
      if (!row || row.status !== "pending") return false;
      this.inFlightReceipts.add(receiptKey);
      return true;
    });
  }

  updateInboxReceiptMentioned(receiptKey: string, mentionedBot: boolean): void {
    this.withRetry(() => {
      this.db.prepare("UPDATE feishu_inbox_receipts SET mentioned_bot = ? WHERE receipt_key = ?").run(mentionedBot ? 1 : 0, receiptKey);
    });
  }

  releaseInboxReceiptInFlight(receiptKey: string): void {
    this.inFlightReceipts.delete(receiptKey);
  }

  /** Persists a durable no-blind-replay barrier on a receipt (e.g. tool side-effect or uncertain/started send). */
  markInboxReceiptNoBlindReplay(receiptKey: string, reason: string): void {
    const cleanReason = reason.trim().slice(0, 64);
    if (!receiptKey || !cleanReason) return;
    this.withRetry(() => {
      this.db
        .prepare("UPDATE feishu_inbox_receipts SET no_blind_replay_reason = COALESCE(no_blind_replay_reason, ?) WHERE receipt_key = ?")
        .run(cleanReason, receiptKey);
    });
  }

  /**
   * Returns a non-null barrier reason if this inbox message already produced a tool side-effect,
   * an approval ticket, or a sent/reserved/unknown outbound delivery — forbidding blind replay after restart.
   */
  findInboxReplayBarrier(input: { receiptKey: string; bindingId: string; roomId: string; messageId: string }): string | null {
    const barrierRow = this.db
      .prepare(
        `SELECT no_blind_replay_reason FROM feishu_inbox_receipts
         WHERE (receipt_key = ? OR (binding_id = ? AND room_id = ? AND message_id = ?))
           AND no_blind_replay_reason IS NOT NULL AND no_blind_replay_reason <> ''
         LIMIT 1`,
      )
      .get(input.receiptKey, input.bindingId, input.roomId, input.messageId) as { no_blind_replay_reason?: string } | undefined;
    if (barrierRow?.no_blind_replay_reason) return barrierRow.no_blind_replay_reason;

    const slotRow = this.db
      .prepare(
        `SELECT status FROM feishu_public_publish_slots
         WHERE binding_id = ? AND room_id = ? AND target_message_id = ? AND status IN ('sent', 'reserved', 'unknown')
         LIMIT 1`,
      )
      .get(input.bindingId, input.roomId, input.messageId) as { status?: string } | undefined;
    if (slotRow?.status) return `publish_slot_${slotRow.status}`;

    const hasTable = (name: string) =>
      Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
    if (hasTable("feishu_pending_approvals")) {
      const appr = this.db
        .prepare("SELECT 1 FROM feishu_pending_approvals WHERE binding_id = ? AND room_id = ? AND target_message_id = ? LIMIT 1")
        .get(input.bindingId, input.roomId, input.messageId);
      if (appr) return "approval_already_created";
    }
    if (hasTable("social_phone_messages")) {
      const out = this.db
        .prepare(
          `SELECT COALESCE(delivery_state, 'sent') AS st FROM social_phone_messages
           WHERE channel = 'feishu' AND binding_id = ? AND room_id = ? AND reply_to_message_id = ?
             AND sender_kind IN ('assistant', 'owner_takeover')
             AND COALESCE(delivery_state, 'sent') IN ('sent', 'unverified')
           LIMIT 1`,
        )
        .get(input.bindingId, input.roomId, input.messageId) as { st?: string } | undefined;
      if (out?.st) return `social_outbound_${out.st}`;
    }
    return null;
  }

  tryClaimArbitration(input: {
    authDomain: string;
    roomId: string;
    messageId: string;
    candidateBindingIds: string[];
    supersedeUnmentionedIgnoreBindingId?: string;
  }): { claimed: boolean; arbKey: string; decisionId: string; leaseToken: string; resumedDecision?: FeishuArbiterDecision } {
    const arbKey = `${input.authDomain}/${input.roomId}/${input.messageId}`;
    const decisionId = `fdec_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const leaseToken = randomUUID();
    const now = this.now();
    if (this.inFlightArbClaims.has(arbKey)) {
      const existing = this.getArbitrationClaim(arbKey);
      return { claimed: false, arbKey, decisionId: existing?.decisionId ?? "", leaseToken: "" };
    }
    return this.atomic(() => {
      const res = this.db
        .prepare(
          `INSERT OR IGNORE INTO feishu_arbitration_claims (
            arb_key, decision_id, auth_domain, room_id, message_id, lease_token,
            status, candidate_snapshot_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
        )
        .run(arbKey, decisionId, input.authDomain, input.roomId, input.messageId, leaseToken, JSON.stringify(input.candidateBindingIds), now, now);
      if (Number(res.changes ?? 0) > 0) {
        this.inFlightArbClaims.add(arbKey);
        return { claimed: true, arbKey, decisionId, leaseToken };
      }
      const existing = this.getArbitrationClaim(arbKey)!;
      // Process-restart recovery: previous owner died before committing judge or completing dispatch.
      if (existing.status === "pending") {
        this.db
          .prepare("UPDATE feishu_arbitration_claims SET lease_token = ?, candidate_snapshot_json = ?, updated_at = ? WHERE arb_key = ? AND status = 'pending'")
          .run(leaseToken, JSON.stringify(input.candidateBindingIds), now, arbKey);
        this.inFlightArbClaims.add(arbKey);
        return { claimed: true, arbKey, decisionId: existing.decisionId, leaseToken };
      }
      if (existing.status === "decided" && existing.decision) {
        this.inFlightArbClaims.add(arbKey);
        return { claimed: true, arbKey, decisionId: existing.decisionId, leaseToken: existing.leaseToken, resumedDecision: existing.decision };
      }
      if (input.supersedeUnmentionedIgnoreBindingId && existing.status === "completed" && existing.decision?.action === "ignore" && !existing.candidateBindingIds.includes(input.supersedeUnmentionedIgnoreBindingId)) {
        this.db.prepare("UPDATE feishu_arbitration_claims SET lease_token = ?, status = 'pending', decision_json = NULL, candidate_snapshot_json = ?, updated_at = ? WHERE arb_key = ?")
          .run(leaseToken, JSON.stringify(input.candidateBindingIds), now, arbKey);
        this.inFlightArbClaims.add(arbKey);
        return { claimed: true, arbKey, decisionId: existing.decisionId, leaseToken };
      }
      return { claimed: false, arbKey, decisionId: existing.decisionId, leaseToken: "" };
    });
  }

  releasePendingArbitrationClaim(arbKey: string, leaseToken: string): void {
    this.inFlightArbClaims.delete(arbKey);
    this.withRetry(() => { this.db.prepare("DELETE FROM feishu_arbitration_claims WHERE arb_key = ? AND lease_token = ? AND status = 'pending'").run(arbKey, leaseToken); });
  }

  commitArbitrationDecision(
    arbKey: string,
    leaseToken: string,
    decision: FeishuArbiterDecision,
    status: "decided" | "completed" | "unknown" | "failed" = "decided",
  ): boolean {
    return this.withRetry(() => {
      const res = this.db
        .prepare("UPDATE feishu_arbitration_claims SET status = ?, decision_json = ?, updated_at = ? WHERE arb_key = ? AND lease_token = ?")
        .run(status, JSON.stringify(decision), this.now(), arbKey, leaseToken);
      return Number(res.changes ?? 0) > 0;
    });
  }

  completeArbitrationClaim(arbKey: string): void {
    this.inFlightArbClaims.delete(arbKey);
    this.withRetry(() => {
      this.db
        .prepare("UPDATE feishu_arbitration_claims SET status = 'completed', updated_at = ? WHERE arb_key = ? AND status IN ('pending', 'decided')")
        .run(this.now(), arbKey);
    });
  }

  releaseArbitrationClaimInFlight(arbKey: string): void {
    this.inFlightArbClaims.delete(arbKey);
  }

  getArbitrationClaim(arbKey: string): FeishuArbitrationClaimRecord | null {
    const row = this.db.prepare("SELECT * FROM feishu_arbitration_claims WHERE arb_key = ?").get(arbKey) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      arbKey: String(row.arb_key),
      decisionId: String(row.decision_id),
      authDomain: String(row.auth_domain),
      roomId: String(row.room_id),
      messageId: String(row.message_id),
      leaseToken: String(row.lease_token),
      status: String(row.status) as FeishuArbitrationClaimRecord["status"],
      candidateBindingIds: parseJsonSafe<string[]>(row.candidate_snapshot_json, []),
      decision: parseJsonSafe<FeishuArbiterDecision | undefined>(row.decision_json, undefined),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  reservePublishSlot(input: {
    decisionId: string;
    slotName?: string;
    bindingId: string;
    roomId: string;
    targetMessageId: string;
    replyInThread: boolean;
    text: string;
  }): { reserved: boolean; slot: FeishuPublishSlotRecord; reusedUuid: boolean } {
    const slotKey = `${input.decisionId}/${input.slotName ?? "public"}`;
    const contentDigest = digestTextContent(input.text);
    const now = this.now();
    return this.atomic(() => {
      const existing = this.getPublishSlot(slotKey);
      if (existing) {
        const withinDedupWindow = now - existing.createdAt <= FEISHU_REPLY_DEDUP_WINDOW_MS;
        const canReuse =
          withinDedupWindow && existing.bindingId === input.bindingId &&
          existing.contentDigest === contentDigest && existing.status !== "sent" && existing.status !== "unknown";
        return { reserved: false, slot: existing, reusedUuid: canReuse };
      }
      const requestUuid = randomUUID();
      this.db
        .prepare(
          `INSERT INTO feishu_public_publish_slots (
            slot_key, decision_id, binding_id, room_id, target_message_id, reply_in_thread,
            content_digest, request_uuid, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?)`,
        )
        .run(slotKey, input.decisionId, input.bindingId, input.roomId, input.targetMessageId, input.replyInThread ? 1 : 0, contentDigest, requestUuid, now, now);
      return { reserved: true, slot: this.getPublishSlot(slotKey)!, reusedUuid: false };
    });
  }

  finalizePublishSlot(slotKey: string, status: "sent" | "failed" | "unknown", platformMessageId?: string, platformThreadId?: string): void {
    this.withRetry(() => {
      this.db
        .prepare(
          `UPDATE feishu_public_publish_slots
           SET status = ?, platform_message_id = COALESCE(?, platform_message_id),
               platform_thread_id = COALESCE(?, platform_thread_id), updated_at = ?
           WHERE slot_key = ?`,
        )
        .run(status, platformMessageId ?? null, platformThreadId ?? null, this.now(), slotKey);
    });
  }

  /** Transitions any interrupted in-flight `'reserved'` publish slots for a message to `'unknown'` after restart. */
  finalizeDanglingReservedSlots(bindingId: string, roomId: string, targetMessageId: string): number {
    return this.withRetry(() =>
      Number(
        this.db
          .prepare(
            `UPDATE feishu_public_publish_slots SET status = 'unknown', updated_at = ?
             WHERE binding_id = ? AND room_id = ? AND target_message_id = ? AND status = 'reserved'`,
          )
          .run(this.now(), bindingId, roomId, targetMessageId).changes ?? 0,
      ),
    );
  }

  /** Lists orphaned `'reserved'` publish slots left behind by a crash mid-send so restart can reconcile them to `'unknown'`. */
  listDanglingReservedSlots(limit = 64): Array<{ slotKey: string; bindingId: string; roomId: string; targetMessageId: string; threadId?: string }> {
    const rows = this.db
      .prepare(
        `SELECT s.slot_key, s.binding_id, s.room_id, s.target_message_id,
                (SELECT r.thread_id FROM feishu_inbox_receipts r
                 WHERE r.binding_id = s.binding_id AND r.room_id = s.room_id AND r.message_id = s.target_message_id
                 ORDER BY r.received_at DESC LIMIT 1) AS thread_id
         FROM feishu_public_publish_slots s
         WHERE s.status = 'reserved'
         ORDER BY s.created_at ASC LIMIT ?`,
      )
      .all(Math.max(1, Math.min(256, Math.trunc(limit)))) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      slotKey: String(r.slot_key),
      bindingId: String(r.binding_id),
      roomId: String(r.room_id),
      targetMessageId: String(r.target_message_id),
      ...(typeof r.thread_id === "string" && r.thread_id.trim() ? { threadId: r.thread_id.trim() } : {}),
    }));
  }

  getPublishSlot(slotKey: string): FeishuPublishSlotRecord | null {
    const row = this.db.prepare("SELECT * FROM feishu_public_publish_slots WHERE slot_key = ?").get(slotKey) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      slotKey: String(row.slot_key),
      decisionId: String(row.decision_id),
      bindingId: String(row.binding_id),
      roomId: String(row.room_id),
      targetMessageId: String(row.target_message_id),
      replyInThread: Number(row.reply_in_thread) !== 0,
      contentDigest: String(row.content_digest),
      requestUuid: String(row.request_uuid),
      ...(typeof row.platform_message_id === "string" ? { platformMessageId: row.platform_message_id } : {}),
      ...(typeof row.platform_thread_id === "string" ? { platformThreadId: row.platform_thread_id } : {}),
      status: String(row.status) as FeishuPublishSlotRecord["status"],
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  ensureCausalChain(input: {
    authDomain: string;
    roomId: string;
    rootMessageId: string;
    threadId?: string;
    authorizedHumanId: string;
    maxSteps?: number;
  }): FeishuCausalChainRecord {
    const maxSteps = clampFeishuBotChainDepth(input.maxSteps, FEISHU_GROUP_MAX_BOT_CHAIN_DEPTH);
    const now = this.now();
    return this.atomic(() => {
      const existing = this.getCausalChainByRoot(input.authDomain, input.roomId, input.rootMessageId);
      if (existing) {
        if (input.threadId && !existing.threadId) {
          this.db.prepare("UPDATE feishu_causal_chains SET thread_id = ?, updated_at = ? WHERE chain_id = ?").run(input.threadId, now, existing.chainId);
          return this.getCausalChain(existing.chainId)!;
        }
        return existing;
      }
      const chainId = `fchain_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      this.db
        .prepare(
          `INSERT INTO feishu_causal_chains (
            chain_id, auth_domain, room_id, root_message_id, thread_id, authorized_human_id,
            steps_used, max_steps, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, 'active', ?, ?)`,
        )
        .run(chainId, input.authDomain, input.roomId, input.rootMessageId, input.threadId ?? null, input.authorizedHumanId, maxSteps, now, now);
      return this.getCausalChain(chainId)!;
    });
  }

  getCausalChain(chainId: string): FeishuCausalChainRecord | null {
    const row = this.db.prepare("SELECT * FROM feishu_causal_chains WHERE chain_id = ?").get(chainId) as Record<string, unknown> | undefined;
    return row ? this.toChain(row) : null;
  }

  getCausalChainByRoot(authDomain: string, roomId: string, rootMessageId: string): FeishuCausalChainRecord | null {
    const row = this.db
      .prepare("SELECT * FROM feishu_causal_chains WHERE auth_domain = ? AND room_id = ? AND root_message_id = ?")
      .get(authDomain, roomId, rootMessageId) as Record<string, unknown> | undefined;
    return row ? this.toChain(row) : null;
  }

  getCausalChainByThread(authDomain: string, roomId: string, threadId: string): FeishuCausalChainRecord | null {
    const row = this.db
      .prepare("SELECT * FROM feishu_causal_chains WHERE auth_domain = ? AND room_id = ? AND thread_id = ? ORDER BY created_at DESC LIMIT 1")
      .get(authDomain, roomId, threadId) as Record<string, unknown> | undefined;
    return row ? this.toChain(row) : null;
  }

  registerHandoff(input: {
    handoffId?: string;
    chainId: string;
    rootMessageId: string;
    roomId: string;
    threadId?: string;
    fromBindingId: string;
    recipientBindingId: string;
    step: number;
    inputVersion: number;
    platformMessageId?: string;
    source: "native_bot_event" | "internal_handoff";
    taskSummary: string;
    artifactRef?: string;
  }): FeishuBotHandoffRecord {
    const handoffId = input.handoffId?.trim() || `fho_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const now = this.now();
    return this.atomic(() => {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO feishu_bot_handoffs (
            handoff_id, recipient_binding_id, step, input_version, chain_id, root_message_id,
            room_id, thread_id, from_binding_id, platform_message_id, source, status,
            task_summary, artifact_ref, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
        )
        .run(
          handoffId, input.recipientBindingId, input.step, input.inputVersion, input.chainId,
          input.rootMessageId, input.roomId, input.threadId ?? null, input.fromBindingId,
          input.platformMessageId ?? null, input.source, input.taskSummary, input.artifactRef ?? null, now, now,
        );
      return this.getHandoff(handoffId, input.recipientBindingId, input.step, input.inputVersion)!;
    });
  }

  linkHandoffPlatformMessage(handoffId: string, platformMessageId: string, threadId?: string): number {
    return this.withRetry(() => {
      const res = this.db
        .prepare("UPDATE feishu_bot_handoffs SET platform_message_id = ?, thread_id = COALESCE(?, thread_id), updated_at = ? WHERE handoff_id = ?")
        .run(platformMessageId, threadId ?? null, this.now(), handoffId);
      return Number(res.changes ?? 0);
    });
  }

  getHandoff(handoffId: string, recipientBindingId: string, step: number, inputVersion: number): FeishuBotHandoffRecord | null {
    const row = this.db
      .prepare("SELECT * FROM feishu_bot_handoffs WHERE handoff_id = ? AND recipient_binding_id = ? AND step = ? AND input_version = ?")
      .get(handoffId, recipientBindingId, step, inputVersion) as Record<string, unknown> | undefined;
    return row ? this.toHandoff(row) : null;
  }

  findHandoffByPlatformMessage(roomId: string, platformMessageId: string, recipientBindingId?: string): FeishuBotHandoffRecord | null {
    const row = recipientBindingId
      ? (this.db.prepare("SELECT * FROM feishu_bot_handoffs WHERE room_id = ? AND platform_message_id = ? AND recipient_binding_id = ? LIMIT 1").get(roomId, platformMessageId, recipientBindingId) as Record<string, unknown> | undefined)
      : (this.db.prepare("SELECT * FROM feishu_bot_handoffs WHERE room_id = ? AND platform_message_id = ? LIMIT 1").get(roomId, platformMessageId) as Record<string, unknown> | undefined);
    return row ? this.toHandoff(row) : null;
  }

  findPendingHandoffForThread(roomId: string, threadId: string, fromBindingId: string, recipientBindingId: string): FeishuBotHandoffRecord | null {
    const row = this.db
      .prepare("SELECT * FROM feishu_bot_handoffs WHERE room_id = ? AND thread_id = ? AND from_binding_id = ? AND recipient_binding_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1")
      .get(roomId, threadId, fromBindingId, recipientBindingId) as Record<string, unknown> | undefined;
    return row ? this.toHandoff(row) : null;
  }

  /** Atomically claims `(handoffId, recipientBindingId, step, inputVersion)` and deducts 1 step from the parent causal chain. */
  claimHandoffAtomic(input: {
    handoffId: string;
    recipientBindingId: string;
    step: number;
    inputVersion: number;
    source: "native_bot_event" | "internal_handoff";
    effectiveMaxSteps?: number;
  }): {
    claimed: boolean;
    reason?: "not_found" | "already_claimed" | "chain_exhausted" | "chain_stopped";
    handoff?: FeishuBotHandoffRecord;
    chain?: FeishuCausalChainRecord;
  } {
    const now = this.now();
    return this.atomic(() => {
      const ho = this.getHandoff(input.handoffId, input.recipientBindingId, input.step, input.inputVersion);
      if (!ho) return { claimed: false, reason: "not_found" as const };
      const chain = this.getCausalChain(ho.chainId);
      if (!chain) return { claimed: false, reason: "not_found" as const };
      if (ho.status !== "pending") return { claimed: false, reason: "already_claimed" as const, handoff: ho, chain };
      if (chain.status === "stopped") return { claimed: false, reason: "chain_stopped" as const, handoff: ho, chain };
      const cap = Math.min(chain.maxSteps, clampFeishuBotChainDepth(input.effectiveMaxSteps, chain.maxSteps));
      if (chain.stepsUsed >= cap || chain.status === "exhausted") {
        this.db.prepare("UPDATE feishu_causal_chains SET status = 'exhausted', updated_at = ? WHERE chain_id = ?").run(now, chain.chainId);
        this.db.prepare("UPDATE feishu_bot_handoffs SET status = 'blocked', updated_at = ? WHERE handoff_id = ? AND recipient_binding_id = ? AND step = ? AND input_version = ?").run(now, ho.handoffId, ho.recipientBindingId, ho.step, ho.inputVersion);
        return {
          claimed: false,
          reason: "chain_exhausted" as const,
          handoff: this.getHandoff(ho.handoffId, ho.recipientBindingId, ho.step, ho.inputVersion)!,
          chain: this.getCausalChain(chain.chainId)!,
        };
      }
      const nextSteps = chain.stepsUsed + 1;
      const nextChainStatus = nextSteps >= cap ? "exhausted" : "active";
      const updHo = this.db
        .prepare("UPDATE feishu_bot_handoffs SET status = 'claimed', source = ?, updated_at = ? WHERE handoff_id = ? AND recipient_binding_id = ? AND step = ? AND input_version = ? AND status = 'pending'")
        .run(input.source, now, ho.handoffId, ho.recipientBindingId, ho.step, ho.inputVersion);
      if (Number(updHo.changes ?? 0) === 0) return { claimed: false, reason: "already_claimed" as const, handoff: ho, chain };
      this.db.prepare("UPDATE feishu_causal_chains SET steps_used = ?, status = ?, updated_at = ? WHERE chain_id = ?").run(nextSteps, nextChainStatus, now, chain.chainId);
      return {
        claimed: true,
        handoff: this.getHandoff(ho.handoffId, ho.recipientBindingId, ho.step, ho.inputVersion)!,
        chain: this.getCausalChain(chain.chainId)!,
      };
    });
  }

  completeHandoff(handoffId: string, recipientBindingId: string, step: number, inputVersion: number, status: "completed" | "blocked" | "expired"): void {
    this.withRetry(() => {
      this.db
        .prepare("UPDATE feishu_bot_handoffs SET status = ?, updated_at = ? WHERE handoff_id = ? AND recipient_binding_id = ? AND step = ? AND input_version = ?")
        .run(status, this.now(), handoffId, recipientBindingId, step, inputVersion);
    });
  }

  private toChain(r: Record<string, unknown>): FeishuCausalChainRecord {
    return {
      chainId: String(r.chain_id),
      authDomain: String(r.auth_domain),
      roomId: String(r.room_id),
      rootMessageId: String(r.root_message_id),
      ...(typeof r.thread_id === "string" && r.thread_id ? { threadId: r.thread_id } : {}),
      authorizedHumanId: String(r.authorized_human_id),
      stepsUsed: Number(r.steps_used ?? 0),
      maxSteps: clampFeishuBotChainDepth(Number(r.max_steps)),
      status: String(r.status) as FeishuCausalChainRecord["status"],
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  private toHandoff(r: Record<string, unknown>): FeishuBotHandoffRecord {
    return {
      handoffId: String(r.handoff_id),
      chainId: String(r.chain_id),
      rootMessageId: String(r.root_message_id),
      roomId: String(r.room_id),
      ...(typeof r.thread_id === "string" && r.thread_id ? { threadId: r.thread_id } : {}),
      fromBindingId: String(r.from_binding_id),
      recipientBindingId: String(r.recipient_binding_id),
      step: Number(r.step),
      inputVersion: Number(r.input_version),
      ...(typeof r.platform_message_id === "string" && r.platform_message_id ? { platformMessageId: r.platform_message_id } : {}),
      source: r.source === "native_bot_event" ? "native_bot_event" : "internal_handoff",
      status: String(r.status) as FeishuBotHandoffRecord["status"],
      taskSummary: String(r.task_summary ?? ""),
      ...(typeof r.artifact_ref === "string" && r.artifact_ref ? { artifactRef: r.artifact_ref } : {}),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }
}
