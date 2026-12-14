import { useEffect, useMemo, useRef, useState } from "react";
import { Calendar, CalendarClock, ChevronDown, ChevronLeft, ChevronRight, Inbox } from "lucide-react";
import { isValidCalendarDateKey } from "@herdr-pocket/protocol";
import { buildMonthGridDays, formatDateKey } from "../../lib/taskBoardStore";
import {
  WEEKDAY_HEADERS,
  computeQuickRescheduleTargets,
  formatDateFriendly,
} from "./calendarUtils";

function parseYearMonth(dateKey: string, fallbackTodayKey: string): { year: number; month0: number } {
  const source = isValidCalendarDateKey(dateKey) ? dateKey : fallbackTodayKey;
  const [y, m] = source.split("-").map(Number);
  return {
    year: y || new Date().getFullYear(),
    month0: (m || 1) - 1,
  };
}

export interface MiniDatePickerProps {
  value: string;
  todayKey?: string;
  onChange: (dateKey: string) => void;
  allowBacklog?: boolean;
  align?: "left" | "right";
  testId?: string;
  ariaLabel?: string;
  compact?: boolean;
}

/**
 * Custom Pocket Mini Date Picker (pure Pocket button/grid primitive, zero native OS date inputs).
 * Combines instant quick-date chips with a crisp Monday-first mini month grid.
 */
