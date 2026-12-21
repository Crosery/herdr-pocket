/** Shared by a relay's authenticated viewers. Hosts do not receive this data. */
export const WORKSPACE_PATH = "/v1/assistant/workspace";
/** Narrow host-callable task endpoint: scoped strictly to `WorkspaceTask` rows (writes forced to `source: "hrp"`). */
export const HOST_TASKS_PATH = "/v1/host/tasks";
/** Maximum number of tasks accepted in one `POST /v1/host/tasks` batch request. */
export const HOST_TASKS_MAX_BATCH = 60;
/** Maximum number of tasks returned by one `GET /v1/host/tasks` request. */
export const HOST_TASKS_MAX_LIST_LIMIT = 200;
/** Default number of tasks returned by `GET /v1/host/tasks` when `limit` is omitted. */
export const HOST_TASKS_DEFAULT_LIST_LIMIT = 100;
// Keep a single mutation and each response page bounded on slow viewer links.
export const WORKSPACE_LIMITS = { bytes: 512 * 1024, pageRows: 64, pageBytes: 1024 * 1024, messages: 2048 } as const;
export type TaskStatus = "todo" | "doing" | "review" | "done";
export type TaskPriority = "p0" | "p1" | "p2";
export type TaskSource = "manual" | "assistant" | "hrp" | "upstream";
export type UpstreamFeedKind = "github-issues" | "github-releases" | "rss";
export interface TaskSessionSnapshot {
  agentKey: string;
  title: string;
  sessionKey?: string;
  harness?: string;
  deviceId?: string;
  deviceName?: string;
  spaceName?: string;
  capturedAt: number;
}
export interface TaskTraceMessage {
  id: string;
  role: "user" | "assistant" | "hrp" | "result";
  text: string;
  ts: number;
}
export interface TaskCompletionReceipt {
  sourceKind: "agent_session" | "owner_chat" | "voice_call" | "agent_notice" | "calendar_trigger";
  deviceId?: string;
  deviceName?: string;
  agentKey?: string;
  sessionTitle?: string;
  sessionKey?: string;
  spaceName?: string;
  harness?: string;
  summary: string;
  matchReason?: string;
  completedAt: number;
}
export interface TaskExecutionTrace {
  sessionSnapshot?: TaskSessionSnapshot;
  messages: TaskTraceMessage[];
  executionResult?: string;
  completionReceipt?: TaskCompletionReceipt;
}
/** Validated wall-clock time or range on a calendar day (`HH:MM` or `HH:MM-HH:MM`). */
export const TASK_SCHEDULED_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d(?:-(?:[01]\d|2[0-3]):[0-5]\d)?$/;

const TASK_EMOJI_RE = /( ?)[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{20E3}\u{1F3FB}-\u{1F3FF}]+( ?)/gu;
const TASK_CONTROL_CHAR_RE = /[\x00-\x08\x0b-\x1f\x7f]/g;

/** Single-source-of-truth emoji stripper shared by Relay (`hostTasks.ts`/`speech.ts`) and Host CLI (`hrpAiErgonomics.ts`). */
export function stripEmojiText(raw: string): string {
  return raw.replace(TASK_EMOJI_RE, (_m, a: string, b: string) => (a && b ? " " : "")).trim();
}

/** Single-source-of-truth single-line sanitizer for calendar task titles & refs (matches Relay `hostTasks.ts`). */
export function sanitizeTaskSingleLineText(raw: string, maxChars = 160): string {
  return stripEmojiText(raw)
    .replace(/[\r\n\t]+/g, " ")
    .replace(TASK_CONTROL_CHAR_RE, "")
    .trim()
    .slice(0, maxChars);
}

/** Single-source-of-truth multiline sanitizer for calendar task goals & notes (matches Relay `hostTasks.ts`). */
export function sanitizeTaskMultilineText(raw: string, maxChars = 2000): string {
  return stripEmojiText(raw)
    .replace(/\r\n?/g, "\n")
    .replace(TASK_CONTROL_CHAR_RE, "")
    .trim()
    .slice(0, maxChars);
}

