/** Default fallback ratio (width per 1pt fontSize) for ASCII mono cells until measured. */
export const DEFAULT_CELL_RATIO = 0.6;
/** Default fallback ratio (width per 1pt fontSize) for CJK wide glyphs until measured. */
export const DEFAULT_CJK_RATIO = 1;
/** Delay (ms) before engaging `terminal.read` fallback polling when live terminal streaming fails to latch. */
export const TERM_SLOW_FALLBACK_MS = 1500;
/** Bounded backoff delays (ms) for automatic sequence-gap terminal stream re-subscriptions. */
export const TERM_SEQ_GAP_BACKOFF_MS = [80, 160, 250] as const;

export interface CellMetricsState {
  cell: number;
  cjk: number;
}

/** Merges a measured mono probe width while preserving a valid CJK ratio fallback (`1`, never `20`). */
export function mergeMonoCellMetric(
  prev: CellMetricsState | null,
  measuredLineWidth: number | undefined,
  probeFontSize = 20,
  probeChars = 10,
): CellMetricsState {
  return {
    cjk: prev?.cjk ?? DEFAULT_CJK_RATIO,
    cell: (measuredLineWidth ?? 120) / probeChars / probeFontSize,
  };
}

/** Merges a measured CJK probe width while preserving a valid mono ratio fallback (`0.6`). */
export function mergeCjkCellMetric(
  prev: CellMetricsState | null,
  measuredLineWidth: number | undefined,
  probeFontSize = 20,
  probeChars = 10,
): CellMetricsState {
  return {
    cell: prev?.cell ?? DEFAULT_CELL_RATIO,
    cjk: (measuredLineWidth ?? 200) / probeChars / probeFontSize,
  };
}

/** Returns a bounded backoff delay (80ms -> 160ms -> 250ms) for automatic sequence-gap resync retries. */
export function nextSeqGapRetryDelayMs(gapCount: number): number {
  const idx = Math.min(Math.max(0, Math.floor(gapCount)), TERM_SEQ_GAP_BACKOFF_MS.length - 1);
  return TERM_SEQ_GAP_BACKOFF_MS[idx]!;
}

/**
 * Returns remaining milliseconds before slow-fallback polling should engage, anchored to
 * `startedAt` so automatic retries never reset or starve the 1500ms fallback deadline.
 */
export function computeRemainingSlowMs(
  startedAt: number,
  now: number,
  thresholdMs = TERM_SLOW_FALLBACK_MS,
): number {
  const elapsed = Math.max(0, now - startedAt);
  return Math.max(0, thresholdMs - elapsed);
}
