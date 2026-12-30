/**
 * Mobile Terminal Quick-Paste Anti-Misclick Safety Guard & Adaptive Viewport Layout Solver (#116 P1).
 *
 * Pure, zero-RN-dependency module providing:
 * 1. Bracketed-paste encoding with ESC-sequence breakout sanitization, multi-line / long-text
 *    confirmation gating, and double-tap debounce so stray taps never accidentally execute
 *    commands in a live remote shell or coding agent.
 * 2. Responsive terminal font/mode/chrome adaptation across portrait, landscape, narrow
 *    viewports, and open soft keyboards (automatically fitting wider terminals in landscape
 *    when readable instead of hardcoding `cols <= 100`).
 */

/** Maximum single-line clipboard length pasted immediately via bracketed paste without confirmation. */
export const TERMINAL_PASTE_DIRECT_MAX_CHARS = 120;
/** Minimum cooldown (ms) between consecutive quick-paste taps to prevent accidental double-paste. */
export const TERMINAL_PASTE_DEBOUNCE_MS = 450;
/** Bracketed paste ANSI delimiters (xterm / DEC private mode 2004). */
export const TERMINAL_BRACKETED_PASTE_START = "\x1b[200~";
export const TERMINAL_BRACKETED_PASTE_END = "\x1b[201~";

/** Readable font bounds (dp) for mobile terminal auto-fit & adaptive chrome. */
export const TERMINAL_FIT_FONT_MIN_DP = 7;
export const TERMINAL_FIT_FONT_MAX_DP = 16;
/** Minimum fit font size (dp) at which automatic `"fit"` mode stays legible without horizontal scrolling. */
export const TERMINAL_AUTO_FIT_READABLE_MIN_DP = 9.5;
/** Compact viewport height threshold (dp) below which terminal chrome tightens to maximize visible lines. */
export const TERMINAL_COMPACT_HEIGHT_THRESHOLD_DP = 280;
/** Narrow screen width threshold (dp) tightening margins & header padding. */
export const TERMINAL_NARROW_WIDTH_THRESHOLD_DP = 360;

export type TerminalPasteClassification =
  | { readonly kind: "empty" }
  | {
      readonly kind: "direct_safe";
      readonly charCount: number;
      readonly preview: string;
      readonly safePayload: string;
    }
  | {
      readonly kind: "confirm_required";
      readonly reason: "multiline" | "too_long" | "control_chars";
      readonly lineCount: number;
      readonly charCount: number;
      readonly preview: string;
      readonly safePayload: string;
    };

