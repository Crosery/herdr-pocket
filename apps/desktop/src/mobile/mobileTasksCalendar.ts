/**
 * Pure local-clock calendar & day-heading helpers for MobileTasksPane.
 *
 * Strictly free of React/DOM imports so midnight/year-rollover invariants
 * are directly unit-testable in Node. Uses local calendar date arithmetic
 * exclusively (never UTC `toISOString()`).
 */
import { addDaysToDateKey, formatDateKey, formatDayColumnLabel } from "../lib/taskBoardStore";

export interface MobileTasksCalendarState {
  todayKey: string;
  dayKey: string;
  followToday: boolean;
}

/** Formats a compact Chinese mobile heading for a day key (`今天 · 12/30`, `昨天`, `明天`, etc.). */
export function formatMobileTaskDayHeading(dayKey: string, todayKey: string = formatDateKey()): string {
  if (dayKey === "backlog") return "待排期";
  const parts = dayKey.split("-").map(Number);
  const month = parts[1] || 1;
  const day = parts[2] || 1;
  const md = `${month}/${day}`;
  if (dayKey === todayKey) return `今天 · ${md}`;
  if (dayKey === addDaysToDateKey(todayKey, -1)) return `昨天 · ${md}`;
  if (dayKey === addDaysToDateKey(todayKey, 1)) return `明天 · ${md}`;
  const label = formatDayColumnLabel(dayKey, todayKey);
  return `${label.primary} · ${md}`;
}

/** Local wall-clock ms until just past the next local midnight (never uses UTC toISOString). */
export function computeMsUntilNextLocalMidnight(now: Date = new Date()): number {
  const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 50);
  return Math.max(50, nextMidnight.getTime() - now.getTime());
}

/**
 * Reconciles calendar day across local midnight / year rollover or sleep-wake:
 * - Following today advances both `todayKey` and `dayKey` to the new local date.
 * - Manually browsing another date keeps `dayKey` untouched while updating `todayKey`.
 */
export function reconcileMobileTasksCalendarDay(
  prev: MobileTasksCalendarState,
  freshTodayKey: string,
): MobileTasksCalendarState {
  if (prev.todayKey === freshTodayKey) return prev;
  return {
    todayKey: freshTodayKey,
    dayKey: prev.followToday ? freshTodayKey : prev.dayKey,
    followToday: prev.followToday || prev.dayKey === freshTodayKey,
  };
}
