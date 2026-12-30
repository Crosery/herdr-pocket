import { WorkspaceStore } from "./assistant/workspace.ts";
import { MemoryMeshStore, type MemoryMeshStoreOptions } from "./assistant/memoryStore.ts";
import { AssistantMemoStore } from "./assistant/memoStore.ts";
import { TurnMailbox, type TurnMailboxOptions } from "./assistant/turnMailbox.ts";
import { EventHooksStore, type EventHooksStoreOptions } from "./assistant/eventHooks.ts";
import { StructuredMemoryStore, type StructuredMemoryStoreOptions } from "./assistant/structuredMemory.ts";
import { RuntimeVaultInjector, SafetyApprovalStore, type SafetyApprovalStoreOptions } from "./assistant/safetyBoundary.ts";
import {
  claimAssistantActionSql,
  deleteAssistantItemSql,
  recoverInterruptedAssistantActionsSql,
  type ClaimAssistantActionOpts,
  type ClaimAssistantActionResult,
  type StoredActionItemShape,
} from "./assistant/actionStore.ts";
import { Sealer } from "./assistant/configstore.ts";
import { PluginSetupStore } from "./assistant/pluginSetupStore.ts";
import { TeaStore } from "./teaStore.ts";
import { ensureEventDedupTableSql, hasEventDedupSql, pruneEventDedupSql, putEventsAtomicSql } from "./eventStoreSql.ts";
import { pruneEventsTieredSql, type TieredEventPruneOptions, type TieredEventPruneResult } from "./eventRetention.ts";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import {
  PAIR_CODE_WORDS as WORDS, sanitizeSyncedUiState,
  type Device,
  type DeviceKind,
  type SyncedUiStateV1,
} from "@herdr-pocket/protocol";

/** Device tokens are stored hashed; the plain token is shown once at pairing. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** `created_by` of the first-run setup code. */
const SETUP = "setup";
/** Both event queries and the overview are capped at the newest matching rows. */
const MAX_EVENT_ROWS = 5_000;

export interface PairCodeRow {
  code: string;
  kind: DeviceKind | null;
  expiresAt: number;
  createdBy: string | null;
}

export interface EventRow {
  ts: number;
  source: string;
  device?: string;
  kind: string;
  level: string;
  msg: string;
  /** JSON object, already clipped. */
  data?: string;
  /** Optional idempotency key (`_run:_seq`) persisted atomically with the event row. */
  dedupKey?: string;
  platform?: string;
  appVersion?: string;
}

export interface EventQuery {
  since?: number;
  until?: number;
  after?: number;
  device?: string;
  source?: string;
  kind?: string;
  levels?: string[];
  text?: string;
  platform?: string;
  appVersion?: string;
  limit?: number;
}

interface DeviceRow {
  id: string;
  name: string;
  kind: string;
  platform: string | null;
  app_version?: string | null;
  token_hash: string;
  created_at: number;
  last_seen_at: number;
  identity_pubkey: string | null;
  passkey_cred_id: string | null;
  passkey_cose_pub: string | null;
  passkey_sign_count: number | null;
  identity_fp: string | null;
}

export interface AssistantAttachmentRecord {
  id: string;
  kind: "image" | "file";
  name: string;
  mime: string;
  size: number;
  width?: number;
  height?: number;
  storageKey: string;
  createdAt: number;
}

export interface PasskeyAuthRecord {
  device: Device;
  publicKeySpki: string;
  signCount: number;
}

export class Store {
  private db: DatabaseSync;
  readonly pluginSetup: PluginSetupStore;
  private fallbackSealer?: Sealer;
  private readonly deviceByIdStmt: ReturnType<DatabaseSync["prepare"]>;

  /** Immutable birth marker: enabling the experiment after an upgrade must not reinterpret old data. */
  readonly firstConversation: "new-install" | "existing" | undefined;

