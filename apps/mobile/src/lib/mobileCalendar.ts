/**
 * Pure domain & view-model logic for the Mobile interactive `日历` tab and
 * rich Task Detail sheet, backed by `@herdr-pocket/protocol` `WorkspaceTask`.
 *
 * Kept strictly free of React Native runtime imports so every helper is directly
 * unit-testable in Node.
 */
import {
  TASK_SCHEDULED_TIME_RE,
  isValidCalendarDateKey,
  projectCalendarTasksForDate,
  resolveCalendarWallClockToEpochMs,
  resolveTaskExecutor,
  type ProjectedCalendarTask,
  type Reminder,
  type TaskExecutor,
  type TaskPriority,
  type TaskSource,
  type TaskStatus,
  type WorkspaceState,
  type WorkspaceTask,
  type WorkspaceTaskRecurrence,
} from "@herdr-pocket/protocol";
import { stripWorkspaceTaskForPersistence } from "./mobileCalendarMutation.ts";

export { stripWorkspaceTaskForPersistence };

export type MobileCalendarViewMode = "week" | "month";

export interface CalendarDayCell {
  dateKey: string;
  year: number;
  monthIndex0: number;
  day: number;
  /** Monday=0 .. Sunday=6 */
  weekdayIndex: number;
  inMonth: boolean;
  isToday: boolean;
}

export interface CalendarDayTaskStats {
  total: number;
  pending: number;
  done: number;
  urgent: number;
}

export const CALENDAR_WEEKDAYS_ZH = ["一", "二", "三", "四", "五", "六", "日"] as const;
const FULL_WEEKDAYS_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

export const TASK_STATUS_OPTIONS: readonly { value: TaskStatus; label: string }[] = [
  { value: "todo", label: "待办" },
  { value: "doing", label: "进行中" },
  { value: "review", label: "待验收" },
  { value: "done", label: "已完成" },
] as const;

export const TASK_PRIORITY_OPTIONS: readonly { value: TaskPriority; label: string; short: string }[] = [
  { value: "p0", label: "P0 紧急", short: "P0" },
  { value: "p1", label: "P1 常规", short: "P1" },
  { value: "p2", label: "P2 低优", short: "P2" },
] as const;

export const TASK_SOURCE_LABELS: Readonly<Record<TaskSource, string>> = {
  manual: "手动创建",
  assistant: "助理创建",
  hrp: "Atma 创建",
  upstream: "上游订阅",
} as const;

export const QUICK_TIME_PRESETS: readonly string[] = ["09:30", "14:00", "18:00", "21:00"] as const;

const STATUS_SORT_RANK: Record<TaskStatus, number> = {
  doing: 0,
  review: 1,
  todo: 2,
  done: 3,
};

const PRIORITY_SORT_RANK: Record<TaskPriority, number> = {
  p0: 0,
  p1: 1,
  p2: 2,
};

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** Formats a local Date or timestamp into `YYYY-MM-DD`. */
export function formatDateKey(dateOrTs: Date | number = new Date()): string {
  const d = typeof dateOrTs === "number" ? new Date(Number.isFinite(dateOrTs) ? dateOrTs : Date.now()) : dateOrTs;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** Parses a validated `YYYY-MM-DD` string into a local noon Date (safe from midnight DST edges). */
export function parseDateKey(dateKey: string): Date | null {
  const clean = dateKey.trim();
  if (!isValidCalendarDateKey(clean)) return null;
  const [y, mo, d] = clean.split("-").map(Number) as [number, number, number];
  return new Date(y, mo - 1, d, 12, 0, 0, 0);
}

/** Shifts a `YYYY-MM-DD` date key by `deltaDays` calendar days safely. */
export function addDaysToDateKey(dateKey: string, deltaDays: number): string {
  const base = parseDateKey(dateKey) ?? new Date();
  const next = new Date(base.getFullYear(), base.getMonth(), base.getDate() + deltaDays, 12, 0, 0, 0);
  return formatDateKey(next);
}

/** Shifts `(year, monthIndex0)` by `deltaMonths`. */
export function shiftCalendarMonth(year: number, monthIndex0: number, deltaMonths: number): { year: number; monthIndex0: number } {
  const d = new Date(year, monthIndex0 + deltaMonths, 1, 12, 0, 0, 0);
  return { year: d.getFullYear(), monthIndex0: d.getMonth() };
}

function toMondayIndex(jsDay: number): number {
  return (jsDay + 6) % 7;
}

/** Builds a Monday-first 7-day strip containing `anchorDateKey`. */
export function getWeekStripCells(anchorDateKey: string, todayKey: string): CalendarDayCell[] {
  const anchor = parseDateKey(anchorDateKey) ?? parseDateKey(todayKey) ?? new Date();
  const mondayOffset = toMondayIndex(anchor.getDay());
  const monday = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() - mondayOffset, 12, 0, 0, 0);
  const cells: CalendarDayCell[] = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i, 12, 0, 0, 0);
    const dk = formatDateKey(d);
    cells.push({
      dateKey: dk,
      year: d.getFullYear(),
      monthIndex0: d.getMonth(),
      day: d.getDate(),
      weekdayIndex: i,
      inMonth: d.getMonth() === anchor.getMonth(),
      isToday: dk === todayKey,
    });
  }
  return cells;
}

