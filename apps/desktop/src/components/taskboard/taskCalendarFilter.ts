/**
 * Pure task calendar classification, noise-layering filter, month-cell partitioning,
 * human-vs-assistant ownership helpers, and dynamic semantic schedule/source label formatting
 * for Desktop Task Calendar.
 *
 * Kept strictly free of React/DOM imports so every invariant is directly unit-testable.
 */
import {
  formatTaskDisplayTitle,
  isGroupChatFollowUpTask,
  parseLegacySideScheduleMarker,
  resolveTaskExecutor,
  type TaskExecutor,
} from "@herdr-pocket/protocol";
import type { TaskCard, TaskPriority } from "../../lib/taskBoardStore";
import { parseTaskTimeRange, toMinutes } from "../../lib/taskTimeRange";
import { sortTasksForDay } from "./calendarUtils";

export { formatTaskDisplayTitle, resolveTaskExecutor, type TaskExecutor };

export type TaskCalendarCategory = "all" | "mine" | "routine" | "group";
export type TaskPriorityFilter = "all" | "focus";

export interface TaskCalendarFilterState {
  category: TaskCalendarCategory;
  hideDone: boolean;
  priority: TaskPriorityFilter;
  query: string;
}

export const DEFAULT_CALENDAR_FILTER_STATE: Readonly<TaskCalendarFilterState> = {
  category: "all",
  hideDone: true,
  priority: "all",
  query: "",
};

export const CALENDAR_CATEGORY_OPTIONS: ReadonlyArray<{
  value: TaskCalendarCategory;
  label: string;
  hint?: string;
}> = [
  { value: "all", label: "全部" },
  { value: "mine", label: "我来做", hint: "需要我亲自处理的待办与日程" },
  { value: "routine", label: "助理定时", hint: "由助理按计划或到点自动执行的任务" },
  { value: "group", label: "群聊提炼", hint: "从群聊与对话中提取的人工跟进事项" },
];

const PRESET_REF_PREFIX = "preset:";
const PRESET_DEFAULT_TIME_BY_ID: Readonly<Record<string, string>> = {
  morning_briefing: "09:30",
  rss_source_digest: "14:00",
  daily_memory_digest: "22:30",
};

const WEEKDAY_SHORT_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;
const HHMM_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const MAX_BADGE_TIMES = 2;
const DAILY_INTERVAL_MS = 24 * 60 * 60_000;

const CHANNEL_PREFIX_LABELS: Readonly<Record<string, string>> = {
  group: "群聊",
  chat: "对话",
  feishu: "飞书",
  lark: "Lark",
  wechat: "微信",
  wecom: "企微",
  dingtalk: "钉钉",
  qq: "QQ",
  slack: "Slack",
  telegram: "Telegram",
  im: "群聊",
  channel: "渠道",
};

const RAW_GROUP_REF_RE =
  /^(?:group|feishu-group|lark-group|wechat-group|wecom-group|dingtalk-group|qq-group|slack-group|telegram-group|im-group|channel-group)\s*:/i;

const INTERNAL_CHAT_ID_RE =
  /^(?:oc_[a-z0-9_-]+|ou_[a-z0-9_-]+|om_[a-z0-9_-]+|chat_[a-z0-9_-]+|gid_[a-z0-9_-]+|wxid_[a-z0-9_-]+|cid_[a-z0-9_-]+|[a-z]{1,4}_[a-z0-9_-]{4,}|[a-f0-9]{16,}|-?\d{6,})$/i;

type ExecutorCheckTask = Pick<
  TaskCard,
  | "executor"
  | "title"
  | "source"
  | "sourceRef"
  | "recurrence"
  | "scheduledAction"
  | "scheduledTime"
  | "triggerAssistant"
  | "trace"
>;

type CategorizableTask = Pick<TaskCard, "id"> & ExecutorCheckTask;

