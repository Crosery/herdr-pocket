/**
 * Single source of truth for live local calendar date tracking & midnight/year rollover.
 *
 * Designed for shared reuse across desktop (`TaskBoardView`) and mobile (`MobileTasksPane`):
 * - Formats and parses strictly in the user's local timezone (never UTC `toISOString().slice(0, 10)`).
 * - Calibrates via a single next-local-midnight timeout (zero high-frequency polling) plus
 *   `visibilitychange`, `focus`, `pageshow`, explicit 「今天」 jumps, and pre-submit checks.
 * - Cleanly separates implicit "follow today" mode from deliberate past/future date selection
 *   so rollover updates today cleanly without hijacking intentional date navigation or clearing drafts.
 */
import { useCallback, useEffect, useRef, useState } from "react";

/** Safety cushion past local 00:00:00.000 so timer jitter never wakes before the new calendar day. */
export const MIDNIGHT_ROLLOVER_CUSHION_MS = 250;
/** Lower clamp preventing tight timer loops if a host clock is frozen or stepped backward. */
const MIN_MIDNIGHT_TIMER_MS = 250;
/** Upper clamp (~25h) covering 25-hour fall-back DST days safely within 32-bit setTimeout bounds. */
const MAX_MIDNIGHT_TIMER_MS = 25 * 60 * 60 * 1_000 + MIDNIGHT_ROLLOVER_CUSHION_MS;

