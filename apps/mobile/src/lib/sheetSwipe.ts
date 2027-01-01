/**
 * Pure gesture state & threshold helpers for finger-following swipe-down-to-dismiss
 * bottom sheets across Mobile (`PocketSheet`, `RemindersSheet`, `HostMetricsSheet`,
 * `HostToolsSheet`, theme picker, host switcher, companion picker, calendar sheets).
 *
 * Kept strictly free of React Native runtime imports so every helper is directly
 * unit-testable in Node.
 */

/** Minimum downward drag distance (dp) required to dismiss a sheet on release. */
export const SHEET_SWIPE_DISMISS_DISTANCE_PX = 96;

/** Minimum downward release velocity (dp/ms) that dismisses a sheet even on a short flick. */
export const SHEET_SWIPE_DISMISS_VELOCITY = 0.65;

/** Minimum vertical finger travel (dp) before claiming a downward pan gesture. */
export const SHEET_SWIPE_DRAG_START_SLOP_PX = 6;

/** Maximum scroll offset (dp) considered "at top" so body pull-down only activates at top of ScrollView. */
export const SHEET_SWIPE_SCROLL_TOP_EPSILON_PX = 2;

/** Directional dominance ratio: downward vertical travel must exceed horizontal jitter. */
export const SHEET_SWIPE_VERTICAL_DOMINANCE = 1.15;

/** Default fallback sheet height (dp) when layout measurement has not arrived yet. */
export const SHEET_SWIPE_DEFAULT_HEIGHT_PX = 480;

/** Minimum scrim opacity while dragging near the bottom of the screen. */
export const SHEET_SWIPE_MIN_BACKDROP_OPACITY = 0.12;

/**
 * Clamps raw vertical drag delta `dy` for a bottom sheet:
 * - Never detaches upward above its resting position (`dy <= 0` -> `0`).
 * - Bounds extreme or non-finite values safely within `[0, maxOffset]`.
 */
export function clampSheetDragOffset(dy: number, maxOffset = Number.POSITIVE_INFINITY): number {
  if (!Number.isFinite(dy) || dy <= 0) return 0;
  const safeMax = Number.isFinite(maxOffset) && maxOffset > 0 ? maxOffset : Number.POSITIVE_INFINITY;
  return Math.min(dy, safeMax);
}

export interface SheetSwipeStartInput {
  dy: number;
  dx: number;
  /** Current vertical scroll position of the sheet's inner ScrollView (dp). */
  scrollOffsetY?: number;
  /** True when gesture starts on the top grab handle or sheet header chrome. */
  fromHandle?: boolean;
}

/**
 * Scroll-at-top and directional guard determining whether a pan gesture should
 * claim finger-following swipe-down control of a bottom sheet.
 */
export function canStartSheetSwipeDown({
  dy,
  dx,
  scrollOffsetY = 0,
  fromHandle = false,
}: SheetSwipeStartInput): boolean {
  if (!Number.isFinite(dy) || !Number.isFinite(dx)) return false;
  if (dy < SHEET_SWIPE_DRAG_START_SLOP_PX) return false;
  const absDx = Math.abs(dx);
  if (dy <= absDx * SHEET_SWIPE_VERTICAL_DOMINANCE) return false;
  if (fromHandle) return true;
  const safeScroll = Number.isFinite(scrollOffsetY) ? scrollOffsetY : 0;
  return safeScroll <= SHEET_SWIPE_SCROLL_TOP_EPSILON_PX;
}

export interface SheetSwipeReleaseInput {
  dy: number;
  vy: number;
  distanceThreshold?: number;
  velocityThreshold?: number;
}

/**
 * Dismiss verdict on finger release:
 * - Dismisses if downward offset >= 96px (`SHEET_SWIPE_DISMISS_DISTANCE_PX`)
 * - OR if downward velocity `vy >= 0.65` (`SHEET_SWIPE_DISMISS_VELOCITY`) with positive downward travel.
 * - Upward drags/flicks never dismiss.
 */
export function shouldDismissSheetSwipe({
  dy,
  vy,
  distanceThreshold = SHEET_SWIPE_DISMISS_DISTANCE_PX,
  velocityThreshold = SHEET_SWIPE_DISMISS_VELOCITY,
}: SheetSwipeReleaseInput): boolean {
  if (!Number.isFinite(dy) || dy <= 0) return false;
  const distLimit = Number.isFinite(distanceThreshold) && distanceThreshold > 0
    ? distanceThreshold
    : SHEET_SWIPE_DISMISS_DISTANCE_PX;
  const velLimit = Number.isFinite(velocityThreshold) && velocityThreshold > 0
    ? velocityThreshold
    : SHEET_SWIPE_DISMISS_VELOCITY;
  if (dy >= distLimit) return true;
  return Number.isFinite(vy) && vy >= velLimit;
}

/**
 * Computes normalized backdrop scrim opacity `[SHEET_SWIPE_MIN_BACKDROP_OPACITY, 1]`
 * proportional to current sheet drag offset so dragging smoothly fades the scrim.
 */
export function computeSheetBackdropOpacity(dragOffset: number, sheetHeight: number): number {
  const safeOffset = clampSheetDragOffset(dragOffset);
  const safeHeight =
    Number.isFinite(sheetHeight) && sheetHeight > 0 ? sheetHeight : SHEET_SWIPE_DEFAULT_HEIGHT_PX;
  const progress = Math.min(1, safeOffset / safeHeight);
  return Math.max(SHEET_SWIPE_MIN_BACKDROP_OPACITY, 1 - progress * (1 - SHEET_SWIPE_MIN_BACKDROP_OPACITY));
}

/**
 * Derives a bottom sheet's max height from the caller contract (`"${number}%"` or numeric pt)
 * and the real measured safe height above the soft keyboard and top inset.
 * Uses zero arbitrary floor/ceiling clamps so short viewports with an open keyboard never overflow.
 */
export function resolvePocketSheetMaxHeight(
  maxHeight: `${number}%` | number,
  usableHeight: number,
): number | `${number}%` {
  if (!Number.isFinite(usableHeight) || usableHeight <= 0) return maxHeight;
  const cap = Math.floor(usableHeight);
  if (typeof maxHeight === "number") {
    return Number.isFinite(maxHeight) && maxHeight > 0 ? Math.min(Math.floor(maxHeight), cap) : cap;
  }
  const ratio = Number.parseFloat(maxHeight) / 100;
  if (!Number.isFinite(ratio) || ratio <= 0) return cap;
  return Math.floor(cap * Math.min(1, ratio));
}
