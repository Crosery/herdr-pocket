/**
 * Deterministic terminal render & resize stability helpers:
 * 1. Sub-pixel ResizeObserver jitter filter (prevents Retina 0.5px layout oscillation).
 * 2. Unified grid resolution (reconciles FitAddon + fast grid so live resize and grid lease
 *    never ping-pong ±1 column/row).
 * 3. Strict PTY resize deduplication (suppresses identical `(cols, rows, displaySig)` RPCs).
 * 4. Replay reset safety guard (prevents blanking a populated terminal on empty/control-only
 *    reconnect frames).
 */

/** Minimum container CSS delta (px) before ResizeObserver considers geometry genuinely changed. */
export const TERMINAL_SUBPIXEL_JITTER_THRESHOLD_PX = 1;

/** Returns `true` when container dimensions only drifted by sub-pixel noise (`< 1px` on both axes). */
export function isSubpixelBoxJitter(
  prevW: number,
  prevH: number,
  nextW: number,
  nextH: number,
): boolean {
  if (prevW <= 0 || prevH <= 0 || nextW <= 0 || nextH <= 0) return false;
  return (
    Math.abs(nextW - prevW) < TERMINAL_SUBPIXEL_JITTER_THRESHOLD_PX &&
    Math.abs(nextH - prevH) < TERMINAL_SUBPIXEL_JITTER_THRESHOLD_PX
  );
}

export interface StableTerminalGridInput {
  fitProposed: { cols: number; rows: number } | null | undefined;
  fastProposed: { cols: number; rows: number } | null | undefined;
  minCols?: number;
  minRows?: number;
}

/**
 * Resolves a single authoritative `(cols, rows)` target for live resize.
 * Always prefers `fitAddon.proposeDimensions()` when valid so `applyLiveResize` and
 * `gridLease.publish()` (`fitIfNeeded`) converge to identical dimensions with zero ±1 ping-pong.
 */
export function resolveStableTerminalGrid(
  input: StableTerminalGridInput,
): { cols: number; rows: number } | null {
  const minCols = input.minCols ?? 2;
  const minRows = input.minRows ?? 1;
  const pick = (candidate: { cols: number; rows: number } | null | undefined) => {
    if (!candidate) return null;
    if (!Number.isFinite(candidate.cols) || !Number.isFinite(candidate.rows)) return null;
    const cols = Math.floor(candidate.cols);
    const rows = Math.floor(candidate.rows);
    if (cols < minCols || rows < minRows) return null;
    return { cols, rows };
  };
  return pick(input.fitProposed) ?? pick(input.fastProposed);
}

export interface PtyResizeDedupInput {
  nextCols: number;
  nextRows: number;
  lastSentSig: string;
  nextSig: string;
  ptyCols: number | null;
  ptyRows: number | null;
}

/**
 * Returns `true` only when a PTY resize IPC/RPC genuinely needs to be transmitted.
 * Suppresses duplicate sends when both the signature and PTY dimensions already match.
 */
export function shouldSendPtyResize(input: PtyResizeDedupInput): boolean {
  if (input.nextCols < 24 || input.nextRows < 6) return false;
  if (
    input.lastSentSig === input.nextSig &&
    input.ptyCols === input.nextCols &&
    input.ptyRows === input.nextRows
  ) {
    return false;
  }
  return true;
}

/** Matches ANSI CSI / OSC / DCS / APC / sync-output / focus-report sequences that paint zero text. */
const CONTROL_ONLY_ESCAPE_RE =
  /(?:\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[_^P][\s\S]*?\x1b\\|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]|[\x00-\x1f\x7f])+/g;

/**
 * Returns `true` when an incoming reconnect chunk contains NO printable characters (e.g. only
 * DEC `?2026` sync markers, cursor visibility toggles, or focus reports). Deferring `term.reset()`
 * until printable/screen content arrives prevents wiping a populated terminal into a blank white
 * canvas during reconnect or stale relay recovery.
 */
export function shouldDeferReplayReset(decodedText: string): boolean {
  if (!decodedText) return true;
  // Explicit full-screen clear (`ED 2` / alt-screen switch `?1049h`) with content after it is valid;
  // pure control-only packets without any printable glyph must not trigger a destructive reset.
  const visible = decodedText.replace(CONTROL_ONLY_ESCAPE_RE, "").trim();
  return visible.length === 0;
}

/**
 * Returns `true` when an active terminal's WebGL layer should immediately fall back to DOM
 * (e.g. after macOS memory pressure or tab wake) because the context is lost or painted blank
 * despite the buffer holding visible text.
 */
export function shouldRecoverWebglToDom(input: {
  hasWebgl: boolean;
  contextLost: boolean;
  hasPixels: boolean;
}): boolean {
  if (!input.hasWebgl) return false;
  if (input.contextLost) return true;
  return !input.hasPixels;
}