/** Strips embedded bracketed-paste end markers so pasted text can never escape bracketed paste mode. */
export function encodeSafeBracketedPaste(raw: string): string {
  const sanitized = raw.replace(/\x1b\[201~/g, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return `${TERMINAL_BRACKETED_PASTE_START}${sanitized}${TERMINAL_BRACKETED_PASTE_END}`;
}

function makePastePreview(raw: string): string {
  const firstLine = raw.replace(/\r\n/g, "\n").split("\n")[0] ?? "";
  const clean = firstLine.replace(/[\x00-\x1f\x7f]/g, " ").trim();
  if (!clean) return "(空白内容)";
  return clean.length > 48 ? `${clean.slice(0, 47)}…` : clean;
}

/**
 * Classifies clipboard text before pasting into a live mobile terminal:
 * - Empty -> no-op
 * - Multi-line (`\n`/`\r`), dangerous control bytes (`Ctrl+C`/`Ctrl+D`/`ESC`), or >120 chars
 *   -> requires explicit confirmation showing line/char count & preview (prevents accidental execution!)
 * - Clean short single-line -> safe immediate bracketed paste (never appends Enter).
 */
export function classifyTerminalPasteText(raw: string | null | undefined): TerminalPasteClassification {
  if (!raw || raw.length === 0) return { kind: "empty" };
  const normalized = raw.replace(/\r\n/g, "\n");
  const hasNewline = normalized.includes("\n") || normalized.includes("\r");
  const hasControlChars = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(normalized);
  const charCount = normalized.length;
  const lineCount = normalized.split(/\r|\n/).length;
  const preview = makePastePreview(normalized);
  const safePayload = encodeSafeBracketedPaste(normalized);

  if (hasControlChars) {
    return { kind: "confirm_required", reason: "control_chars", lineCount, charCount, preview, safePayload };
  }
  if (hasNewline) {
    return { kind: "confirm_required", reason: "multiline", lineCount, charCount, preview, safePayload };
  }
  if (charCount > TERMINAL_PASTE_DIRECT_MAX_CHARS) {
    return { kind: "confirm_required", reason: "too_long", lineCount, charCount, preview, safePayload };
  }
  return { kind: "direct_safe", charCount, preview, safePayload };
}

/** Debounces accidental double-taps on the quick-paste button. */
export class TerminalPasteTapGuard {
  private lastAcceptedAtMs = 0;
  private readonly cooldownMs: number;

  constructor(cooldownMs = TERMINAL_PASTE_DEBOUNCE_MS) {
    this.cooldownMs = Math.max(0, Math.floor(cooldownMs));
  }

  allow(nowMs = Date.now()): boolean {
    if (this.lastAcceptedAtMs > 0 && nowMs - this.lastAcceptedAtMs < this.cooldownMs) {
      return false;
    }
    this.lastAcceptedAtMs = nowMs;
    return true;
  }

  reset(): void {
    this.lastAcceptedAtMs = 0;
  }
}

export interface MobileTerminalViewportInput {
  readonly containerWidth: number;
  readonly windowWidth: number;
  readonly windowHeight: number;
  readonly keyboardHeight?: number;
  readonly cols: number;
  readonly cellRatio: number;
  readonly padPx: number;
  readonly preferredMode: "fit" | "read" | null;
  readonly userFontSize: number;
}

export interface MobileTerminalViewportLayout {
  readonly mode: "fit" | "read";
  readonly fitFontSize: number;
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly compactChrome: boolean;
  readonly isLandscape: boolean;
  readonly horizontalMarginBase: number;
  readonly headerMinHeight: number;
}

/**
 * Computes responsive mobile terminal sizing across portrait, landscape, narrow screens,
 * and open soft keyboards without relying on a rigid `cols <= 100` heuristic.
 */
export function computeMobileTerminalViewport(
  input: MobileTerminalViewportInput,
): MobileTerminalViewportLayout {
  const safeCols = Math.max(20, Math.floor(Number.isFinite(input.cols) ? input.cols : 80));
  const safeCellRatio = Number.isFinite(input.cellRatio) && input.cellRatio > 0 ? input.cellRatio : 0.6;
  const safeWinW = Math.max(280, Number.isFinite(input.windowWidth) ? input.windowWidth : 390);
  const safeWinH = Math.max(280, Number.isFinite(input.windowHeight) ? input.windowHeight : 844);
  const safeKbH = Math.max(0, Number.isFinite(input.keyboardHeight ?? 0) ? (input.keyboardHeight ?? 0) : 0);
  const availW = Math.max(0, input.containerWidth - input.padPx * 2);
  const availH = Math.max(120, safeWinH - safeKbH);

  const isLandscape = safeWinW > safeWinH;
  const fitFontSize =
    availW > 0
      ? Math.max(
          TERMINAL_FIT_FONT_MIN_DP,
          Math.min(TERMINAL_FIT_FONT_MAX_DP, availW / (safeCols * safeCellRatio)),
        )
      : input.userFontSize;

  const autoMode: "fit" | "read" =
    availW > 0
      ? fitFontSize >= TERMINAL_AUTO_FIT_READABLE_MIN_DP
        ? "fit"
        : "read"
      : safeCols <= 100
        ? "fit"
        : "read";
  const mode = input.preferredMode ?? autoMode;
  const fontSize = mode === "fit" ? fitFontSize : input.userFontSize;
  const lineHeight = Math.round(fontSize * 1.38);
  const compactChrome = safeWinW < TERMINAL_NARROW_WIDTH_THRESHOLD_DP || availH < TERMINAL_COMPACT_HEIGHT_THRESHOLD_DP;
  const horizontalMarginBase = safeWinW < 360 ? 10 : safeWinW < 380 ? 12 : isLandscape ? 12 : 16;
  const headerMinHeight = compactChrome ? 38 : 44;

  return {
    mode,
    fitFontSize,
    fontSize,
    lineHeight,
    compactChrome,
    isLandscape,
    horizontalMarginBase,
    headerMinHeight,
  };
}

/** Computes horizontal scroll target in `"read"` mode keeping the cursor inside a comfortable reading band. */
export function computeTerminalCursorScrollX(opts: {
  cursorCol: number;
  cellWidth: number;
  padPx: number;
  viewportWidth: number;
  currentScrollX?: number;
}): number {
  if (!Number.isFinite(opts.viewportWidth) || opts.viewportWidth <= 0) return 0;
  const cursorPx = Math.max(0, opts.cursorCol) * Math.max(1, opts.cellWidth) + opts.padPx;
  const curX = Math.max(0, opts.currentScrollX ?? 0);
  const leftBand = curX + opts.viewportWidth * 0.15;
  const rightBand = curX + opts.viewportWidth * 0.8;
  if (opts.currentScrollX !== undefined && cursorPx >= leftBand && cursorPx <= rightBand) {
    return curX;
  }
  return Math.max(0, Math.round(cursorPx - opts.viewportWidth * 0.72));
}
