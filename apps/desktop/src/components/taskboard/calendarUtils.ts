import {
  addDaysToDateKey,
  formatDayColumnLabel,
  type TaskCard,
  type TaskPriority,
  type TaskSource,
  type TaskStatus,
} from "../../lib/taskBoardStore";
import { parseTaskTimeRange, toMinutes } from "../../lib/taskTimeRange";

export type TasksViewMode = "focus" | "month" | "week" | "agenda";
export type TaskFilterMode = "all" | "scheduled" | "pending" | "done";

export const WEEKDAY_HEADERS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"] as const;
const WEEKDAY_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

export const MAX_MONTH_CELL_PILLS = 3;
export const DEFAULT_VISIBLE_TRACE_MESSAGES = 6;
export const DAYS_PER_WEEK = 7;

export const STATUS_ORDER: readonly TaskStatus[] = ["todo", "doing", "review", "done"] as const;

export const STATUS_LABEL: Readonly<Record<TaskStatus, string>> = {
  todo: "待办",
  doing: "进行中",
  review: "待验收",
  done: "已完成",
};

export const CYCLE_NEXT_STATUS: Readonly<Record<TaskStatus, TaskStatus>> = {
  todo: "doing",
  doing: "review",
  review: "done",
  done: "todo",
};

export const TOGGLE_DONE_STATUS: Readonly<Record<TaskStatus, TaskStatus>> = {
  todo: "done",
  doing: "done",
  review: "done",
  done: "todo",
};

export const PRIORITY_ORDER: Readonly<Record<TaskPriority, number>> = {
  p0: 0,
  p1: 1,
  p2: 2,
};

export const PRIORITY_META: Readonly<Record<TaskPriority, { code: string; label: string; short: string }>> = {
  p0: { code: "P0", label: "P0 紧急", short: "紧急" },
  p1: { code: "P1", label: "P1 常规", short: "常规" },
  p2: { code: "P2", label: "P2 低优", short: "低优" },
};

export const SOURCE_META: Readonly<Record<TaskSource, { label: string }>> = {
  assistant: { label: "助理创建" },
  manual: { label: "手动创建" },
  hrp: { label: "Atma 派发" },
  upstream: { label: "上游订阅" },
};

export const FILTER_OPTIONS: ReadonlyArray<{ value: TaskFilterMode; label: string }> = [
  { value: "all", label: "全部" },
  { value: "scheduled", label: "已排期" },
  { value: "pending", label: "未完成" },
  { value: "done", label: "已完成" },
];

export interface QuickRescheduleTarget {
  id: "today" | "tomorrow" | "next-monday" | "next-week" | "backlog";
  label: string;
  shortLabel: string;
  dateKey: string;
}

/**
 * Computes next Monday strictly after `todayKey` (`YYYY-MM-DD`).
 * Always advances between 1 and 7 calendar days cleanly across month/year/leap boundaries.
 */
export function computeNextMondayKey(todayKey: string): string {
  const [y, m, d] = todayKey.split("-").map(Number);
  const dt = new Date(y || 2026, (m || 1) - 1, d || 1);
  // JS getDay(): 0 = Sun, 1 = Mon .. 6 = Sat
  const dow = dt.getDay();
  const daysUntilNextMonday = dow === 0 ? 1 : 8 - dow;
  return addDaysToDateKey(todayKey, daysUntilNextMonday);
}

export function computeQuickRescheduleTargets(todayKey: string): QuickRescheduleTarget[] {
  const tomorrow = addDaysToDateKey(todayKey, 1);
  const nextMonday = computeNextMondayKey(todayKey);
  const nextWeek = addDaysToDateKey(todayKey, DAYS_PER_WEEK);
  return [
    { id: "today", label: "今天", shortLabel: "今天", dateKey: todayKey },
    { id: "tomorrow", label: "明天", shortLabel: "明天", dateKey: tomorrow },
    { id: "next-monday", label: "下周一", shortLabel: "下周一", dateKey: nextMonday },
    { id: "next-week", label: "7 天后", shortLabel: "下周", dateKey: nextWeek },
    { id: "backlog", label: "待排期", shortLabel: "待排期", dateKey: "backlog" },
  ];
}

export function filterTasks(
  tasks: readonly TaskCard[],
  filter: TaskFilterMode,
  query = "",
): TaskCard[] {
  const normalizedQuery = query.trim().toLowerCase();
  return tasks.filter((t) => {
    if (filter === "scheduled" && t.dateKey === "backlog") return false;
    if (filter === "pending" && t.status === "done") return false;
    if (filter === "done" && t.status !== "done") return false;
    if (!normalizedQuery) return true;
    const haystack = [
      t.title,
      t.goal ?? "",
      t.notes ?? "",
      t.assigneeLabel ?? "",
      t.sourceRef ?? "",
      t.scheduledTime ?? "",
    ]
      .join("\n")
      .toLowerCase();
    return haystack.includes(normalizedQuery);
  });
}