export function MiniDatePicker({
  value,
  todayKey: providedTodayKey,
  onChange,
  allowBacklog = true,
  align = "left",
  testId,
  ariaLabel = "选择排期日期",
  compact = false,
}: MiniDatePickerProps) {
  const todayKey = providedTodayKey ?? formatDateKey();
  const [open, setOpen] = useState(false);
  const initialYM = parseYearMonth(value, todayKey);
  const [viewYear, setViewYear] = useState(initialYM.year);
  const [viewMonth0, setViewMonth0] = useState(initialYM.month0);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const ym = parseYearMonth(value, todayKey);
    setViewYear(ym.year);
    setViewMonth0(ym.month0);
  }, [open, value, todayKey]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [open]);

  const cells = useMemo(
    () => buildMonthGridDays(viewYear, viewMonth0, todayKey),
    [viewYear, viewMonth0, todayKey],
  );
  const quickTargets = useMemo(() => {
    const all = computeQuickRescheduleTargets(todayKey);
    return allowBacklog ? all : all.filter((t) => t.dateKey !== "backlog");
  }, [todayKey, allowBacklog]);

  const stepMonth = (delta: -1 | 1) => {
    const dt = new Date(viewYear, viewMonth0 + delta, 1);
    setViewYear(dt.getFullYear());
    setViewMonth0(dt.getMonth());
  };

  const selectDate = (nextKey: string) => {
    onChange(nextKey);
    setOpen(false);
  };

  return (
    <div className={`tb-datepicker${compact ? " is-compact" : ""}`} ref={rootRef}>
      <button
        type="button"
        className={`tb-datepicker-trigger${open ? " is-open" : ""}`}
        aria-label={ariaLabel}
        aria-expanded={open}
        data-testid={testId}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
      >
        {value === "backlog" ? <Inbox size={13} /> : <Calendar size={13} />}
        <span className="truncate mono">{formatDateFriendly(value, todayKey)}</span>
        <ChevronDown size={13} className="tb-datepicker-caret" />
      </button>

      {open ? (
        <div
          className={`tb-datepicker-pop align-${align}`}
          role="dialog"
          aria-label="日历日期选择"
          data-testid={testId ? `${testId}-popover` : "tb-datepicker-popover"}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="tb-datepicker-chips">
            {quickTargets.map((target) => (
              <button
                key={target.id}
                type="button"
                className={`tb-datepicker-chip${value === target.dateKey ? " is-active" : ""}`}
                onClick={() => selectDate(target.dateKey)}
              >
                {target.shortLabel}
              </button>
            ))}
          </div>

          <div className="tb-datepicker-nav">
            <button
              type="button"
              className="tb-datepicker-nav-btn"
              aria-label="上个月"
              onClick={() => stepMonth(-1)}
            >
              <ChevronLeft size={13} />
            </button>
            <span className="tb-datepicker-ym mono num">
              {viewYear}年 {viewMonth0 + 1}月
            </span>
            <button
              type="button"
              className="tb-datepicker-nav-btn"
              aria-label="下个月"
              onClick={() => stepMonth(1)}
            >
              <ChevronRight size={13} />
            </button>
          </div>

          <div className="tb-datepicker-wds">
            {WEEKDAY_HEADERS.map((wd) => (
              <span key={wd}>{wd.slice(1)}</span>
            ))}
          </div>

          <div className="tb-datepicker-grid">
            {cells.map((cell) => {
              const isSelected = value === cell.dateKey;
              return (
                <button
                  key={cell.dateKey}
                  type="button"
                  data-testid={`tb-mini-day-${cell.dateKey}`}
                  className={`tb-datepicker-day mono num${cell.inMonth ? "" : " is-out"}${cell.isToday ? " is-today" : ""}${isSelected ? " is-selected" : ""}`}
                  onClick={() => selectDate(cell.dateKey)}
                >
                  {cell.day}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export interface QuickReschedulePopoverProps {
  currentDateKey: string;
  todayKey: string;
  onReschedule: (targetDateKey: string, label: string) => void;
  testId?: string;
}

/**
 * Compact 1-click quick-reschedule popover button shown on task rows.
 * Offers Today / Tomorrow / Next Monday / Next Week / Backlog + Mini Calendar pick.
 */
export function QuickReschedulePopover({
  currentDateKey,
  todayKey,
  onReschedule,
  testId,
}: QuickReschedulePopoverProps) {
  const [open, setOpen] = useState(false);
  const [showCal, setShowCal] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const ymInit = parseYearMonth(currentDateKey, todayKey);
  const [viewYear, setViewYear] = useState(ymInit.year);
  const [viewMonth0, setViewMonth0] = useState(ymInit.month0);

  useEffect(() => {
    if (!open) {
      setShowCal(false);
      return;
    }
    const ym = parseYearMonth(currentDateKey, todayKey);
    setViewYear(ym.year);
    setViewMonth0(ym.month0);
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, currentDateKey, todayKey]);

  const targets = useMemo(() => computeQuickRescheduleTargets(todayKey), [todayKey]);
  const cells = useMemo(
    () => (showCal ? buildMonthGridDays(viewYear, viewMonth0, todayKey) : []),
    [showCal, viewYear, viewMonth0, todayKey],
  );

  const pick = (dateKey: string, label: string) => {
    onReschedule(dateKey, label);
    setOpen(false);
  };

  return (
    <div
      className="tb-resched-wrap"
      ref={rootRef}
      onClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        className={`tb-row-action-btn${open ? " is-open" : ""}`}
        aria-label="快速改期"
        aria-expanded={open}
        title="快速改期"
        data-testid={testId}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
      >
        <CalendarClock size={12.5} />
      </button>

      {open ? (
        <div
          className="tb-resched-pop"
          role="menu"
          aria-label="快速调整任务排期"
          data-testid={testId ? `${testId}-menu` : "tb-resched-menu"}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="tb-resched-head">调整排期</div>
          <div className="tb-resched-list">
            {targets.map((t) => {
              const active = currentDateKey === t.dateKey;
              return (
                <button
                  key={t.id}
                  type="button"
                  role="menuitem"
                  data-testid={`tb-resched-opt-${t.id}`}
                  className={`tb-resched-item${active ? " is-current" : ""}`}
                  onClick={() => pick(t.dateKey, t.label)}
                >
                  <span>{t.label}</span>
                  <span className="mono faint">
                    {t.dateKey === "backlog" ? "移出日历" : t.dateKey.slice(5)}
                  </span>
                </button>
              );
            })}
          </div>

          <button
            type="button"
            className="tb-resched-cal-toggle"
            onClick={() => setShowCal((v) => !v)}
          >
            <Calendar size={11.5} />
            <span>{showCal ? "收起日历" : "选择指定日期…"}</span>
          </button>

          {showCal ? (
            <div className="tb-resched-cal-body">
              <div className="tb-datepicker-nav">
                <button
                  type="button"
                  className="tb-datepicker-nav-btn"
                  aria-label="上个月"
                  onClick={() => {
                    const dt = new Date(viewYear, viewMonth0 - 1, 1);
                    setViewYear(dt.getFullYear());
                    setViewMonth0(dt.getMonth());
                  }}
                >
                  <ChevronLeft size={12} />
                </button>
                <span className="tb-datepicker-ym mono num">
                  {viewYear}/{String(viewMonth0 + 1).padStart(2, "0")}
                </span>
                <button
                  type="button"
                  className="tb-datepicker-nav-btn"
                  aria-label="下个月"
                  onClick={() => {
                    const dt = new Date(viewYear, viewMonth0 + 1, 1);
                    setViewYear(dt.getFullYear());
                    setViewMonth0(dt.getMonth());
                  }}
                >
                  <ChevronRight size={12} />
                </button>
              </div>
              <div className="tb-datepicker-wds">
                {WEEKDAY_HEADERS.map((wd) => (
                  <span key={wd}>{wd.slice(1)}</span>
                ))}
              </div>
              <div className="tb-datepicker-grid">
                {cells.map((cell) => (
                  <button
                    key={cell.dateKey}
                    type="button"
                    className={`tb-datepicker-day mono num${cell.inMonth ? "" : " is-out"}${cell.isToday ? " is-today" : ""}${currentDateKey === cell.dateKey ? " is-selected" : ""}`}
                    onClick={() => pick(cell.dateKey, cell.dateKey.slice(5))}
                  >
                    {cell.day}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