/** Builds a Monday-first month grid (35 or 42 cells) for `(year, monthIndex0)`. */
export function getMonthGridCells(year: number, monthIndex0: number, todayKey: string): CalendarDayCell[] {
  const first = new Date(year, monthIndex0, 1, 12, 0, 0, 0);
  const daysInMonth = new Date(year, monthIndex0 + 1, 0, 12, 0, 0, 0).getDate();
  const leadPad = toMondayIndex(first.getDay());
  const totalCells = leadPad + daysInMonth > 35 ? 42 : 35;
  const start = new Date(year, monthIndex0, 1 - leadPad, 12, 0, 0, 0);
  const cells: CalendarDayCell[] = [];
  for (let i = 0; i < totalCells; i++) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i, 12, 0, 0, 0);
    const dk = formatDateKey(d);
    cells.push({
      dateKey: dk,
      year: d.getFullYear(),
      monthIndex0: d.getMonth(),
      day: d.getDate(),
      weekdayIndex: i % 7,
      inMonth: d.getFullYear() === year && d.getMonth() === monthIndex0,
      isToday: dk === todayKey,
    });
  }
  return cells;
}

export function formatCalendarMonthTitle(year: number, monthIndex0: number): string {
  return `${year}年${monthIndex0 + 1}月`;
}

export function formatSelectedDayHeading(dateKey: string, todayKey: string): string {
  const d = parseDateKey(dateKey);
  if (!d) return "待排期任务";
  const md = `${d.getMonth() + 1}月${d.getDate()}日`;
  const wd = FULL_WEEKDAYS_ZH[d.getDay()] ?? "";
  if (dateKey === todayKey) return `今天 · ${md} ${wd}`;
  if (dateKey === addDaysToDateKey(todayKey, 1)) return `明天 · ${md} ${wd}`;
  if (dateKey === addDaysToDateKey(todayKey, -1)) return `昨天 · ${md} ${wd}`;
  return `${md} ${wd}`;
}

export function taskStatusLabel(status: TaskStatus): string {
  return TASK_STATUS_OPTIONS.find((x) => x.value === status)?.label ?? "待办";
}

export function taskPriorityLabel(priority: TaskPriority): string {
  return TASK_PRIORITY_OPTIONS.find((x) => x.value === priority)?.label ?? "P1 常规";
}

export function taskPriorityShort(priority: TaskPriority): string {
  return TASK_PRIORITY_OPTIONS.find((x) => x.value === priority)?.short ?? "P1";
}

/** Cycles task completion cleanly (`done` <-> `todo`). */
export function toggleTaskDoneStatus(status: TaskStatus): TaskStatus {
  return status === "done" ? "todo" : "done";
}

