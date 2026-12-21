/**
 * Single-source-of-truth recurring calendar projection & schedule clarity helpers
 * shared across Protocol, Relay, Desktop (macOS/Windows/Linux/HarmonyOS), and Mobile (iOS/Android).
 *
 * Pure, deterministic, zero ambient clock, zero magic time windows.
 */
import {
  isValidCalendarDateKey,
  parseLegacySideScheduleMarker,
  resolveTaskExecutor,
  type WorkspaceTask,
  type WorkspaceTaskRecurrence,
} from "./assistantWorkspace.ts";

const MS_PER_SECOND = 1_000;
const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;
const DAYS_PER_WEEK = 7;
const MS_PER_MINUTE = SECONDS_PER_MINUTE * MS_PER_SECOND;
const MS_PER_DAY = HOURS_PER_DAY * MINUTES_PER_HOUR * MS_PER_MINUTE;

const CRON_FIELD_COUNT = 5;
const MAX_CRON_EXPR_CHARS = 512;
const MIN_CRON_MINUTE = 0;
const MAX_CRON_MINUTE = MINUTES_PER_HOUR - 1;
const MIN_CRON_HOUR = 0;
const MAX_CRON_HOUR = HOURS_PER_DAY - 1;
const MIN_CRON_DOM = 1;
const MAX_CRON_DOM = 31;
const MIN_CRON_MONTH = 1;
const MAX_CRON_MONTH = 12;
const MIN_CRON_DOW = 0;
const MAX_CRON_DOW = DAYS_PER_WEEK;
const MIN_INTERVAL_DAYS = 1;
const MAX_INTERVAL_DAYS = 366;
const SUNDAY_DOW = 0;
const SATURDAY_DOW = 6;
const DEFAULT_WEEKLY_DAYS: readonly number[] = [1];

/** Fixed solar statutory public holidays (`MM-DD`) skipped when `skipPublicHolidays: true`. */
const FIXED_PUBLIC_HOLIDAY_MMDD = new Set<string>([
  "01-01",
  "05-01",
  "10-01",
  "10-02",
  "10-03",
]);

const HHMM_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;

export type TaskRecurrenceProjectionKind = "scheduled" | "projected";

export type TaskRecurrenceOccurrenceState =
  | "scheduled"
  | "completed_today"
  | "projected_future";

export type ProjectedCalendarTask<T extends WorkspaceTask = WorkspaceTask> = T & {
  /** `"scheduled"` when `task.dateKey === targetDateKey`; `"projected"` for a recurring projection. */
  recurrenceProjection: TaskRecurrenceProjectionKind;
  /** Semantic occurrence state on `targetDateKey`. */
  occurrenceState: TaskRecurrenceOccurrenceState;
  /** Calendar date key (`YYYY-MM-DD` or `"backlog"`) on which this row is rendered. */
  projectedDateKey: string;
  /** True when the underlying task has an active (non-paused) recurring schedule. */
  isRecurringActive: boolean;
};

export type OccurrenceBadgeState =
  | "completed_today"
  | "pending_today"
  | "projected_future"
  | "one_off"
  | "paused"
  | "past";

export interface ProjectedTaskOccurrenceBadge {
  state: OccurrenceBadgeState;
  label: string;
}

export interface AssistantScheduleMixSummary {
  total: number;
  recurringCount: number;
  dailyCount: number;
  otherRecurringCount: number;
  oneOffCount: number;
  pausedCount: number;
  /** Concise label for side-panel / group headers, e.g. `"每天自动 5 项"` or `"每天自动 3 · 单次 1"`. */
  headerLabel: string;
  /** Ultra-compact label for narrow Week View column dividers. */
  shortLabel: string;
  /** Natural summary for Today Focus assistant lane subtitle, e.g. `"每天固定运行 5 项"`. */
  focusLead: string;
}

