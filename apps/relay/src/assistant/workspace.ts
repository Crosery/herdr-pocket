import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  ASSISTANT_MEMORY_LIMITS,
  TASK_SCHEDULED_TIME_RE,
  isValidCalendarDateKey,
  WORKSPACE_LIMITS,
  type WorkspacePage,
  type WorkspaceReceipt,
  type WorkspaceRow,
  type WorkspaceTask,
  type WorkspaceWrite,
} from "@herdr-pocket/protocol";
import { ConfigError } from "./configContract.ts";
import type { Sealer } from "../sealer.ts";
import { CalendarIdentityStore } from "./calendarIdentityStore.ts";

const record = (v: unknown): v is Record<string, unknown> => v != null && typeof v === "object" && !Array.isArray(v);
const only = (obj: Record<string, unknown>, keys: string) => Object.keys(obj).every(k => keys.split(" ").includes(k));
const text = (v: unknown): v is string => typeof v === "string";
const id = (v: unknown) => text(v) && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(v);
const timestamp = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const optionalTexts = (obj: Record<string, unknown>, fields: string) => fields.split(" ").every(k => !(k in obj) || text(obj[k]));
const oneOf = (v: unknown, options: string) => text(v) && options.split(" ").includes(v);

const COMPLETION_RECEIPT_MAX_SUMMARY_CHARS = 1200;
const COMPLETION_RECEIPT_MAX_META_CHARS = 256;

function validCompletionReceipt(r: unknown): boolean {
  if (
    !record(r) ||
    !only(r, "sourceKind deviceId deviceName agentKey sessionTitle sessionKey spaceName harness summary matchReason completedAt")
  ) {
    return false;
  }
  if (!oneOf(r.sourceKind, "agent_session owner_chat voice_call agent_notice calendar_trigger")) return false;
  if (!text(r.summary) || !r.summary.trim() || r.summary.length > COMPLETION_RECEIPT_MAX_SUMMARY_CHARS) return false;
  if (!timestamp(r.completedAt)) return false;
  for (const field of ["deviceId", "deviceName", "agentKey", "sessionTitle", "sessionKey", "spaceName", "harness", "matchReason"] as const) {
    if (field in r && !(text(r[field]) && (r[field] as string).length <= COMPLETION_RECEIPT_MAX_META_CHARS)) return false;
  }
  return true;
}

function validTrace(t: unknown): boolean {
  if (!record(t) || !only(t, "messages executionResult sessionSnapshot completionReceipt lastRunStatus failedStage lastAttemptAt recoverable partialSummary retryCount") || !optionalTexts(t, "executionResult failedStage partialSummary")) return false;
  if (t.lastRunStatus !== undefined && !oneOf(t.lastRunStatus, "ok partial failed timed_out unverified")) return false;
  if (t.lastAttemptAt !== undefined && !timestamp(t.lastAttemptAt)) return false;
  if (t.recoverable !== undefined && typeof t.recoverable !== "boolean") return false;
  if (t.retryCount !== undefined && !(typeof t.retryCount === "number" && Number.isInteger(t.retryCount) && t.retryCount >= 0)) return false;
  const s = t.sessionSnapshot;
  if (s !== undefined && !(record(s) && only(s, "agentKey title harness sessionKey deviceId deviceName spaceName capturedAt") &&
      text(s.agentKey) && text(s.title) && timestamp(s.capturedAt) && optionalTexts(s, "harness sessionKey deviceId deviceName spaceName"))) return false;
  if (t.completionReceipt !== undefined && !validCompletionReceipt(t.completionReceipt)) return false;
  if (!Array.isArray(t.messages) || t.messages.length > WORKSPACE_LIMITS.messages) return false;
  const seen = new Set<string>();
  return t.messages.every(m => {
    if (!record(m) || !only(m, "id role text ts") || !text(m.id) || !m.id || seen.has(m.id)) return false;
    seen.add(m.id);
    return oneOf(m.role, "user assistant hrp result") && text(m.text) && timestamp(m.ts);
  });
}

