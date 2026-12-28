/** Fixed distance-from-bottom hysteresis thresholds (px) for the H5 assistant hero portrait. */
export const PHONE_HERO_COMPACT_ENTER_PX = 72;
export const PHONE_HERO_COMPACT_EXIT_PX = 26;

/**
 * Computes compact hero state using constant thresholds so scroll listeners never
 * force synchronous `offsetHeight` layout reads or oscillate near the bottom.
 */
export function nextPhoneHeroCompactState(prevCompact: boolean, distanceFromBottom: number): boolean {
  if (distanceFromBottom > PHONE_HERO_COMPACT_ENTER_PX) return true;
  if (distanceFromBottom < PHONE_HERO_COMPACT_EXIT_PX) return false;
  return prevCompact;
}

/** Asymmetric hysteresis band (px) preventing H5 Sessions queue pill strobing on small reversals. */
export const QUEUE_PILL_SHOW_HYSTERESIS_PX = 16;
export const QUEUE_PILL_HIDE_HYSTERESIS_PX = 24;

export function evaluateQueuePillVisibility(
  prevVisible: boolean,
  queueBottom: number,
  scrollTop: number,
  showHysteresisPx = QUEUE_PILL_SHOW_HYSTERESIS_PX,
): boolean {
  if (!prevVisible) return queueBottom <= scrollTop - showHysteresisPx;
  if (queueBottom >= scrollTop + QUEUE_PILL_HIDE_HYSTERESIS_PX) return false;
  return true;
}

/**
 * Computes the synchronous `scrollTop` delta needed when the in-flow `.mp-exp-queue-pill-wrap`
 * mounts or unmounts above `.mp-scroll` so visible anchor rows remain at 0px viewport shift.
 */
export function computeQueuePillCompensatedScrollTop(
  prevVisible: boolean,
  nextVisible: boolean,
  currentScrollTop: number,
  pillHeightPx: number,
): number {
  if (prevVisible === nextVisible || pillHeightPx <= 0) return currentScrollTop;
  return nextVisible ? currentScrollTop + pillHeightPx : Math.max(0, currentScrollTop - pillHeightPx);
}