interface ParsedDateKey {
  year: number;
  month: number;
  day: number;
  dayOfWeek: number;
  utcMidnightMs: number;
  mmdd: string;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function parseDateKeyUtc(dateKey: string): ParsedDateKey | null {
  const clean = dateKey.trim();
  if (!isValidCalendarDateKey(clean)) return null;
  const [year, month, day] = clean.split("-").map(Number) as [number, number, number];
  const utcMidnightMs = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  const dt = new Date(utcMidnightMs);
  return {
    year,
    month,
    day,
    dayOfWeek: dt.getUTCDay(),
    utcMidnightMs,
    mmdd: `${pad2(month)}-${pad2(day)}`,
  };
}

/** Pure UTC calendar-day addition (`YYYY-MM-DD` + `deltaDays` -> `YYYY-MM-DD`). */
export function addCalendarDaysUtc(dateKey: string, deltaDays: number): string | null {
  const parsed = parseDateKeyUtc(dateKey);
  if (!parsed || !Number.isSafeInteger(deltaDays)) return null;
  const next = new Date(parsed.utcMidnightMs + deltaDays * MS_PER_DAY);
  return `${next.getUTCFullYear()}-${pad2(next.getUTCMonth() + 1)}-${pad2(next.getUTCDate())}`;
}

/** Signed exact calendar day difference (`targetDateKey - anchorDateKey`). */
export function diffCalendarDaysUtc(targetDateKey: string, anchorDateKey: string): number | null {
  const target = parseDateKeyUtc(targetDateKey);
  const anchor = parseDateKeyUtc(anchorDateKey);
  if (!target || !anchor) return null;
  return Math.round((target.utcMidnightMs - anchor.utcMidnightMs) / MS_PER_DAY);
}

function parseCronFieldValues(field: string, min: number, max: number): Set<number> | null {
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const match = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part);
    if (!match || (match[1] === "*" && match[2])) return null;
    const start = match[1] === "*" ? min : Number(match[1]);
    const end = match[2] ? Number(match[2]) : match[1] === "*" || match[3] ? max : start;
    const step = Number(match[3] ?? 1);
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      !Number.isSafeInteger(step) ||
      start < min ||
      end > max ||
      start > end ||
      step < 1
    ) {
      return null;
    }
    for (let v = start; v <= end; v += step) {
      values.add(v);
    }
  }
  return values.size > 0 ? values : null;
}

/** Matches a 5-field cron expression's day-of-month, month, and day-of-week fields against a date key. */
export function matchesCronDateKey(cronExpr: string, targetDateKey: string): boolean {
  if (typeof cronExpr !== "string" || cronExpr.length === 0 || cronExpr.length > MAX_CRON_EXPR_CHARS) {
    return false;
  }
  const parsed = parseDateKeyUtc(targetDateKey);
  if (!parsed) return false;
  const fields = cronExpr.trim().split(/\s+/);
  if (fields.length !== CRON_FIELD_COUNT) return false;

  const minutes = parseCronFieldValues(fields[0]!, MIN_CRON_MINUTE, MAX_CRON_MINUTE);
  const hours = parseCronFieldValues(fields[1]!, MIN_CRON_HOUR, MAX_CRON_HOUR);
  const doms = parseCronFieldValues(fields[2]!, MIN_CRON_DOM, MAX_CRON_DOM);
  const months = parseCronFieldValues(fields[3]!, MIN_CRON_MONTH, MAX_CRON_MONTH);
  const rawDows = parseCronFieldValues(fields[4]!, MIN_CRON_DOW, MAX_CRON_DOW);
  if (!minutes || !hours || !doms || !months || !rawDows) return false;

  const normalizedDows = new Set<number>();
  for (const d of rawDows) {
    normalizedDows.add(d % DAYS_PER_WEEK);
  }
  return doms.has(parsed.day) && months.has(parsed.month) && normalizedDows.has(parsed.dayOfWeek);
}