function validRecurrence(r: unknown): boolean {
  if (!record(r) || !only(r, "kind times daysOfWeek weekdays intervalDays cronExpr excludeDates skipWeekends skipPublicHolidays tzOffsetMinutes paused skipNextDateKey")) return false;
  if (!oneOf(r.kind, "daily weekdays weekly interval cron")) return false;
  if (r.times !== undefined && !(Array.isArray(r.times) && r.times.length <= 24 && r.times.every((t) => text(t) && /^([01]?\d|2[0-3]):[0-5]\d$/.test(t)))) return false;
  if (r.daysOfWeek !== undefined && !(Array.isArray(r.daysOfWeek) && r.daysOfWeek.length <= 7 && r.daysOfWeek.every((d) => typeof d === "number" && Number.isInteger(d) && d >= 0 && d <= 6))) return false;
  if (r.weekdays !== undefined && !(Array.isArray(r.weekdays) && r.weekdays.length <= 7 && r.weekdays.every((d) => typeof d === "number" && Number.isInteger(d) && d >= 0 && d <= 6))) return false;
  if (r.intervalDays !== undefined && !(typeof r.intervalDays === "number" && Number.isInteger(r.intervalDays) && r.intervalDays >= 1 && r.intervalDays <= 366)) return false;
  if (r.cronExpr !== undefined && !(text(r.cronExpr) && r.cronExpr.length <= 256)) return false;
  if (r.excludeDates !== undefined && !(Array.isArray(r.excludeDates) && r.excludeDates.length <= 128 && r.excludeDates.every((d) => text(d) && isValidCalendarDateKey(d)))) return false;
  if (r.skipWeekends !== undefined && typeof r.skipWeekends !== "boolean") return false;
  if (r.skipPublicHolidays !== undefined && typeof r.skipPublicHolidays !== "boolean") return false;
  if (r.tzOffsetMinutes !== undefined && !(typeof r.tzOffsetMinutes === "number" && Number.isInteger(r.tzOffsetMinutes) && r.tzOffsetMinutes >= -720 && r.tzOffsetMinutes <= 840)) return false;
  if (r.paused !== undefined && typeof r.paused !== "boolean") return false;
  if (r.skipNextDateKey !== undefined && !(text(r.skipNextDateKey) && isValidCalendarDateKey(r.skipNextDateKey))) return false;
  return true;
}

function validScheduledAction(a: unknown): boolean {
  if (!record(a) || !only(a, "kind agentKey text enter waitIdle approvedByUser")) return false;
  if (a.kind !== "send_to_agent") return false;
  if (!text(a.agentKey) || !a.agentKey.trim() || a.agentKey.length > 256) return false;
  if (!text(a.text) || !a.text.trim() || a.text.length > 2000) return false;
  if (a.enter !== undefined && typeof a.enter !== "boolean") return false;
  if (a.waitIdle !== undefined && typeof a.waitIdle !== "boolean") return false;
  if (a.approvedByUser !== undefined && typeof a.approvedByUser !== "boolean") return false;
  return true;
}