const LOCAL_DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Formats a local Date or epoch ms into local `YYYY-MM-DD` (never UTC). */
export function formatLocalDateKey(now: Date | number = new Date()): string {
  const d = typeof now === "number" ? new Date(now) : now;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Parses `YYYY-MM-DD` into `{ year, month0, day }` in local calendar coordinates. */
export function parseLocalDateParts(dateKey: string): { year: number; month0: number; day: number } | null {
  const m = LOCAL_DATE_KEY_RE.exec(dateKey.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (!Number.isInteger(year) || month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { year, month0: month - 1, day };
}

/** Parses `YYYY-MM-DD` into a local-midnight `Date` (never UTC `new Date("YYYY-MM-DD")`). */
export function parseLocalDateKey(dateKey: string, fallback: Date = new Date()): Date {
  const parts = parseLocalDateParts(dateKey);
  if (!parts) return new Date(fallback.getFullYear(), fallback.getMonth(), fallback.getDate());
  return new Date(parts.year, parts.month0, parts.day);
}

/** Computes milliseconds from `now` until the next local midnight plus rollover safety cushion. */
export function msUntilNextLocalMidnight(now: Date | number = new Date()): number {
  const d = typeof now === "number" ? new Date(now) : now;
  const nextMidnight = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0).getTime();
  const raw = nextMidnight - d.getTime() + MIDNIGHT_ROLLOVER_CUSHION_MS;
  if (!Number.isFinite(raw)) return MAX_MIDNIGHT_TIMER_MS;
  return Math.max(MIN_MIDNIGHT_TIMER_MS, Math.min(MAX_MIDNIGHT_TIMER_MS, raw));
}

export interface CalendarDayFocusState {
  todayKey: string;
  selectedDateKey: string;
  cursorYear: number;
  cursorMonth0: number;
  /** True while implicitly following today (initial load or clicked 「今天」); false when user picked another date. */
  followToday: boolean;
}

export function createInitialCalendarDayFocusState(now: Date | number = new Date()): CalendarDayFocusState {
  const d = typeof now === "number" ? new Date(now) : now;
  const todayKey = formatLocalDateKey(d);
  return {
    todayKey,
    selectedDateKey: todayKey,
    cursorYear: d.getFullYear(),
    cursorMonth0: d.getMonth(),
    followToday: true,
  };
}

/**
 * Pure rollover transition when the local calendar date changes (including month & New Year boundaries):
 * - Always updates `todayKey` so today highlight, overdue checks, and focus-today writes stay accurate.
 * - When `followToday` is true: advances `selectedDateKey` to `nextTodayKey`, and advances
 *   `(cursorYear, cursorMonth0)` to the new today's month/year if the calendar was viewing the previous today's month.
 * - When `followToday` is false: preserves the user's deliberately selected date and browsed month.
 */
export function reconcileCalendarDayRollover(
  state: CalendarDayFocusState,
  nextTodayKey: string,
): CalendarDayFocusState {
  if (!nextTodayKey || state.todayKey === nextTodayKey) return state;
  if (!state.followToday) {
    return { ...state, todayKey: nextTodayKey };
  }
  const prevParts = parseLocalDateParts(state.todayKey);
  const nextParts = parseLocalDateParts(nextTodayKey);
  const viewingPrevTodayMonth =
    Boolean(prevParts) &&
    state.cursorYear === prevParts!.year &&
    state.cursorMonth0 === prevParts!.month0;
  return {
    todayKey: nextTodayKey,
    selectedDateKey: nextTodayKey,
    cursorYear: viewingPrevTodayMonth && nextParts ? nextParts.year : state.cursorYear,
    cursorMonth0: viewingPrevTodayMonth && nextParts ? nextParts.month0 : state.cursorMonth0,
    followToday: true,
  };
}

/** Pure transition when the user explicitly selects a calendar day cell. */
export function selectCalendarDay(
  state: CalendarDayFocusState,
  targetDateKey: string,
  opts?: { syncCursorToTarget?: boolean; now?: Date | number },
): CalendarDayFocusState {
  const calibrated =
    opts?.now !== undefined ? reconcileCalendarDayRollover(state, formatLocalDateKey(opts.now)) : state;
  const targetParts = opts?.syncCursorToTarget ? parseLocalDateParts(targetDateKey) : null;
  return {
    ...calibrated,
    selectedDateKey: targetDateKey,
    cursorYear: targetParts ? targetParts.year : calibrated.cursorYear,
    cursorMonth0: targetParts ? targetParts.month0 : calibrated.cursorMonth0,
    followToday: targetDateKey === calibrated.todayKey,
  };
}

/** Pure transition when stepping the visible calendar month backward or forward without hijacking selection. */
export function stepCalendarCursorMonth(state: CalendarDayFocusState, delta: -1 | 1): CalendarDayFocusState {
  const dt = new Date(state.cursorYear, state.cursorMonth0 + delta, 1);
  return {
    ...state,
    cursorYear: dt.getFullYear(),
    cursorMonth0: dt.getMonth(),
  };
}

/** Pure transition when the user explicitly clicks 「今天」: calibrates live local date first, then jumps & follows today. */
export function jumpCalendarFocusToToday(
  _state: CalendarDayFocusState,
  now: Date | number = new Date(),
): CalendarDayFocusState {
  const d = typeof now === "number" ? new Date(now) : now;
  const freshTodayKey = formatLocalDateKey(d);
  return {
    todayKey: freshTodayKey,
    selectedDateKey: freshTodayKey,
    cursorYear: d.getFullYear(),
    cursorMonth0: d.getMonth(),
    followToday: true,
  };
}

/** Pre-submit calibration for the month sidebar quick-add box (follows today unless user selected another date or backlog). */
export function resolveQuickAddTargetDateKey(input: {
  sideTab: "day" | "backlog";
  state: CalendarDayFocusState;
  now?: Date | number;
}): { dateKey: string; nextState: CalendarDayFocusState } {
  const freshTodayKey = formatLocalDateKey(input.now ?? new Date());
  const nextState = reconcileCalendarDayRollover(input.state, freshTodayKey);
  if (input.sideTab === "backlog") {
    return { dateKey: "backlog", nextState };
  }
  return { dateKey: nextState.selectedDateKey, nextState };
}

/** Pre-submit calibration for 「今日聚焦」 quick-add: ALWAYS writes to the live local today. */
export function resolveFocusTodayTargetDateKey(
  state: CalendarDayFocusState,
  now: Date | number = new Date(),
): { dateKey: string; nextState: CalendarDayFocusState } {
  const freshTodayKey = formatLocalDateKey(now);
  const nextState = reconcileCalendarDayRollover(state, freshTodayKey);
  return { dateKey: freshTodayKey, nextState };
}

/** Pre-submit calibration for the Create Task modal: updates today-bound drafts across midnight without hijacking explicit dates. */
export function resolveCreateModalSubmitDateKey(input: {
  draftDateKey: string;
  modalFollowsToday: boolean;
  state: CalendarDayFocusState;
  now?: Date | number;
}): { dateKey: string; nextState: CalendarDayFocusState } {
  const freshTodayKey = formatLocalDateKey(input.now ?? new Date());
  const nextState = reconcileCalendarDayRollover(input.state, freshTodayKey);
  if (input.modalFollowsToday && input.draftDateKey !== "backlog") {
    return { dateKey: freshTodayKey, nextState };
  }
  const clean = input.draftDateKey.trim();
  return { dateKey: clean || nextState.selectedDateKey || freshTodayKey, nextState };
}

export interface LiveLocalTodayHandle {
  todayKey: string;
  /** Synchronously reads the live local date, updates state if changed, and returns the fresh `YYYY-MM-DD`. */
  syncTodayNow: () => string;
}

/**
 * React hook maintaining a live local `YYYY-MM-DD` key across midnight, month-end, year-end,
 * and laptop sleep/wake transitions without high-frequency polling.
 */
export function useLiveLocalTodayKey(): LiveLocalTodayHandle {
  const [todayKey, setTodayKey] = useState<string>(() => formatLocalDateKey());
  const todayRef = useRef(todayKey);
  todayRef.current = todayKey;

  const syncTodayNow = useCallback((): string => {
    const fresh = formatLocalDateKey();
    if (fresh !== todayRef.current) {
      todayRef.current = fresh;
      setTodayKey(fresh);
    }
    return fresh;
  }, []);

  useEffect(() => {
    let timerId: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;

    const clearTimer = () => {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
    };

    const scheduleNext = () => {
      clearTimer();
      if (disposed) return;
      const delay = msUntilNextLocalMidnight();
      timerId = setTimeout(() => {
        timerId = null;
        if (disposed) return;
        syncTodayNow();
        scheduleNext();
      }, delay);
    };

    const handleWakeOrFocus = () => {
      syncTodayNow();
      scheduleNext();
    };

    const handleVisibilityChange = () => {
      if (typeof document === "undefined" || document.visibilityState !== "hidden") {
        handleWakeOrFocus();
      }
    };

    syncTodayNow();
    scheduleNext();

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("focus", handleWakeOrFocus);
      window.addEventListener("pageshow", handleWakeOrFocus);
    }

    return () => {
      disposed = true;
      clearTimer();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", handleWakeOrFocus);
        window.removeEventListener("pageshow", handleWakeOrFocus);
      }
    };
  }, [syncTodayNow]);

  return { todayKey, syncTodayNow };
}