  constructor(path: string, conversationEnabled = process.env.POCKET_FIRST_CHAT === "1") {
    this.db = new DatabaseSync(path);
    const eligible = conversationEnabled && !this.db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get();
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        platform TEXT,
        token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pair_codes (
        code TEXT PRIMARY KEY,
        kind TEXT,
        expires_at INTEGER NOT NULL,
        created_by TEXT
      );
      CREATE TABLE IF NOT EXISTS assistant_items (
        id TEXT PRIMARY KEY,
        ts INTEGER NOT NULL,
        json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS assistant_items_ts ON assistant_items (ts);
      CREATE TABLE IF NOT EXISTS assistant_reminders (
        id TEXT PRIMARY KEY,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS assistant_notices (
        id TEXT PRIMARY KEY,
        ts INTEGER NOT NULL,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS assistant_attachments (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        mime TEXT NOT NULL,
        size INTEGER NOT NULL,
        width INTEGER,
        height INTEGER,
        storage_key TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS assistant_attachments_created ON assistant_attachments (created_at);
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        source TEXT NOT NULL,
        device TEXT,
        kind TEXT NOT NULL,
        level TEXT NOT NULL,
        msg TEXT NOT NULL,
        data TEXT
      );
      CREATE INDEX IF NOT EXISTS events_ts ON events (ts);
      CREATE INDEX IF NOT EXISTS events_device ON events (device, ts);
      CREATE INDEX IF NOT EXISTS events_trouble ON events (id, ts, level) WHERE level IN ('warn', 'error');
    `);
    ensureEventDedupTableSql(this.db);
    this.ensureDeviceIdentityColumns();
    const marker = "assistant.first-conversation.new-install";
    if (eligible) this.putSetting(marker, true);
    this.firstConversation = this.getSetting(marker) === true ? "new-install" : conversationEnabled ? "existing" : undefined;
    this.pluginSetup = new PluginSetupStore(this.db);
    this.deviceByIdStmt = this.db.prepare("SELECT * FROM devices WHERE id = ?");
  }

  private ensureDeviceIdentityColumns(): void {
    const cols = new Set(
      (this.db.prepare("PRAGMA table_info(devices)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    const add: Array<[string, string]> = [
      ["identity_pubkey", "TEXT"],
      ["passkey_cred_id", "TEXT"],
      ["passkey_cose_pub", "TEXT"],
      ["passkey_sign_count", "INTEGER NOT NULL DEFAULT 0"],
      ["identity_fp", "TEXT"],
      ["app_version", "TEXT"],
    ];
    for (const [col, def] of add) {
      if (!cols.has(col)) this.db.exec(`ALTER TABLE devices ADD COLUMN ${col} ${def}`);
    }
    const evCols = new Set((this.db.prepare("PRAGMA table_info(events)").all() as Array<{ name: string }>).map((c) => c.name));
    if (!evCols.has("platform")) this.db.exec("ALTER TABLE events ADD COLUMN platform TEXT");
    if (!evCols.has("app_version")) this.db.exec("ALTER TABLE events ADD COLUMN app_version TEXT");
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS devices_identity_pub ON devices (identity_pubkey);
      CREATE INDEX IF NOT EXISTS devices_passkey_cred ON devices (passkey_cred_id);
      CREATE INDEX IF NOT EXISTS events_level_kind_ts ON events (level, kind, ts);
    `);
  }

  workspace(sealer: Sealer): WorkspaceStore {
    return new WorkspaceStore(this.db, sealer);
  }

  /** Returns the Store's shared fallback Sealer when no external Sealer file was provided. */
  defaultSealer(): Sealer {
    return (this.fallbackSealer ??= new Sealer(null));
  }

  memoryMesh(sealer?: Sealer, opts?: MemoryMeshStoreOptions): MemoryMeshStore {
    return new MemoryMeshStore(this.db, sealer ?? this.defaultSealer(), opts);
  }

  memoStore(opts?: { now?: () => number }): AssistantMemoStore {
    return new AssistantMemoStore(this.db, opts);
  }

  turnMailbox(sealer?: Sealer, opts?: TurnMailboxOptions): TurnMailbox {
    return new TurnMailbox(this.db, sealer ?? this.defaultSealer(), opts);
  }

  eventHooks(sealer?: Sealer, opts?: EventHooksStoreOptions): EventHooksStore {
    return new EventHooksStore(this.db, sealer ?? this.defaultSealer(), opts);
  }

  structuredMemory(sealer?: Sealer, opts?: StructuredMemoryStoreOptions): StructuredMemoryStore {
    return new StructuredMemoryStore(this.db, sealer ?? this.defaultSealer(), opts);
  }

  safetyApprovals(opts?: SafetyApprovalStoreOptions): SafetyApprovalStore {
    return new SafetyApprovalStore({ db: this.db, ...opts });
  }

  runtimeVault(sealer?: Sealer): RuntimeVaultInjector {
    return new RuntimeVaultInjector({ sealer: sealer ?? this.defaultSealer(), db: this.db });
  }

  tea(sealer?: Sealer): TeaStore {
    return new TeaStore(this.db, sealer ?? this.defaultSealer());
  }

  /** Exposes the shared SQLite handle for cohesive peer stores (OAuth, E2EE vault, tenant bindings). */
  database(): DatabaseSync {
    return this.db;
  }

  // Settings changed at run time (e.g. from the app): one JSON value per key.

  getSetting<T>(key: string): T | undefined {
    const row = this.db.prepare("SELECT json FROM settings WHERE key = ?").get(key) as { json: string } | undefined;
    return row ? (JSON.parse(row.json) as T) : undefined;
  }

  putSetting(key: string, value: unknown): void {
    this.db.prepare("INSERT OR REPLACE INTO settings (key, json) VALUES (?, ?)").run(key, JSON.stringify(value));
  }

  getUiState(): SyncedUiStateV1 {
    const saved = this.getSetting<SyncedUiStateV1>("ui_state_v1");
    return sanitizeSyncedUiState(saved);
  }

  putUiState(state: SyncedUiStateV1): SyncedUiStateV1 {
    const clean = sanitizeSyncedUiState(state);
    this.putSetting("ui_state_v1", clean);
    return clean;
  }

  // Event log (see eventlog.ts): rows are already redacted and clipped.

  hasEventDedup(device: string, dedupKey: string): boolean {
    return hasEventDedupSql(this.db, device, dedupKey);
  }

  putEvents(rows: EventRow[]): void {
    putEventsAtomicSql(this.db, rows);
  }

  /** Oldest first. `kind` matches itself and its dotted children (`assistant` matches `assistant.tool`). */
  queryEvents(q: EventQuery): Array<EventRow & { id: number }> {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (q.since !== undefined) (where.push("ts >= ?"), args.push(q.since));
    if (q.until !== undefined) (where.push("ts <= ?"), args.push(q.until));
    if (q.after !== undefined) (where.push("id > ?"), args.push(q.after));
    if (q.device) (where.push("device = ?"), args.push(q.device));
    if (q.source) (where.push("source = ?"), args.push(q.source));
    if (q.platform) (where.push("platform = ?"), args.push(q.platform));
    if (q.appVersion) (where.push("app_version = ?"), args.push(q.appVersion));
    const escapeLike = (s: string) => s.replace(/[\\%_]/g, "\\$&");
    if (q.kind) (where.push("(kind = ? OR kind LIKE ? ESCAPE '\\')"), args.push(q.kind, `${escapeLike(q.kind)}.%`));
    if (q.levels?.length) (where.push(`level IN (${q.levels.map(() => "?").join(",")})`), args.push(...q.levels));
    if (q.text) {
      const like = `%${escapeLike(q.text)}%`;
      where.push("(msg LIKE ? ESCAPE '\\' OR data LIKE ? ESCAPE '\\')");
      args.push(like, like);
    }
    const limit = Math.min(Math.max(q.limit ?? 200, 1), MAX_EVENT_ROWS);
    // Following (`after`) reads forward; otherwise the newest `limit` lines are what matters.
    const order = q.after !== undefined ? "ASC" : "DESC";
    const sql = `SELECT id, ts, source, device, kind, level, msg, data, platform, app_version FROM events ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id ${order} LIMIT ?`;
    const rows = this.db.prepare(sql).all(...args, limit) as unknown as Array<
      Omit<EventRow, "device" | "data" | "platform" | "appVersion"> & {
        id: number; device: string | null; data: string | null; platform: string | null; app_version: string | null;
      }
    >;
    const out = rows.map(({ app_version, platform, device, data, ...rest }) => ({
      ...rest,
      device: device ?? undefined,
      data: data ?? undefined,
      ...(platform ? { platform } : {}),
      ...(app_version ? { appVersion: app_version } : {}),
    }));
    return order === "DESC" ? out.reverse() : out;
  }

  /** Match queryEvents order and its shared cap before counting either level. */
  troubleSince(since: number): { warn: number; error: number } {
    const row = this.db.prepare(`
      SELECT count(*) FILTER (WHERE level = 'warn') AS warn, count(*) FILTER (WHERE level = 'error') AS error
      FROM (
        SELECT level FROM events WHERE ts >= ? AND level IN ('warn', 'error')
        ORDER BY id DESC LIMIT ?
      )
    `).get(since, MAX_EVENT_ROWS) as { warn: number; error: number };
    return { warn: row.warn, error: row.error };
  }

  /** Drops lines older than `before`, then all but the newest `keep`. */
  pruneEvents(before: number, keep: number): void {
    this.db.prepare("DELETE FROM events WHERE ts < ?").run(before);
    pruneEventDedupSql(this.db, before);
    const row = this.db.prepare("SELECT id FROM events ORDER BY id DESC LIMIT 1 OFFSET ?").get(keep) as { id: number } | undefined;
    if (row) this.db.prepare("DELETE FROM events WHERE id <= ?").run(row.id);
  }

  /** Tiered retention pruning preserving 14-day warn/error and core metrics under info floods. */
  pruneEventsTiered(opts: TieredEventPruneOptions): TieredEventPruneResult {
    return pruneEventsTieredSql(this.db, opts);
  }

  // Assistant thread, reminders and notices: opaque JSON rows owned by assistant/.

  putAssistantItem(id: string, ts: number, value: unknown): void {
    this.db.prepare("INSERT OR REPLACE INTO assistant_items (id, ts, json) VALUES (?, ?, ?)").run(id, ts, JSON.stringify(value));
  }

  deleteAssistantItem(id: string): boolean {
    return deleteAssistantItemSql(this.db, id);
  }

  claimAssistantAction<TItem extends StoredActionItemShape>(
    itemId: string,
    actionId: string,
    opts: ClaimAssistantActionOpts,
  ): ClaimAssistantActionResult<TItem> {
    return claimAssistantActionSql<TItem>(this.db, itemId, actionId, opts);
  }

  recoverInterruptedAssistantActions<
    TItem extends { id: string; ts: number; action?: { id: string; state: string; result?: string } },
  >(opts?: { runningResult?: string; pendingResult?: string }): {
    recoveredRunning: number;
    expiredPending: number;
    updatedItems: TItem[];
  } {
    return recoverInterruptedAssistantActionsSql<TItem>(this.db, opts);
  }

  /** Newest `limit` items, oldest first. */
  listAssistantItems<T>(limit: number, visible?: (item: T) => boolean): T[] {
    // Filter *before* the limit, without deleting or rewriting legacy archived records.
    if (visible) {
      const found: T[] = [];
      for (const row of this.db.prepare("SELECT json FROM assistant_items ORDER BY ts DESC, id DESC").iterate()) {
        const item = JSON.parse(String(row.json)) as T;
        if (visible(item)) found.push(item);
        if (found.length >= limit) break;
      }
      return found.reverse();
    }
    const rows = this.db.prepare("SELECT json FROM assistant_items ORDER BY ts DESC, id DESC LIMIT ?").all(limit) as Array<{ json: string }>;
    return rows.reverse().map((r) => JSON.parse(r.json) as T);
  }

  clearAssistantItems(): void {
    this.db.prepare("DELETE FROM assistant_items").run();
  }

  /** Keeps the newest `keep` items. */
  pruneAssistantItems(keep: number): void {
    this.db
      .prepare("DELETE FROM assistant_items WHERE id NOT IN (SELECT id FROM assistant_items ORDER BY ts DESC, id DESC LIMIT ?)")
      .run(keep);
  }

  putReminder(id: string, value: unknown): void {
    this.db.prepare("INSERT OR REPLACE INTO assistant_reminders (id, json) VALUES (?, ?)").run(id, JSON.stringify(value));
  }

  listReminders<T>(): T[] {
    return (this.db.prepare("SELECT json FROM assistant_reminders").all() as Array<{ json: string }>).map((r) => JSON.parse(r.json) as T);
  }

  deleteReminder(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM assistant_reminders WHERE id = ?").run(id).changes) > 0;
  }

  putNotice(id: string, ts: number, value: unknown, nowMs?: number): void {
    const NOTICE_RETENTION_MS = 3 * 86_400_000;
    this.db.prepare("INSERT OR REPLACE INTO assistant_notices (id, ts, json) VALUES (?, ?, ?)").run(id, ts, JSON.stringify(value));
    const refTs = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Number.isFinite(ts) ? ts : Date.now();
    this.db.prepare("DELETE FROM assistant_notices WHERE ts < ?").run(refTs - NOTICE_RETENTION_MS);
  }

  /** Notices newer than `since`, oldest first, at most `limit`. */
  noticesSince<T>(since: number, limit: number): T[] {
    const rows = this.db.prepare("SELECT json FROM assistant_notices WHERE ts > ? ORDER BY ts DESC LIMIT ?").all(since, limit) as Array<{ json: string }>;
    return rows.reverse().map((r) => JSON.parse(r.json) as T);
  }

  putAssistantAttachment(record: AssistantAttachmentRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO assistant_attachments
         (id, kind, name, mime, size, width, height, storage_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.kind,
        record.name,
        record.mime,
        record.size,
        record.width ?? null,
        record.height ?? null,
        record.storageKey,
        record.createdAt,
      );
  }

  getAssistantAttachment(id: string): AssistantAttachmentRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, kind, name, mime, size, width, height, storage_key, created_at
         FROM assistant_attachments WHERE id = ?`,
      )
      .get(id) as
      | {
          id: string;
          kind: string;
          name: string;
          mime: string;
          size: number;
          width: number | null;
          height: number | null;
          storage_key: string;
          created_at: number;
        }
      | undefined;
    if (!row) return null;
    return {
      id: row.id,
      kind: row.kind === "file" ? "file" : "image",
      name: row.name,
      mime: row.mime,
      size: row.size,
      ...(typeof row.width === "number" ? { width: row.width } : {}),
      ...(typeof row.height === "number" ? { height: row.height } : {}),
      storageKey: row.storage_key,
      createdAt: row.created_at,
    };
  }

  deleteAssistantAttachment(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM assistant_attachments WHERE id = ?").run(id).changes) > 0;
  }

  listAssistantAttachments(): AssistantAttachmentRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, kind, name, mime, size, width, height, storage_key, created_at
         FROM assistant_attachments ORDER BY created_at ASC`,
      )
      .all() as Array<{
      id: string;
      kind: string;
      name: string;
      mime: string;
      size: number;
      width: number | null;
      height: number | null;
      storage_key: string;
      created_at: number;
    }>;
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind === "file" ? "file" : "image",
      name: row.name,
      mime: row.mime,
      size: row.size,
      ...(typeof row.width === "number" ? { width: row.width } : {}),
      ...(typeof row.height === "number" ? { height: row.height } : {}),
      storageKey: row.storage_key,
      createdAt: row.created_at,
    }));
  }

  clearAssistantAttachments(): number {
    return Number(this.db.prepare("DELETE FROM assistant_attachments").run().changes);
  }

  close(): void {
    this.db.close();
  }

  createPairCode(opts: { kind?: DeviceKind; ttlSec?: number; createdBy?: string; digits?: number }): PairCodeRow {
    const now = Date.now();
    this.db.prepare("DELETE FROM pair_codes WHERE expires_at < ?").run(now);
    const ttl = Math.min(Math.max(opts.ttlSec ?? 600, 60), 3600);
    const digits = Math.min(Math.max(opts.digits ?? 4, 4), 8);
    for (;;) {
      const code = `${WORDS[randomInt(WORDS.length)]}-${String(randomInt(10 ** digits)).padStart(digits, "0")}`;
      const exists = this.db.prepare("SELECT 1 FROM pair_codes WHERE code = ?").get(code);
      if (exists) continue;
      const row: PairCodeRow = {
        code,
        kind: opts.kind ?? null,
        expiresAt: now + ttl * 1000,
        createdBy: opts.createdBy ?? null,
      };
      this.db
        .prepare("INSERT INTO pair_codes (code, kind, expires_at, created_by) VALUES (?, ?, ?, ?)")
        .run(row.code, row.kind, row.expiresAt, row.createdBy);
      return row;
    }
  }

  /**
   * Consumes a pair code (single use). A code presented by the wrong kind of
   * device is left intact: typing a computer's code on a phone must not burn it.
   */
  consumePairCode(code: string, kind: DeviceKind): PairCodeRow | "missing" | "expired" | "wrong_kind" {
    const norm = code.trim().toUpperCase();
    const row = this.db.prepare("SELECT code, kind, expires_at, created_by FROM pair_codes WHERE code = ?").get(norm) as
      | { code: string; kind: string | null; expires_at: number; created_by: string | null }
      | undefined;
    if (!row) return "missing";
    if (row.expires_at < Date.now()) {
      this.db.prepare("DELETE FROM pair_codes WHERE code = ?").run(norm);
      return "expired";
    }
    if (row.kind && row.kind !== kind) return "wrong_kind";
    this.db.prepare("DELETE FROM pair_codes WHERE code = ?").run(norm);
    return { code: row.code, kind: row.kind as DeviceKind | null, expiresAt: row.expires_at, createdBy: row.created_by };
  }

  /**
   * The first-run setup code: a one-time code for the first device, kept only while the
   * relay has no devices. Reuses a code with at least `minLeftMs` to go unless `fresh`.
   * Null once any device exists.
   */
  setupCode(opts: { ttlSec: number; minLeftMs: number; fresh?: boolean }): PairCodeRow | null {
    if (this.deviceCount() > 0) {
      this.dropSetupCodes();
      return null;
    }
    if (!opts.fresh) {
      const row = this.db
        .prepare("SELECT code, kind, expires_at, created_by FROM pair_codes WHERE created_by = ? AND expires_at > ? ORDER BY expires_at DESC LIMIT 1")
        .get(SETUP, Date.now() + opts.minLeftMs) as { code: string; kind: string | null; expires_at: number; created_by: string } | undefined;
      if (row) return { code: row.code, kind: null, expiresAt: row.expires_at, createdBy: row.created_by };
    }
    this.dropSetupCodes();
    return this.createPairCode({ ttlSec: opts.ttlSec, createdBy: SETUP, digits: 6 });
  }

  dropSetupCodes(): void {
    this.db.prepare("DELETE FROM pair_codes WHERE created_by = ?").run(SETUP);
  }

  deviceCount(): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM devices").get() as { n: number }).n);
  }

  /** "MacBook" -> "MacBook 2" when the name is taken, so the device list stays tellable apart. */
  uniqueName(name: string): string {
    const taken = new Set((this.db.prepare("SELECT name FROM devices").all() as Array<{ name: string }>).map((r) => r.name));
    if (!taken.has(name)) return name;
    for (let n = 2; ; n++) {
      const candidate = `${name.slice(0, 60)} ${n}`;
      if (!taken.has(candidate)) return candidate;
    }
  }

  createDevice(input: {
    name: string;
    kind: DeviceKind;
    platform?: string;
    identityPubKey?: string;
    identityFp?: string;
  }): { device: Device; token: string } {
    const now = Date.now();
    const id = randomUUID().replace(/-/g, "").slice(0, 12);
    const token = `hp_${randomBytes(32).toString("base64url")}`;
    this.db
      .prepare(
        "INSERT INTO devices (id, name, kind, platform, token_hash, created_at, last_seen_at, identity_pubkey, identity_fp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        id,
        input.name,
        input.kind,
        input.platform ?? null,
        hashToken(token),
        now,
        now,
        input.identityPubKey ?? null,
        input.identityFp ?? null,
      );
    // The relay is set up now, however this device got in: the first-run code must not outlive that.
    this.dropSetupCodes();
    return { device: this.toDevice(this.getRow(id)!), token };
  }

  /**
   * Re-authenticates an existing device preserving its immutable `device.id`, creation timestamp,
   * and bound Passkey credential while rotating its bearer token and updating live descriptors.
   */
  rotateDeviceToken(
    id: string,
    patch?: {
      name?: string;
      platform?: string;
      identityPubKey?: string;
      identityFp?: string;
    },
  ): { device: Device; token: string } | null {
    const cur = this.getRow(id);
    if (!cur) return null;
    const now = Date.now();
    const token = `hp_${randomBytes(32).toString("base64url")}`;
    this.db
      .prepare(
        `UPDATE devices
         SET token_hash = ?,
             last_seen_at = ?,
             name = ?,
             platform = ?,
             identity_pubkey = COALESCE(?, identity_pubkey),
             identity_fp = COALESCE(?, identity_fp)
         WHERE id = ?`,
      )
      .run(
        hashToken(token),
        now,
        patch?.name?.trim() || cur.name,
        patch?.platform ?? cur.platform,
        patch?.identityPubKey ?? null,
        patch?.identityFp ?? null,
        id,
      );
    this.dropSetupCodes();
    const next = this.getRow(id);
    return next ? { device: this.toDevice(next), token } : null;
  }

  findDeviceByIdentityPubKey(identityPubKey: string, kind?: DeviceKind): (Device & { identityPubKey?: string }) | null {
    const row = kind
      ? (this.db
          .prepare("SELECT * FROM devices WHERE identity_pubkey = ? AND kind = ? ORDER BY last_seen_at DESC LIMIT 1")
          .get(identityPubKey, kind) as DeviceRow | undefined)
      : (this.db
          .prepare("SELECT * FROM devices WHERE identity_pubkey = ? ORDER BY last_seen_at DESC LIMIT 1")
          .get(identityPubKey) as DeviceRow | undefined);
    return row ? { ...this.toDevice(row), ...(row.identity_pubkey ? { identityPubKey: row.identity_pubkey } : {}) } : null;
  }

  getDeviceIdentityRecord(id: string): { device: Device; identityPubKey?: string; passkeyCredId?: string } | null {
    const r = this.getRow(id);
    if (!r) return null;
    return {
      device: this.toDevice(r),
      ...(r.identity_pubkey ? { identityPubKey: r.identity_pubkey } : {}),
      ...(r.passkey_cred_id ? { passkeyCredId: r.passkey_cred_id } : {}),
    };
  }

  setDevicePasskey(id: string, credId: string, publicKeySpki: string): Device | null {
    this.db
      .prepare("UPDATE devices SET passkey_cred_id = ?, passkey_cose_pub = ?, passkey_sign_count = 0 WHERE id = ?")
      .run(credId, publicKeySpki, id);
    return this.getDevice(id);
  }

  findPasskeyAuthRecord(credId: string): PasskeyAuthRecord | null {
    const row = this.db
      .prepare("SELECT * FROM devices WHERE passkey_cred_id = ? LIMIT 1")
      .get(credId) as DeviceRow | undefined;
    if (!row || !row.passkey_cose_pub) return null;
    return {
      device: this.toDevice(row),
      publicKeySpki: row.passkey_cose_pub,
      signCount: row.passkey_sign_count ?? 0,
    };
  }

  setPasskeySignCount(id: string, signCount: number): void {
    this.db.prepare("UPDATE devices SET passkey_sign_count = ? WHERE id = ?").run(signCount, id);
  }

  deviceByToken(token: string): Device | null {
    const row = this.db.prepare("SELECT * FROM devices WHERE token_hash = ?").get(hashToken(token)) as
      | DeviceRow
      | undefined;
    return row ? this.toDevice(row) : null;
  }

  /** Recheck a viewer during a deferred foreground action without retaining the bearer. */
  matchesViewerSession(id: string, createdAt: number, digest: string): boolean {
    const row = this.getRow(id);
    return row?.kind === "viewer" && row.created_at === createdAt && row.token_hash === digest;
  }

  getDevice(id: string): Device | null {
    const row = this.getRow(id);
    return row ? this.toDevice(row) : null;
  }

  listDevices(): Device[] {
    const rows = this.db.prepare("SELECT * FROM devices ORDER BY kind, name").all() as unknown as DeviceRow[];
    return rows.map((r) => this.toDevice(r));
  }

  /** Returns the earliest-paired viewer device ID (owner/primary viewer), breaking timestamp ties by insertion order. */
  getPrimaryViewerDeviceId(): string | null {
    const row = this.db
      .prepare("SELECT id FROM devices WHERE kind = 'viewer' ORDER BY created_at ASC, rowid ASC LIMIT 1")
      .get() as { id: string } | undefined;
    return row?.id ?? null;
  }

  touch(id: string, platform?: string, appVersion?: string): void {
    this.db.prepare("UPDATE devices SET last_seen_at = ?, platform = COALESCE(?, platform), app_version = COALESCE(?, app_version) WHERE id = ?")
      .run(Date.now(), platform ?? null, appVersion ?? null, id);
  }

  rename(id: string, name: string): void {
    this.db.prepare("UPDATE devices SET name = ? WHERE id = ?").run(name, id);
  }

  deleteDevice(id: string): boolean {
    const r = this.db.prepare("DELETE FROM devices WHERE id = ?").run(id);
    try {
      this.db.prepare("DELETE FROM tea_device_bindings WHERE device_id = ?").run(id);
    } catch {
      // tea_device_bindings table may not yet be created in unit tests without TeaStore
    }
    return Number(r.changes) > 0;
  }

  private getRow(id: string): DeviceRow | undefined {
    return this.deviceByIdStmt.get(id) as DeviceRow | undefined;
  }

  private toDevice(r: DeviceRow): Device {
    return {
      id: r.id,
      name: r.name,
      kind: r.kind as DeviceKind,
      platform: r.platform ?? undefined,
      ...(r.app_version ? { version: r.app_version } : {}),
      online: false,
      createdAt: r.created_at,
      lastSeenAt: r.last_seen_at,
      ...(r.passkey_cred_id ? { passkeyLinked: true } : {}),
    };
  }
}