function validChange(p: unknown): p is WorkspaceWrite {
  if (!record(p) || !only(p, "id kind base mutation value") || !id(p.id) || !id(p.mutation) || !timestamp(p.base) ||
      !oneOf(p.kind, "task source")) return false;
  const v = p.value;
  if (v === null) return true;
  if (!record(v) || v.id !== p.id || !timestamp(v.createdAt)) return false;
  if (p.kind === "source") {
    return only(v, "id kind name target enabled linkedFeedId feedKind description createdAt") &&
      oneOf(v.kind, "pocket qq webhook custom github rss") && text(v.name) && text(v.target) && typeof v.enabled === "boolean" &&
      optionalTexts(v, "description") && (v.linkedFeedId === undefined || id(v.linkedFeedId)) &&
      (v.feedKind === undefined || (v.kind === "rss" && v.feedKind === "rss") || (v.kind === "github" && oneOf(v.feedKind, "github-issues github-releases")));
  }
  return only(v, "id title goal notes dateKey scheduledTime triggerAt triggerAssistant executor recurrence scheduledAction lastTriggeredAt status priority assigneeAgentKey assigneeLabel spaceKey source sourceRef sourceUrl linkedMemoryIds dispatchedAt createdAt updatedAt trace") &&
    text(v.title) && text(v.dateKey) && (v.dateKey === "backlog" || isValidCalendarDateKey(v.dateKey)) &&
    (v.scheduledTime === undefined || (text(v.scheduledTime) && (v.scheduledTime === "" || TASK_SCHEDULED_TIME_RE.test(v.scheduledTime)))) &&
    (v.triggerAt === undefined || timestamp(v.triggerAt)) &&
    (v.triggerAssistant === undefined || typeof v.triggerAssistant === "boolean") &&
    (v.executor === undefined || oneOf(v.executor, "human assistant")) &&
    (v.triggerAssistant !== true || timestamp(v.triggerAt) || (v.dateKey !== "backlog" && text(v.scheduledTime) && TASK_SCHEDULED_TIME_RE.test(v.scheduledTime))) &&
    (v.recurrence === undefined || validRecurrence(v.recurrence)) &&
    (v.scheduledAction === undefined || validScheduledAction(v.scheduledAction)) &&
    (v.lastTriggeredAt === undefined || timestamp(v.lastTriggeredAt)) &&
    oneOf(v.status, "todo doing review done") && oneOf(v.priority, "p0 p1 p2") && oneOf(v.source, "manual assistant hrp upstream") &&
    optionalTexts(v, "goal notes assigneeAgentKey assigneeLabel spaceKey sourceRef sourceUrl") &&
    (v.linkedMemoryIds === undefined || (Array.isArray(v.linkedMemoryIds) && v.linkedMemoryIds.length <= ASSISTANT_MEMORY_LIMITS.maxLinkedTaskIds && v.linkedMemoryIds.every((m) => id(m)))) &&
    timestamp(v.updatedAt) &&
    (v.dispatchedAt === undefined || timestamp(v.dispatchedAt)) && (v.trace === undefined || validTrace(v.trace));
}

type StoredRow = { version: number; saved_at: number; payload: string };
/** Bounded viewer-only store. Replacement assigns a new SQLite sequence even for deletes.
 * Row contents (including URLs and conversation text) share the relay's sealed config key. */
export class WorkspaceStore {
  private readonly db: DatabaseSync;
  private readonly sealer: Sealer;
  readonly calendarIdentity: CalendarIdentityStore;
  constructor(db: DatabaseSync, sealer: Sealer) {
    this.db = db;
    this.sealer = sealer;
    this.calendarIdentity = new CalendarIdentityStore(db, sealer);
    db.exec(`CREATE TABLE IF NOT EXISTS assistant_workspace (
      version INTEGER PRIMARY KEY AUTOINCREMENT, doc TEXT NOT NULL UNIQUE,
      saved_at INTEGER NOT NULL, payload TEXT NOT NULL, size INTEGER NOT NULL
    )`);
  }

  private unpack(row: StoredRow): WorkspaceRow {
    const data = this.sealer.open(JSON.parse(row.payload));
    if (data === undefined) throw new ConfigError(500, "internal", "无法读取加密的任务和来源数据");
    return { ...JSON.parse(data), version: row.version, savedAt: row.saved_at };
  }

  page(after: number): WorkspacePage {
    if (!timestamp(after)) throw new ConfigError(400, "bad_request", "无效同步版本");
    const rows: WorkspaceRow[] = [];
    let bytes = 0;
    const stmt = this.db.prepare("SELECT version, saved_at, payload, size FROM assistant_workspace WHERE version > ? ORDER BY version LIMIT ?");
    for (const row of stmt.iterate(after, WORKSPACE_LIMITS.pageRows + 1)) {
      bytes += Number(row.size);
      if (bytes > WORKSPACE_LIMITS.pageBytes || rows.length === WORKSPACE_LIMITS.pageRows) return { rows, more: true };
      rows.push(this.unpack(row as StoredRow));
    }
    return { rows, more: false };
  }

