/**
 * Non-destructive multi-channel SQLite turn mailbox for the Personal Assistant.
 *
 * Invariants:
 * - AES-256-GCM sealed payload persistence in `assistant_mailbox` + per-channel pause flags in
 *   `assistant_mailbox_channels` supporting `main`, `im:*`, `goal:*`, and `routine:*`.
 * - Atomic `saveHash` idempotency inside `BEGIN IMMEDIATE` transactions (including `steer_now`).
 * - Crash-safe 10-minute `editId` locks auto-released on expiration across read, claim, edit,
 *   remove, and startup recovery (`recoverInFlight()`).
 * - Bounded DoS caps: 8 KiB meta cap, global channel cap, global & per-channel queued caps,
 *   history retention pruning, and `reorder.ids` cap.
 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  ASSISTANT_QUEUE_LIMITS,
  validateAssistantUserText,
  type AssistantBusyMessageMode,
  type AssistantItem,
  type AssistantItemAttachment,
  type AssistantMailboxChannel,
  type AssistantMailboxItemStatus,
  type AssistantMailboxQueueAction,
  type AssistantSourceDevice,
} from "@herdr-pocket/protocol";
import type { Sealer } from "./configstore.ts";

export type { AssistantBusyMessageMode };
export type MailboxChannel = AssistantMailboxChannel;
export type MailboxItemStatus = AssistantMailboxItemStatus;
export type MailboxQueueAction = AssistantMailboxQueueAction;

export const SETTING_BUSY_MESSAGE_MODE = "assistant.busy_message_mode";
export const DEFAULT_BUSY_MESSAGE_MODE: AssistantBusyMessageMode = "steer";
export const MAILBOX_EDIT_LOCK_TTL_MS = ASSISTANT_QUEUE_LIMITS.editLockTtlMs;
export const MAILBOX_MAX_TEXT_CHARS = ASSISTANT_QUEUE_LIMITS.maxTextChars;
export const MAILBOX_MAX_META_BYTES = ASSISTANT_QUEUE_LIMITS.maxMetaBytes;
export const MAILBOX_MAX_CHANNEL_LEN = ASSISTANT_QUEUE_LIMITS.maxChannelLen;
export const MAILBOX_MAX_SAVE_HASH_LEN = ASSISTANT_QUEUE_LIMITS.maxSaveHashLen;
export const MAILBOX_MAX_CHANNELS = ASSISTANT_QUEUE_LIMITS.maxChannels;
export const MAILBOX_MAX_QUEUED_PER_CHANNEL = ASSISTANT_QUEUE_LIMITS.maxQueuedPerChannel;
export const MAILBOX_MAX_TOTAL_QUEUED = ASSISTANT_QUEUE_LIMITS.maxTotalQueued;
export const MAILBOX_MAX_HISTORY_PER_CHANNEL = ASSISTANT_QUEUE_LIMITS.maxHistoryPerChannel;
export const MAILBOX_MAX_REORDER_IDS = ASSISTANT_QUEUE_LIMITS.maxReorderIds;
export const MAILBOX_DEFAULT_LIST_LIMIT = ASSISTANT_QUEUE_LIMITS.defaultListLimit;
export const MAILBOX_MAX_LIST_LIMIT = ASSISTANT_QUEUE_LIMITS.maxListLimit;

const CHANNEL_PREFIX_RE = /^(?:im|goal|routine):[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,119}$/;
const EDIT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;

export class MailboxError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "MailboxError";
    this.status = status;
    this.code = code;
  }
}

export interface MailboxAsker { id: string; name: string }

export interface MailboxEntry {
  id: string;
  channel: MailboxChannel;
  status: MailboxItemStatus;
  position: number;
  text: string;
  saveHash?: string;
  clientMessageId?: string;
  editId?: string;
  editLockedAt?: number;
  asker?: MailboxAsker;
  sourceDevice?: AssistantSourceDevice;
  attachments?: AssistantItemAttachment[];
  meta?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface MailboxListResult { channel: MailboxChannel; paused: boolean; totalQueued: number; items: MailboxEntry[] }

export interface MailboxEnqueueInput {
  channel?: string;
  text: string;
  saveHash?: string;
  clientMessageId?: string;
  asker?: MailboxAsker;
  sourceDevice?: AssistantSourceDevice;
  attachments?: AssistantItemAttachment[];
  meta?: Record<string, unknown>;
}

export interface MailboxEnqueueResult { entry: MailboxEntry; deduplicated: boolean }

export interface MailboxEditInput {
  id: string;
  text?: string;
  editId?: string;
  lock?: boolean;
  release?: boolean;
  keepLock?: boolean;
  attachments?: AssistantItemAttachment[];
  meta?: Record<string, unknown>;
}

export interface MailboxEditResult { entry: MailboxEntry; editId?: string; lockExpiresAt?: number }
export interface MailboxReorderInput { channel?: string; ids?: string[]; id?: string; toIndex?: number }
export interface MailboxRecoveryResult { recoveredInFlight: number; expiredEditLocks: number }
export interface TurnMailboxOptions {
  now?: () => number;
  editLockTtlMs?: number;
  maxQueuedPerChannel?: number;
  maxTotalQueued?: number;
  maxChannels?: number;
  maxHistoryPerChannel?: number;
}

interface SealedMailboxPayload {
  text: string;
  saveHash?: string;
  clientMessageId?: string;
  asker?: MailboxAsker;
  sourceDevice?: AssistantSourceDevice;
  attachments?: AssistantItemAttachment[];
  meta?: Record<string, unknown>;
}

interface MailboxDbRow {
  id: string;
  channel: string;
  status: string;
  position: number;
  save_hash_hmac: string | null;
  edit_id: string | null;
  edit_locked_at: number | null;
  payload: string;
  created_at: number;
  updated_at: number;
}

export function normalizeBusyMessageMode(raw: unknown): AssistantBusyMessageMode | undefined {
  return raw === "steer" || raw === "queue" ? raw : undefined;
}

export function normalizeMailboxChannel(raw?: unknown): MailboxChannel {
  if (raw === undefined || raw === null || raw === "") return "main";
  if (typeof raw !== "string") throw new MailboxError(400, "bad_request", "队列通道名必须是文字");
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "main") return "main";
  if (trimmed.length > MAILBOX_MAX_CHANNEL_LEN || !CHANNEL_PREFIX_RE.test(trimmed)) {
    throw new MailboxError(400, "bad_request", "队列通道格式不支持，请使用主对话或合法的渠道、目标、日程通道");
  }
  return trimmed as MailboxChannel;
}

function normalizeSaveHash(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string") throw new MailboxError(400, "bad_request", "幂等标识必须是文字");
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAILBOX_MAX_SAVE_HASH_LEN) throw new MailboxError(400, "bad_request", "幂等标识长度超出限制");
  return trimmed;
}

function normalizeEditId(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string") throw new MailboxError(400, "bad_request", "编辑锁标识必须是文字");
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!EDIT_ID_RE.test(trimmed)) throw new MailboxError(400, "bad_request", "编辑锁标识格式无效");
  return trimmed;
}

function sanitizeMeta(raw: unknown): Record<string, unknown> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new MailboxError(400, "bad_request", "附加信息必须是键值对象");
  const copy = { ...(raw as Record<string, unknown>) };
  const serialized = JSON.stringify(copy);
  if (Buffer.byteLength(serialized, "utf8") > MAILBOX_MAX_META_BYTES) {
    throw new MailboxError(400, "bad_request", "附加信息体积超出上限（最多 8 KB）");
  }
  return copy;
}

/** Builds a user chat `AssistantItem` consistently for live sends and mailbox drains. */
export function buildUserChatItem(
  id: string,
  ts: number,
  text: string,
  from?: MailboxAsker,
  sourceDevice?: AssistantSourceDevice,
  attachments?: AssistantItemAttachment[],
  clientMessageId?: string,
): AssistantItem {
  return {
    id,
    ts,
    role: "user",
    text,
    ...(clientMessageId ? { clientMessageId } : {}),
    via: "text",
    ...(attachments?.length ? { attachments: attachments.map((a) => ({ ...a })) } : {}),
    origin: { channel: "app", chatType: "dm", ...(from?.name ? { sender: from.name } : {}), direction: "inbound" },
    ...(sourceDevice ? { sourceDevice } : {}),
  };
}