function resolveWeeklyDays(rec: WorkspaceTaskRecurrence): readonly number[] {
  const raw =
    Array.isArray(rec.daysOfWeek) && rec.daysOfWeek.length > 0
      ? rec.daysOfWeek
      : Array.isArray(rec.weekdays) && rec.weekdays.length > 0
        ? rec.weekdays
        : DEFAULT_WEEKLY_DAYS;
  const valid = raw.filter((d) => Number.isInteger(d) && d >= SUNDAY_DOW && d <= SATURDAY_DOW);
  return valid.length > 0 ? valid : DEFAULT_WEEKLY_DAYS;
}

function normalizeHHMM(raw: string | undefined): string {
  if (!raw) return "";
  const first = raw.split("-")[0]?.trim() ?? "";
  const m = HHMM_RE.exec(first);
  if (!m) return "";
  return `${pad2(Number(m[1]))}:${m[2]}`;
}

function resolvePrimaryTimeString(
  task: Pick<WorkspaceTask, "recurrence" | "scheduledTime" | "trace">,
): string {
  const fromRec = task.recurrence?.times?.map((t) => normalizeHHMM(t)).find((t) => t.length > 0);
  if (fromRec) return fromRec;
  const fromSched = normalizeHHMM(task.scheduledTime);
  if (fromSched) return fromSched;
  const legacy = parseLegacySideScheduleMarker(task);
  if (legacy?.cronExpr) {
    const parts = legacy.cronExpr.trim().split(/\s+/);
    if (parts.length === CRON_FIELD_COUNT && /^\d{1,2}$/.test(parts[0]!) && /^\d{1,2}$/.test(parts[1]!)) {
      const mm = Number(parts[0]);
      const hh = Number(parts[1]);
      if (hh >= MIN_CRON_HOUR && hh <= MAX_CRON_HOUR && mm >= MIN_CRON_MINUTE && mm <= MAX_CRON_MINUTE) {
        return `${pad2(hh)}:${pad2(mm)}`;
      }
    }
  }
  return "";
}

/** True when the task carries an active (non-paused) recurring schedule (structured or legacy side-schedule-v1). */
export function isActiveRecurringTask(
  task: Pick<
    WorkspaceTask,
    | "executor"
    | "title"
    | "source"
    | "sourceRef"
    | "recurrence"
    | "scheduledAction"
    | "scheduledTime"
    | "triggerAssistant"
    | "trace"
  >,
): boolean {
  if (task.recurrence) {
    return task.recurrence.paused !== true;
  }
  const legacy = parseLegacySideScheduleMarker(task);
  if (legacy?.isRecurring && resolveTaskExecutor(task) === "assistant") {
    return true;
  }
  return false;
}

/** True when the task is an active daily recurring task (`kind === "daily"` or daily legacy cron/interval). */
export function isDailyRecurringTask(
  task: Pick<
    WorkspaceTask,
    | "executor"
    | "title"
    | "source"
    | "sourceRef"
    | "recurrence"
    | "scheduledAction"
    | "scheduledTime"
    | "triggerAssistant"
    | "trace"
  >,
): boolean {
  if (task.recurrence) {
    if (task.recurrence.paused === true) return false;
    if (task.recurrence.kind === "daily") {
      return !task.recurrence.skipWeekends;
    }
    if (task.recurrence.kind === "interval") {
      return task.recurrence.intervalDays === MIN_INTERVAL_DAYS && !task.recurrence.skipWeekends;
    }
    if (task.recurrence.kind === "cron" && task.recurrence.cronExpr) {
      const parts = task.recurrence.cronExpr.trim().split(/\s+/);
      return (
        parts.length === CRON_FIELD_COUNT &&
        parts[2] === "*" &&
        parts[3] === "*" &&
        parts[4] === "*" &&
        !task.recurrence.skipWeekends
      );
    }
    return false;
  }
  const legacy = parseLegacySideScheduleMarker(task);
  if (!legacy?.isRecurring || resolveTaskExecutor(task) !== "assistant") return false;
  if (legacy.cronExpr) {
    const parts = legacy.cronExpr.trim().split(/\s+/);
    return parts.length === CRON_FIELD_COUNT && parts[2] === "*" && parts[3] === "*" && parts[4] === "*";
  }
  return legacy.intervalMs === MS_PER_DAY;
}

