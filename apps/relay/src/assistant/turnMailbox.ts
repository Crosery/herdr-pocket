/**
 * Non-destructive multi-channel SQLite turn mailbox for the Personal Assistant.
 *
 * Invariants:
 * - AES-256-GCM sealed payload persistence in `assistant_mailbox` + per-channel pause flags in
 *   `assistant_mailbox_channels` supporting `main`, `im:*`, `goal:*`, and `routine:*`.
 * - Atomic `saveHash` idempotency inside `BEGIN IMMEDIATE` transactions (strictly 1 row per unique
 *   `(channel, saveHash)` while preserving strict FIFO ordering).
 * - Crash-safe 10-minute `editId` locks auto-released on expiration across read, claim, edit,
 *   remove, and startup recovery (`recoverInFlight()`).
 * - Default `busyMessageMode` remains `"steer"` for low-level backward compatibility.
 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  AssistantBusyMessageMode,
  AssistantItem,
  AssistantItemAttachment,
  AssistantSourceDevice,
} from "@herdr-pocket/protocol";
import type { Sealer } from "./configstore.ts";
import type { TurnSlots, TurnSlotsSnapshot } from "./turnSlots.ts";

export type { AssistantBusyMessageMode };
export type MailboxChannel = "main" | `im:${string}` | `goal:${string}` | `routine:${string}`;
export type MailboxItemStatus = "queued" | "in_flight" | "done" | "cancelled";
export type MailboxQueueAction = "enqueue" | "edit" | "reorder" | "remove" | "pause" | "resume" | "steer_now";

/** Setting key storing the user's preferred busy-turn handling mode (`"steer"` | `"queue"`). */
export const SETTING_BUSY_MESSAGE_MODE = "assistant.busy_message_mode";
/** Low-level default preserves immediate mid-turn steer unless `"queue"` is explicitly selected. */
export const DEFAULT_BUSY_MESSAGE_MODE: AssistantBusyMessageMode = "steer";
/** Crash-safe edit lock TTL: 10 minutes before an abandoned editor lock auto-releases. */
export const MAILBOX_EDIT_LOCK_TTL_MS = 10 * 60 * 1000;
/** Maximum characters per queued turn text body (matches assistant chat limit). */
export const MAILBOX_MAX_TEXT_CHARS = 4_000;
export const MAILBOX_MAX_CHANNEL_LEN = 128;
export const MAILBOX_MAX_SAVE_HASH_LEN = 256;
export const MAILBOX_MAX_QUEUED_PER_CHANNEL = 500;
export const MAILBOX_DEFAULT_LIST_LIMIT = 100;
export const MAILBOX_MAX_LIST_LIMIT = 200;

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
  editId?: string;
  editLockedAt?: number;
  asker?: MailboxAsker;
  sourceDevice?: AssistantSourceDevice;
  attachments?: AssistantItemAttachment[];
  meta?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface MailboxListResult {
  channel: MailboxChannel;
  paused: boolean;
  totalQueued: number;
  items: MailboxEntry[];
}

export interface MailboxEnqueueInput {
  channel?: string;
  text: string;
  saveHash?: string;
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
export interface TurnMailboxOptions { now?: () => number; editLockTtlMs?: number; maxQueuedPerChannel?: number }

interface SealedMailboxPayload {
  text: string;
  saveHash?: string;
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
  if (typeof raw !== "string") throw new MailboxError(400, "bad_request", "channel 需要是字符串");
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "main") return "main";
  if (trimmed.length > MAILBOX_MAX_CHANNEL_LEN || !CHANNEL_PREFIX_RE.test(trimmed)) {
    throw new MailboxError(400, "bad_request", "channel 仅支持 main、im:*、goal:* 或 routine:*");
  }
  return trimmed as MailboxChannel;
}

function normalizeSaveHash(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string") throw new MailboxError(400, "bad_request", "saveHash 需要是字符串");
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAILBOX_MAX_SAVE_HASH_LEN) throw new MailboxError(400, "bad_request", "saveHash 长度超出限制");
  return trimmed;
}

function normalizeEditId(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string") throw new MailboxError(400, "bad_request", "editId 需要是字符串");
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!EDIT_ID_RE.test(trimmed)) throw new MailboxError(400, "bad_request", "editId 格式无效");
  return trimmed;
}

function sanitizeMeta(raw: unknown): Record<string, unknown> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new MailboxError(400, "bad_request", "meta 需要是对象");
  return { ...(raw as Record<string, unknown>) };
}