export function countByFilter(tasks: readonly TaskCard[]): Record<TaskFilterMode, number> {
  let scheduled = 0;
  let pending = 0;
  let done = 0;
  for (const t of tasks) {
    if (t.dateKey !== "backlog") scheduled += 1;
    if (t.status === "done") done += 1;
    else pending += 1;
  }
  return {
    all: tasks.length,
    scheduled,
    pending,
    done,
  };
}

function startMinutesOf(task: TaskCard): number {
  if (!task.scheduledTime) return Number.POSITIVE_INFINITY;
  const parsed = parseTaskTimeRange(task.scheduledTime);
  const mins = parsed.start ? toMinutes(parsed.start) : null;
  return mins === null ? Number.POSITIVE_INFINITY : mins;
}

/**
 * Deterministic intra-day ordering:
 * 1. Incomplete tasks before completed tasks
 * 2. Timed tasks in chronological order before untimed tasks
 * 3. Higher priority first (P0 -> P1 -> P2)
 * 4. Newer creation timestamp first, then id tie-breaker
 */
export function sortTasksForDay<T extends TaskCard>(tasks: readonly T[]): T[] {
  return [...tasks].sort((a, b) => {
    const doneDiff = (a.status === "done" ? 1 : 0) - (b.status === "done" ? 1 : 0);
    if (doneDiff !== 0) return doneDiff;
    const timeDiff = startMinutesOf(a) - startMinutesOf(b);
    if (timeDiff !== 0) return timeDiff;
    const priDiff = PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority];
    if (priDiff !== 0) return priDiff;
    return b.createdAt - a.createdAt || a.id.localeCompare(b.id);
  });
}

export interface DayDensitySummary {
  total: number;
  done: number;
  pending: number;
  p0Pending: number;
  timedCount: number;
  autoWakeCount: number;
}

export function summarizeDayDensity(tasks: readonly TaskCard[]): DayDensitySummary {
  let done = 0;
  let pending = 0;
  let p0Pending = 0;
  let timedCount = 0;
  let autoWakeCount = 0;
  for (const t of tasks) {
    if (t.status === "done") {
      done += 1;
    } else {
      pending += 1;
      if (t.priority === "p0") p0Pending += 1;
    }
    if (t.scheduledTime) timedCount += 1;
    if (t.triggerAssistant) autoWakeCount += 1;
  }
  return {
    total: tasks.length,
    done,
    pending,
    p0Pending,
    timedCount,
    autoWakeCount,
  };
}

export interface AgendaDateGroup {
  key: string;
  dateKey: string;
  kind: "overdue" | "today" | "upcoming" | "past" | "backlog";
  heading: string;
  subHeading: string;
  tasks: TaskCard[];
}

export function buildAgendaGroups(tasks: readonly TaskCard[], todayKey: string): AgendaDateGroup[] {
  const overdue: TaskCard[] = [];
  const byDate = new Map<string, TaskCard[]>();
  const backlog: TaskCard[] = [];

  for (const t of tasks) {
    if (t.dateKey === "backlog") {
      backlog.push(t);
    } else if (t.dateKey < todayKey && t.status !== "done") {
      overdue.push(t);
    } else {
      const bucket = byDate.get(t.dateKey) ?? [];
      bucket.push(t);
      byDate.set(t.dateKey, bucket);
    }
  }

  const groups: AgendaDateGroup[] = [];
  if (overdue.length > 0) {
    groups.push({
      key: "overdue",
      dateKey: todayKey,
      kind: "overdue",
      heading: "已逾期",
      subHeading: `${overdue.length} 项待处理`,
      tasks: [...overdue].sort((a, b) => a.dateKey.localeCompare(b.dateKey) || PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority]),
    });
  }

  const sortedDates = [...byDate.keys()].sort((a, b) => a.localeCompare(b));
  // Show today + upcoming first, then older completed dates below so the horizon stays top-of-mind
  const upcomingDates = sortedDates.filter((d) => d >= todayKey);
  const pastDoneDates = sortedDates.filter((d) => d < todayKey).reverse();

  for (const dateKey of upcomingDates) {
    const col = formatDayColumnLabel(dateKey, todayKey);
    const [y, m, d] = dateKey.split("-").map(Number);
    const dt = new Date(y || 2026, (m || 1) - 1, d || 1);
    const wd = WEEKDAY_ZH[dt.getDay()] ?? "";
    const heading = col.isToday
      ? "今天"
      : col.primary === "明天"
        ? "明天"
        : `${m}月${d}日`;
    const subHeading = col.isToday || col.primary === "明天"
      ? `${m}月${d}日 · ${wd}`
      : `${y} · ${wd}`;
    groups.push({
      key: `date:${dateKey}`,
      dateKey,
      kind: col.isToday ? "today" : "upcoming",
      heading,
      subHeading,
      tasks: sortTasksForDay(byDate.get(dateKey) ?? []),
    });
  }

  if (backlog.length > 0) {
    groups.push({
      key: "backlog",
      dateKey: "backlog",
      kind: "backlog",
      heading: "待排期",
      subHeading: "尚未安排具体日期",
      tasks: sortTasksForDay(backlog),
    });
  }

  for (const dateKey of pastDoneDates) {
    const [y, m, d] = dateKey.split("-").map(Number);
    const dt = new Date(y || 2026, (m || 1) - 1, d || 1);
    const wd = WEEKDAY_ZH[dt.getDay()] ?? "";
    groups.push({
      key: `past:${dateKey}`,
      dateKey,
      kind: "past",
      heading: `${m}月${d}日`,
      subHeading: `${y} · ${wd} · 往期记录`,
      tasks: sortTasksForDay(byDate.get(dateKey) ?? []),
    });
  }

  return groups;
}