/**
 * Pure predicate returning true when a recurring task's active schedule matches `targetDateKey`
 * (strictly bounded to `targetDateKey >= todayKey` so past dates NEVER fabricate ghost occurrences).
 */
export function matchesRecurringTaskOnDate(
  task: Pick<
    WorkspaceTask,
    | "dateKey"
    | "executor"
    | "title"
    | "source"
    | "sourceRef"
    | "recurrence"
    | "scheduledAction"
    | "scheduledTime"
    | "triggerAssistant"
    | "trace"
  >,
  targetDateKey: string,
  todayKey: string,
): boolean {
  const cleanTarget = targetDateKey.trim();
  const cleanToday = todayKey.trim();
  const parsedTarget = parseDateKeyUtc(cleanTarget);
  if (!parsedTarget || !isValidCalendarDateKey(cleanToday)) return false;

  // Hard invariant: never project ghost occurrences onto past calendar dates.
  if (cleanTarget < cleanToday) return false;

  // Backlog/invalid anchor tasks are unscheduled and never project onto calendar dates.
  if (!isValidCalendarDateKey(task.dateKey)) return false;

  const rec = task.recurrence;
  if (rec) {
    if (rec.paused === true) return false;
    if (rec.skipNextDateKey && rec.skipNextDateKey === cleanTarget) return false;
    if (rec.excludeDates?.includes(cleanTarget)) return false;
    if (
      (rec.kind === "weekdays" || rec.skipWeekends === true) &&
      (parsedTarget.dayOfWeek === SUNDAY_DOW || parsedTarget.dayOfWeek === SATURDAY_DOW)
    ) {
      return false;
    }
    if (rec.skipPublicHolidays === true && FIXED_PUBLIC_HOLIDAY_MMDD.has(parsedTarget.mmdd)) {
      return false;
    }

    switch (rec.kind) {
      case "daily":
      case "weekdays":
        return true;
      case "weekly":
        return resolveWeeklyDays(rec).includes(parsedTarget.dayOfWeek);
      case "interval": {
        const stride = rec.intervalDays;
        if (
          typeof stride !== "number" ||
          !Number.isInteger(stride) ||
          stride < MIN_INTERVAL_DAYS ||
          stride > MAX_INTERVAL_DAYS
        ) {
          return false;
        }
        const diff = diffCalendarDaysUtc(cleanTarget, task.dateKey);
        if (diff === null) return false;
        return ((diff % stride) + stride) % stride === 0;
      }
      case "cron":
        return Boolean(rec.cronExpr && matchesCronDateKey(rec.cronExpr, cleanTarget));
      default:
        return false;
    }
  }

  // Backward compatibility for legacy `side-schedule-v1:` recurring tasks without structured `recurrence`.
  const legacy = parseLegacySideScheduleMarker(task);
  if (!legacy?.isRecurring || resolveTaskExecutor(task) !== "assistant") return false;
  if (legacy.cronExpr) {
    return matchesCronDateKey(legacy.cronExpr, cleanTarget);
  }
  if (typeof legacy.intervalMs === "number" && legacy.intervalMs > 0) {
    if (legacy.intervalMs < MS_PER_DAY) return true;
    const stride = Math.round(legacy.intervalMs / MS_PER_DAY);
    if (stride >= MIN_INTERVAL_DAYS && legacy.intervalMs % MS_PER_DAY === 0) {
      const diff = diffCalendarDaysUtc(cleanTarget, task.dateKey);
      if (diff === null) return false;
      return ((diff % stride) + stride) % stride === 0;
    }
    return true;
  }
  return false;
}