function compareWorkspaceTasks(a: WorkspaceTask, b: WorkspaceTask): number {
  const doneDiff = Number(a.status === "done") - Number(b.status === "done");
  if (doneDiff !== 0) return doneDiff;
  const timeA = a.scheduledTime?.trim() || "\uffff";
  const timeB = b.scheduledTime?.trim() || "\uffff";
  if (timeA !== timeB) return timeA.localeCompare(timeB);
  const prioDiff = (PRIORITY_SORT_RANK[a.priority] ?? 1) - (PRIORITY_SORT_RANK[b.priority] ?? 1);
  if (prioDiff !== 0) return prioDiff;
  const stDiff = (STATUS_SORT_RANK[a.status] ?? 2) - (STATUS_SORT_RANK[b.status] ?? 2);
  if (stDiff !== 0) return stDiff;
  return (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.id.localeCompare(b.id);
}

/** Extracts all non-deleted `WorkspaceTask` items from `useAssistantWorkspace` entries. */
export function extractWorkspaceTasks(entries: WorkspaceState["entries"]): WorkspaceTask[] {
  const list: WorkspaceTask[] = [];
  for (const entry of Object.values(entries)) {
    if (entry && entry.kind === "task" && entry.value) {
      list.push(entry.value);
    }
  }
  list.sort(compareWorkspaceTasks);
  return list;
}

/** Computes per-day task counts for rendering calendar density dots. */
export function computeCalendarDayStats(tasks: readonly WorkspaceTask[]): Map<string, CalendarDayTaskStats> {
  const map = new Map<string, CalendarDayTaskStats>();
  for (const t of tasks) {
    const key = t.dateKey?.trim();
    if (!key || !isValidCalendarDateKey(key)) continue;
    const cur = map.get(key) ?? { total: 0, pending: 0, done: 0, urgent: 0 };
    cur.total += 1;
    if (t.status === "done") {
      cur.done += 1;
    } else {
      cur.pending += 1;
      if (t.priority === "p0") cur.urgent += 1;
    }
    map.set(key, cur);
  }
  return map;
}

/** Computes per-day task counts for a set of visible calendar cells, including recurring projections on today/future dates and zero ghosts on past dates. */
export function computeProjectedCalendarDayStats(
  tasks: readonly WorkspaceTask[],
  dateKeys: readonly string[],
  todayKey: string,
): Map<string, CalendarDayTaskStats> {
  const map = new Map<string, CalendarDayTaskStats>();
  for (const rawKey of dateKeys) {
    const key = rawKey.trim();
    if (!key || !isValidCalendarDateKey(key)) continue;
    const projected = projectCalendarTasksForDate(tasks, key, todayKey);
    if (projected.length === 0) continue;
    const stats: CalendarDayTaskStats = { total: 0, pending: 0, done: 0, urgent: 0 };
    for (const t of projected) {
      stats.total += 1;
      if (t.status === "done") {
        stats.done += 1;
      } else {
        stats.pending += 1;
        if (t.priority === "p0") stats.urgent += 1;
      }
    }
    map.set(key, stats);
  }
  return map;
}

/** Returns sorted tasks scheduled for `dateKey`. */
export function getTasksForDate(tasks: readonly WorkspaceTask[], dateKey: string): WorkspaceTask[] {
  return tasks.filter((t) => t.dateKey === dateKey).sort(compareWorkspaceTasks);
}

/** Returns sorted tasks scheduled or recurring-projected onto `dateKey` (`today` includes completed_today carryovers; past dates never fabricate ghosts). */
export function getProjectedTasksForDate(
  tasks: readonly WorkspaceTask[],
  dateKey: string,
  todayKey: string,
): ProjectedCalendarTask<WorkspaceTask>[] {
  return projectCalendarTasksForDate(tasks, dateKey, todayKey).sort(compareWorkspaceTasks);
}

/** Returns tasks without a valid calendar `dateKey` (unscheduled backlog). */
export function getUnscheduledTasks(tasks: readonly WorkspaceTask[]): WorkspaceTask[] {
  return tasks.filter((t) => !t.dateKey || t.dateKey === "backlog" || !isValidCalendarDateKey(t.dateKey)).sort(compareWorkspaceTasks);
}

/** Matches Relay `workspace.ts` non-negative safe-integer epoch timestamp validation. */
export function isValidWorkspaceTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Matches Relay `workspace.ts:50` `dateKey` contract: `"backlog"` or strict `YYYY-MM-DD`. */
export function isValidWorkspaceDateKey(raw: string): boolean {
  return raw === "backlog" || isValidCalendarDateKey(raw);
}

/** Returns reminders falling on `dateKey` (watcher-only reminders without `dueAt` attach to `todayKey`). */
export function getRemindersForDate(
  reminders: readonly Reminder[],
  dateKey: string,
  todayKey: string,
): Reminder[] {
  return reminders
    .filter((r) => {
      if (typeof r.dueAt === "number" && Number.isFinite(r.dueAt)) {
        return formatDateKey(r.dueAt) === dateKey;
      }
      return dateKey === todayKey;
    })
    .sort((a, b) => (a.dueAt ?? Number.POSITIVE_INFINITY) - (b.dueAt ?? Number.POSITIVE_INFINITY) || a.id.localeCompare(b.id));
}

export function isValidScheduledTimeInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  return TASK_SCHEDULED_TIME_RE.test(trimmed);
}