/** Builds a user chat `AssistantItem` consistently for live sends and mailbox drains. */
export function buildUserChatItem(
  id: string,
  ts: number,
  text: string,
  from?: MailboxAsker,
  sourceDevice?: AssistantSourceDevice,
  attachments?: AssistantItemAttachment[],
): AssistantItem {
  return {
    id,
    ts,
    role: "user",
    text,
    via: "text",
    ...(attachments?.length ? { attachments: attachments.map((a) => ({ ...a })) } : {}),
    origin: { channel: "app", chatType: "dm", ...(from?.name ? { sender: from.name } : {}), direction: "inbound" },
    ...(sourceDevice ? { sourceDevice } : {}),
  };
}

/** Builds a non-persisted preview `AssistantItem` returned when `say()` queues instead of steering. */
export function createQueuedUserItem(entry: MailboxEntry): AssistantItem {
  return buildUserChatItem(entry.id, entry.createdAt, entry.text, entry.asker, entry.sourceDevice, entry.attachments);
}

export class TurnMailbox {
  private readonly db: DatabaseSync;
  private readonly sealer: Sealer;
  private readonly now: () => number;
  private readonly editLockTtlMs: number;
  private readonly maxQueuedPerChannel: number;

  constructor(db: DatabaseSync, sealer: Sealer, opts: TurnMailboxOptions = {}) {
    this.db = db;
    this.sealer = sealer;
    this.now = opts.now ?? (() => Date.now());
    const rawTtl = opts.editLockTtlMs ?? MAILBOX_EDIT_LOCK_TTL_MS;
    this.editLockTtlMs = Math.max(1, Math.floor(Number.isFinite(rawTtl) ? rawTtl : MAILBOX_EDIT_LOCK_TTL_MS));
    const rawCap = opts.maxQueuedPerChannel ?? MAILBOX_MAX_QUEUED_PER_CHANNEL;
    this.maxQueuedPerChannel = Math.max(1, Math.floor(Number.isFinite(rawCap) ? rawCap : MAILBOX_MAX_QUEUED_PER_CHANNEL));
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
    const cutoff = nowMs - this.editLockTtlMs;
    const res = this.db
      .prepare("UPDATE assistant_mailbox SET edit_id = NULL, edit_locked_at = NULL, updated_at = ? WHERE edit_id IS NOT NULL AND (edit_locked_at IS NULL OR edit_locked_at <= ?)")
      .run(nowMs, cutoff);
    return Number(res.changes);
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
    this.db
      .prepare("INSERT INTO assistant_mailbox_channels (channel, paused, updated_at) VALUES (?, ?, ?) ON CONFLICT(channel) DO UPDATE SET paused = excluded.paused, updated_at = excluded.updated_at")
      .run(channel, paused ? 1 : 0, this.now());
    return channel;
  }

  pause(rawChannel?: string): { channel: MailboxChannel; paused: true } {
    return { channel: this.setChannelPaused(rawChannel, true), paused: true };
  }

  resume(rawChannel?: string): { channel: MailboxChannel; paused: false } {
    return { channel: this.setChannelPaused(rawChannel, false), paused: false };
  }

