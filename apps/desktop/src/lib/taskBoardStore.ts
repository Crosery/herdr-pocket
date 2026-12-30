import { useSyncExternalStore } from "react";
import {
  TASK_SCHEDULED_TIME_RE,
  isValidCalendarDateKey,
  resolveCalendarWallClockToEpochMs,
  resolveTaskExecutor,
  WORKSPACE_PATH, WorkspaceReplica, createDemoWorkspace,
  type Agent, type AssistantSourceItem, type WorkspaceState, type WorkspaceTask, type WorkspaceWrite,
  type WorkspaceReceipt, type WorkspacePage, type TaskExecutor, type TaskPriority, type TaskStatus, type TaskSource,
  type WorkspaceTaskRecurrence,
  type UpstreamFeedKind, type TaskTraceMessage, type TaskExecutionTrace as WireTrace,
} from "@herdr-pocket/protocol";
import { buildTaskBoardDemoSeed } from "./taskBoardDemoSeed";
import { isMockServer } from "./mock";
import { parseQuickTaskInput, type QuickTaskParseResult } from "./quickTaskCommand";
import { rpcCall, restRequest, getActiveToken } from "./relay";
import { liveStore, settingsStore } from "./store";
import {
  executeDurableTaskCreate,
  extractWritebackErrorMeta,
  type TaskBoardWritebackAdapter,
  type TaskWritebackResult,
  type WritebackErrorMeta,
} from "./taskWritebackOutcome";

export type { TaskWritebackOutcomeKind, TaskWritebackResult } from "./taskWritebackOutcome";

export type { TaskExecutor, TaskPriority, TaskStatus, TaskSource, WorkspaceTaskRecurrence, UpstreamFeedKind, TaskSessionSnapshot, TaskTraceMessage } from "@herdr-pocket/protocol";
export interface TaskExecutionTrace extends WireTrace { cloudSyncedAt?: number }
export interface TaskCard extends WorkspaceTask { trace?: TaskExecutionTrace }

export interface UpstreamFeedItem {
  id: string;
  feedId: string;
  title: string;
  summary?: string;
  url?: string;
  publishedAt?: number;
  importedTaskId?: string;
}

export interface UpstreamFeed {
  id: string;
  name: string;
  kind: UpstreamFeedKind;
  /** Repo slug (`owner/repo`) for GitHub or full HTTP(S) RSS/Atom URL. */
  target: string;
  enabled: boolean;
  lastSyncedAt?: number;
  lastError?: string;
  items: UpstreamFeedItem[];
}

export interface TaskBoardState {
  tasks: TaskCard[];
  feeds: UpstreamFeed[];
  sources?: AssistantSourceItem[];
  sync?: BoardSync;
}

const STORAGE_KEY = "herdr-pocket-task-board-v1";
const LEGACY_SOURCES_KEY = "herdr-pocket-assistant-sources-v1";
const HRP_DISPATCH_TIMEOUT_MS = 12_000;