function normalizeHHMM(raw: string | undefined): string {
  if (!raw) return "";
  const first = raw.split("-")[0]?.trim() ?? "";
  const m = HHMM_RE.exec(first);
  if (!m) return "";
  return `${String(Number(m[1])).padStart(2, "0")}:${m[2]}`;
}

export function isPresetTask(task: Pick<TaskCard, "sourceRef">): boolean {
  return typeof task.sourceRef === "string" && task.sourceRef.startsWith(PRESET_REF_PREFIX);
}

/** True when the task is owned and executed automatically by the assistant scheduler. */
export function isRoutineTask(task: Partial<ExecutorCheckTask>): boolean {
  return (
    resolveTaskExecutor({
      executor: task.executor,
      title: task.title ?? "",
      source: task.source ?? "manual",
      sourceRef: task.sourceRef,
      recurrence: task.recurrence,
      scheduledAction: task.scheduledAction,
      scheduledTime: task.scheduledTime,
      triggerAssistant: task.triggerAssistant,
      trace: task.trace,
    }) === "assistant"
  );
}

/** True when the task is a human follow-up distilled from group chat / IM channel conversations. */
export function isGroupExtractedTask(
  task: Pick<TaskCard, "id"> & Partial<ExecutorCheckTask>,
): boolean {
  if (isRoutineTask(task)) return false;
  if (isGroupChatFollowUpTask({ title: task.title ?? "", sourceRef: task.sourceRef })) return true;
  const ref = task.sourceRef?.trim() ?? "";
  if (ref === "从助理") return true;
  if (task.id.startsWith("side-")) return true;
  return false;
}

/** Total deterministic partition of every task into exactly one primary layer. */
export function classifyTaskCategory(
  task: Pick<TaskCard, "id"> & Partial<ExecutorCheckTask>,
): Exclude<TaskCalendarCategory, "all"> {
  if (isRoutineTask(task)) return "routine";
  if (isGroupExtractedTask(task)) return "group";
  return "mine";
}

export function matchesPriorityFilter(priority: TaskPriority, filter: TaskPriorityFilter): boolean {
  if (filter === "focus") return priority === "p0" || priority === "p1";
  return true;
}

function extractTaskPrimaryTimes(
  task: Pick<TaskCard, "recurrence" | "scheduledTime" | "sourceRef" | "trace">,
): string[] {
  const recTimes = task.recurrence?.times
    ?.map((t) => normalizeHHMM(t))
    .filter((t) => t.length > 0);
  if (recTimes && recTimes.length > 0) return [...new Set(recTimes)];
  const sched = normalizeHHMM(task.scheduledTime);
  if (sched) return [sched];
  const legacySide = parseLegacySideScheduleMarker(task);
  if (legacySide?.cronExpr) {
    const cronParts = legacySide.cronExpr.trim().split(/\s+/);
    if (cronParts.length === 5 && /^\d{1,2}$/.test(cronParts[0]!) && /^\d{1,2}$/.test(cronParts[1]!)) {
      const hh = Number(cronParts[1]);
      const mm = Number(cronParts[0]);
      if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) {
        return [`${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`];
      }
    }
  }
  if (isPresetTask(task)) {
    const presetId = task.sourceRef!.slice(PRESET_REF_PREFIX.length);
    const fallback = PRESET_DEFAULT_TIME_BY_ID[presetId];
    if (fallback) return [fallback];
  }
  return [];
}