/** Strict calendar date validation: rejects nonexistent dates such as `2026-02-30` or `2025-02-29`. */
export function isValidCalendarDateKey(dateKey: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey.trim());
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const utc = Date.UTC(y, mo - 1, d, 0, 0, 0, 0);
  if (!Number.isFinite(utc)) return false;
  const check = new Date(utc);
  return check.getUTCFullYear() === y && check.getUTCMonth() === mo - 1 && check.getUTCDate() === d;
}

const wallClockFormatters = new Map<string, Intl.DateTimeFormat>();

function getWallClockFormatter(timeZone: string): Intl.DateTimeFormat | null {
  let fmt = wallClockFormatters.get(timeZone);
  if (fmt) return fmt;
  try {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    wallClockFormatters.set(timeZone, fmt);
    return fmt;
  } catch {
    return null;
  }
}

function readZonedWallParts(
  ts: number,
  fmt: Intl.DateTimeFormat,
): { year: number; month: number; day: number; hour: number; minute: number } {
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  for (const p of fmt.formatToParts(ts)) {
    if (p.type === "year") year = Number(p.value);
    else if (p.type === "month") month = Number(p.value);
    else if (p.type === "day") day = Number(p.value);
    else if (p.type === "hour") hour = Number(p.value) % 24;
    else if (p.type === "minute") minute = Number(p.value);
  }
  return { year, month, day, hour, minute };
}

/**
 * Shared single-source-of-truth wall-clock resolver for Relay and Desktop.
 *
 * Converts a validated calendar `dateKey` (`YYYY-MM-DD`) and `scheduledTime` (`HH:MM` or start of
 * `HH:MM-HH:MM`) in `timeZone` into an exact UTC epoch ms timestamp:
 * - Rejects invalid/nonexistent calendar dates (`2026-02-30`, `2025-02-29`) -> `null`.
 * - Rejects nonexistent spring-forward DST gap times (e.g. `America/New_York 2026-03-08 02:30`) -> `null`.
 * - Deterministically picks the FIRST (earliest) valid instant for fall-back DST overlaps
 *   (e.g. `Europe/Berlin 2026-10-25 02:30`, `Australia/Lord_Howe 2026-04-05 01:45`).
 */
export function resolveCalendarWallClockToEpochMs(
  dateKey: string,
  scheduledTime: string,
  timeZone: string = Intl.DateTimeFormat().resolvedOptions().timeZone,
): number | null {
  const cleanDate = dateKey.trim();
  if (!isValidCalendarDateKey(cleanDate)) return null;
  const tm = /^([01]\d|2[0-3]):([0-5]\d)(?:-(?:[01]\d|2[0-3]):[0-5]\d)?$/.exec(scheduledTime.trim());
  if (!tm) return null;
  const fmt = getWallClockFormatter(timeZone);
  if (!fmt) return null;

  const [y, mo, d] = cleanDate.split("-").map(Number) as [number, number, number];
  const hh = Number(tm[1]);
  const mm = Number(tm[2]);
  const targetUtc = Date.UTC(y, mo - 1, d, hh, mm, 0, 0);
  if (!Number.isFinite(targetUtc)) return null;

  const offsetAt = (probeTs: number): number => {
    const p = readZonedWallParts(probeTs, fmt);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0, 0);
    return asUtc - Math.floor(probeTs / 60_000) * 60_000;
  };

  // Probe across a wide ±18h bracket to discover every UTC offset active around the target date
  // (covers 30-min, 45-min, 60-min, and 120-min DST transitions in either direction).
  const HOUR_MS = 3_600_000;
  const probeOffsets = new Set<number>();
  for (const deltaHours of [-18, -3, 0, 3, 18]) {
    probeOffsets.add(offsetAt(targetUtc + deltaHours * HOUR_MS));
  }
  // One refinement pass from the first-pass candidates ensures transitions right on the boundary are captured.
  for (const off of [...probeOffsets]) {
    const cand = targetUtc - off;
    probeOffsets.add(offsetAt(cand));
    probeOffsets.add(offsetAt(cand - HOUR_MS));
    probeOffsets.add(offsetAt(cand + HOUR_MS));
  }

  const exactMatches: number[] = [];
  const seenCand = new Set<number>();
  for (const off of probeOffsets) {
    const cand = targetUtc - off;
    if (!Number.isSafeInteger(cand) || seenCand.has(cand)) continue;
    seenCand.add(cand);
    const actual = readZonedWallParts(cand, fmt);
    if (
      actual.year === y &&
      actual.month === mo &&
      actual.day === d &&
      actual.hour === hh &&
      actual.minute === mm
    ) {
      exactMatches.push(cand);
    }
  }
  if (exactMatches.length === 0) return null;
  exactMatches.sort((a, b) => a - b);
  return exactMatches[0]!;
}

