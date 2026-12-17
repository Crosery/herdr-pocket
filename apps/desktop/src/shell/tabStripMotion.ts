/** Maximum visible tabs eligible for synchronous FLIP layout animation on reorder/mid-close. */
export const TAB_FLIP_MAX_ANIMATED_TABS = 20;

/**
 * Detects an exact tail-append (`Cmd+T` / `+` creating a new tab immediately after the last tab):
 * returns the newly appended tab id ONLY when `prevIds` is a non-empty strict prefix of `nextIds`
 * with exactly one new item at the right end.
 */
export function detectTailAppendedTabId(
  prevIds: readonly string[],
  nextIds: readonly string[],
): string | null {
  if (prevIds.length === 0 || nextIds.length !== prevIds.length + 1) return null;
  for (let i = 0; i < prevIds.length; i += 1) {
    if (prevIds[i] !== nextIds[i]) return null;
  }
  return nextIds[nextIds.length - 1] ?? null;
}

/**
 * Returns true when `prevIds` and `nextIds` differ only by a single in-place ID replacement
 * (e.g. optimistic `pending` tab resolving to its real terminal/doc ID) without moving any tab.
 */
export function isSingleInPlaceTabIdSwap(
  prevIds: readonly string[],
  nextIds: readonly string[],
): boolean {
  if (prevIds.length === 0 || prevIds.length !== nextIds.length) return false;
  let diffIdx = -1;
  for (let i = 0; i < prevIds.length; i += 1) {
    if (prevIds[i] !== nextIds[i]) {
      if (diffIdx !== -1) return false;
      diffIdx = i;
    }
  }
  if (diffIdx === -1) return false;
  const oldId = prevIds[diffIdx]!;
  const newId = nextIds[diffIdx]!;
  return !nextIds.includes(oldId) && !prevIds.includes(newId);
}

/**
 * Returns true when tab-strip FLIP layout reads/animations can be skipped with zero visual loss:
 * - tail-append (`Cmd+T` / opening a new tab at the end moves zero existing chips),
 * - tail-removal (closing the rightmost tab moves zero remaining chips),
 * - in-place ID replacement (e.g. pending Cmd+T key resolving to its real terminal/doc ID), or
 * - large tab strips (`> maxAnimatedTabs`) where synchronous `getBoundingClientRect()` causes reflow jank.
 */
export function shouldSkipTabStripFlip(
  prevIds: readonly string[],
  nextIds: readonly string[],
  maxAnimatedTabs = TAB_FLIP_MAX_ANIMATED_TABS,
): boolean {
  if (prevIds.length === 0 || nextIds.length === 0) return true;
  if (nextIds.length > maxAnimatedTabs) return true;
  if (detectTailAppendedTabId(prevIds, nextIds) !== null) return true;
  if (isSingleInPlaceTabIdSwap(prevIds, nextIds)) return true;
  if (prevIds.length === nextIds.length + 1) {
    let prefixMatch = true;
    for (let i = 0; i < nextIds.length; i += 1) {
      if (prevIds[i] !== nextIds[i]) {
        prefixMatch = false;
        break;
      }
    }
    if (prefixMatch) return true;
  }
  return false;
}