function formatLegacySideRecurrenceBadge(
  task: Pick<TaskCard, "recurrence" | "scheduledTime" | "sourceRef" | "trace">,
  timeText: string,
): string | null {
  const legacySide = parseLegacySideScheduleMarker(task);
  if (!legacySide?.isRecurring) return null;
  if (legacySide.cronExpr) {
    const parts = legacySide.cronExpr.trim().split(/\s+/);
    const dow = parts.length === 5 ? parts[4]! : "";
    if (dow === "*") {
      return timeText ? `每天 ${timeText} · 自动执行` : "每天 · 自动执行";
    }
    if (dow === "1-5") {
      return timeText ? `工作日 ${timeText} · 自动执行` : "工作日 · 自动执行";
    }
    if (/^[0-7](?:,[0-7])*$/.test(dow)) {
      const days = [...new Set(dow.split(",").map((d) => Number(d) % 7))]
        .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
        .map((d) => WEEKDAY_SHORT_ZH[d]!)
        .join("/");
      const dayLabel = days ? `每${days}` : "每周";
      return timeText ? `${dayLabel} ${timeText} · 自动执行` : `${dayLabel} · 自动执行`;
    }
    return timeText ? `周期 ${timeText} · 自动执行` : "周期调度 · 自动执行";
  }
  if (legacySide.intervalMs === DAILY_INTERVAL_MS) {
    return timeText ? `每天 ${timeText} · 自动执行` : "每天 · 自动执行";
  }
  return timeText ? `周期 ${timeText} · 自动执行` : "周期定时 · 自动执行";
}

/**
 * Dynamically formats recurring/preset/legacy-side-schedule tasks into a clean semantic badge
 * (e.g. `"每天 09:30 · 自动执行"`, `"工作日 09:15/13:05 · 自动执行"`),
 * strictly eliminating raw internal `preset:*` identifiers.
 */
export function formatTaskRecurrenceBadge(
  task: Pick<TaskCard, "recurrence" | "scheduledTime" | "triggerAssistant" | "sourceRef" | "trace" | "executor">,
): string | null {
  if (task.executor === "human") return null;
  const rec = task.recurrence;
  const times = extractTaskPrimaryTimes(task);
  const timeText =
    times.length > MAX_BADGE_TIMES
      ? `${times.slice(0, MAX_BADGE_TIMES).join("/")}等`
      : times.join("/");

  if (rec) {
    let prefix = "每天";
    if (rec.kind === "daily") {
      prefix = timeText ? `每天 ${timeText}` : "每天";
    } else if (rec.kind === "weekdays") {
      prefix = timeText ? `工作日 ${timeText}` : "工作日";
    } else if (rec.kind === "weekly") {
      const rawDays =
        Array.isArray(rec.daysOfWeek) && rec.daysOfWeek.length > 0
          ? rec.daysOfWeek
          : Array.isArray(rec.weekdays) && rec.weekdays.length > 0
            ? rec.weekdays
            : [];
      const days =
        rawDays.length > 0
          ? rawDays
              .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
              .map((d) => WEEKDAY_SHORT_ZH[d]!)
              .join("/")
          : "每周";
      const dayLabel = days.startsWith("每") ? days : `每${days}`;
      prefix = timeText ? `${dayLabel} ${timeText}` : dayLabel;
    } else if (rec.kind === "interval") {
      const stride =
        typeof rec.intervalDays === "number" && Number.isInteger(rec.intervalDays) && rec.intervalDays > 1
          ? `每${rec.intervalDays}天`
          : "每天";
      prefix = timeText ? `${stride} ${timeText}` : stride;
    } else {
      prefix = timeText ? `周期 ${timeText}` : "周期调度";
    }
    if (rec.paused) return `${prefix} · 已暂停`;
    return task.triggerAssistant !== false ? `${prefix} · 自动执行` : `${prefix} · 定时`;
  }

  if (isPresetTask(task)) {
    const prefix = timeText ? `每天 ${timeText}` : "每日定时";
    return task.triggerAssistant !== false ? `${prefix} · 自动执行` : prefix;
  }

  return formatLegacySideRecurrenceBadge(task, timeText);
}

/**
 * Formats `sourceRef` into human-readable copy for cards and headers.
 * Never leaks internal `preset:*`, raw `*-group:*` prefixes, or opaque chat IDs (`oc_*`, `wxid_*`, etc.).
 */