export interface WorkspaceTaskRecurrence {
  kind: "daily" | "weekdays" | "weekly" | "cron";
  times?: string[];
  daysOfWeek?: number[];
  cronExpr?: string;
  excludeDates?: string[];
  skipWeekends?: boolean;
  skipPublicHolidays?: boolean;
  tzOffsetMinutes?: number;
  paused?: boolean;
  skipNextDateKey?: string;
}

export interface WorkspaceTaskScheduledAction {
  kind: "send_to_agent";
  agentKey: string;
  text: string;
  enter?: boolean;
  waitIdle?: boolean;
  approvedByUser?: boolean;
}

export interface WorkspaceTask {
  id: string;
  title: string;
  goal?: string;
  notes?: string;
  dateKey: string;
  /** Optional scheduled time or window on `dateKey`, e.g. `"09:30"` or `"14:00-15:00"`. */
  scheduledTime?: string;
  /** Optional explicit trigger instant (epoch ms) for waking Xiaoyang proactively. */
  triggerAt?: number;
  /** When true, arriving at `triggerAt` (or `dateKey` + `scheduledTime`) wakes Xiaoyang to inspect, analyze and reply. */
  triggerAssistant?: boolean;
  /** Structured recurring schedule (cron / weekdays / holiday skip / multi-time slots). */
  recurrence?: WorkspaceTaskRecurrence;
  /** Optional deterministic scheduled dispatch action executed when the task triggers. */
  scheduledAction?: WorkspaceTaskScheduledAction;
  /** Deterministic idempotency watermark recorded by Relay when this scheduled trigger fired. */
  lastTriggeredAt?: number;
  status: TaskStatus;
  priority: TaskPriority;
  assigneeAgentKey?: string;
  assigneeLabel?: string;
  spaceKey?: string;
  source: TaskSource;
  sourceRef?: string;
  sourceUrl?: string;
  /** Cloud memory node IDs bidirectionally linked with this calendar task. */
  linkedMemoryIds?: string[];
  dispatchedAt?: number;
  trace?: TaskExecutionTrace;
  createdAt: number;
  updatedAt: number;
}
export interface HostTaskInput {
  id?: string;
  title: string;
  goal?: string;
  notes?: string;
  dateKey?: string;
  scheduledTime?: string;
  triggerAt?: number | string;
  triggerAssistant?: boolean;
  recurrence?: WorkspaceTaskRecurrence;
  scheduledAction?: WorkspaceTaskScheduledAction;
  status?: TaskStatus;
  priority?: TaskPriority;
  assigneeAgentKey?: string;
  assigneeLabel?: string;
  spaceKey?: string;
  sourceRef?: string;
  sourceUrl?: string;
}
export interface HostTasksListResponse {
  tasks: WorkspaceTask[];
  total: number;
  returned: number;
  todayKey?: string;
  timeZone?: string;
}
export interface HostTasksWriteResponse {
  ok: true;
  dryRun?: boolean;
  count: number;
  createdCount?: number;
  updatedCount?: number;
  version: number;
  todayKey?: string;
  timeZone?: string;
  task?: WorkspaceTask;
  tasks: WorkspaceTask[];
}
export type AssistantSourceKind = "pocket" | "qq" | "webhook" | "custom" | "github" | "rss";
export interface AssistantSourceItem {
  id: string;
  kind: AssistantSourceKind;
  name: string;
  target: string;
  enabled: boolean;
  linkedFeedId?: string;
  feedKind?: UpstreamFeedKind;
  description?: string;
  createdAt: number;
}
export type WorkspaceDocument = { kind: "task"; value: WorkspaceTask | null } | { kind: "source"; value: AssistantSourceItem | null };
export type WorkspaceWrite = WorkspaceDocument & { id: string; base: number; mutation: string };
export type WorkspaceRow = WorkspaceDocument & { id: string; version: number; savedAt: number; mutation: string };
export interface WorkspacePage { rows: WorkspaceRow[]; more: boolean }
/** A conflict includes the winning row so a client can keep its draft for explicit resolution. */
export type WorkspaceReceipt = { saved: true; row: WorkspaceRow } | { saved: false; row: WorkspaceRow | null };
export type WorkspaceApi = { read(after: number): Promise<WorkspacePage>; write(change: WorkspaceWrite): Promise<WorkspaceReceipt> };