/**
 * Projects calendar tasks onto `targetDateKey` while preserving each original task's `id` and fields
 * so clicking any projected card opens the real task for editing, pausing, or deleting:
 *
 * - `task.dateKey === targetDateKey` -> included as `recurrenceProjection: "scheduled"`, `occurrenceState: "scheduled"`.
 * - `targetDateKey < todayKey` -> NEVER projects ghost occurrences; only tasks stored on `targetDateKey` appear.
 * - `targetDateKey === todayKey && task.dateKey > todayKey` and active recurrence matches today
 *   -> projected back onto today as `recurrenceProjection: "projected"`, `occurrenceState: "completed_today"`
 *      (earlier-today daily routines that already ran and rolled forward to tomorrow).
 * - `targetDateKey > task.dateKey && targetDateKey >= todayKey` and active recurrence matches `targetDateKey`
 *   -> projected onto that future date as `recurrenceProjection: "projected"`, `occurrenceState: "projected_future"`.
 */
export function projectCalendarTasksForDate<T extends WorkspaceTask>(
  tasks: readonly T[],
  targetDateKey: string,
  todayKey: string,
): ProjectedCalendarTask<T>[] {
  const cleanTarget = targetDateKey.trim();
  const cleanToday = todayKey.trim();

  if (cleanTarget === "backlog") {
    const backlogRows: ProjectedCalendarTask<T>[] = [];
    for (const task of tasks) {
      if (task.dateKey !== "backlog") continue;
      backlogRows.push({
        ...task,
        recurrenceProjection: "scheduled",
        occurrenceState: "scheduled",
        projectedDateKey: "backlog",
        isRecurringActive: isActiveRecurringTask(task),
      });
    }
    return backlogRows;
  }

  if (!isValidCalendarDateKey(cleanTarget)) return [];
  const validToday = isValidCalendarDateKey(cleanToday);
  const tomorrowKey = validToday ? addCalendarDaysUtc(cleanToday, 1) : null;
  const out: ProjectedCalendarTask<T>[] = [];

  for (const task of tasks) {
    const recurringActive = isActiveRecurringTask(task);
    if (task.dateKey === cleanTarget) {
      out.push({
        ...task,
        recurrenceProjection: "scheduled",
        occurrenceState: "scheduled",
        projectedDateKey: cleanTarget,
        isRecurringActive: recurringActive,
      });
      continue;
    }

    if (!validToday || cleanTarget < cleanToday) continue;
    if (!recurringActive) continue;
    if (!isValidCalendarDateKey(task.dateKey)) continue;

    const hasRanBefore = typeof task.lastTriggeredAt === "number" && task.lastTriggeredAt > 0;
    const isCompletedTodayCarryover =
      cleanTarget === cleanToday &&
      task.dateKey > cleanToday &&
      (hasRanBefore || task.dateKey === tomorrowKey);
    const isFutureProjection = cleanTarget > task.dateKey;
    if (!isCompletedTodayCarryover && !isFutureProjection) continue;

    if (!matchesRecurringTaskOnDate(task, cleanTarget, cleanToday)) continue;

    out.push({
      ...task,
      recurrenceProjection: "projected",
      occurrenceState: isCompletedTodayCarryover ? "completed_today" : "projected_future",
      projectedDateKey: cleanTarget,
      isRecurringActive: true,
    });
  }

  return out;
}

function resolveFixedPeriodWord(task: Pick<WorkspaceTask, "recurrence" | "trace" | "executor" | "title" | "source" | "sourceRef" | "scheduledAction" | "scheduledTime" | "triggerAssistant">): string {
  if (isDailyRecurringTask(task)) return "每日";
  const rec = task.recurrence;
  if (!rec) return "周期";
  if (rec.kind === "weekdays" || rec.skipWeekends) return "工作日";
  if (rec.kind === "weekly") return "每周";
  if (rec.kind === "interval" && typeof rec.intervalDays === "number" && rec.intervalDays > MIN_INTERVAL_DAYS) {
    return `每${rec.intervalDays}天`;
  }
  return "周期";
}