export function formatTaskSourceBadge(
  task: Partial<ExecutorCheckTask>,
  fallbackLabel: string,
): string {
  const ref = task.sourceRef?.trim() ?? "";
  if (!ref) return fallbackLabel;
  if (ref.startsWith(PRESET_REF_PREFIX)) {
    return "助理定时";
  }
  if (ref === "从助理") {
    return isRoutineTask(task) ? "助理定时" : "群聊提炼";
  }
  if (RAW_GROUP_REF_RE.test(ref)) {
    return "群聊提炼";
  }
  const colonIdx = ref.indexOf(":");
  if (colonIdx > 0) {
    const rawPrefix = ref.slice(0, colonIdx).toLowerCase();
    const mapped = CHANNEL_PREFIX_LABELS[rawPrefix];
    const rest = ref.slice(colonIdx + 1).trim();
    if (!rest || INTERNAL_CHAT_ID_RE.test(rest)) {
      if (isGroupChatFollowUpTask({ title: task.title ?? "", sourceRef: ref })) return "群聊提炼";
      if (mapped) return mapped;
    }
    if (mapped) {
      return rest ? `${mapped} · ${rest}` : mapped;
    }
    if (isGroupChatFollowUpTask({ title: task.title ?? "", sourceRef: ref })) {
      return "群聊提炼";
    }
  }
  if (isGroupChatFollowUpTask({ title: task.title ?? "", sourceRef: ref }) && INTERNAL_CHAT_ID_RE.test(ref)) {
    return "群聊提炼";
  }
  return ref;
}

/**
 * Formats the secondary source descriptor shown beside the source badge in `TaskDetailDrawer`.
 * Returns `null` when redundant with `sourceLabel`, and never exposes raw `preset:*`.
 */
export function formatTaskDetailSourceRef(
  task: Partial<ExecutorCheckTask>,
  sourceLabel: string,
): string | null {
  const recBadge = formatTaskRecurrenceBadge(task);
  if (recBadge) return recBadge;
  if (!task.sourceRef?.trim()) return null;
  const formatted = formatTaskSourceBadge(task, "");
  if (!formatted || formatted === sourceLabel) return null;
  return formatted;
}

function matchesSearchQuery(task: TaskCard, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  const recBadge = formatTaskRecurrenceBadge(task) ?? "";
  const sourceBadge = formatTaskSourceBadge(task, "");
  const displayTitle = formatTaskDisplayTitle(task);
  const haystack = [
    task.title,
    displayTitle,
    task.goal ?? "",
    task.notes ?? "",
    task.assigneeLabel ?? "",
    sourceBadge,
    recBadge,
    task.scheduledTime ?? "",
  ]
    .join("\n")
    .toLowerCase();
  return haystack.includes(normalizedQuery);
}

export function filterCalendarTasks(
  tasks: readonly TaskCard[],
  filter: TaskCalendarFilterState,
): TaskCard[] {
  const q = filter.query.trim().toLowerCase();
  return tasks.filter((task) => {
    if (filter.hideDone && task.status === "done") return false;
    if (!matchesPriorityFilter(task.priority, filter.priority)) return false;
    if (filter.category !== "all" && classifyTaskCategory(task) !== filter.category) return false;
    return matchesSearchQuery(task, q);
  });
}

export function countCalendarCategories(
  tasks: readonly TaskCard[],
  opts: Pick<TaskCalendarFilterState, "hideDone" | "priority" | "query">,
): Record<TaskCalendarCategory, number> {
  const q = opts.query.trim().toLowerCase();
  let mine = 0;
  let routine = 0;
  let group = 0;
  for (const task of tasks) {
    if (opts.hideDone && task.status === "done") continue;
    if (!matchesPriorityFilter(task.priority, opts.priority)) continue;
    if (!matchesSearchQuery(task, q)) continue;
    const cat = classifyTaskCategory(task);
    if (cat === "mine") mine += 1;
    else if (cat === "routine") routine += 1;
    else group += 1;
  }
  return {
    all: mine + routine + group,
    mine,
    routine,
    group,
  };
}

