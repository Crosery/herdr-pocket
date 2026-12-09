/**
 * Exact fractional terminal cell measurement & grid calculation.
 *
 * Prevents initial `cols` overestimation caused by rounding `fontSize * 0.6` (e.g. `14 * 0.6 = 8.4`
 * rounded down to `8px` vs real monospace glyph width `~8.43px`), which previously created PTYs
 * 5–10% wider than xterm's `FitAddon` viewport and triggered `zsh` `PROMPT_SP` (`%`) line wraps.
 */

interface MeasuredCellRecord {
  fontSize: number;
  lineHeightRatio: number;
  cellW: number;
  cellH: number;
}

interface CachedActivePaneBox {
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
}

let lastMeasuredCell: MeasuredCellRecord | null = null;
let cachedActivePaneBox: CachedActivePaneBox | null = null;

/** Passively records the active focused terminal host dimensions so Cmd+T skips forced DOM getBoundingClientRect(). */
export function recordActiveTerminalPaneBox(
  width: number,
  height: number,
  viewportWidth = typeof window !== "undefined" ? window.innerWidth : 0,
  viewportHeight = typeof window !== "undefined" ? window.innerHeight : 0,
): void {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width < 120 ||
    height < 80
  ) {
    return;
  }
  cachedActivePaneBox = {
    width,
    height,
    viewportWidth,
    viewportHeight,
  };
}

/** Returns cached active terminal host dimensions when the window viewport size still matches. */
export function getCachedActiveTerminalPaneBox(
  viewportWidth = typeof window !== "undefined" ? window.innerWidth : 0,
  viewportHeight = typeof window !== "undefined" ? window.innerHeight : 0,
): { width: number; height: number } | null {
  if (!cachedActivePaneBox) return null;
  if (
    cachedActivePaneBox.viewportWidth !== viewportWidth ||
    cachedActivePaneBox.viewportHeight !== viewportHeight
  ) {
    return null;
  }
  return { width: cachedActivePaneBox.width, height: cachedActivePaneBox.height };
}

/** Clears cached active pane box (used on resize or in tests). */
export function invalidateActiveTerminalPaneBox(): void {
  cachedActivePaneBox = null;
}

/** Records the real CSS cell dimensions measured by `TerminalSurface` (`xterm` + `FitAddon`). */
export function recordMeasuredTerminalCellCss(
  fontSize: number,
  lineHeightRatio: number,
  cellW: number,
  cellH: number,
): void {
  if (
    !Number.isFinite(fontSize) ||
    !Number.isFinite(lineHeightRatio) ||
    !Number.isFinite(cellW) ||
    !Number.isFinite(cellH) ||
    cellW <= 2 ||
    cellH <= 4
  ) {
    return;
  }
  lastMeasuredCell = {
    fontSize,
    lineHeightRatio,
    cellW,
    cellH,
  };
}

/** Returns recorded fractional `[cellW, cellH]` when fontSize & lineHeight match within tolerance. */
export function getLastMeasuredTerminalCellCss(
  fontSize: number,
  lineHeightRatio: number,
): [number, number] | null {
  if (!lastMeasuredCell) return null;
  if (
    Math.abs(lastMeasuredCell.fontSize - fontSize) > 0.05 ||
    Math.abs(lastMeasuredCell.lineHeightRatio - lineHeightRatio) > 0.02
  ) {
    return null;
  }
  return [lastMeasuredCell.cellW, lastMeasuredCell.cellH];
}

export function resetMeasuredTerminalCellCss(): void {
  lastMeasuredCell = null;
}

export interface ExactTerminalGridInput {
  availWidthPx: number;
  availHeightPx: number;
  fontSize: number;
  lineHeightRatio: number;
}

export interface ExactTerminalGridResult {
  cols: number;
  rows: number;
  cellW: number;
  cellH: number;
}

/**
 * Computes exact `(cols, rows)` using recorded fractional cell dimensions when available,
 * or conservative fractional monospace ratios (`0.605 * fontSize`, never integer-rounded)
 * so spawned PTYs never exceed xterm's fitted column width.
 */
export function computeExactTerminalGrid(input: ExactTerminalGridInput): ExactTerminalGridResult {
  const fs = Math.max(9, Number.isFinite(input.fontSize) ? input.fontSize : 14);
  const lh = Math.max(1.0, Number.isFinite(input.lineHeightRatio) ? input.lineHeightRatio : 1.15);
  const measured = getLastMeasuredTerminalCellCss(fs, lh);
  const cellW = measured ? measured[0] : Math.max(5.2, fs * 0.605);
  const cellH = measured ? measured[1] : Math.max(10, fs * lh);
  const w = Math.max(120, Number.isFinite(input.availWidthPx) ? input.availWidthPx : 800);
  const h = Math.max(80, Number.isFinite(input.availHeightPx) ? input.availHeightPx : 480);
  const cols = Math.min(500, Math.max(20, Math.floor(w / cellW)));
  const rows = Math.min(200, Math.max(5, Math.floor(h / cellH)));
  return { cols, rows, cellW, cellH };
}