export function formatDateFriendly(dateKey: string, todayKey: string): string {
  if (dateKey === "backlog") return "待排期";
  const [y, m, d] = dateKey.split("-").map(Number);
  if (!y || !m || !d) return dateKey;
  const dt = new Date(y, m - 1, d);
  const wd = WEEKDAY_ZH[dt.getDay()] ?? "";
  const col = formatDayColumnLabel(dateKey, todayKey);
  if (col.isToday) return `${dateKey} · 今天 ${wd}`;
  if (col.primary === "明天") return `${dateKey} · 明天 ${wd}`;
  return `${dateKey} · ${wd}`;
}

export function formatShortDateChip(dateKey: string, todayKey: string): string {
  if (dateKey === "backlog") return "待排期";
  if (dateKey === todayKey) return "今天";
  if (dateKey === addDaysToDateKey(todayKey, 1)) return "明天";
  const parts = dateKey.split("-");
  if (parts.length !== 3) return dateKey;
  return `${Number(parts[1])}/${Number(parts[2])}`;
}

export function formatTimestampShort(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function formatTimestampFull(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export type TimelineEntryKind = "trigger" | "dispatch" | "hrp" | "assistant" | "result" | "user" | "system";

export interface TaskTimelineEntry {
  id: string;
  kind: TimelineEntryKind;
  roleLabel: string;
  text: string;
  ts: number;
}

const TRACE_ROLE_LABEL: Readonly<Record<string, string>> = {
  hrp: "Atma 派发",
  assistant: "小羊助理",
  result: "AI 产出",
  user: "用户补充",
  system: "系统记录",
};

/**
 * Combines structured trace events (scheduled wake trigger, HRP dispatch, and trace messages)
 * into a clean chronological timeline for the Task Detail Drawer.
 */
export function buildTaskTimelineEntries(task: TaskCard): TaskTimelineEntry[] {
  const entries: TaskTimelineEntry[] = [];
  const rawMessages = task.trace?.messages ?? [];

  if (typeof task.lastTriggeredAt === "number" && Number.isFinite(task.lastTriggeredAt)) {
    entries.push({
      id: `sys-triggered-${task.lastTriggeredAt}`,
      kind: "trigger",
      roleLabel: "定时唤醒",
      text: task.scheduledTime
        ? `已按排期时段 ${task.scheduledTime} 自动触发唤醒小羊助理`
        : "已按排期时间自动触发唤醒小羊助理",
      ts: task.lastTriggeredAt,
    });
  }

  const hasHrpMessage = rawMessages.some((m) => m.role === "hrp");
  if (typeof task.dispatchedAt === "number" && Number.isFinite(task.dispatchedAt) && !hasHrpMessage) {
    entries.push({
      id: `sys-dispatched-${task.dispatchedAt}`,
      kind: "dispatch",
      roleLabel: "Atma 派发",
      text: task.assigneeLabel ? `已通过 Atma 派发给 ${task.assigneeLabel}` : "已通过 Atma 派发给在线 Agent",
      ts: task.dispatchedAt,
    });
  }

  for (const msg of rawMessages) {
    entries.push({
      id: msg.id,
      kind: msg.role,
      roleLabel: TRACE_ROLE_LABEL[msg.role] ?? msg.role,
      text: msg.text,
      ts: msg.ts,
    });
  }

  entries.sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
  return entries;
}