export function countHiddenDoneTasks(
  tasks: readonly TaskCard[],
  opts: Pick<TaskCalendarFilterState, "category" | "priority" | "query">,
): number {
  const q = opts.query.trim().toLowerCase();
  let doneCount = 0;
  for (const task of tasks) {
    if (task.status !== "done") continue;
    if (!matchesPriorityFilter(task.priority, opts.priority)) continue;
    if (opts.category !== "all" && classifyTaskCategory(task) !== opts.category) continue;
    if (!matchesSearchQuery(task, q)) continue;
    doneCount += 1;
  }
  return doneCount;
}

export interface PartitionedDayTasks<T extends TaskCard = TaskCard> {
  /** Human-actionable tasks prioritized into primary month-cell slots and top of side panel. */
  primary: T[];
  /** Assistant-owned scheduled tasks separated into a distinct tinted badge/group so they never crowd human todos. */
  routines: T[];
}

/**
 * Splits a single day's tasks into human-actionable items vs assistant scheduled tasks.
 * When the user explicitly selects the `"routine"` category filter, assistant tasks promote directly
 * into `primary` so they are front-and-center.
 */
export function partitionDayTasksForLayering<T extends TaskCard>(
  dayTasks: readonly T[],
  category: TaskCalendarCategory,
): PartitionedDayTasks<T> {
  if (category === "routine") {
    return { primary: sortTasksForDay(dayTasks), routines: [] };
  }
  const primary: T[] = [];
  const routines: T[] = [];
  for (const task of dayTasks) {
    if (isRoutineTask(task)) routines.push(task);
    else primary.push(task);
  }
  return {
    primary: sortTasksForDay(primary),
    routines: sortTasksForDay(routines),
  };
}

/** Splits any task list into strictly disjoint human vs assistant buckets using `resolveTaskExecutor`. */
export function partitionTasksByExecutor<T extends TaskCard>(tasks: readonly T[]): {
  human: T[];
  assistant: T[];
} {
  const human: T[] = [];
  const assistant: T[] = [];
  for (const task of tasks) {
    if (resolveTaskExecutor(task) === "assistant") assistant.push(task);
    else human.push(task);
  }
  return { human, assistant };
}

function startMinutesOf(task: Pick<TaskCard, "scheduledTime">): number {
  if (!task.scheduledTime) return Number.POSITIVE_INFINITY;
  const parsed = parseTaskTimeRange(task.scheduledTime);
  const mins = parsed.start ? toMinutes(parsed.start) : null;
  return mins === null ? Number.POSITIVE_INFINITY : mins;
}

/**
 * Focus-view ordering for today's human tasks:
 * `P0 -> P1 -> timed P2 -> untimed P2`, ordering chronologically by `scheduledTime` within each priority tier.
 */
export function sortFocusHumanTasks<T extends TaskCard>(tasks: readonly T[]): T[] {
  const rankBucket = (t: TaskCard): number => {
    if (t.priority === "p0") return 0;
    if (t.priority === "p1") return 1;
    return Number.isFinite(startMinutesOf(t)) ? 2 : 3;
  };
  return [...tasks].sort((a, b) => {
    const doneDiff = (a.status === "done" ? 1 : 0) - (b.status === "done" ? 1 : 0);
    if (doneDiff !== 0) return doneDiff;
    const bucketDiff = rankBucket(a) - rankBucket(b);
    if (bucketDiff !== 0) return bucketDiff;
    const timeDiff = startMinutesOf(a) - startMinutesOf(b);
    if (timeDiff !== 0) return timeDiff;
    return b.createdAt - a.createdAt || a.id.localeCompare(b.id);
  });
}

export type { CategorizableTask };
