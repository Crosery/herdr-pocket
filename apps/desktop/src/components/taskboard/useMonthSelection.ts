import { useCallback, useRef } from "react";

// Only pan the calendar, never the application or the adjacent day inspector.
// The grid scrolls in wide view; the whole stack scrolls below its breakpoint.
function revealDay(cell: HTMLElement) {
  for (const selector of [".tb-month-main", ".tb-month-layout"]) {
    const owner = cell.closest<HTMLElement>(selector);
    if (!owner || !owner.clientHeight || owner.scrollHeight <= owner.clientHeight) continue;
    const top = owner.getBoundingClientRect().top + owner.clientTop;
    const day = cell.getBoundingClientRect();
    const over = day.bottom - top - owner.clientHeight;
    if (day.top < top || day.height > owner.clientHeight) {
      owner.scrollTop += Math.floor(day.top - top);
    } else if (over > 0) {
      owner.scrollTop += Math.ceil(over);
    }
  }
}

/** Observe the viewport, not task churn. Manual scroll has priority until
 * a new day is selected, the viewport changes, or Today is pressed again. */
export function useMonthSelection() {
  const selected = useRef<HTMLElement | null>(null);
  const bindDay = useCallback((day: HTMLDivElement | null) => {
    if (!day) return;
    selected.current = day;
    revealDay(day);
    const resize = new ResizeObserver(() => {
      if (selected.current === day) revealDay(day);
    });
    const layout = day.closest(".tb-month-layout");
    if (layout) resize.observe(layout);
    return () => {
      resize.disconnect();
      selected.current = null;
    };
  }, []);
  return { bindDay, revealSelected: () => { if (selected.current) revealDay(selected.current); } };
}
