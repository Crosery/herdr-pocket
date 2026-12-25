/**
 * Pure pinch-to-zoom font size helpers for Mobile TerminalView (P1),
 * persisted via `useSettings.termFontSize` and `useSettings.termViewMode`.
 */

/** Minimum readable monospace font size in dp for mobile terminal rendering. */
export const TERM_FONT_SIZE_MIN = 5;
/** Maximum monospace font size in dp for mobile terminal rendering. */
export const TERM_FONT_SIZE_MAX = 22;
/** Default readable font size in dp when no user preference has been saved. */
export const TERM_FONT_SIZE_DEFAULT = 12.5;
/** Quantization step in dp (0.5dp increments avoid sub-pixel text jitter). */
export const TERM_FONT_SIZE_STEP = 0.5;
/** Minimum two-finger span (px) before computing a pinch scale ratio (guards division by zero / jitter). */
export const TERM_PINCH_MIN_SPAN_PX = 12;

export type TermViewMode = "fit" | "read";

export function clampTermFontSize(value: unknown, fallback = TERM_FONT_SIZE_DEFAULT): number {
  const n = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  const clamped = Math.max(TERM_FONT_SIZE_MIN, Math.min(TERM_FONT_SIZE_MAX, n));
  return Math.round(clamped / TERM_FONT_SIZE_STEP) * TERM_FONT_SIZE_STEP;
}

export function normalizeTermViewMode(value: unknown): TermViewMode | null {
  return value === "fit" || value === "read" ? value : null;
}

/**
 * Computes the next quantized font size from two-finger pinch gesture endpoints.
 * Guards against degenerate zero/tiny initial span so NaN or Infinity can never occur.
 */
export function computePinchTermFontSize(
  startSize: number,
  startSpanPx: number,
  currentSpanPx: number,
): number {
  const safeStart = clampTermFontSize(startSize);
  if (
    !Number.isFinite(startSpanPx) ||
    !Number.isFinite(currentSpanPx) ||
    startSpanPx < TERM_PINCH_MIN_SPAN_PX ||
    currentSpanPx <= 0
  ) {
    return safeStart;
  }
  return clampTermFontSize((safeStart * currentSpanPx) / startSpanPx);
}

/** Adjusts terminal font size by `deltaSteps` increments of `TERM_FONT_SIZE_STEP`. */
export function stepTermFontSize(currentSize: number, deltaSteps: number): number {
  return clampTermFontSize(clampTermFontSize(currentSize) + deltaSteps * TERM_FONT_SIZE_STEP);
}