export interface NewWorkspaceTaskInput {
  id?: string;
  title: string;
  dateKey: string;
  goal?: string;
  notes?: string;
  scheduledTime?: string;
  priority?: TaskPriority;
  status?: TaskStatus;
  executor?: TaskExecutor;
  triggerAssistant?: boolean;
  triggerAt?: number;
  recurrence?: WorkspaceTaskRecurrence;
  source?: TaskSource;
  sourceRef?: string;
  now?: number;
  timeZone?: string;
}

/**
 * Builds a Relay-contract-valid `WorkspaceTask` (1:1 parity with `apps/relay/src/assistant/workspace.ts:50-54`):
 * - `dateKey` MUST be `"backlog"` or strict `YYYY-MM-DD` (never empty string).
 * - `triggerAssistant: true` MUST have either a valid `triggerAt` timestamp OR a concrete `dateKey !== "backlog"` + `scheduledTime`.
 */
export function buildNewWorkspaceTask(input: NewWorkspaceTaskInput): WorkspaceTask {
  const title = input.title.trim();
  if (!title) throw new Error("任务标题不能为空");
  const dateKey = typeof input.dateKey === "string" ? input.dateKey.trim() : "";
  if (!dateKey || !isValidWorkspaceDateKey(dateKey)) {
    throw new Error("日期格式无效，请使用 YYYY-MM-DD 或设为 backlog");
  }
  const scheduledTime = input.scheduledTime?.trim() || undefined;
  if (scheduledTime && !TASK_SCHEDULED_TIME_RE.test(scheduledTime)) {
    throw new Error("时间格式无效，请使用 HH:MM（例如 09:30）");
  }
  const rawNow = typeof input.now === "number" && Number.isFinite(input.now) ? input.now : Date.now();
  const now = Math.max(0, Math.trunc(rawNow));
  const isExplicitHuman = input.executor === "human";
  const triggerAssistant = isExplicitHuman
    ? false
    : input.triggerAssistant !== undefined
      ? Boolean(input.triggerAssistant)
      : input.executor === "assistant" && dateKey !== "backlog" && Boolean(scheduledTime);
  let triggerAt: number | undefined;
  if (input.triggerAt !== undefined) {
    if (!isValidWorkspaceTimestamp(input.triggerAt)) {
      throw new Error("唤醒时间戳无效");
    }
    triggerAt = input.triggerAt;
  } else if (triggerAssistant && dateKey !== "backlog" && scheduledTime) {
    const resolved = resolveCalendarWallClockToEpochMs(dateKey, scheduledTime, input.timeZone);
    triggerAt = isValidWorkspaceTimestamp(resolved) ? resolved : undefined;
  }
  const hasValidWakeTarget =
    isValidWorkspaceTimestamp(triggerAt) ||
    (dateKey !== "backlog" && Boolean(scheduledTime && TASK_SCHEDULED_TIME_RE.test(scheduledTime)));
  if (triggerAssistant && !hasValidWakeTarget) {
    throw new Error("开启自动唤醒助理时，必须设置有效的排期日期与时间");
  }
  const id = input.id?.trim() || `task-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return {
    id,
    title,
    ...(input.goal?.trim() ? { goal: input.goal.trim() } : {}),
    ...(input.notes?.trim() ? { notes: input.notes.trim() } : {}),
    dateKey,
    ...(scheduledTime ? { scheduledTime } : {}),
    ...(triggerAssistant ? { triggerAssistant: true } : {}),
    ...(input.executor ? { executor: input.executor } : {}),
    ...(triggerAt !== undefined ? { triggerAt } : {}),
    ...(input.recurrence ? { recurrence: input.recurrence } : {}),
    status: input.status ?? "todo",
    priority: input.priority ?? "p1",
    source: input.source ?? "manual",
    ...(input.sourceRef?.trim() ? { sourceRef: input.sourceRef.trim() } : {}),
    createdAt: now,
    updatedAt: now,
  };
}

export interface WorkspaceTaskPatch {
  title?: string;
  goal?: string;
  notes?: string;
  dateKey?: string;
  scheduledTime?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  executor?: TaskExecutor;
  triggerAssistant?: boolean;
  triggerAt?: number | null;
  recurrence?: WorkspaceTaskRecurrence | null;
}

/**
 * Applies a validated edit patch to an existing `WorkspaceTask`, preserving trace, metadata,
 * backlog semantics, and existing `triggerAt` across non-schedule edits (zero cross-timezone drift
 * and 1:1 parity with `apps/relay/src/assistant/workspace.ts:50-54`).
 */
export function applyWorkspaceTaskPatch(
  rawTask: WorkspaceTask,
  patch: WorkspaceTaskPatch,
  now = Date.now(),
  timeZone?: string,
): WorkspaceTask {
  const task = stripWorkspaceTaskForPersistence(rawTask);
  const nextTitle = patch.title !== undefined ? patch.title.trim() : task.title;
  if (!nextTitle) throw new Error("任务标题不能为空");

  const existingDateKeyRaw = typeof task.dateKey === "string" ? task.dateKey.trim() : "";
  const prevDateKey = existingDateKeyRaw && isValidWorkspaceDateKey(existingDateKeyRaw) ? existingDateKeyRaw : "backlog";
  let nextDateKey: string;
  if (patch.dateKey !== undefined) {
    const trimmed = typeof patch.dateKey === "string" ? patch.dateKey.trim() : "";
    if (!trimmed || !isValidWorkspaceDateKey(trimmed)) {
      throw new Error("日期格式无效，请使用 YYYY-MM-DD 或设为 backlog");
    }
    nextDateKey = trimmed;
  } else {
    nextDateKey = prevDateKey;
  }

  const prevScheduledTime = task.scheduledTime?.trim() || undefined;
  const nextScheduledTime =
    patch.scheduledTime !== undefined ? patch.scheduledTime.trim() || undefined : prevScheduledTime;
  if (nextScheduledTime && !TASK_SCHEDULED_TIME_RE.test(nextScheduledTime)) {
    throw new Error("时间格式无效，请使用 HH:MM（例如 09:30）");
  }

  const scheduleChanged =
    (patch.dateKey !== undefined && nextDateKey !== prevDateKey) ||
    (patch.scheduledTime !== undefined && nextScheduledTime !== prevScheduledTime);

  const lockInferredHumanOnScheduleEdit =
    scheduleChanged &&
    patch.executor === undefined &&
    patch.triggerAssistant === undefined &&
    resolveTaskExecutor(task) === "human";

  const nextGoal = patch.goal !== undefined ? patch.goal.trim() || undefined : task.goal;
  const nextNotes = patch.notes !== undefined ? patch.notes.trim() || undefined : task.notes;
  const nextExecutor =
    patch.executor !== undefined
      ? patch.executor
      : lockInferredHumanOnScheduleEdit
        ? "human"
        : task.executor;
  const nextTriggerAssistant =
    nextExecutor === "human"
      ? false
      : patch.triggerAssistant !== undefined
        ? patch.triggerAssistant
        : patch.executor === "assistant" && nextDateKey !== "backlog" && Boolean(nextScheduledTime)
          ? true
          : Boolean(task.triggerAssistant);
  const existingTriggerAt = isValidWorkspaceTimestamp(task.triggerAt) ? task.triggerAt : undefined;

  let nextTriggerAt: number | undefined;
  if (patch.triggerAt !== undefined) {
    if (patch.triggerAt === null) {
      nextTriggerAt = undefined;
    } else if (!isValidWorkspaceTimestamp(patch.triggerAt)) {
      throw new Error("唤醒时间戳无效");
    } else {
      nextTriggerAt = patch.triggerAt;
    }
  } else if (patch.triggerAssistant === false || nextExecutor === "human") {
    nextTriggerAt = undefined;
  } else if (scheduleChanged) {
    if (nextTriggerAssistant && nextDateKey !== "backlog" && nextScheduledTime) {
      const resolved = resolveCalendarWallClockToEpochMs(nextDateKey, nextScheduledTime, timeZone);
      nextTriggerAt = isValidWorkspaceTimestamp(resolved) ? resolved : undefined;
    } else {
      nextTriggerAt = undefined;
    }
  } else if (existingTriggerAt !== undefined) {
    // Schedule did not change: preserve existing `triggerAt` untouched (prevents losing triggerAt-only
    // wake targets and prevents shifting `triggerAt` when editing priority/status in another timezone).
    nextTriggerAt = existingTriggerAt;
  } else if (nextTriggerAssistant && nextDateKey !== "backlog" && nextScheduledTime) {
    const resolved = resolveCalendarWallClockToEpochMs(nextDateKey, nextScheduledTime, timeZone);
    nextTriggerAt = isValidWorkspaceTimestamp(resolved) ? resolved : undefined;
  } else {
    nextTriggerAt = undefined;
  }

  const hasValidWakeTarget =
    isValidWorkspaceTimestamp(nextTriggerAt) ||
    (nextDateKey !== "backlog" && Boolean(nextScheduledTime && TASK_SCHEDULED_TIME_RE.test(nextScheduledTime)));
  if (nextTriggerAssistant && !hasValidWakeTarget) {
    throw new Error("开启自动唤醒助理时，必须设置有效的排期日期与时间");
  }

  const updatedAt = Math.max(0, Math.trunc(Number.isFinite(now) ? now : Date.now()));
  const updated: WorkspaceTask = {
    ...task,
    title: nextTitle,
    dateKey: nextDateKey,
    status: patch.status ?? task.status,
    priority: patch.priority ?? task.priority,
    updatedAt,
  };
  if (nextGoal) updated.goal = nextGoal;
  else delete updated.goal;
  if (nextNotes) updated.notes = nextNotes;
  else delete updated.notes;
  if (nextScheduledTime) updated.scheduledTime = nextScheduledTime;
  else delete updated.scheduledTime;
  if (nextTriggerAssistant) updated.triggerAssistant = true;
  else delete updated.triggerAssistant;
  if (nextExecutor) updated.executor = nextExecutor;
  else delete updated.executor;
  if (nextTriggerAt !== undefined) updated.triggerAt = nextTriggerAt;
  else delete updated.triggerAt;
  if (patch.recurrence !== undefined) {
    if (patch.recurrence === null) delete updated.recurrence;
    else updated.recurrence = patch.recurrence;
  } else if (
    patch.scheduledTime !== undefined &&
    nextScheduledTime &&
    nextScheduledTime !== prevScheduledTime &&
    updated.recurrence &&
    updated.recurrence.kind !== "cron" &&
    (!updated.recurrence.times || updated.recurrence.times.length <= 1)
  ) {
    const startSlot = nextScheduledTime.split("-")[0]?.trim() || "";
    if (/^([01]\d|2[0-3]):[0-5]\d$/.test(startSlot)) {
      updated.recurrence = { ...updated.recurrence, times: [startSlot] };
    }
  }
  if (task.status === "done" && updated.status !== "done" && updated.trace?.completionReceipt) {
    const { completionReceipt: _stale, ...restTrace } = updated.trace;
    updated.trace = restTrace;
  }
  return updated;
}