  enqueue(input: MailboxEnqueueInput): MailboxEnqueueResult {
    const channel = normalizeMailboxChannel(input.channel);
    const cleanText = typeof input.text === "string" ? input.text.trim().slice(0, MAILBOX_MAX_TEXT_CHARS) : "";
    const cleanAttachments = input.attachments?.length ? input.attachments.map((a) => ({ ...a })) : undefined;
    if (!cleanText && !cleanAttachments?.length) throw new MailboxError(400, "bad_request", "队列消息内容不能为空");
    const saveHash = normalizeSaveHash(input.saveHash);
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

      const queuedCount = Number((this.db.prepare("SELECT COUNT(*) AS n FROM assistant_mailbox WHERE channel = ? AND status = 'queued'").get(channel) as { n: number }).n);
      if (queuedCount >= this.maxQueuedPerChannel) {
        throw new MailboxError(429, "queue_full", `通道 ${channel} 排队消息已达上限（${this.maxQueuedPerChannel}）`);
      }

      const maxPos = Number((this.db.prepare("SELECT COALESCE(MAX(position), 0) AS m FROM assistant_mailbox WHERE channel = ?").get(channel) as { m: number }).m);
      const id = `mbx_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const payload: SealedMailboxPayload = {
        text: cleanText,
        ...(saveHash ? { saveHash } : {}),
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

  /** Claims the next unlocked FIFO queued entry in `channel` when not paused. */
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
    else this.markDone(id);
  }

  markDone(id: string): boolean {
    const res = this.db
      .prepare("UPDATE assistant_mailbox SET status = 'done', edit_id = NULL, edit_locked_at = NULL, updated_at = ? WHERE id = ? AND status = 'in_flight'")
      .run(this.now(), id);
    return Number(res.changes) > 0;
  }

  requeue(id: string): boolean {
    const res = this.db
      .prepare("UPDATE assistant_mailbox SET status = 'queued', updated_at = ? WHERE id = ? AND status = 'in_flight'")
      .run(this.now(), id);
    return Number(res.changes) > 0;
  }

  /** Crash-safe edit with 10-minute `editId` lock acquisition, update, or release. */
  edit(input: MailboxEditInput): MailboxEditResult {
    const id = typeof input.id === "string" ? input.id.trim() : "";
    if (!id) throw new MailboxError(400, "bad_request", "缺少队列条目 id");
    const requestedEditId = normalizeEditId(input.editId);
    const hasText = input.text !== undefined;
    const cleanText = hasText ? String(input.text).trim().slice(0, MAILBOX_MAX_TEXT_CHARS) : undefined;
    const hasAttachments = input.attachments !== undefined;
    const metaPatch = input.meta !== undefined ? sanitizeMeta(input.meta) : undefined;
    const hasContentPatch = hasText || hasAttachments || metaPatch !== undefined;
    const now = this.now();

    return this.runImmediate(() => {
      this.releaseExpiredLocksUnlocked(now);
      const row = this.rowById(id);
      if (!row) throw new MailboxError(404, "not_found", `未找到队列条目 ${id}`);
      if (row.status !== "queued") throw new MailboxError(409, "conflict", `队列条目当前状态为 ${row.status}，无法编辑`);
      if (row.edit_id && row.edit_id !== requestedEditId) {
        throw new MailboxError(409, "edit_locked", "该队列条目正在被其他编辑会话锁定");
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
      if (!nextText && !nextAttachments?.length) throw new MailboxError(400, "bad_request", "编辑后的队列消息内容不能为空");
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

  /** Reorders queued entries atomically via either an explicit `ids` list or `{ id, toIndex }`. */
  reorder(input: MailboxReorderInput): MailboxListResult {
    const now = this.now();
    const channel = this.runImmediate(() => {
      this.releaseExpiredLocksUnlocked(now);
      let resolved = input.channel !== undefined ? normalizeMailboxChannel(input.channel) : undefined;
      if (!resolved && input.id) {
        const target = this.rowById(input.id.trim());
        if (!target) throw new MailboxError(404, "not_found", `未找到队列条目 ${input.id}`);
        resolved = target.channel as MailboxChannel;
      }
      if (!resolved && Array.isArray(input.ids) && input.ids.length > 0) {
        const first = this.rowById(String(input.ids[0]).trim());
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
      if (Array.isArray(input.ids) && input.ids.length > 0) {
        const seen = new Set<string>();
        const head: string[] = [];
        for (const rawId of input.ids) {
          const id = String(rawId ?? "").trim();
          if (!id || seen.has(id)) continue;
          if (!currentSet.has(id)) throw new MailboxError(404, "not_found", `队列条目 ${id} 不存在或不在排队状态`);
          seen.add(id);
          head.push(id);
        }
        nextOrder = [...head, ...currentIds.filter((id) => !seen.has(id))];
      } else if (typeof input.id === "string" && input.id.trim() && typeof input.toIndex === "number") {
        const targetId = input.id.trim();
        const fromIdx = currentIds.indexOf(targetId);
        if (fromIdx < 0) throw new MailboxError(404, "not_found", `队列条目 ${targetId} 不存在或不在排队状态`);
        const boundedIdx = Math.max(0, Math.min(currentIds.length - 1, Math.floor(input.toIndex)));
        nextOrder = [...currentIds];
        nextOrder.splice(fromIdx, 1);
        nextOrder.splice(boundedIdx, 0, targetId);
      } else {
        throw new MailboxError(400, "bad_request", "reorder 需要提供 ids 数组或 { id, toIndex }");
      }

      const updatePos = this.db.prepare("UPDATE assistant_mailbox SET position = ?, updated_at = ? WHERE id = ?");
      for (let i = 0; i < nextOrder.length; i += 1) updatePos.run(i + 1, now, nextOrder[i]!);
      return ch;
    });
    return this.list({ channel });
  }

  remove(id: string, opts: { editId?: string } = {}): { removed: true; entry: MailboxEntry } {
    const cleanId = id.trim();
    if (!cleanId) throw new MailboxError(400, "bad_request", "缺少队列条目 id");
    const requestedEditId = normalizeEditId(opts.editId);
    const now = this.now();

    return this.runImmediate(() => {
      this.releaseExpiredLocksUnlocked(now);
      const row = this.rowById(cleanId);
      if (!row) throw new MailboxError(404, "not_found", `未找到队列条目 ${cleanId}`);
      if (row.status === "in_flight") throw new MailboxError(409, "conflict", "执行中的条目无法直接删除，请先停止当前回合");
      if (row.status === "queued" && row.edit_id && row.edit_id !== requestedEditId) {
        throw new MailboxError(409, "edit_locked", "该队列条目正在被其他编辑会话锁定");
      }
      this.db
        .prepare("UPDATE assistant_mailbox SET status = 'cancelled', edit_id = NULL, edit_locked_at = NULL, updated_at = ? WHERE id = ?")
        .run(now, cleanId);
      return { removed: true as const, entry: this.toEntry(this.rowById(cleanId)!) };
    });
  }

  /** Promotes an existing queued entry (by `id`) or creates an urgent entry (by `text`) into `in_flight` at head. */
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
  }): MailboxEntry {
    const now = this.now();
    const targetId = typeof input.id === "string" ? input.id.trim() : "";
    const requestedEditId = normalizeEditId(input.editId);

    if (targetId) {
      return this.runImmediate(() => {
        this.releaseExpiredLocksUnlocked(now);
        const row = this.rowById(targetId);
        if (!row) throw new MailboxError(404, "not_found", `未找到队列条目 ${targetId}`);
        if (row.status !== "queued") throw new MailboxError(409, "conflict", `队列条目状态为 ${row.status}，无法立即插队`);
        if (row.edit_id && row.edit_id !== requestedEditId) {
          throw new MailboxError(409, "edit_locked", "该队列条目正在被其他编辑会话锁定");
        }
        const minPos = Number((this.db.prepare("SELECT COALESCE(MIN(position), 1) AS m FROM assistant_mailbox WHERE channel = ?").get(row.channel) as { m: number }).m);
        this.db
          .prepare("UPDATE assistant_mailbox SET status = 'in_flight', position = ?, edit_id = NULL, edit_locked_at = NULL, updated_at = ? WHERE id = ?")
          .run(minPos - 1, now, targetId);
        return this.toEntry(this.rowById(targetId)!);
      });
    }

    const { entry } = this.enqueue({
      channel: input.channel,
      text: input.text ?? "",
      saveHash: input.saveHash,
      asker: input.asker,
      sourceDevice: input.sourceDevice,
      attachments: input.attachments,
      meta: input.meta,
    });
    return entry.status === "queued" ? this.promoteForSteerNow({ id: entry.id }) : entry;
  }
}

export interface AssistantQueueController {
  readonly mailbox: TurnMailbox;
  readonly slots: TurnSlots;
  getBusyMessageMode: () => AssistantBusyMessageMode;
  isBusy: () => boolean;
  onDrainChannel: (channel: MailboxChannel) => void;
  onSteerNowEntry: (entry: MailboxEntry) => AssistantItem;
}

export interface AssistantQueueHttpContext {
  asker?: MailboxAsker;
  sourceDevice?: AssistantSourceDevice;
  attachments?: AssistantItemAttachment[];
}

export interface AssistantQueueActionResponse {
  ok: true;
  action?: MailboxQueueAction;
  busyMessageMode: AssistantBusyMessageMode;
  channel: MailboxChannel;
  paused: boolean;
  totalQueued: number;
  items: MailboxEntry[];
  slots: TurnSlotsSnapshot;
  entry?: MailboxEntry;
  item?: AssistantItem;
  deduplicated?: boolean;
  removed?: boolean;
  steered?: boolean;
  editId?: string;
  lockExpiresAt?: number;
}

export function buildAssistantQueueListResponse(
  ctrl: AssistantQueueController,
  query: { channel?: string; includeDone?: boolean; limit?: number } = {},
): AssistantQueueActionResponse {
  return { ok: true, busyMessageMode: ctrl.getBusyMessageMode(), ...ctrl.mailbox.list(query), slots: ctrl.slots.snapshot() };
}

/** Shared POST /v1/assistant/queue dispatcher covering all 7 actions so server.ts stays concise. */
export function dispatchAssistantQueueAction(
  ctrl: AssistantQueueController,
  body: Record<string, unknown>,
  ctx: AssistantQueueHttpContext = {},
): AssistantQueueActionResponse {
  const action = typeof body.action === "string" ? body.action.trim() : "";
  const busyMessageMode = ctrl.getBusyMessageMode();
  const build = (
    act: MailboxQueueAction,
    list: MailboxListResult,
    extra: Partial<AssistantQueueActionResponse> = {},
  ): AssistantQueueActionResponse => ({
    ok: true,
    action: act,
    busyMessageMode,
    ...list,
    slots: ctrl.slots.snapshot(),
    ...extra,
  });

  switch (action) {
    case "enqueue": {
      const res = ctrl.mailbox.enqueue({
        channel: typeof body.channel === "string" ? body.channel : undefined,
        text: typeof body.text === "string" ? body.text : "",
        saveHash: typeof body.saveHash === "string" ? body.saveHash : undefined,
        asker: ctx.asker,
        sourceDevice: ctx.sourceDevice,
        attachments: ctx.attachments,
        meta: body.meta as Record<string, unknown> | undefined,
      });
      if (res.entry.channel === "main" && !ctrl.mailbox.isPaused("main") && !ctrl.isBusy()) ctrl.onDrainChannel("main");
      return build("enqueue", ctrl.mailbox.list({ channel: res.entry.channel }), { entry: res.entry, deduplicated: res.deduplicated });
    }
    case "edit": {
      const res = ctrl.mailbox.edit({
        id: typeof body.id === "string" ? body.id : "",
        ...(body.text !== undefined ? { text: String(body.text) } : {}),
        ...(typeof body.editId === "string" ? { editId: body.editId } : {}),
        ...(body.lock === true ? { lock: true } : {}),
        ...(body.release === true ? { release: true } : {}),
        ...(body.keepLock === true ? { keepLock: true } : {}),
        ...(ctx.attachments ? { attachments: ctx.attachments } : {}),
        ...(body.meta !== undefined ? { meta: body.meta as Record<string, unknown> } : {}),
      });
      if (res.entry.channel === "main" && !res.entry.editId && !ctrl.mailbox.isPaused("main") && !ctrl.isBusy()) {
        ctrl.onDrainChannel("main");
      }
      return build("edit", ctrl.mailbox.list({ channel: res.entry.channel }), {
        entry: res.entry,
        ...(res.editId ? { editId: res.editId } : {}),
        ...(res.lockExpiresAt !== undefined ? { lockExpiresAt: res.lockExpiresAt } : {}),
      });
    }
    case "reorder": {
      const list = ctrl.mailbox.reorder({
        channel: typeof body.channel === "string" ? body.channel : undefined,
        ids: Array.isArray(body.ids) ? body.ids.map(String) : undefined,
        id: typeof body.id === "string" ? body.id : undefined,
        toIndex: typeof body.toIndex === "number" ? body.toIndex : undefined,
      });
      return build("reorder", list);
    }
    case "remove": {
      const res = ctrl.mailbox.remove(typeof body.id === "string" ? body.id : "", {
        editId: typeof body.editId === "string" ? body.editId : undefined,
      });
      return build("remove", ctrl.mailbox.list({ channel: res.entry.channel }), { removed: true, entry: res.entry });
    }
    case "pause": {
      const res = ctrl.mailbox.pause(typeof body.channel === "string" ? body.channel : undefined);
      return build("pause", ctrl.mailbox.list({ channel: res.channel }));
    }
    case "resume": {
      const res = ctrl.mailbox.resume(typeof body.channel === "string" ? body.channel : undefined);
      if (res.channel === "main" && !ctrl.isBusy()) ctrl.onDrainChannel("main");
      return build("resume", ctrl.mailbox.list({ channel: res.channel }));
    }
    case "steer_now": {
      const entry = ctrl.mailbox.promoteForSteerNow({
        id: typeof body.id === "string" ? body.id : undefined,
        text: typeof body.text === "string" ? body.text : undefined,
        channel: typeof body.channel === "string" ? body.channel : undefined,
        editId: typeof body.editId === "string" ? body.editId : undefined,
        saveHash: typeof body.saveHash === "string" ? body.saveHash : undefined,
        asker: ctx.asker,
        sourceDevice: ctx.sourceDevice,
        attachments: ctx.attachments,
        meta: body.meta as Record<string, unknown> | undefined,
      });
      const item = ctrl.onSteerNowEntry(entry);
      return build("steer_now", ctrl.mailbox.list({ channel: entry.channel }), { entry, item, steered: true });
    }
    default:
      throw new MailboxError(400, "bad_request", "action 必须是 enqueue、edit、reorder、remove、pause、resume 或 steer_now 之一");
  }
}
