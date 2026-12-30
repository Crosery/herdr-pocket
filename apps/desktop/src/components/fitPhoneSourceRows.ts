/**
 * Fit whole rows above the tab/home bar on the initial page. Account names,
 * font scaling and shell heights vary. Adjust the list's vertical rhythm, not
 * the shell height, and leave user-scrolled positions alone.
 */
export function fitPhoneSourceRows(pane: HTMLElement | null) {
  if (!pane || typeof ResizeObserver === "undefined") return;
  const clear = () => pane.style.removeProperty("--source-row-inset");
  const observer = new ResizeObserver(() => {
    if (!pane.clientHeight || pane.scrollTop !== 0) return;
    clear();
    if (pane.scrollHeight <= pane.clientHeight) return;
    const bottom = pane.getBoundingClientRect().bottom;
    const rows = new Set<number>();
    for (const item of pane.querySelectorAll(".ap-roster-list > *, .phone-channel, .phone-configured-line")) {
      const box = item.getBoundingClientRect();
      if (box.top >= bottom) break;
      // Two app buttons share a row. The management list below them uses the
      // space, but never shrinks its own action targets.
      const adjustable = !item.classList.contains("phone-configured-line");
      if (box.bottom > bottom && rows.size) {
        const fit = (bottom - box.bottom - 1) / (2 * (rows.size + Number(adjustable)));
        const defer = (bottom - box.top + 1) / (2 * rows.size);
        const inset = fit >= -2 && -fit < defer ? fit : Math.min(3, defer);
        pane.style.setProperty("--source-row-inset", inset + "px");
        break;
      }
      if (adjustable) rows.add(box.top);
    }
  });
  observer.observe(pane);
  return () => { observer.disconnect(); clear(); };
}
