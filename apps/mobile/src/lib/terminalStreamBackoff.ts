/** Base backoff (ms) when resubscribing after an out-of-order/missed `terminal_rows` event. */
export const TERMINAL_OOO_BACKOFF_BASE_MS = 150;
/** Maximum backoff (ms) for consecutive out-of-order `terminal_rows` resubscribes. */
export const TERMINAL_OOO_BACKOFF_MAX_MS = 5000;
/** Silence/livelock threshold (ms) after which `terminal.read` polling takes over until a live frame applies. */
export const TERMINAL_SLOW_FALLBACK_MS = 1500;
/** Default monospace character width ratio (cell width / fontSize) before native layout measurement completes. */
export const DEFAULT_MONO_CELL_RATIO = 0.6;
/** Default CJK wide-character width ratio (glyph width / fontSize) before native layout measurement completes. */
export const DEFAULT_CJK_CELL_RATIO = 1;
/** Number of probe characters measured in `useCellMetrics`. */
const CELL_METRIC_PROBE_CHARS = 10;
/** Probe font size (pt) used in `useCellMetrics`. */
const CELL_METRIC_PROBE_FONT_SIZE = 20;

export interface CellMetricsState {
  cell: number;
  cjk: number;
}

/**
 * Bounded exponential backoff for out-of-order `terminal_rows` resubscribe retries:
 * `150 -> 300 -> 600 -> 1200 -> 2400 -> 4800 -> 5000` (capped at `TERMINAL_OOO_BACKOFF_MAX_MS`).
 */
export function computeOutOfOrderRetryDelayMs(retryCount: number): number {
  const n = Number.isFinite(retryCount) ? Math.max(0, Math.floor(retryCount)) : 0;
  return Math.min(TERMINAL_OOO_BACKOFF_MAX_MS, TERMINAL_OOO_BACKOFF_BASE_MS * 2 ** Math.min(n, 10));
}

/** Updates measured monospace ratio while preserving an existing CJK ratio (or sane 1.0 fallback, never 20). */
export function mergeMonoCellMetric(
  prev: CellMetricsState | null,
  measuredLineWidth: number | undefined,
): CellMetricsState {
  const width = typeof measuredLineWidth === "number" && Number.isFinite(measuredLineWidth) ? measuredLineWidth : 120;
  return {
    cjk: prev?.cjk ?? DEFAULT_CJK_CELL_RATIO,
    cell: width / CELL_METRIC_PROBE_CHARS / CELL_METRIC_PROBE_FONT_SIZE,
  };
}

/** Updates measured CJK glyph ratio while preserving an existing monospace ratio (or sane 0.6 fallback). */
export function mergeCjkCellMetric(
  prev: CellMetricsState | null,
  measuredLineWidth: number | undefined,
): CellMetricsState {
  const width = typeof measuredLineWidth === "number" && Number.isFinite(measuredLineWidth) ? measuredLineWidth : 200;
  return {
    cell: prev?.cell ?? DEFAULT_MONO_CELL_RATIO,
    cjk: width / CELL_METRIC_PROBE_CHARS / CELL_METRIC_PROBE_FONT_SIZE,
  };
}

/**
 * Manages mobile terminal out-of-order retry backoff and persistent slow-fallback timing across
 * resubscribe attempts so repeated out-of-order events can never starve `terminal.read` polling.
 */
export class TerminalStreamRetryController {
  outOfOrderRetries = 0;
  private slowTimer: ReturnType<typeof setTimeout> | null = null;
  private slowArmed = false;

  /** Intentionally does not clear `outOfOrderRetries`: opening a stream is not proof a valid frame applied. */
  onStreamOpen(): void {
    // Only an actually applied frame via `onLiveFrame()` resets the out-of-order retry counter.
  }

  /** Records an out-of-order `terminal_rows` event and returns the next bounded retry delay in ms. */
  onOutOfOrder(): number {
    const delay = computeOutOfOrderRetryDelayMs(this.outOfOrderRetries);
    this.outOfOrderRetries += 1;
    return delay;
  }

  /** Called only when a real live terminal frame was applied; resets retry backoff and disarms slow fallback. */
  onLiveFrame(onSlowChange?: (slow: boolean) => void): void {
    this.outOfOrderRetries = 0;
    this.disarmSlow(onSlowChange);
  }

  /**
   * Arms the slow-fallback timer once until a live frame arrives or the controller resets.
   * Subsequent calls during out-of-order resubscribe retries are no-ops so the deadline never starves.
   */
  armSlowIfNeeded(onSlow: () => void, delayMs = TERMINAL_SLOW_FALLBACK_MS): void {
    if (this.slowArmed || this.slowTimer !== null) return;
    this.slowArmed = true;
    this.slowTimer = setTimeout(() => {
      this.slowTimer = null;
      onSlow();
    }, delayMs);
  }

  disarmSlow(onSlowChange?: (slow: boolean) => void): void {
    if (this.slowTimer !== null) {
      clearTimeout(this.slowTimer);
      this.slowTimer = null;
    }
    this.slowArmed = false;
    onSlowChange?.(false);
  }

  /** Resets both retry backoff and slow fallback timer on unmount, agent switch, inactive, or offline. */
  reset(onSlowChange?: (slow: boolean) => void): void {
    this.outOfOrderRetries = 0;
    this.disarmSlow(onSlowChange);
  }
}