  write(input: unknown): { receipt: WorkspaceReceipt; changed: boolean } {
    if (!validChange(input)) throw new ConfigError(400, "bad_request", "无效的任务或来源数据");
    const { base, ...doc } = input;
    const key = this.sealer.hmacSha256(`${input.kind}:${input.id}`);
    const json = JSON.stringify(doc);
    const size = Buffer.byteLength(json);
    if (size > WORKSPACE_LIMITS.bytes) throw new ConfigError(413, "bad_request", "单条记录过大");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.db.prepare("SELECT version, saved_at, payload, size FROM assistant_workspace WHERE doc = ?").get(key);
      const existing = current ? this.unpack(current as StoredRow) : null;
      if (existing?.mutation === doc.mutation || (existing?.version ?? 0) !== base) {
        this.db.exec("COMMIT");
        if (existing && existing.mutation === doc.mutation && JSON.stringify(existing.value) === JSON.stringify(doc.value)) {
          return { receipt: { saved: true, row: existing }, changed: false };
        }
        return { receipt: { saved: false, row: existing }, changed: false };
      }
      const savedAt = Date.now();
      const result = this.db.prepare("INSERT OR REPLACE INTO assistant_workspace (doc, saved_at, payload, size) VALUES (?, ?, ?, ?)")
        .run(key, savedAt, JSON.stringify(this.sealer.seal(json)), size);
      const publishIdentity = this.calendarIdentity.stage([doc]);
      this.db.exec("COMMIT");
      publishIdentity();
      return { receipt: { saved: true, row: { ...doc, version: Number(result.lastInsertRowid), savedAt } }, changed: true };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Local writes (including tombstones) always advance version. SQLite's data_version
   * also catches commits from other connections, even edits to older rows in place. */
  changeToken(): string {
    const row = this.db.prepare(`
      SELECT data_version || ':' || COALESCE((SELECT MAX(version) FROM assistant_workspace), 0) AS token
      FROM pragma_data_version
    `).get()!;
    return row.token as string;
  }

  /** Lists all active (non-deleted) calendar tasks directly from the sealed workspace store. */
  listTasks(): Array<{ task: WorkspaceTask; version: number; savedAt: number }> {
    const out: Array<{ task: WorkspaceTask; version: number; savedAt: number }> = [];
    const stmt = this.db.prepare("SELECT version, saved_at, payload, size FROM assistant_workspace ORDER BY version ASC");
    for (const raw of stmt.iterate()) {
      const row = this.unpack(raw as StoredRow);
      if (row.kind === "task" && row.value) {
        out.push({ task: row.value, version: row.version, savedAt: row.savedAt });
      }
    }
    return out;
  }

  /** Reads one active calendar task by id, or null when missing/deleted. */
  getTask(taskId: string): { task: WorkspaceTask; version: number; savedAt: number } | null {
    if (!id(taskId)) return null;
    const key = this.sealer.hmacSha256(`task:${taskId}`);
    const current = this.db.prepare("SELECT version, saved_at, payload, size FROM assistant_workspace WHERE doc = ?").get(key);
    if (!current) return null;
    const row = this.unpack(current as StoredRow);
    return row.kind === "task" && row.value ? { task: row.value, version: row.version, savedAt: row.savedAt } : null;
  }

  /** Server-side atomic upsert of a calendar task, returning the new monotonic row for viewer broadcast. */
  upsertTask(task: WorkspaceTask, opts?: { mutation?: string }): WorkspaceRow {
    const mutation = opts?.mutation || `asst-${randomUUID()}`;
    const key = this.sealer.hmacSha256(`task:${task.id}`);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.db.prepare("SELECT version, saved_at, payload, size FROM assistant_workspace WHERE doc = ?").get(key);
      const existing = current ? this.unpack(current as StoredRow) : null;
      const base = existing?.version ?? 0;
      const change: WorkspaceWrite = { kind: "task", id: task.id, base, mutation, value: task };
      if (!validChange(change)) {
        throw new ConfigError(400, "bad_request", "无效的日历任务数据");
      }
      const { base: _base, ...doc } = change;
      const json = JSON.stringify(doc);
      const size = Buffer.byteLength(json);
      if (size > WORKSPACE_LIMITS.bytes) throw new ConfigError(413, "bad_request", "单条日历任务过大");
      const savedAt = Date.now();
      const result = this.db.prepare("INSERT OR REPLACE INTO assistant_workspace (doc, saved_at, payload, size) VALUES (?, ?, ?, ?)")
        .run(key, savedAt, JSON.stringify(this.sealer.seal(json)), size);
      const publishIdentity = this.calendarIdentity.stage([doc]);
      this.db.exec("COMMIT");
      publishIdentity();
      return { ...doc, version: Number(result.lastInsertRowid), savedAt };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Server-side atomic batch upsert of calendar tasks inside a single SQLite transaction (all-or-nothing). */
  upsertTasks(tasks: readonly WorkspaceTask[], opts?: { mutationPrefix?: string }): WorkspaceRow[] {
    if (tasks.length === 0) return [];
    const prefix = opts?.mutationPrefix || `asst-${randomUUID()}`;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const selectStmt = this.db.prepare("SELECT version, saved_at, payload, size FROM assistant_workspace WHERE doc = ?");
      const insertStmt = this.db.prepare("INSERT OR REPLACE INTO assistant_workspace (doc, saved_at, payload, size) VALUES (?, ?, ?, ?)");
      const rows: WorkspaceRow[] = [];
      for (let i = 0; i < tasks.length; i += 1) {
        const task = tasks[i]!;
        const mutation = `${prefix}-${i}`;
        const key = this.sealer.hmacSha256(`task:${task.id}`);
        const current = selectStmt.get(key);
        const existing = current ? this.unpack(current as StoredRow) : null;
        const base = existing?.version ?? 0;
        const change: WorkspaceWrite = { kind: "task", id: task.id, base, mutation, value: task };
        if (!validChange(change)) {
          throw new ConfigError(400, "bad_request", `第 ${i + 1} 条任务：无效的日历任务数据`);
        }
        const { base: _base, ...doc } = change;
        const json = JSON.stringify(doc);
        const size = Buffer.byteLength(json);
        if (size > WORKSPACE_LIMITS.bytes) {
          throw new ConfigError(413, "bad_request", `第 ${i + 1} 条任务：单条日历任务过大`);
        }
        const savedAt = Date.now();
        const result = insertStmt.run(key, savedAt, JSON.stringify(this.sealer.seal(json)), size);
        rows.push({ ...doc, version: Number(result.lastInsertRowid), savedAt });
      }
      const publishIdentity = this.calendarIdentity.stage(rows);
      this.db.exec("COMMIT");
      publishIdentity();
      return rows;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Server-side atomic tombstone delete of a calendar task, or null when not found / already deleted. */
  deleteTask(taskId: string, opts?: { mutation?: string }): WorkspaceRow | null {
    if (!id(taskId)) return null;
    const mutation = opts?.mutation || `asst-${randomUUID()}`;
    const key = this.sealer.hmacSha256(`task:${taskId}`);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.db.prepare("SELECT version, saved_at, payload, size FROM assistant_workspace WHERE doc = ?").get(key);
      const existing = current ? this.unpack(current as StoredRow) : null;
      if (!existing || existing.kind !== "task" || !existing.value) {
        this.db.exec("COMMIT");
        return null;
      }
      const doc = { kind: "task" as const, id: taskId, mutation, value: null };
      const json = JSON.stringify(doc);
      const size = Buffer.byteLength(json);
      const savedAt = Date.now();
      const result = this.db.prepare("INSERT OR REPLACE INTO assistant_workspace (doc, saved_at, payload, size) VALUES (?, ?, ?, ?)")
        .run(key, savedAt, JSON.stringify(this.sealer.seal(json)), size);
      const publishIdentity = this.calendarIdentity.stage([doc]);
      this.db.exec("COMMIT");
      publishIdentity();
      return { ...doc, version: Number(result.lastInsertRowid), savedAt };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