/** In-memory relay for demo and isolated clients. Use the same version and deletion semantics. */
export function createDemoWorkspace(initial: LocalEntry[] = []) {
  const docs = new Map<string, WorkspaceRow>();
  let version = 0;
  for (const entry of initial) {
    if (entry.dirty || !entry.savedAt) continue;
    version = Math.max(version, entry.version);
    docs.set(`${entry.kind}:${entry.id}`, entry as WorkspaceRow);
  }
  return {
    read(after: number): WorkspacePage {
      const rows = [...docs.values()].filter(r => r.version > after).sort((a,b) => a.version - b.version);
      return { rows: rows.slice(0, WORKSPACE_LIMITS.pageRows), more: rows.length > WORKSPACE_LIMITS.pageRows };
    },
    write(change: WorkspaceWrite): WorkspaceReceipt {
      const key = `${change.kind}:${change.id}`;
      const prev = docs.get(key);
      if (prev?.mutation === change.mutation && JSON.stringify(prev.value) === JSON.stringify(change.value)) return { saved: true, row: prev };
      if ((prev?.version ?? 0) !== change.base) return { saved: false, row: prev ?? null };
      const { base: _base, ...doc } = change;
      const row = { ...doc, version: ++version, savedAt: Date.now() };
      docs.set(key, row);
      return { saved: true, row };
    },
  };
}

type LocalEntry = WorkspaceDocument & {
  id: string;
  version: number;
  savedAt?: number;
  dirty?: string;
  /** Last in-flight mutation, so a lost acknowledgement cannot conflict with a newer local edit. */
  sent?: string;
  conflict?: WorkspaceRow;
};
export interface WorkspaceState { cursor: number; entries: Record<string, LocalEntry> }

function validRow(row: WorkspaceRow): boolean {
  return !!row && (row.kind === "source" || row.kind === "task") && typeof row.id === "string" && !!row.id &&
    (row.value === null || row.value?.id === row.id) && typeof row.mutation === "string" && !!row.mutation &&
    Number.isSafeInteger(row.version) && row.version > 0 && Number.isSafeInteger(row.savedAt) && row.savedAt > 0;
}

/** One instance per viewer/server pair. Ordering uses SQLite versions, never a device clock. */
export class WorkspaceReplica {
  readonly entries: WorkspaceState["entries"];
  cursor: number;
  private readonly nextId: () => string;
  private active?: Promise<void>;

  constructor(state?: WorkspaceState, nextId = () => globalThis.crypto.randomUUID() as string) {
    this.entries = Object.assign(Object.create(null), state?.entries);
    this.cursor = state?.cursor ?? 0;
    this.nextId = nextId;
  }
  exportState(): WorkspaceState { return { entries: this.entries, cursor: this.cursor }; }
  get pending() { return Object.values(this.entries).filter(e => e.dirty).length; }
  get conflicts() { return Object.values(this.entries).filter(e => e.conflict).length; }