/**
 * Shared React hook combining `useLiveLocalTodayKey` with `CalendarDayFocusState` so calendar views
 * auto-follow today across midnight/New Year while never hijacking deliberate date picks or clearing drafts.
 */
export function useLiveCalendarDayFocus() {
  const { todayKey, syncTodayNow } = useLiveLocalTodayKey();
  const [focus, setFocus] = useState<CalendarDayFocusState>(() => createInitialCalendarDayFocusState());
  const focusRef = useRef(focus);

  /** Single synchronous commit path keeping `focusRef.current` and React state strictly in lockstep across same-tick transitions. */
  const commitFocus = useCallback((next: CalendarDayFocusState): CalendarDayFocusState => {
    if (next === focusRef.current) return next;
    focusRef.current = next;
    setFocus(next);
    return next;
  }, []);

  useEffect(() => {
    commitFocus(reconcileCalendarDayRollover(focusRef.current, todayKey));
  }, [commitFocus, todayKey]);

  const calibrateNow = useCallback((): CalendarDayFocusState => {
    const fresh = syncTodayNow();
    return commitFocus(reconcileCalendarDayRollover(focusRef.current, fresh));
  }, [commitFocus, syncTodayNow]);

  const selectDate = useCallback(
    (dateKey: string, opts?: { syncCursorToTarget?: boolean }): CalendarDayFocusState => {
      const fresh = syncTodayNow();
      const reconciled = reconcileCalendarDayRollover(focusRef.current, fresh);
      return commitFocus(selectCalendarDay(reconciled, dateKey, { syncCursorToTarget: opts?.syncCursorToTarget }));
    },
    [commitFocus, syncTodayNow],
  );

  const stepMonth = useCallback(
    (delta: -1 | 1): CalendarDayFocusState => commitFocus(stepCalendarCursorMonth(focusRef.current, delta)),
    [commitFocus],
  );

  const jumpToToday = useCallback((): { freshTodayKey: string; wasAlreadySelectedToday: boolean } => {
    const now = new Date();
    const freshTodayKey = formatLocalDateKey(now);
    const prev = focusRef.current;
    const wasAlreadySelectedToday = prev.selectedDateKey === freshTodayKey;
    syncTodayNow();
    commitFocus(jumpCalendarFocusToToday(prev, now));
    return { freshTodayKey, wasAlreadySelectedToday };
  }, [commitFocus, syncTodayNow]);

  const resolveQuickAdd = useCallback(
    (sideTab: "day" | "backlog"): string => {
      const now = new Date();
      syncTodayNow();
      const { dateKey, nextState } = resolveQuickAddTargetDateKey({
        sideTab,
        state: focusRef.current,
        now,
      });
      commitFocus(nextState);
      return dateKey;
    },
    [commitFocus, syncTodayNow],
  );

  const resolveFocusToday = useCallback((): string => {
    const now = new Date();
    syncTodayNow();
    const { dateKey, nextState } = resolveFocusTodayTargetDateKey(focusRef.current, now);
    commitFocus(nextState);
    return dateKey;
  }, [commitFocus, syncTodayNow]);

  const resolveCreateModalDate = useCallback(
    (draftDateKey: string, modalFollowsToday: boolean): string => {
      const now = new Date();
      syncTodayNow();
      const { dateKey, nextState } = resolveCreateModalSubmitDateKey({
        draftDateKey,
        modalFollowsToday,
        state: focusRef.current,
        now,
      });
      commitFocus(nextState);
      return dateKey;
    },
    [commitFocus, syncTodayNow],
  );

  return {
    todayKey: focus.todayKey,
    selectedDateKey: focus.selectedDateKey,
    cursorYear: focus.cursorYear,
    cursorMonth0: focus.cursorMonth0,
    followToday: focus.followToday,
    syncTodayNow,
    calibrateNow,
    selectDate,
    stepMonth,
    jumpToToday,
    resolveQuickAdd,
    resolveFocusToday,
    resolveCreateModalDate,
  };
}