/** Builds a non-persisted preview `AssistantItem` sharing the mailbox entry's `id` to prevent duplicate bubbles. */
export function createQueuedUserItem(entry: MailboxEntry): AssistantItem {
  return buildUserChatItem(entry.id, entry.createdAt, entry.text, entry.asker, entry.sourceDevice, entry.attachments, entry.clientMessageId);
}

export class TurnMailbox {
  private readonly db: DatabaseSync;
  private readonly sealer: Sealer;
  private readonly now: () => number;
  private readonly editLockTtlMs: number;
  private readonly maxQueuedPerChannel: number;
  private readonly maxTotalQueued: number;
  private readonly maxChannels: number;
  private readonly maxHistoryPerChannel: number;

  constructor(db: DatabaseSync, sealer: Sealer, opts: TurnMailboxOptions = {}) {
    this.db = db;
    this.sealer = sealer;
    this.now = opts.now ?? (() => Date.now());
    const bound = (v: number | undefined, fallback: number) => Math.max(1, Math.floor(Number.isFinite(v) ? v! : fallback));
    this.editLockTtlMs = bound(opts.editLockTtlMs, MAILBOX_EDIT_LOCK_TTL_MS);
    this.maxQueuedPerChannel = bound(opts.maxQueuedPerChannel, MAILBOX_MAX_QUEUED_PER_CHANNEL);
    this.maxTotalQueued = bound(opts.maxTotalQueued, MAILBOX_MAX_TOTAL_QUEUED);
    this.maxChannels = bound(opts.maxChannels, MAILBOX_MAX_CHANNELS);
    this.maxHistoryPerChannel = bound(opts.maxHistoryPerChannel, MAILBOX_MAX_HISTORY_PER_CHANNEL);
    this.initSchema();
    this.recoverInFlight();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS assistant_mailbox (
        id TEXT PRIMARY KEY,
        channel TEXT NOT NULL,
        status TEXT NOT NULL,
        position INTEGER NOT NULL,
        save_hash_hmac TEXT,
        edit_id TEXT,
        edit_locked_at INTEGER,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS assistant_mailbox_channel_pos
        ON assistant_mailbox (channel, status, position, created_at, id);
      CREATE INDEX IF NOT EXISTS assistant_mailbox_save_hash
        ON assistant_mailbox (channel, save_hash_hmac);
      CREATE TABLE IF NOT EXISTS assistant_mailbox_channels (
        channel TEXT PRIMARY KEY,
        paused INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  private runImmediate<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw err;
    }
  }

  private sealPayload(payload: SealedMailboxPayload): string {
    return JSON.stringify(this.sealer.seal(JSON.stringify(payload)));
  }

  private openPayload(raw: string): SealedMailboxPayload {
    try {
      const plain = this.sealer.open(JSON.parse(raw) as { iv: string; tag: string; data: string });
      if (!plain) return { text: "" };
      const parsed = JSON.parse(plain) as Partial<SealedMailboxPayload>;
      return {
        text: typeof parsed.text === "string" ? parsed.text : "",
        ...(typeof parsed.saveHash === "string" ? { saveHash: parsed.saveHash } : {}),
        ...(typeof parsed.clientMessageId === "string" ? { clientMessageId: parsed.clientMessageId } : {}),
        ...(parsed.asker ? { asker: parsed.asker } : {}),
        ...(parsed.sourceDevice ? { sourceDevice: parsed.sourceDevice } : {}),
        ...(Array.isArray(parsed.attachments) ? { attachments: parsed.attachments } : {}),
        ...(parsed.meta && typeof parsed.meta === "object" ? { meta: parsed.meta } : {}),
      };
    } catch {
      return { text: "" };
    }
  }

  private toEntry(row: MailboxDbRow): MailboxEntry {
    const payload = this.openPayload(row.payload);
    return {
      id: row.id,
      channel: row.channel as MailboxChannel,
      status: row.status as MailboxItemStatus,
      position: Number(row.position),
      text: payload.text,
      ...(payload.saveHash ? { saveHash: payload.saveHash } : {}),
      ...(payload.clientMessageId ? { clientMessageId: payload.clientMessageId } : {}),
      ...(row.edit_id ? { editId: row.edit_id } : {}),
      ...(typeof row.edit_locked_at === "number" ? { editLockedAt: row.edit_locked_at } : {}),
      ...(payload.asker ? { asker: payload.asker } : {}),
      ...(payload.sourceDevice ? { sourceDevice: payload.sourceDevice } : {}),
      ...(payload.attachments?.length ? { attachments: payload.attachments } : {}),
      ...(payload.meta ? { meta: payload.meta } : {}),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  private rowById(id: string): MailboxDbRow | undefined {
    return this.db.prepare("SELECT * FROM assistant_mailbox WHERE id = ?").get(id) as MailboxDbRow | undefined;
  }

  private releaseExpiredLocksUnlocked(nowMs: number): number {
    const res = this.db
      .prepare("UPDATE assistant_mailbox SET edit_id = NULL, edit_locked_at = NULL, updated_at = ? WHERE edit_id IS NOT NULL AND (edit_locked_at IS NULL OR edit_locked_at <= ?)")
      .run(nowMs, nowMs - this.editLockTtlMs);
    return Number(res.changes);
  }

  private pruneChannelHistoryUnlocked(channel: MailboxChannel): void {
    this.db
      .prepare(
        `DELETE FROM assistant_mailbox
         WHERE channel = ? AND status IN ('done', 'cancelled')
           AND id NOT IN (
             SELECT id FROM assistant_mailbox
             WHERE channel = ? AND status IN ('done', 'cancelled')
             ORDER BY updated_at DESC, id DESC LIMIT ?
           )`,
      )
      .run(channel, channel, this.maxHistoryPerChannel);
  }

  private enforceChannelCapUnlocked(channel: MailboxChannel): void {
    const exists =
      this.db.prepare("SELECT 1 FROM assistant_mailbox WHERE channel = ? LIMIT 1").get(channel) ||
      this.db.prepare("SELECT 1 FROM assistant_mailbox_channels WHERE channel = ? LIMIT 1").get(channel);
    if (exists) return;
    const countRow = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM (
           SELECT channel FROM assistant_mailbox
           UNION
           SELECT channel FROM assistant_mailbox_channels
         )`,
      )
      .get() as { n: number };
    if (Number(countRow.n) >= this.maxChannels) {
      throw new MailboxError(429, "queue_full", `排队通道数量已达上限（最多 ${this.maxChannels} 个）`);
    }
  }

  releaseExpiredEditLocks(nowMs = this.now()): number {
    return this.runImmediate(() => this.releaseExpiredLocksUnlocked(nowMs));
  }

  /** Crash-safe recovery: moves interrupted `in_flight` rows back to `queued` (FIFO preserved) and unlocks expired `editId`s. */
  recoverInFlight(nowMs = this.now()): MailboxRecoveryResult {
    return this.runImmediate(() => {
      const recovered = this.db.prepare("UPDATE assistant_mailbox SET status = 'queued', updated_at = ? WHERE status = 'in_flight'").run(nowMs);
      const expiredEditLocks = this.releaseExpiredLocksUnlocked(nowMs);
      return { recoveredInFlight: Number(recovered.changes), expiredEditLocks };
    });
  }

  isPaused(rawChannel?: string): boolean {
    const channel = normalizeMailboxChannel(rawChannel);
    const row = this.db.prepare("SELECT paused FROM assistant_mailbox_channels WHERE channel = ?").get(channel) as { paused: number } | undefined;
    return Boolean(row?.paused);
  }

  private setChannelPaused(rawChannel: string | undefined, paused: boolean): MailboxChannel {
    const channel = normalizeMailboxChannel(rawChannel);
    const now = this.now();
    this.runImmediate(() => {
      if (paused) this.enforceChannelCapUnlocked(channel);
      this.db
        .prepare("INSERT INTO assistant_mailbox_channels (channel, paused, updated_at) VALUES (?, ?, ?) ON CONFLICT(channel) DO UPDATE SET paused = excluded.paused, updated_at = excluded.updated_at")
        .run(channel, paused ? 1 : 0, now);
    });
    return channel;
  }

  pause(rawChannel?: string): { channel: MailboxChannel; paused: true } {
    return { channel: this.setChannelPaused(rawChannel, true), paused: true };
  }

  resume(rawChannel?: string): { channel: MailboxChannel; paused: false } {
    return { channel: this.setChannelPaused(rawChannel, false), paused: false };
  }

  /** Cancels all queued & in-flight items in a channel (used on `/clear` to prevent resurrection). */
  clearChannel(rawChannel?: string): number {
    const channel = normalizeMailboxChannel(rawChannel);
    const now = this.now();
    return this.runImmediate(() => {
      const res = this.db
        .prepare("UPDATE assistant_mailbox SET status = 'cancelled', edit_id = NULL, edit_locked_at = NULL, updated_at = ? WHERE channel = ? AND status IN ('queued', 'in_flight')")
        .run(now, channel);
      this.pruneChannelHistoryUnlocked(channel);
      return Number(res.changes);
    });
  }

  enqueue(input: MailboxEnqueueInput): MailboxEnqueueResult {
    const channel = normalizeMailboxChannel(input.channel);
    if (input.text !== undefined && typeof input.text !== "string") {
      throw new MailboxError(400, "bad_request", "排队消息内容必须是文字");
    }
    const textCheck = validateAssistantUserText(input.text ?? "", { maxChars: MAILBOX_MAX_TEXT_CHARS });
    if (!textCheck.ok) throw new MailboxError(400, textCheck.code, textCheck.message);
    const cleanText = textCheck.text;
    const cleanAttachments = input.attachments?.length ? input.attachments.map((a) => ({ ...a })) : undefined;
    if (!cleanText && !cleanAttachments?.length) throw new MailboxError(400, "bad_request", "排队消息内容不能为空");
    const saveHash = normalizeSaveHash(input.saveHash);
    const clientMessageId = typeof input.clientMessageId === "string" && input.clientMessageId.trim() ? input.clientMessageId.trim() : undefined;
    const meta = sanitizeMeta(input.meta);
    const now = this.now();

    return this.runImmediate(() => {
      this.releaseExpiredLocksUnlocked(now);
      const hashHmac = saveHash ? this.sealer.hmacSha256(`${channel}\0${saveHash}`) : null;
      if (hashHmac) {
        const existing = this.db
          .prepare("SELECT * FROM assistant_mailbox WHERE channel = ? AND save_hash_hmac = ? AND status != 'cancelled' ORDER BY created_at ASC, id ASC LIMIT 1")
          .get(channel, hashHmac) as MailboxDbRow | undefined;
        if (existing) return { entry: this.toEntry(existing), deduplicated: true };
      }

      this.enforceChannelCapUnlocked(channel);
      const totalQueued = Number((this.db.prepare("SELECT COUNT(*) AS n FROM assistant_mailbox WHERE status = 'queued'").get() as { n: number }).n);
      if (totalQueued >= this.maxTotalQueued) {
        throw new MailboxError(429, "queue_full", `全局排队消息已达上限（最多 ${this.maxTotalQueued} 条），请先清理部分消息`);
      }
      const queuedCount = Number((this.db.prepare("SELECT COUNT(*) AS n FROM assistant_mailbox WHERE channel = ? AND status = 'queued'").get(channel) as { n: number }).n);
      if (queuedCount >= this.maxQueuedPerChannel) {
        throw new MailboxError(429, "queue_full", `当前通道排队消息已达上限（最多 ${this.maxQueuedPerChannel} 条）`);
      }

      const maxPos = Number((this.db.prepare("SELECT COALESCE(MAX(position), 0) AS m FROM assistant_mailbox WHERE channel = ?").get(channel) as { m: number }).m);
      const id = `mbx_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const payload: SealedMailboxPayload = {
        text: cleanText,
        ...(saveHash ? { saveHash } : {}),
        ...(clientMessageId ? { clientMessageId } : {}),
        ...(input.asker ? { asker: { id: input.asker.id, name: input.asker.name } } : {}),
        ...(input.sourceDevice ? { sourceDevice: input.sourceDevice } : {}),
        ...(cleanAttachments ? { attachments: cleanAttachments } : {}),
        ...(meta ? { meta } : {}),
      };
      this.db
        .prepare("INSERT INTO assistant_mailbox (id, channel, status, position, save_hash_hmac, edit_id, edit_locked_at, payload, created_at, updated_at) VALUES (?, ?, 'queued', ?, ?, NULL, NULL, ?, ?, ?)")
        .run(id, channel, maxPos + 1, hashHmac, this.sealPayload(payload), now, now);
      return { entry: this.toEntry(this.rowById(id)!), deduplicated: false };
    });
  }

  get(id: string): MailboxEntry | null {
    const cleanId = id.trim();
    if (!cleanId) return null;
    this.releaseExpiredEditLocks();
    const row = this.rowById(cleanId);
    return row ? this.toEntry(row) : null;
  }

  list(opts: { channel?: string; includeDone?: boolean; limit?: number } = {}): MailboxListResult {
    const channel = normalizeMailboxChannel(opts.channel);
    this.releaseExpiredEditLocks(this.now());
    const limit = Math.min(Math.max(Math.floor(opts.limit ?? MAILBOX_DEFAULT_LIST_LIMIT), 1), MAILBOX_MAX_LIST_LIMIT);
    const statusClause = opts.includeDone ? "status IN ('queued', 'in_flight', 'done')" : "status IN ('queued', 'in_flight')";
    const rows = this.db
      .prepare(`SELECT * FROM assistant_mailbox WHERE channel = ? AND ${statusClause} ORDER BY CASE status WHEN 'in_flight' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END ASC, position ASC, created_at ASC, id ASC LIMIT ?`)
      .all(channel, limit) as unknown as MailboxDbRow[];
    const totalQueued = Number((this.db.prepare("SELECT COUNT(*) AS n FROM assistant_mailbox WHERE channel = ? AND status = 'queued'").get(channel) as { n: number }).n);
    return { channel, paused: this.isPaused(channel), totalQueued, items: rows.map((r) => this.toEntry(r)) };
  }

  claimNext(rawChannel?: string): MailboxEntry | null {
    const channel = normalizeMailboxChannel(rawChannel);
    const now = this.now();
    return this.runImmediate(() => {
      this.releaseExpiredLocksUnlocked(now);
      const pausedRow = this.db.prepare("SELECT paused FROM assistant_mailbox_channels WHERE channel = ?").get(channel) as { paused: number } | undefined;
      if (pausedRow?.paused) return null;
      const row = this.db
        .prepare("SELECT * FROM assistant_mailbox WHERE channel = ? AND status = 'queued' AND edit_id IS NULL ORDER BY position ASC, created_at ASC, id ASC LIMIT 1")
        .get(channel) as MailboxDbRow | undefined;
      if (!row) return null;
      this.db.prepare("UPDATE assistant_mailbox SET status = 'in_flight', updated_at = ? WHERE id = ?").run(now, row.id);
      return this.toEntry(this.rowById(row.id)!);
    });
  }

  /** Settles an in-flight entry after a turn ends (re-queueing on shutdown for crash recovery). */
  settleInFlight(id: string | null | undefined, stopReason?: string): void {
    if (!id) return;
    if (stopReason === "server_shutdown") this.requeue(id);
    else if (stopReason === "thread_cleared") this.cancelInFlight(id);
    else this.markDone(id);
  }

  private cancelInFlight(id: string): boolean {
    const now = this.now();
    return this.runImmediate(() => {
      const row = this.rowById(id);
      if (!row || row.status !== "in_flight") return false;
      this.db.prepare("UPDATE assistant_mailbox SET status = 'cancelled', edit_id = NULL, edit_locked_at = NULL, updated_at = ? WHERE id = ?").run(now, id);
      this.pruneChannelHistoryUnlocked(row.channel as MailboxChannel);
      return true;
    });
  }

  markDone(id: string): boolean {
    const now = this.now();
    return this.runImmediate(() => {
      const row = this.rowById(id);
      if (!row || row.status !== "in_flight") return false;
      this.db.prepare("UPDATE assistant_mailbox SET status = 'done', edit_id = NULL, edit_locked_at = NULL, updated_at = ? WHERE id = ?").run(now, id);
      this.pruneChannelHistoryUnlocked(row.channel as MailboxChannel);
      return true;
    });
  }

  requeue(id: string): boolean {
    const res = this.db
      .prepare("UPDATE assistant_mailbox SET status = 'queued', updated_at = ? WHERE id = ? AND status = 'in_flight'")
      .run(this.now(), id);
    return Number(res.changes) > 0;
  }

  /** Crash-safe edit with 10-minute `editId` lock acquisition, update, or release. */
  edit(input: MailboxEditInput): MailboxEditResult {
    if (typeof input.id !== "string" || !input.id.trim()) throw new MailboxError(400, "bad_request", "请指定要编辑的排队消息");
    const id = input.id.trim();
    const requestedEditId = normalizeEditId(input.editId);
    const hasText = input.text !== undefined;
    if (hasText && typeof input.text !== "string") throw new MailboxError(400, "bad_request", "编辑后的消息内容必须是文字");
    let cleanText: string | undefined;
    if (hasText) {
      const check = validateAssistantUserText(input.text, { maxChars: MAILBOX_MAX_TEXT_CHARS });
      if (!check.ok) throw new MailboxError(400, check.code, check.message);
      cleanText = check.text;
    }
    const hasAttachments = input.attachments !== undefined;
    const metaPatch = input.meta !== undefined ? sanitizeMeta(input.meta) : undefined;
    const hasContentPatch = hasText || hasAttachments || metaPatch !== undefined;
    const now = this.now();

    return this.runImmediate(() => {
      this.releaseExpiredLocksUnlocked(now);
      const row = this.rowById(id);
      if (!row) throw new MailboxError(404, "not_found", "未找到这条排队消息");
      if (row.status !== "queued") throw new MailboxError(409, "conflict", "这条消息已经开始处理或已结束，暂时无法编辑");
      if (row.edit_id && row.edit_id !== requestedEditId) {
        throw new MailboxError(409, "edit_locked", "这条消息正在其他窗口编辑，请稍后再试");
      }

      if (!hasContentPatch && input.release === true) {
        this.db.prepare("UPDATE assistant_mailbox SET edit_id = NULL, edit_locked_at = NULL, updated_at = ? WHERE id = ?").run(now, id);
        return { entry: this.toEntry(this.rowById(id)!) };
      }

      if (!hasContentPatch) {
        const nextEditId = requestedEditId ?? row.edit_id ?? `edit_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
        this.db.prepare("UPDATE assistant_mailbox SET edit_id = ?, edit_locked_at = ?, updated_at = ? WHERE id = ?").run(nextEditId, now, now, id);
        return { entry: this.toEntry(this.rowById(id)!), editId: nextEditId, lockExpiresAt: now + this.editLockTtlMs };
      }

      const prev = this.openPayload(row.payload);
      const nextText = cleanText !== undefined ? cleanText : prev.text;
      const nextAttachments = hasAttachments ? input.attachments?.map((a) => ({ ...a })) : prev.attachments;
      if (!nextText && !nextAttachments?.length) throw new MailboxError(400, "bad_request", "编辑后的排队消息内容不能为空");
      const nextPayload: SealedMailboxPayload = {
        ...prev,
        text: nextText,
        ...(nextAttachments?.length ? { attachments: nextAttachments } : {}),
        ...(metaPatch !== undefined ? { meta: metaPatch } : {}),
      };
      const keepEditId =
        input.keepLock === true ? requestedEditId ?? row.edit_id ?? `edit_${randomUUID().replace(/-/g, "").slice(0, 12)}` : null;
      this.db
        .prepare("UPDATE assistant_mailbox SET payload = ?, edit_id = ?, edit_locked_at = ?, updated_at = ? WHERE id = ?")
        .run(this.sealPayload(nextPayload), keepEditId, keepEditId ? now : null, now, id);
      return {
        entry: this.toEntry(this.rowById(id)!),
        ...(keepEditId ? { editId: keepEditId, lockExpiresAt: now + this.editLockTtlMs } : {}),
      };
    });
  }

  /** Reorders queued entries atomically via either a bounded `ids` list or `{ id, toIndex }`. */
  reorder(input: MailboxReorderInput): MailboxListResult {
    const now = this.now();
    const channel = this.runImmediate(() => {
      this.releaseExpiredLocksUnlocked(now);
      let resolved = input.channel !== undefined ? normalizeMailboxChannel(input.channel) : undefined;
      if (!resolved && typeof input.id === "string" && input.id.trim()) {
        const target = this.rowById(input.id.trim());
        if (!target) throw new MailboxError(404, "not_found", "未找到要调整顺序的排队消息");
        resolved = target.channel as MailboxChannel;
      }
      if (!resolved && Array.isArray(input.ids) && input.ids.length > 0 && typeof input.ids[0] === "string") {
        const first = this.rowById(input.ids[0].trim());
        if (first) resolved = first.channel as MailboxChannel;
      }
      const ch = resolved ?? "main";
      const currentIds = (
        this.db
          .prepare("SELECT id FROM assistant_mailbox WHERE channel = ? AND status = 'queued' ORDER BY position ASC, created_at ASC, id ASC")
          .all(ch) as Array<{ id: string }>
      ).map((r) => r.id);
      const currentSet = new Set(currentIds);

      let nextOrder: string[];
      if (Array.isArray(input.ids)) {
        if (input.ids.length === 0 || input.ids.length > MAILBOX_MAX_REORDER_IDS) {
          throw new MailboxError(400, "bad_request", `排序列表长度需在 1 到 ${MAILBOX_MAX_REORDER_IDS} 条之间`);
        }
        const seen = new Set<string>();
        const head: string[] = [];
        for (const rawId of input.ids) {
          if (typeof rawId !== "string" || !rawId.trim()) throw new MailboxError(400, "bad_request", "排序列表中的消息编号必须是文字");
          const id = rawId.trim();
          if (seen.has(id)) continue;
          if (!currentSet.has(id)) throw new MailboxError(404, "not_found", "排序列表中包含不存在或已不再排队的消息");
          seen.add(id);
          head.push(id);
        }
        nextOrder = [...head, ...currentIds.filter((id) => !seen.has(id))];
      } else if (typeof input.id === "string" && input.id.trim() && typeof input.toIndex === "number" && Number.isFinite(input.toIndex)) {
        const targetId = input.id.trim();
        const fromIdx = currentIds.indexOf(targetId);
        if (fromIdx < 0) throw new MailboxError(404, "not_found", "该消息不存在或已不再排队状态");
        const boundedIdx = Math.max(0, Math.min(currentIds.length - 1, Math.floor(input.toIndex)));
        nextOrder = [...currentIds];
        nextOrder.splice(fromIdx, 1);
        nextOrder.splice(boundedIdx, 0, targetId);
      } else {
        throw new MailboxError(400, "bad_request", "请提供新的消息顺序列表或目标位置");
      }

      const updatePos = this.db.prepare("UPDATE assistant_mailbox SET position = ?, updated_at = ? WHERE id = ?");
      for (let i = 0; i < nextOrder.length; i += 1) updatePos.run(i + 1, now, nextOrder[i]!);
      return ch;
    });
    return this.list({ channel });
  }

  remove(id: string, opts: { editId?: string } = {}): { removed: true; entry: MailboxEntry } {
    if (typeof id !== "string" || !id.trim()) throw new MailboxError(400, "bad_request", "请指定要移除的排队消息");
    const cleanId = id.trim();
    const requestedEditId = normalizeEditId(opts.editId);
    const now = this.now();

    return this.runImmediate(() => {
      this.releaseExpiredLocksUnlocked(now);
      const row = this.rowById(cleanId);
      if (!row) throw new MailboxError(404, "not_found", "未找到这条排队消息");
      if (row.status === "in_flight") throw new MailboxError(409, "conflict", "这条消息正在处理中，请先停止当前回复");
      if (row.status === "queued" && row.edit_id && row.edit_id !== requestedEditId) {
        throw new MailboxError(409, "edit_locked", "这条消息正在其他窗口编辑，请稍后再试");
      }
      this.db
        .prepare("UPDATE assistant_mailbox SET status = 'cancelled', edit_id = NULL, edit_locked_at = NULL, updated_at = ? WHERE id = ?")
        .run(now, cleanId);
      const updated = this.rowById(cleanId)!;
      this.pruneChannelHistoryUnlocked(row.channel as MailboxChannel);
      return { removed: true as const, entry: this.toEntry(updated) };
    });
  }

  /**
   * Promotes an existing queued entry (by `id`) or creates an urgent entry (by `text`) into `in_flight` at head.
   * When `saveHash` matches an already `in_flight` or `done` entry, returns `{ entry, alreadyHandled: true }`
   * so callers skip re-running the LLM idempotently.
   */
  promoteForSteerNow(input: {
    id?: string;
    text?: string;
    channel?: string;
    editId?: string;
    saveHash?: string;
    asker?: MailboxAsker;
    sourceDevice?: AssistantSourceDevice;
    attachments?: AssistantItemAttachment[];
    meta?: Record<string, unknown>;
  }): { entry: MailboxEntry; alreadyHandled: boolean } {
    const now = this.now();
    const targetId = typeof input.id === "string" ? input.id.trim() : "";
    const requestedEditId = normalizeEditId(input.editId);

    if (targetId) {
      return this.runImmediate(() => {
        this.releaseExpiredLocksUnlocked(now);
        const row = this.rowById(targetId);
        if (!row) throw new MailboxError(404, "not_found", "未找到要立即插队的排队消息");
        if (row.status === "in_flight" || row.status === "done") {
          return { entry: this.toEntry(row), alreadyHandled: true };
        }
        if (row.status !== "queued") throw new MailboxError(409, "conflict", "这条消息已取消，无法立即插队");
        if (row.edit_id && row.edit_id !== requestedEditId) {
          throw new MailboxError(409, "edit_locked", "这条消息正在其他窗口编辑，请稍后再试");
        }
        const minPos = Number((this.db.prepare("SELECT COALESCE(MIN(position), 1) AS m FROM assistant_mailbox WHERE channel = ?").get(row.channel) as { m: number }).m);
        this.db
          .prepare("UPDATE assistant_mailbox SET status = 'in_flight', position = ?, edit_id = NULL, edit_locked_at = NULL, updated_at = ? WHERE id = ?")
          .run(minPos - 1, now, targetId);
        return { entry: this.toEntry(this.rowById(targetId)!), alreadyHandled: false };
      });
    }

    const { entry, deduplicated } = this.enqueue({
      channel: input.channel,
      text: input.text ?? "",
      saveHash: input.saveHash,
      asker: input.asker,
      sourceDevice: input.sourceDevice,
      attachments: input.attachments,
      meta: input.meta,
    });
    if (deduplicated && entry.status !== "queued") {
      return { entry, alreadyHandled: true };
    }
    return this.promoteForSteerNow({ id: entry.id });
  }

  /** Looks up an existing mailbox entry by channel + saveHash/clientMessageId without mutating state. */
  findBySaveHash(channelInput: string | undefined, saveHash: string | undefined): MailboxEntry | undefined {
    const clean = normalizeSaveHash(saveHash);
    if (!clean) return undefined;
    const channel = normalizeMailboxChannel(channelInput);
    const hashHmac = this.sealer.hmacSha256(`${channel}\0${clean}`);
    const row = this.db
      .prepare("SELECT * FROM assistant_mailbox WHERE channel = ? AND save_hash_hmac = ? AND status != 'cancelled' ORDER BY created_at DESC LIMIT 1")
      .get(channel, hashHmac) as MailboxDbRow | undefined;
    return row ? this.toEntry(row) : undefined;
  }

  /** Cancels a queued mailbox item matching `clientMessageId` (if still queued) without touching other turns. */
  cancelQueuedByClientMessageId(clientMessageId: string): boolean {
    const cid = clientMessageId.trim();
    if (!cid) return false;
    const hashHmac = this.sealer.hmacSha256(`main\0${cid}`);
    const now = this.now();
    return this.runImmediate(() => {
      const row = this.db
        .prepare("SELECT id FROM assistant_mailbox WHERE channel = 'main' AND save_hash_hmac = ? AND status = 'queued' ORDER BY created_at DESC LIMIT 1")
        .get(hashHmac) as { id: string } | undefined;
      if (!row) return false;
      this.db.prepare("UPDATE assistant_mailbox SET status = 'cancelled', edit_id = NULL, edit_locked_at = NULL, updated_at = ? WHERE id = ?").run(now, row.id);
      return true;
    });
  }
}