/** Formats a Date or epoch ms into local `YYYY-MM-DD`. */
export function formatDateKey(date: Date | number = new Date()): string {
  const d = typeof date === "number" ? new Date(date) : date;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Returns `n` days offset from a base date as `YYYY-MM-DD`. */
export function addDaysToDateKey(baseKey: string, deltaDays: number): string {
  const [y, m, d] = baseKey.split("-").map(Number);
  const dt = new Date(y || 2026, (m || 1) - 1, (d || 1) + deltaDays);
  return formatDateKey(dt);
}

/** Returns 7 consecutive calendar day keys starting from `weekOffset * 7` days relative to today (Monday-aligned or today-anchored). */
export function buildCalendarDayKeys(weekOffset = 0, anchorDate: Date = new Date()): string[] {
  const todayKey = formatDateKey(anchorDate);
  const startKey = addDaysToDateKey(todayKey, weekOffset * 7);
  const out: string[] = [];
  for (let i = 0; i < 7; i += 1) {
    out.push(addDaysToDateKey(startKey, i));
  }
  return out;
}

export interface MonthGridCell {
  dateKey: string;
  day: number;
  inMonth: boolean;
  isToday: boolean;
}

/**
 * Builds a Monday-first monthly calendar grid (5 or 6 full rows = 35 or 42 cells)
 * for `(year, month0)` where `month0` is 0-indexed (0 = Jan .. 11 = Dec).
 */
export function buildMonthGridDays(
  year: number,
  month0: number,
  todayKey: string = formatDateKey(),
): MonthGridCell[] {
  const firstOfMonth = new Date(year, month0, 1);
  // Convert JS Sun=0..Sat=6 into Mon=0..Sun=6
  const startOffset = (firstOfMonth.getDay() + 6) % 7;
  const daysInMonth = new Date(year, month0 + 1, 0).getDate();
  const totalCells = startOffset + daysInMonth > 35 ? 42 : 35;
  const cells: MonthGridCell[] = [];
  for (let i = 0; i < totalCells; i += 1) {
    const dt = new Date(year, month0, 1 - startOffset + i);
    const dateKey = formatDateKey(dt);
    cells.push({
      dateKey,
      day: dt.getDate(),
      inMonth: dt.getFullYear() === year && dt.getMonth() === month0,
      isToday: dateKey === todayKey,
    });
  }
  return cells;
}

const WEEKDAY_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

export function formatDayColumnLabel(
  dateKey: string,
  todayKey: string = formatDateKey(),
): { primary: string; secondary: string; isToday: boolean } {
  if (dateKey === "backlog") {
    return { primary: "待排期", secondary: "Backlog", isToday: false };
  }
  const [y, m, d] = dateKey.split("-").map(Number);
  const dt = new Date(y || 2026, (m || 1) - 1, d || 1);
  const isToday = dateKey === todayKey;
  const tomorrowKey = addDaysToDateKey(todayKey, 1);
  const wd = WEEKDAY_ZH[dt.getDay()] ?? "";
  const md = `${m}/${d}`;
  if (isToday) return { primary: "今天", secondary: `${wd} ${md}`, isToday: true };
  if (dateKey === tomorrowKey) return { primary: "明天", secondary: `${wd} ${md}`, isToday: false };
  return { primary: wd, secondary: md, isToday: false };
}

function makeId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function buildDemoSeed(): TaskBoardState {
  return buildTaskBoardDemoSeed(formatDateKey, addDaysToDateKey);
}

export type BoardSync = {
  pending: number;
  conflicts: string[];
  storageFailed: boolean;
  error?: string;
};
const listeners = new Set<() => void>();
const scope = () => JSON.stringify([settingsStore.get().server, settingsStore.get().deviceId]);
let owner = scope();
let replica = new WorkspaceReplica();
let demo: ReturnType<typeof createDemoWorkspace> | undefined;
let state: TaskBoardState = { tasks: [], feeds: [] };
let syncError: string | undefined;
let lastLocalPersist: { saved: boolean; error?: string } = { saved: true };
let lastSyncFailure: WritebackErrorMeta | null = null;
let scheduled = false;
let syncing: Promise<void> | undefined;
let requested = false;

function documentFor(task: TaskCard): WorkspaceTask {
  if (!task.trace) return task;
  const { cloudSyncedAt: _receipt, ...trace } = task.trace;
  return { ...task, trace };
}

function project(feeds = state.feeds): TaskBoardState {
  const tasks: TaskCard[] = [];
  const sources: AssistantSourceItem[] = [];
  const conflicts: string[] = [];
  for (const [key, entry] of Object.entries(replica.entries)) {
    if (entry.conflict) conflicts.push(key);
    if (!entry.value) continue;
    if (entry.kind === "source") sources.push(entry.value);
    else {
      const task = entry.value;
      tasks.push(task.trace && entry.savedAt ? { ...task, trace: { ...task.trace, cloudSyncedAt: entry.savedAt } } : task);
    }
  }
  tasks.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
  sources.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
  // A second viewer needs a feed descriptor to refresh a subscribed source. Feed
  // contents are local caches and are never pushed as part of the subscription.
  const linked = new Map(feeds.map(f => [f.id, f]));
  for (const s of sources) {
    if (!s.linkedFeedId || (s.kind !== "github" && s.kind !== "rss")) continue;
    const prev = linked.get(s.linkedFeedId);
    const kind = s.feedKind ?? (s.kind === "rss" ? "rss" : "github-issues");
    linked.set(s.linkedFeedId, { ...prev, id: s.linkedFeedId, kind, name: s.name, target: s.target, enabled: s.enabled,
      items: prev?.target === s.target ? prev.items : [] });
  }
  for (const s of state.sources ?? []) {
    if (s.linkedFeedId && !sources.some(x => x.linkedFeedId === s.linkedFeedId)) linked.delete(s.linkedFeedId);
  }
  return { tasks, feeds: [...linked.values()], sources, sync: { pending: replica.pending, conflicts, storageFailed: false, error: syncError } };
}

function publish(feeds = state.feeds): boolean {
  const next = project(feeds);
  let saved = true;
  let error: string | undefined;
  try {
    localStorage.setItem(`${STORAGE_KEY}:${owner}`, JSON.stringify({ board: replica.exportState(), feeds: next.feeds }));
  } catch (err) {
    saved = false;
    error = (err as Error)?.name === "QuotaExceededError" ? "本机存储空间已满" : ((err as Error)?.message || "本机存储写入失败");
    next.sync!.storageFailed = true;
  }
  lastLocalPersist = { saved, ...(error ? { error } : {}) };
  state = next;
  for (const fn of [...listeners]) fn();
  return saved;
}

function openBoard() {
  owner = scope();
  syncing = undefined;
  requested = false;
  syncError = undefined;
  lastLocalPersist = { saved: true };
  lastSyncFailure = null;
  demo = isMockServer(settingsStore.get().server) ? createDemoWorkspace() : undefined;
  state = { tasks: [], feeds: [] };
  replica = new WorkspaceReplica();
  try {
    const saved = localStorage.getItem(`${STORAGE_KEY}:${owner}`);
    if (saved) {
      const parsed = JSON.parse(saved) as { board: WorkspaceState; feeds: UpstreamFeed[] };
      if (!parsed.board?.entries || !Array.isArray(parsed.feeds)) throw Error("无效的本地任务数据");
      replica = new WorkspaceReplica(parsed.board);
      if (demo) demo = createDemoWorkspace(Object.values(replica.entries));
      state = project(parsed.feeds);
      for (const fn of [...listeners]) fn();
      return;
    }
    // v1 did not include a relay ID. Claim it once, never copy a board to a later connection.
    if (!demo && settingsStore.get().server && settingsStore.get().deviceId) {
      const marker = `${STORAGE_KEY}:migrated`;
      const previous = localStorage.getItem(marker);
      if (!previous || previous === owner) {
        const legacy = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null") as TaskBoardState | null;
        const old = JSON.parse(localStorage.getItem(LEGACY_SOURCES_KEY) || "null") as { sources?: AssistantSourceItem[]; pocketInternalEnabled?: boolean } | null;
        if (legacy || old) {
          localStorage.setItem(marker, owner);
          for (const task of legacy?.tasks ?? []) if (!task.id.startsWith("demo-")) replica.edit(task.id, { kind: "task", value: documentFor(task) });
          for (const s of old?.sources ?? []) storeSource(s);
          if (old?.pocketInternalEnabled === false) storeSource(pocketSource(false));
          publish((legacy?.feeds ?? []).filter(f => !f.id.startsWith("feed-demo-")));
          return;
        }
      }
    }
  } catch {
    syncError = "本机存储不可用，未上传的修改可能在退出时丢失";
  }
  if (demo) persistAndEmit(buildDemoSeed());
  else {
    state = project();
    for (const fn of [...listeners]) fn();
  }
}

function scheduleSync() {
  if (demo || scheduled || liveStore.get().link !== "online") return;
  scheduled = true;
  queueMicrotask(() => { scheduled = false; void syncTaskBoard(); });
}

/** Called on edits, welcome, and a relay invalidation. A late reply belongs only to the original pair. */
export function syncTaskBoard(version?: number): Promise<void> {
  if (demo || (version !== undefined && version <= replica.cursor)) return Promise.resolve();
  const server = settingsStore.get().server;
  const token = getActiveToken(server);
  if (!server || !token || !settingsStore.get().deviceId) return Promise.resolve();
  requested = true;
  if (syncing) return syncing;
  const session = replica;
  const request = <T,>(path: string, change?: WorkspaceWrite): Promise<T> => {
    if (session !== replica || token !== getActiveToken(server)) throw Error("连接已切换");
    return restRequest<T>(server, path, { token, ...(change ? { method: "POST", body: JSON.stringify(change) } : {}) });
  };
  syncing = (async () => {
    while (requested && session === replica) {
      requested = false;
      try {
        await session.sync({
          read: after => request<WorkspacePage>(`${WORKSPACE_PATH}?after=${after}`),
          write: change => request<WorkspaceReceipt>(WORKSPACE_PATH, change),
        }, () => { if (session === replica) publish(); });
        if (session === replica) { lastSyncFailure = null; if (syncError) { syncError = undefined; publish(); } }
      } catch (err) {
        if (session === replica) {
          lastSyncFailure = extractWritebackErrorMeta(err);
          syncError = lastSyncFailure.message || "云端同步失败";
          publish();
        }
        break;
      }
    }
  })().finally(() => { if (session === replica) syncing = undefined; });
  return syncing;
}

export function resolveBoardConflict(key: string, choice: "remote" | "local") {
  replica.resolve(key, choice);
  publish();
  scheduleSync();
}

function storeSource(s: AssistantSourceItem) {
  const { id, kind, name, target, enabled, linkedFeedId, feedKind, description, createdAt } = s;
  replica.edit(id, { kind: "source", value: { id, kind, name, target, enabled, linkedFeedId, feedKind, description, createdAt } });
}
export function pocketSource(enabled: boolean): AssistantSourceItem {
  return { id: "pocket-events", name: "Pocket", kind: "pocket", enabled, createdAt: 0, target: "" };
}
export function saveBoardSources(sources: AssistantSourceItem[]) {
  const ids = new Set(sources.map(s => s.id));
  for (const prev of state.sources ?? []) if (!ids.has(prev.id)) replica.edit(prev.id, { kind: "source", value: null });
  for (const s of sources) storeSource(s);
  if (demo) replica.commitDemo(demo);
  publish();
  scheduleSync();
}

function persistAndEmit(next: TaskBoardState, deferSync = false): void {
  if (next.tasks !== state.tasks) {
    const prior = new Map(state.tasks.map(t => [t.id, t]));
    for (const t of next.tasks) {
      if (prior.get(t.id) !== t) replica.edit(t.id, { kind: "task", value: documentFor(t) });
      prior.delete(t.id);
    }
    for (const id of prior.keys()) replica.edit(id, { kind: "task", value: null });
    if (demo) replica.commitDemo(demo);
    if (!deferSync) scheduleSync();
  }
  publish(next.feeds);
}

openBoard();
settingsStore.subscribe(() => { if (scope() !== owner) openBoard(); });

export const taskBoardStore = {
  get: (): TaskBoardState => state,
  subscribe(fn: () => void): () => void {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  use<U>(selector: (s: TaskBoardState) => U): U {
    return useSyncExternalStore(
      taskBoardStore.subscribe,
      () => selector(state),
      () => selector(state),
    );
  },
  resetForTest(initial: TaskBoardState = { tasks: [], feeds: [] }): void {
    replica = new WorkspaceReplica();
    demo = !settingsStore.get().server || isMockServer(settingsStore.get().server) ? createDemoWorkspace() : undefined;
    state = { tasks: [], feeds: [] };
    persistAndEmit(initial);
  },
};

/** Ensures mock demo mode hydrates demo tasks cleanly if switched into demo after initial boot. */
export function ensureDemoTaskSeedIfEmpty(): void {
  if (!isMockServer(settingsStore.get().server)) return;
  if (state.tasks.length > 0 || state.feeds.length > 0) return;
  persistAndEmit(buildDemoSeed());
}

const TASK_RANGE_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)\s*[-~～]\s*([01]\d|2[0-3]):([0-5]\d)$/;

/**
 * Validates that a `HH:MM` or `HH:MM-HH:MM` schedule string has valid syntax AND,
 * when an end time is present, strictly satisfies `end > start` (rejecting reverse or zero-length ranges).
 */
export function hasValidScheduledTimeOrder(scheduledTime?: string | null): boolean {
  const trimmed = (scheduledTime ?? "").trim();
  if (!trimmed || !TASK_SCHEDULED_TIME_RE.test(trimmed)) return false;
  const range = TASK_RANGE_TIME_RE.exec(trimmed);
  if (!range) return true;
  const startMin = Number(range[1]) * 60 + Number(range[2]);
  const endMin = Number(range[3]) * 60 + Number(range[4]);
  return endMin > startMin;
}

/**
 * Computes UTC epoch ms trigger instant from `YYYY-MM-DD` and `HH:MM` (or start of `HH:MM-HH:MM`)
 * using the shared protocol wall-clock resolver (rejecting nonexistent dates, reversed/zero-length ranges,
 * and DST gaps, picking the first valid occurrence on fall-back DST overlap).
 */
export function computeTaskTriggerAt(
  dateKey: string,
  scheduledTime?: string,
  timeZone?: string,
): number | undefined {
  if (!dateKey || dateKey === "backlog" || !scheduledTime) return undefined;
  if (!hasValidScheduledTimeOrder(scheduledTime)) return undefined;
  const resolved = resolveCalendarWallClockToEpochMs(dateKey, scheduledTime, timeZone);
  return resolved === null ? undefined : resolved;
}

/**
 * Returns whether the given `(dateKey, scheduledTime)` pair resolves to a real wall-clock
 * trigger instant that can arm automatic assistant wake.
 */
export function canArmTaskScheduleWake(
  dateKey: string,
  scheduledTime?: string,
  timeZone?: string,
): boolean {
  const normalizedDate = dateKey.trim();
  const normalizedTime = (scheduledTime ?? "").trim();
  if (!normalizedDate || normalizedDate === "backlog" || !isValidCalendarDateKey(normalizedDate)) {
    return false;
  }
  if (!normalizedTime || !hasValidScheduledTimeOrder(normalizedTime)) {
    return false;
  }
  return computeTaskTriggerAt(normalizedDate, normalizedTime, timeZone) !== undefined;
}

export type CreateTaskScheduleValidation =
  | { ok: true; dateKey: string; scheduledTime?: string; triggerAssistant?: boolean }
  | { ok: false; error: string };

/**
 * Validates create-dialog schedule fields without silently overriding an explicit
 * `triggerAssistant: false` or silently disarming a checked wake switch on empty time.
 */
export function validateCreateTaskSchedule(input: {
  dateKey: string;
  scheduledTime: string;
  triggerAssistant: boolean;
  timeZone?: string;
}): CreateTaskScheduleValidation {
  const dateKey = input.dateKey.trim();
  if (!dateKey || (dateKey !== "backlog" && !isValidCalendarDateKey(dateKey))) {
    return { ok: false, error: "排期日期无效，请填写合法的 YYYY-MM-DD 或 backlog" };
  }
  const rawSched = input.scheduledTime.trim();
  if (rawSched && !TASK_SCHEDULED_TIME_RE.test(rawSched)) {
    return { ok: false, error: "触发时段格式应为 HH:MM 或 HH:MM-HH:MM，如 09:30 或 14:00-15:00" };
  }
  if (rawSched && !hasValidScheduledTimeOrder(rawSched)) {
    return { ok: false, error: "结束时间必须晚于开始时间，请调整时间段" };
  }
  if (dateKey === "backlog" && (rawSched || input.triggerAssistant)) {
    return { ok: false, error: "待排期任务没有具体日期，无法开启定时自动唤醒；请先选择具体排期日期" };
  }
  if (!rawSched) {
    if (input.triggerAssistant) {
      return { ok: false, error: "开启到点唤醒小羊需要先填写触发时段（如 09:30）" };
    }
    return { ok: true, dateKey };
  }
  if (computeTaskTriggerAt(dateKey, rawSched, input.timeZone) === undefined) {
    return { ok: false, error: "该时段在当前时区不存在（如夏令时跳变空窗），请调整时间" };
  }
  return {
    ok: true,
    dateKey,
    scheduledTime: rawSched,
    triggerAssistant: input.triggerAssistant,
  };
}

export type DetailScheduleDraftState = {
  canArmWake: boolean;
  isInvalid: boolean;
  helperText: string;
};

/**
 * Evaluates live draft validity for the detail modal schedule input so invalid text
 * (e.g. `28:67`, reversed range `15:00-14:00`, equal range `11:11-11:11`, backlog time, DST gap)
 * immediately disables the wake switch instead of reflecting a stale stored schedule behind an invalid draft.
 */
export function evaluateDetailScheduleDraft(input: {
  dateKey: string;
  draftTime: string;
  triggerAssistant?: boolean;
  lastTriggeredLabel?: string;
  timeZone?: string;
}): DetailScheduleDraftState {
  const dateKey = input.dateKey.trim();
  const trimmed = input.draftTime.trim();
  if (dateKey === "backlog") {
    return {
      canArmWake: false,
      isInvalid: trimmed.length > 0,
      helperText: "待排期任务需先指定具体日期和时段",
    };
  }
  if (!trimmed) {
    return {
      canArmWake: false,
      isInvalid: false,
      helperText: "需先填写触发时段后开启",
    };
  }
  if (!TASK_SCHEDULED_TIME_RE.test(trimmed)) {
    return {
      canArmWake: false,
      isInvalid: true,
      helperText: "时段格式应为 HH:MM 或 HH:MM-HH:MM",
    };
  }
  if (!hasValidScheduledTimeOrder(trimmed)) {
    return {
      canArmWake: false,
      isInvalid: true,
      helperText: "结束时间必须晚于开始时间",
    };
  }
  if (!canArmTaskScheduleWake(dateKey, trimmed, input.timeZone)) {
    return {
      canArmWake: false,
      isInvalid: true,
      helperText: "该时段在当前时区不存在，请调整",
    };
  }
  return {
    canArmWake: true,
    isInvalid: false,
    helperText: input.lastTriggeredLabel
      ? `已于 ${input.lastTriggeredLabel} 触发`
      : input.triggerAssistant
        ? "到点自动查看、调研并回复"
        : "仅记录排期时段，不自动唤醒小羊",
  };
}

/**
 * Preserves an explicit OFF (or ON) wake choice across clearing and retyping a time
 * inside the same dialog session; only defaults to ON for previously unscheduled tasks.
 */
export function resolveRetypedWakePreference(
  sessionWakePref: boolean | null,
  currentTriggerAssistant: boolean | undefined,
): boolean {
  if (sessionWakePref !== null) return sessionWakePref;
  if (currentTriggerAssistant === false) return false;
  return true;
}

export type CreateTaskCardInput = {
  id?: string; title: string; goal?: string; notes?: string; dateKey?: string; scheduledTime?: string;
  triggerAt?: number; triggerAssistant?: boolean; executor?: TaskExecutor; recurrence?: WorkspaceTaskRecurrence;
  status?: TaskStatus; priority?: TaskPriority; assigneeAgentKey?: string; assigneeLabel?: string;
  spaceKey?: string; source?: TaskSource; sourceRef?: string; sourceUrl?: string; trace?: TaskExecutionTrace;
};
export function createTaskCard(input: CreateTaskCardInput, opts?: { deferSync?: boolean }): TaskCard {
  const now = Date.now();
  const rawDateKey = input.dateKey?.trim();
  const dateKey =
    !rawDateKey
      ? formatDateKey(now)
      : rawDateKey === "backlog" || isValidCalendarDateKey(rawDateKey)
        ? rawDateKey
        : formatDateKey(now);
  const rawSched = input.scheduledTime?.trim();
  const validFormatSched = rawSched && hasValidScheduledTimeOrder(rawSched) ? rawSched : undefined;
  const explicitTriggerAt =
    typeof input.triggerAt === "number" && Number.isSafeInteger(input.triggerAt) && input.triggerAt > 0
      ? input.triggerAt
      : undefined;
  const computedTriggerAt =
    explicitTriggerAt === undefined && validFormatSched
      ? computeTaskTriggerAt(dateKey, validFormatSched)
      : undefined;
  // Reject nonexistent wall-clock times (e.g. DST spring-forward gap) and undated backlog schedules unless explicit triggerAt exists.
  const canSchedule = explicitTriggerAt !== undefined || computedTriggerAt !== undefined;
  const scheduledTime = validFormatSched && canSchedule ? validFormatSched : undefined;
  const triggerAt = explicitTriggerAt ?? computedTriggerAt;
  const isExplicitHuman = input.executor === "human";
  const explicitTriggerFalse =
    canSchedule && (isExplicitHuman || input.triggerAssistant === false);
  const triggerAssistant =
    !isExplicitHuman &&
    canSchedule &&
    (typeof input.triggerAssistant === "boolean"
      ? input.triggerAssistant
      : Boolean(scheduledTime || triggerAt));
  const card: TaskCard = {
    id: input.id?.trim() || makeId("task"),
    title: input.title.trim(),
    ...(input.goal?.trim() ? { goal: input.goal.trim() } : {}),
    ...(input.notes?.trim() ? { notes: input.notes.trim() } : {}),
    dateKey,
    ...(scheduledTime ? { scheduledTime } : {}),
    ...(triggerAt !== undefined ? { triggerAt } : {}),
    ...(triggerAssistant
      ? { triggerAssistant: true }
      : explicitTriggerFalse
        ? { triggerAssistant: false }
        : {}),
    ...(input.executor ? { executor: input.executor } : {}),
    ...(input.recurrence ? { recurrence: input.recurrence } : {}),
    status: input.status ?? "todo",
    priority: input.priority ?? "p1",
    ...(input.assigneeAgentKey ? { assigneeAgentKey: input.assigneeAgentKey } : {}),
    ...(input.assigneeLabel ? { assigneeLabel: input.assigneeLabel } : {}),
    ...(input.spaceKey ? { spaceKey: input.spaceKey } : {}),
    source: input.source ?? "manual",
    ...(input.sourceRef ? { sourceRef: input.sourceRef } : {}),
    ...(input.sourceUrl ? { sourceUrl: input.sourceUrl } : {}),
    ...(input.trace ? { trace: input.trace } : {}),
    createdAt: now,
    updatedAt: now,
  };
  persistAndEmit({ ...state, tasks: [card, ...state.tasks.filter(t => t.id !== card.id)] }, opts?.deferSync);
  return state.tasks.find(t => t.id === card.id)!;
}

const writebackAdapter: TaskBoardWritebackAdapter = {
  isDemo: () => Boolean(demo),
  getConnection: () => {
    const server = settingsStore.get().server; const token = getActiveToken(server); const deviceId = settingsStore.get().deviceId;
    return server && token && deviceId ? { server, token, deviceId } : null;
  },
  getSessionToken: () => replica,
  getReplicaCursor: (session) => (session === replica ? replica.cursor : 0),
  inspectTaskEntry: (taskId, session) => {
    if (session !== replica) return { exists: false, dirty: false, version: 0, task: null };
    const e = replica.entries[`task:${taskId}`];
    return { exists: Boolean(e), dirty: Boolean(e?.dirty), version: e?.version ?? 0, savedAt: e?.savedAt, task: state.tasks.find(t => t.id === taskId) ?? null };
  },
  getLastLocalPersist: () => lastLocalPersist,
  getLastSyncFailure: () => lastSyncFailure,
  syncNow: () => syncTaskBoard(),
  readWorkspacePage: (server, token, after) => restRequest<WorkspacePage>(server, `${WORKSPACE_PATH}?after=${after}`, { token }),
  reconcileVerifiedRow: (row, session) => {
    if (session !== replica || row.kind !== "task" || !row.value) return null;
    // Never advance `replica.cursor` here: only this single verified row is applied,
    // so keeping the cursor intact ensures concurrent remote rows on the same page
    // are still fetched and applied cleanly on the next `syncTaskBoard()`.
    replica.entries[`task:${row.id}`] = { ...row };
    if (replica.pending === 0) { syncError = undefined; lastSyncFailure = null; }
    publish();
    return state.tasks.find(t => t.id === row.id) ?? null;
  },
  rollbackUnpersistedTask: (taskId, session) => {
    if (session !== replica) return false;
    const key = `task:${taskId}`; const existing = replica.entries[key];
    if (!existing || existing.version > 0 || !existing.dirty) return false;
    delete replica.entries[key]; publish(); return true;
  },
};

export function getTaskSyncMeta(taskId: string): { version: number; dirty: boolean; value: WorkspaceTask | null } | null {
  const e = replica.entries[`task:${taskId}`];
  return e && e.kind === "task" ? { version: e.version, dirty: Boolean(e.dirty), value: e.value } : null;
}

export function createTaskCardDurable(input: CreateTaskCardInput, opts?: { preferTodayLabel?: boolean }): Promise<TaskWritebackResult> {
  return executeDurableTaskCreate(writebackAdapter, () => createTaskCard(input, { deferSync: true }), { preferTodayLabel: opts?.preferTodayLabel, todayKey: formatDateKey() });
}

export function updateTaskCard(id: string, patch: Partial<Omit<TaskCard, "id" | "createdAt">>): TaskCard | null {
  let updated: TaskCard | null = null;
  const tasks = state.tasks.map((t) => {
    if (t.id !== id) return t;
    const next: TaskCard = { ...t, ...patch, updatedAt: Date.now() };
    if (Object.hasOwn(patch, "dateKey")) {
      const candidate = patch.dateKey?.trim() || "backlog";
      if (candidate !== "backlog" && !isValidCalendarDateKey(candidate)) {
        next.dateKey = t.dateKey;
      } else {
        next.dateKey = candidate;
      }
    }
    const dateActuallyChanged = next.dateKey !== t.dateKey;
    const schedTouched = dateActuallyChanged || Object.hasOwn(patch, "scheduledTime");
    if (Object.hasOwn(patch, "scheduledTime")) {
      const s = patch.scheduledTime?.trim();
      if (!s) {
        delete next.scheduledTime;
      } else if (hasValidScheduledTimeOrder(s)) {
        next.scheduledTime = s;
      } else {
        // Invalid syntax or reversed/equal range: preserve previous valid schedule instead of persisting bad data.
        if (t.scheduledTime) next.scheduledTime = t.scheduledTime;
        else delete next.scheduledTime;
      }
    }
    if (schedTouched && !Object.hasOwn(patch, "triggerAt")) {
      const recomputed = computeTaskTriggerAt(next.dateKey, next.scheduledTime);
      if (recomputed !== undefined) next.triggerAt = recomputed;
      else {
        delete next.triggerAt;
        if (next.dateKey === "backlog") {
          // Moving to backlog has no date: disarm automatic wake so card never promises an unfireable trigger.
          delete next.triggerAssistant;
          delete next.scheduledTime;
        } else if (next.scheduledTime) {
          // Nonexistent wall-clock time (e.g. DST gap): revert invalid schedule instead of shifting silently.
          if (t.scheduledTime) next.scheduledTime = t.scheduledTime;
          else delete next.scheduledTime;
          if (t.triggerAt !== undefined) next.triggerAt = t.triggerAt;
        }
      }
    }
    const hasValidSchedule =
      next.triggerAt !== undefined || (next.dateKey !== "backlog" && Boolean(next.scheduledTime));
    const scheduledTimeChanged =
      Object.hasOwn(patch, "scheduledTime") && next.scheduledTime !== t.scheduledTime;
    const lockInferredHumanOnTimeEdit =
      scheduledTimeChanged &&
      !Object.hasOwn(patch, "executor") &&
      !Object.hasOwn(patch, "triggerAssistant") &&
      resolveTaskExecutor(t) === "human";
    if (lockInferredHumanOnTimeEdit) {
      next.executor = "human";
      if (hasValidSchedule) next.triggerAssistant = false;
      else delete next.triggerAssistant;
    }
    if (Object.hasOwn(patch, "executor") && !Object.hasOwn(patch, "triggerAssistant")) {
      if (patch.executor === "human") {
        if (hasValidSchedule) next.triggerAssistant = false;
        else delete next.triggerAssistant;
      } else if (patch.executor === "assistant" && hasValidSchedule) {
        next.triggerAssistant = true;
      }
    }
    if (next.executor === "human" && next.triggerAssistant === true) {
      if (hasValidSchedule) next.triggerAssistant = false;
      else delete next.triggerAssistant;
    }
    if (next.triggerAssistant !== undefined && next.triggerAt === undefined && !(next.dateKey !== "backlog" && next.scheduledTime)) {
      delete next.triggerAssistant;
    }
    if (
      Object.hasOwn(patch, "scheduledTime") &&
      !Object.hasOwn(patch, "recurrence") &&
      next.scheduledTime &&
      next.scheduledTime !== t.scheduledTime &&
      next.recurrence &&
      next.recurrence.kind !== "cron" &&
      (!next.recurrence.times || next.recurrence.times.length <= 1)
    ) {
      const startSlot = next.scheduledTime.split("-")[0]?.trim() || "";
      if (/^([01]\d|2[0-3]):[0-5]\d$/.test(startSlot)) {
        next.recurrence = { ...next.recurrence, times: [startSlot] };
      }
    }
    if (next.triggerAt !== undefined && next.lastTriggeredAt !== undefined && next.triggerAt > next.lastTriggeredAt) {
      delete next.lastTriggeredAt;
    }
    if (t.status === "done" && next.status !== "done" && next.trace?.completionReceipt) {
      const { completionReceipt: _stale, ...restTrace } = next.trace;
      next.trace = restTrace;
    }
    updated = next;
    return updated;
  });
  if (!updated) return null;
  persistAndEmit({ ...state, tasks });
  return state.tasks.find(t => t.id === id) ?? null;
}

export function moveTaskCard(id: string, target: { dateKey?: string; status?: TaskStatus }): TaskCard | null {
  return updateTaskCard(id, {
    ...(target.dateKey !== undefined ? { dateKey: target.dateKey } : {}),
    ...(target.status !== undefined ? { status: target.status } : {}),
  });
}

export function deleteTaskCard(id: string): void {
  const nextTasks = state.tasks.filter((t) => t.id !== id);
  if (nextTasks.length === state.tasks.length) return;
  persistAndEmit({ ...state, tasks: nextTasks });
}

/**
 * Formats a clean HRP task dispatch envelope sent to an assigned Agent via `agent.operatorMessage`.
 */
export function buildTaskHrpDispatchMessage(task: TaskCard): string {
  const lines = [
    `[日历看板任务派发 · ${task.dateKey === "backlog" ? "待排期" : task.dateKey} · ${task.priority.toUpperCase()}]`,
    `任务：${task.title}`,
  ];
  if (task.goal) lines.push(`完成目标：${task.goal}`);
  if (task.notes) lines.push(`说明：${task.notes}`);
  if (task.sourceRef) {
    const cleanRef = task.sourceRef.startsWith("preset:") ? "助理每日例行" : task.sourceRef;
    lines.push(`来源：${cleanRef}${task.sourceUrl ? ` (${task.sourceUrl})` : ""}`);
  }
  lines.push("请接收并推进该任务，关键进展直接通过 HRP 同步回看板。");
  return lines.join("\n");
}

/** Assigns a task card to an Agent and dispatches it immediately over HRP (`agent.operatorMessage`). */
export async function assignAndDispatchTaskViaHrp(
  taskId: string,
  agent: Pick<Agent, "key" | "deviceId" | "title" | "localId" | "sessionKey" | "programPid" | "sessionClearedAt"> & { harness?: string; where?: string },
): Promise<{ ok: boolean; error?: string }> {
  const task = state.tasks.find((t) => t.id === taskId);
  if (!task) return { ok: false, error: "任务不存在" };
  const label = agent.title?.trim() || agent.localId || agent.key;
  const recipientBoard = replica;
  const payload = buildTaskHrpDispatchMessage(task);
  const now = Date.now();

  if (!isMockServer(settingsStore.get().server)) {
    try {
      await rpcCall(
        agent.deviceId,
        "agent.operatorMessage",
        {
          target: {
            agent: agent.key,
            ...(agent.sessionKey ? { sessionKey: agent.sessionKey } : {}),
            ...(agent.programPid ? { programPid: agent.programPid } : {}),
            ...(agent.sessionClearedAt ? { sessionClearedAt: agent.sessionClearedAt } : {}),
          },
          text: payload,
        },
        HRP_DISPATCH_TIMEOUT_MS,
      );
    } catch (err) {
      return { ok: false, error: (err as Error)?.message || "HRP 派发失败" };
    }
  }

  const current = state.tasks.find(t => t.id === taskId);
  if (!current || recipientBoard !== replica) return { ok: false, error: "任务已删除或连接已切换" };
  const prevTrace = current.trace;
  const nextTrace: TaskExecutionTrace = {
    sessionSnapshot: {
      agentKey: agent.key,
      title: label,
      ...(agent.sessionKey ? { sessionKey: agent.sessionKey } : {}),
      ...(agent.harness ? { harness: agent.harness } : {}),
      deviceId: agent.deviceId,
      ...(agent.where ? { spaceName: agent.where } : {}),
      capturedAt: now,
    },
    messages: [
      ...(prevTrace?.messages ?? []),
      { id: makeId("tm"), role: "hrp" as const, text: payload, ts: now },
    ],
    ...(prevTrace?.executionResult ? { executionResult: prevTrace.executionResult } : {}),
    ...(prevTrace?.completionReceipt ? { completionReceipt: prevTrace.completionReceipt } : {}),
  };

  updateTaskCard(taskId, {
    assigneeAgentKey: agent.key,
    assigneeLabel: label,
    status: current.status === "todo" ? "doing" : current.status,
    source: current.source === "manual" ? "hrp" : current.source,
    dispatchedAt: now,
    trace: nextTrace,
  });
  return { ok: true };
}

/** Appends a traceable message or AI execution result onto a task card so history survives session exit. */
export function recordTaskExecutionResult(
  taskId: string,
  resultText: string,
  opts?: { role?: TaskTraceMessage["role"]; messageText?: string; clearResult?: boolean },
): TaskCard | null {
  const task = state.tasks.find((t) => t.id === taskId);
  if (!task) return null;
  const now = Date.now();
  const prev = task.trace;
  const messages = [...(prev?.messages ?? [])];
  if (opts?.messageText?.trim()) {
    messages.push({ id: makeId("tm"), role: opts.role ?? "result", text: opts.messageText.trim(), ts: now });
  }
  const trimmedResult = resultText.trim();
  const nextExecutionResult = trimmedResult
    ? trimmedResult
    : opts?.clearResult
      ? undefined
      : prev?.executionResult;
  return updateTaskCard(taskId, {
    trace: {
      ...(prev?.sessionSnapshot ? { sessionSnapshot: prev.sessionSnapshot } : {}),
      messages,
      ...(nextExecutionResult !== undefined ? { executionResult: nextExecutionResult } : {}),
      ...(prev?.completionReceipt ? { completionReceipt: prev.completionReceipt } : {}),
    },
  });
}

export function createTaskFromAssistant(
  title: string,
  opts?: { id?: string; notes?: string; dateKey?: string; scheduledTime?: string; priority?: TaskPriority; assigneeAgentKey?: string; assigneeLabel?: string },
): TaskCard {
  return createTaskCard({ id: opts?.id, title, notes: opts?.notes, dateKey: opts?.dateKey || formatDateKey(), ...(opts?.scheduledTime ? { scheduledTime: opts.scheduledTime } : {}), priority: opts?.priority ?? "p1", assigneeAgentKey: opts?.assigneeAgentKey, assigneeLabel: opts?.assigneeLabel, source: "assistant", sourceRef: "小羊助理" });
}
export function createTaskFromAssistantDurable(
  title: string,
  opts?: { id?: string; notes?: string; dateKey?: string; scheduledTime?: string; priority?: TaskPriority; assigneeAgentKey?: string; assigneeLabel?: string; preferTodayLabel?: boolean },
): Promise<TaskWritebackResult> {
  return createTaskCardDurable({ id: opts?.id, title, notes: opts?.notes, dateKey: opts?.dateKey || formatDateKey(), ...(opts?.scheduledTime ? { scheduledTime: opts.scheduledTime } : {}), priority: opts?.priority ?? "p1", assigneeAgentKey: opts?.assigneeAgentKey, assigneeLabel: opts?.assigneeLabel, source: "assistant", sourceRef: "小羊助理" }, { preferTodayLabel: opts?.preferTodayLabel });
}

/** Parses `/task`, Chinese quick-task capture, or chip drafts with empty-title detection. */
export function parseAssistantQuickTaskAction(
  input: string,
  opts?: { allowBareText?: boolean },
): QuickTaskParseResult {
  return parseQuickTaskInput(input, {
    todayKey: formatDateKey(),
    addDays: addDaysToDateKey,
    allowBareText: opts?.allowBareText,
  });
}

/** Parses natural `/task` or Chinese task-capture commands issued inside Xiaoyang chat. */
export function parseAssistantQuickTaskCommand(input: string): { title: string; dateKey: string; priority: TaskPriority } | null {
  const parsed = parseAssistantQuickTaskAction(input);
  return parsed.kind === "task"
    ? { title: parsed.title, dateKey: parsed.dateKey, priority: parsed.priority }
    : null;
}

export function addUpstreamFeed(input: { name: string; kind: UpstreamFeedKind; target: string }): UpstreamFeed {
  const feed: UpstreamFeed = {
    id: makeId("feed"),
    name: input.name.trim() || input.target.trim(),
    kind: input.kind,
    target: input.target.trim(),
    enabled: true,
    items: [],
  };
  persistAndEmit({ ...state, feeds: [feed, ...state.feeds] });
  return feed;
}

export function removeUpstreamFeed(feedId: string): void {
  persistAndEmit({ ...state, feeds: state.feeds.filter((f) => f.id !== feedId) });
}

export function parseRssOrAtomXml(xml: string, feedId: string): UpstreamFeedItem[] {
  const items: UpstreamFeedItem[] = [];
  const blockRe = /<(?:entry|item)\b[^>]*>([\s\S]*?)<\/(?:entry|item)>/gi;
  let m: RegExpExecArray | null;
  let idx = 0;
  while ((m = blockRe.exec(xml)) !== null && items.length < 15) {
    const body = m[1] ?? "";
    const tagText = (tag: string): string => {
      const hit = new RegExp(`<${tag}\\b[^>]*>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?<\\/${tag}>`, "i").exec(body);
      return (hit?.[1] ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    };
    const linkHref = /<link\b[^>]*href=["']([^"']+)["']/i.exec(body)?.[1] ?? tagText("link");
    const title = tagText("title");
    if (!title) continue;
    const summary = tagText("summary") || tagText("description");
    const idRaw = tagText("id") || tagText("guid") || linkHref || `${feedId}-${idx}`;
    const pubRaw = tagText("updated") || tagText("published") || tagText("pubDate");
    const publishedAt = pubRaw ? Date.parse(pubRaw) : undefined;
    items.push({
      id: idRaw.slice(0, 120),
      feedId,
      title: title.slice(0, 140),
      ...(summary ? { summary: summary.slice(0, 180) } : {}),
      ...(linkHref ? { url: linkHref } : {}),
      ...(typeof publishedAt === "number" && Number.isFinite(publishedAt) ? { publishedAt } : {}),
    });
    idx += 1;
  }
  return items;
}

/** Syncs an upstream GitHub Issues / Releases / RSS feed into the Task Board inbox. */
export async function syncUpstreamFeed(feedId: string): Promise<{ ok: boolean; count: number; error?: string }> {
  const feed = state.feeds.find((f) => f.id === feedId);
  if (!feed) return { ok: false, count: 0, error: "订阅源不存在" };

  if (isMockServer(settingsStore.get().server)) {
    const now = Date.now();
    const demoItem: UpstreamFeedItem = {
      id: `${feed.id}-sync-${Math.floor(now / 60_000)}`,
      feedId: feed.id,
      title: `[${feed.name}] 新同步上游事项`,
      summary: `来自 ${feed.target} 的最新动态`,
      publishedAt: now,
    };
    const merged = feed.items.some((i) => i.id === demoItem.id) ? feed.items : [demoItem, ...feed.items].slice(0, 20);
    persistAndEmit({
      ...state,
      feeds: state.feeds.map((f) =>
        f.id === feedId ? { ...f, lastSyncedAt: now, lastError: undefined, items: merged } : f,
      ),
    });
    return { ok: true, count: merged.length };
  }

  try {
    let fetchedItems: UpstreamFeedItem[] = [];
    if (feed.kind === "github-issues" || feed.kind === "github-releases") {
      const repoSlug = feed.target.replace(/^https?:\/\/github\.com\//i, "").replace(/\/+$/, "");
      const endpoint =
        feed.kind === "github-issues"
          ? `https://api.github.com/repos/${repoSlug}/issues?state=open&per_page=12`
          : `https://api.github.com/repos/${repoSlug}/releases?per_page=8`;
      const resp = await fetch(endpoint, { headers: { Accept: "application/vnd.github+json" } });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json = (await resp.json()) as Array<Record<string, unknown>>;
      fetchedItems = json
        .filter((row) => !row.pull_request)
        .map((row) => ({
          id: String(row.id ?? row.number ?? row.tag_name ?? makeId("up")),
          feedId: feed.id,
          title:
            feed.kind === "github-issues"
              ? `#${row.number} ${String(row.title ?? "")}`
              : `${String(row.tag_name ?? "")} ${String(row.name ?? "")}`.trim(),
          summary: typeof row.body === "string" ? row.body.replace(/\s+/g, " ").trim().slice(0, 160) : undefined,
          url: typeof row.html_url === "string" ? row.html_url : undefined,
          publishedAt: typeof row.updated_at === "string" ? Date.parse(row.updated_at) : Date.now(),
        }));
    } else {
      const resp = await fetch(feed.target);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const xml = await resp.text();
      fetchedItems = parseRssOrAtomXml(xml, feed.id);
    }

    const prevImportMap = new Map(feed.items.map((it) => [it.id, it.importedTaskId]));
    const nextItems = fetchedItems.map((it) => ({
      ...it,
      ...(prevImportMap.get(it.id) ? { importedTaskId: prevImportMap.get(it.id) } : {}),
    }));
    persistAndEmit({
      ...state,
      feeds: state.feeds.map((f) =>
        f.id === feedId ? { ...f, lastSyncedAt: Date.now(), lastError: undefined, items: nextItems } : f,
      ),
    });
    return { ok: true, count: nextItems.length };
  } catch (err) {
    const msg = (err as Error)?.message || "拉取失败";
    persistAndEmit({
      ...state,
      feeds: state.feeds.map((f) => (f.id === feedId ? { ...f, lastError: msg } : f)),
    });
    return { ok: false, count: 0, error: msg };
  }
}

export function importUpstreamItemToBoard(feedId: string, itemId: string, dateKey: string = formatDateKey()): TaskCard | null {
  const feed = state.feeds.find((f) => f.id === feedId);
  const item = feed?.items.find((i) => i.id === itemId);
  if (!feed || !item) return null;
  const created = createTaskCard({
    title: item.title,
    notes: item.summary,
    dateKey,
    priority: "p1",
    source: "upstream",
    sourceRef: feed.name,
    sourceUrl: item.url,
  });
  persistAndEmit({
    ...state,
    feeds: state.feeds.map((f) =>
      f.id === feedId
        ? {
            ...f,
            items: f.items.map((i) => (i.id === itemId ? { ...i, importedTaskId: created.id } : i)),
          }
        : f,
    ),
  });
  return created;
}