/**
 * Formats a concise occurrence status badge for an assistant task card on `targetDateKey`:
 * - `completed_today`: `"今日已执行（下次 明天 09:30）"` (or `"今日已执行（下次 MM/DD 09:30）"`)
 * - `pending_today`: `"今日待执行"`
 * - `projected_future` (or future scheduled recurring): `"每日固定执行"` / `"工作日固定执行"` / `"每周固定执行"`
 * - `one_off`: `"仅此一次 · 14:00 自动执行"`
 * - `paused`: `"已暂停自动执行"`
 */
export function formatProjectedTaskOccurrenceBadge(
  task: Pick<
    WorkspaceTask,
    | "dateKey"
    | "status"
    | "lastTriggeredAt"
    | "executor"
    | "title"
    | "source"
    | "sourceRef"
    | "recurrence"
    | "scheduledAction"
    | "scheduledTime"
    | "triggerAssistant"
    | "trace"
  >,
  targetDateKey: string,
  todayKey: string,
  occurrenceState?: TaskRecurrenceOccurrenceState,
): ProjectedTaskOccurrenceBadge | null {
  if (resolveTaskExecutor(task) !== "assistant") return null;

  const cleanTarget = targetDateKey.trim();
  const cleanToday = todayKey.trim();
  const timeStr = resolvePrimaryTimeString(task);

  if (task.recurrence?.paused === true) {
    return { state: "paused", label: "已暂停自动执行" };
  }

  if (isActiveRecurringTask(task)) {
    const tomorrowKey = isValidCalendarDateKey(cleanToday) ? addCalendarDaysUtc(cleanToday, 1) : null;
    const hasRanBefore = typeof task.lastTriggeredAt === "number" && task.lastTriggeredAt > 0;
    const effectiveState: TaskRecurrenceOccurrenceState =
      occurrenceState ??
      (cleanTarget === cleanToday &&
      isValidCalendarDateKey(task.dateKey) &&
      task.dateKey > cleanToday &&
      (hasRanBefore || task.dateKey === tomorrowKey)
        ? "completed_today"
        : cleanTarget > cleanToday
          ? "projected_future"
          : "scheduled");

    if (effectiveState === "completed_today") {
      const nextDayText =
        task.dateKey === tomorrowKey
          ? "明天"
          : isValidCalendarDateKey(task.dateKey)
            ? task.dateKey.slice(5).replace("-", "/")
            : "下周期";
      const nextSlot = timeStr ? `${nextDayText} ${timeStr}` : nextDayText;
      return { state: "completed_today", label: `今日已执行（下次 ${nextSlot}）` };
    }

    if (cleanTarget === cleanToday) {
      return {
        state: task.status === "done" ? "completed_today" : "pending_today",
        label: task.status === "done" ? "今日已执行" : "今日待执行",
      };
    }

    if (isValidCalendarDateKey(cleanTarget) && isValidCalendarDateKey(cleanToday) && cleanTarget > cleanToday) {
      return {
        state: "projected_future",
        label: `${resolveFixedPeriodWord(task)}固定执行`,
      };
    }

    return {
      state: "past",
      label: task.status === "done" ? "已执行" : "历史排期",
    };
  }

  return {
    state: "one_off",
    label: timeStr ? `仅此一次 · ${timeStr} 自动执行` : "仅此一次 · 自动执行",
  };
}

/**
 * Summarizes the recurring vs one-off composition of assistant scheduled tasks on a given day
 * so Desktop & Mobile headers unambiguously distinguish `"每天自动 N 项"`, `"每天自动 N · 单次 M"`,
 * and `"仅此一次 M 项"`.
 */