  edit(id: string, doc: WorkspaceDocument) {
    const key = `${doc.kind}:${id}`;
    const prev = this.entries[key];
    if (doc.value && doc.value.id !== id) throw Error("记录 ID 不一致");
    if (prev && JSON.stringify(prev.value) === JSON.stringify(doc.value)) return;
    this.entries[key] = { ...doc, id, version: prev?.version ?? 0, dirty: this.nextId(), sent: prev?.sent, conflict: prev?.conflict };
  }
  resolve(key: string, choice: "remote" | "local") {
    const entry = this.entries[key];
    if (!entry?.conflict) return;
    const remote = entry.conflict;
    if (choice === "remote") this.entries[key] = remote;
    else this.entries[key] = { ...entry, version: remote.version, conflict: undefined, dirty: this.nextId(), sent: undefined };
  }
  private receive(row: WorkspaceRow) {
    if (!validRow(row)) throw Error("无效同步回执");
    const key = `${row.kind}:${row.id}`;
    const local = this.entries[key];
    if (local && row.version <= (local.conflict?.version ?? local.version)) return;
    if (!local?.dirty || (row.mutation === local.dirty && JSON.stringify(row.value) === JSON.stringify(local.value))) {
      this.entries[key] = row;
    } else if (row.mutation === local.sent && row.mutation !== local.dirty) {
      this.entries[key] = { ...local, version: row.version, sent: undefined };
    } else {
      this.entries[key] = { ...local, conflict: row };
    }
  }
  /** Demo writes are acknowledged by the in-memory relay immediately. */
  commitDemo(demo: ReturnType<typeof createDemoWorkspace>) {
    for (const e of Object.values(this.entries)) {
      if (!e.dirty || e.conflict) continue;
      const { kind, id, value, dirty, version } = e;
      const result = demo.write({ kind, id, value, mutation: dirty, base: version } as WorkspaceWrite);
      if (result.row) this.receive(result.row);
    }
  }
  sync(api: WorkspaceApi, checkpoint: () => void = () => {}): Promise<void> {
    if (!this.active) this.active = this.exchange(api, checkpoint).finally(() => { this.active = undefined; });
    return this.active;
  }
  private async exchange(api: WorkspaceApi, checkpoint: () => void) {
    for (;;) {
      const page = await api.read(this.cursor);
      if (!Array.isArray(page?.rows) || typeof page.more !== "boolean" || (page.more && !page.rows.length)) throw Error("无效同步列表");
      for (const row of page.rows) {
        if (!validRow(row) || row.version <= this.cursor) throw Error("无效同步版本");
        this.receive(row);
        this.cursor = row.version;
      }
      if (page.rows.length) checkpoint();
      if (!page.more) break;
    }
    // Limit concurrent uploads per device. Snapshot work once so a constantly edited card
    // cannot starve others or spin on an unconfirmed write in the same exchange.
    const batch = Object.values(this.entries).filter(e => e.dirty && !e.conflict);
    const writers = 4;
    let index = 0;
    let failure: unknown;
    const sendNext = async () => {
      while (index < batch.length) {
        const e = batch[index++]!;
        const key = `${e.kind}:${e.id}`;
        if (!e.dirty || e !== this.entries[key]) continue;
        const { kind, id, value, dirty, version } = e;
        e.sent = dirty;
        try {
          const reply = await api.write({ kind, id, value, mutation: dirty, base: version } as WorkspaceWrite);
          const row = reply?.row;
          if (!row || !validRow(row) || row.kind !== kind || row.id !== id || typeof reply.saved !== "boolean" ||
              (reply.saved && (row.mutation !== dirty || JSON.stringify(value) !== JSON.stringify(row.value) || row.version <= version))) {
            throw Error("未收到有效的同步回执");
          }
          this.receive(row);
        } catch (err) { failure ??= err; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(batch.length, writers) }, sendNext));
    if (batch.length) checkpoint();
    if (failure) throw failure;
  }
}
