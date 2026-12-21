/**
 * Pure task calendar classification, noise-layering filter, month-cell partitioning,
 * and dynamic semantic schedule/source label formatting for Desktop Task Calendar.
 *
 * Kept strictly free of React/DOM imports so every invariant is directly unit-testable.
 */
import type { TaskCard, TaskPriority } from "../../lib/taskBoardStore";
import { sortTasksForDay } from "./calendarUtils";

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
  { value: "mine", label: "我的待办" },
  { value: "routine", label: "助理例行", hint: "每天自动定时执行的助理例行任务" },
  { value: "group", label: "群聊提炼" },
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

const GROUP_SOURCE_REF_RE =
  /^(?:从助理|group:|chat:|feishu:|lark:|wechat:|qq:|slack:|telegram:|im:|channel:)|群聊|群消息|飞书|微信|钉钉|企微|提炼/i;

const CHANNEL_PREFIX_LABELS: Readonly<Record<string, string>> = {
  group: "群聊",
  chat: "对话",
  feishu: "飞书",
  lark: "Lark",
  wechat: "微信",
  qq: "QQ",
  slack: "Slack",
  telegram: "Telegram",
  im: "群聊",
  channel: "渠道",
};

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

/** True when the task is an automatic recurring/preset routine owned by the assistant scheduler. */
export function isRoutineTask(task: Pick<TaskCard, "sourceRef" | "recurrence">): boolean {
  return isPresetTask(task) || Boolean(task.recurrence);
}

/** True when the task was distilled from group chat / IM channel conversations. */
export function isGroupExtractedTask(task: Pick<TaskCard, "id" | "sourceRef" | "recurrence">): boolean {
  if (isRoutineTask(task)) return false;
  const ref = task.sourceRef?.trim() ?? "";
  if (ref && GROUP_SOURCE_REF_RE.test(ref)) return true;
  if (task.id.startsWith("side-")) return true;
  return false;
}

/** Total deterministic partition of every task into exactly one primary layer. */
export function classifyTaskCategory(
  task: Pick<TaskCard, "id" | "sourceRef" | "recurrence">,
): Exclude<TaskCalendarCategory, "all"> {
  if (isRoutineTask(task)) return "routine";
  if (isGroupExtractedTask(task)) return "group";
  return "mine";
}

export function matchesPriorityFilter(priority: TaskPriority, filter: TaskPriorityFilter): boolean {
  if (filter === "focus") return priority === "p0" || priority === "p1";
  return true;
}

function extractTaskPrimaryTimes(task: Pick<TaskCard, "recurrence" | "scheduledTime" | "sourceRef">): string[] {
  const recTimes = task.recurrence?.times
    ?.map((t) => normalizeHHMM(t))
    .filter((t) => t.length > 0);
  if (recTimes && recTimes.length > 0) return [...new Set(recTimes)];
  const sched = normalizeHHMM(task.scheduledTime);
  if (sched) return [sched];
  if (isPresetTask(task)) {
    const presetId = task.sourceRef!.slice(PRESET_REF_PREFIX.length);
    const fallback = PRESET_DEFAULT_TIME_BY_ID[presetId];
    if (fallback) return [fallback];
  }
  return [];
}

/**
 * Dynamically formats recurring/preset tasks into a clean semantic badge
 * (e.g. `"每天 09:30 · 自动执行"`, `"工作日 09:15/13:05 · 自动执行"`),
 * strictly eliminating raw internal `preset:*` identifiers.
 */
export function formatTaskRecurrenceBadge(
  task: Pick<TaskCard, "recurrence" | "scheduledTime" | "triggerAssistant" | "sourceRef">,
): string | null {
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
      const days =
        Array.isArray(rec.daysOfWeek) && rec.daysOfWeek.length > 0
          ? rec.daysOfWeek
              .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
              .map((d) => WEEKDAY_SHORT_ZH[d]!)
              .join("/")
          : "每周";
      const dayLabel = days.startsWith("每") ? days : `每${days}`;
      prefix = timeText ? `${dayLabel} ${timeText}` : dayLabel;
    } else {
      prefix = timeText ? `周期 ${timeText}` : "周期调度";
    }
    if (rec.paused) return `${prefix} · 已暂停`;
    return task.triggerAssistant ? `${prefix} · 自动执行` : `${prefix} · 例行`;
  }

  if (isPresetTask(task)) {
    const prefix = timeText ? `每天 ${timeText}` : "每日例行";
    return task.triggerAssistant !== false ? `${prefix} · 自动执行` : prefix;
  }

  return null;
}

/**
 * Formats `sourceRef` into human-readable copy for cards and headers.
 * Never leaks internal `preset:*` or raw channel prefixes.
 */
export function formatTaskSourceBadge(
  task: Pick<TaskCard, "sourceRef" | "recurrence" | "scheduledTime" | "triggerAssistant">,
  fallbackLabel: string,
): string {
  const ref = task.sourceRef?.trim() ?? "";
  if (!ref) return fallbackLabel;
  if (ref.startsWith(PRESET_REF_PREFIX)) {
    return "助理例行";
  }
  if (ref === "从助理") {
    return "群聊提炼";
  }
  const colonIdx = ref.indexOf(":");
  if (colonIdx > 0) {
    const rawPrefix = ref.slice(0, colonIdx).toLowerCase();
    const mapped = CHANNEL_PREFIX_LABELS[rawPrefix];
    if (mapped) {
      const rest = ref.slice(colonIdx + 1).trim();
      return rest ? `${mapped} · ${rest}` : mapped;
    }
  }
  return ref;
}

/**
 * Formats the secondary source descriptor shown beside the source badge in `TaskDetailDrawer`.
 * Returns `null` when redundant with `sourceLabel`, and never exposes raw `preset:*`.
 */
export function formatTaskDetailSourceRef(
  task: Pick<TaskCard, "sourceRef" | "recurrence" | "scheduledTime" | "triggerAssistant">,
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
  const haystack = [
    task.title,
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

export interface PartitionedDayTasks {
  /** Core actionable tasks prioritized into primary month-cell slots and top of side panel. */
  primary: TaskCard[];
  /** Recurring automatic assistant routines separated into a compact badge/group so they never crowd user todos. */
  routines: TaskCard[];
}

/**
 * Splits a single day's tasks into primary actionable items vs daily assistant routines.
 * When the user explicitly selects the `"routine"` category filter, routines promote directly
 * into `primary` so they are front-and-center.
 */
export function partitionDayTasksForLayering(
  dayTasks: readonly TaskCard[],
  category: TaskCalendarCategory,
): PartitionedDayTasks {
  if (category === "routine") {
    return { primary: sortTasksForDay(dayTasks), routines: [] };
  }
  const primary: TaskCard[] = [];
  const routines: TaskCard[] = [];
  for (const task of dayTasks) {
    if (isRoutineTask(task)) routines.push(task);
    else primary.push(task);
  }
  return {
    primary: sortTasksForDay(primary),
    routines: sortTasksForDay(routines),
  };
}