export function summarizeAssistantScheduleMix(
  tasks: readonly Pick<
    WorkspaceTask,
    | "executor"
    | "title"
    | "source"
    | "sourceRef"
    | "recurrence"
    | "scheduledAction"
    | "scheduledTime"
    | "triggerAssistant"
    | "trace"
  >[],
): AssistantScheduleMixSummary {
  let dailyCount = 0;
  let otherRecurringCount = 0;
  let oneOffCount = 0;
  let pausedCount = 0;

  for (const task of tasks) {
    if (task.recurrence?.paused === true) {
      pausedCount += 1;
    } else if (isDailyRecurringTask(task)) {
      dailyCount += 1;
    } else if (isActiveRecurringTask(task)) {
      otherRecurringCount += 1;
    } else {
      oneOffCount += 1;
    }
  }

  const total = tasks.length;
  const recurringCount = dailyCount + otherRecurringCount;

  let headerLabel: string;
  let shortLabel: string;
  let focusLead: string;

  if (total === 0) {
    headerLabel = "自动执行";
    shortLabel = "0";
    focusLead = "到点自动执行，不打扰你的主清单";
  } else if (dailyCount === total) {
    headerLabel = `每天自动 ${dailyCount} 项`;
    shortLabel = `每天自动 ${dailyCount}`;
    focusLead = `每天固定运行 ${dailyCount} 项`;
  } else if (recurringCount > 0 && oneOffCount > 0) {
    if (otherRecurringCount === 0) {
      headerLabel = `每天自动 ${dailyCount} · 单次 ${oneOffCount}`;
      shortLabel = `每天 ${dailyCount} · 单次 ${oneOffCount}`;
      focusLead = `每天固定运行 ${dailyCount} 项 · 单次 ${oneOffCount} 项`;
    } else if (dailyCount > 0) {
      headerLabel = `每天自动 ${dailyCount} · 周期 ${otherRecurringCount} · 单次 ${oneOffCount}`;
      shortLabel = `循环 ${recurringCount} · 单次 ${oneOffCount}`;
      focusLead = `每天固定运行 ${dailyCount} 项 · 周期 ${otherRecurringCount} 项 · 单次 ${oneOffCount} 项`;
    } else {
      headerLabel = `周期自动 ${otherRecurringCount} · 单次 ${oneOffCount}`;
      shortLabel = `周期 ${otherRecurringCount} · 单次 ${oneOffCount}`;
      focusLead = `周期固定运行 ${otherRecurringCount} 项 · 单次 ${oneOffCount} 项`;
    }
  } else if (recurringCount > 0) {
    if (dailyCount > 0 && otherRecurringCount > 0) {
      headerLabel = `每天自动 ${dailyCount} · 周期 ${otherRecurringCount}`;
      shortLabel = `循环 ${recurringCount}`;
      focusLead = `每天固定运行 ${dailyCount} 项 · 周期 ${otherRecurringCount} 项`;
    } else {
      headerLabel = `周期自动 ${recurringCount} 项`;
      shortLabel = `周期自动 ${recurringCount}`;
      focusLead = `周期固定运行 ${recurringCount} 项`;
    }
  } else if (oneOffCount > 0) {
    headerLabel = `仅此一次 ${oneOffCount} 项`;
    shortLabel = `单次 ${oneOffCount}`;
    focusLead = `今日单次自动执行 ${oneOffCount} 项`;
  } else {
    headerLabel = `已暂停 ${pausedCount} 项`;
    shortLabel = `已暂停 ${pausedCount}`;
    focusLead = `已暂停 ${pausedCount} 项定时任务`;
  }

  return {
    total,
    recurringCount,
    dailyCount,
    otherRecurringCount,
    oneOffCount,
    pausedCount,
    headerLabel,
    shortLabel,
    focusLead,
  };
}
