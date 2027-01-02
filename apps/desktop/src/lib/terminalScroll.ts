import type { Terminal as XTerm } from "@xterm/xterm";
import { installXtermMouseDimensionsGuard } from "./terminalMouseGuard";

interface XTermRenderDimensionsLike {
  css?: {
    cell?: { width?: number; height?: number };
    canvas?: { width?: number; height?: number };
  };
}

interface XTermCoreInternals {
  _renderService?: {
    _isPaused?: boolean;
    _needsFullRefresh?: boolean;
    _renderer?: { value?: { dimensions?: XTermRenderDimensionsLike } } | null;
    _charSizeService?: {
      hasValidSize?: boolean;
      measure?: () => void;
    };
    _pausedResizeTask?: {
      flush?: () => void;
    };
    hasRenderer?: () => boolean;
    handleResize?: (cols: number, rows: number) => void;
    _renderRows?: (start: number, end: number) => void;
    dimensions?: XTermRenderDimensionsLike;
  };
  _viewport?: {
    _latestYDisp?: number;
    _sync?: (ydisp?: number) => void;
    scrollToLine?: (line: number, immediate?: boolean) => void;
    _scrollableElement?: {
      getScrollPosition?: () => { scrollTop: number; scrollLeft?: number };
      setScrollPosition?: (position: { scrollTop: number; reuseAnimation?: boolean }) => void;
      getScrollDimensions?: () => { height: number; scrollHeight: number };
    };
  };
  _bufferService?: {
    isUserScrolling?: boolean;
    buffer?: {
      ydisp: number;
      ybase: number;
      lines?: { length: number };
    };
    scrollLines?: (disp: number, suppressScrollEvent?: boolean) => void;
  };
}

/**
 * Unpauses xterm's RenderService synchronously before Frame 0 paints when a hidden `.v3-tab-layer`
 * becomes active (before IntersectionObserver fires asynchronously post-paint), flushing deferred
 * resize/char-size tasks so dimensions and viewport sync can complete immediately.
 */
/**
 * Safely reads xterm.js `RenderService.dimensions` without triggering
 * `TypeError: undefined is not an object (evaluating 'this._renderer.value.dimensions')`
 * when the renderer is unmounted, disposed, or mid-WebGL swap.
 */
export function readSafeXtermRenderDimensions(term: unknown): XTermRenderDimensionsLike | undefined {
  const rs = (term as { _core?: XTermCoreInternals } | null | undefined)?._core?._renderService;
  if (!rs) return undefined;
  try {
    if (typeof rs.hasRenderer === "function" && !rs.hasRenderer()) return undefined;
    if ("_renderer" in rs && !rs._renderer?.value?.dimensions) return undefined;
    return rs.dimensions;
  } catch {
    return undefined;
  }
}

/** Returns true only when xterm's active renderer is attached with readable dimensions (guards `_renderer.value.dimensions` crashes). */
export function hasXtermRendererDims(term: unknown): boolean {
  if (!term) return false;
  const rs = (term as { _core?: XTermCoreInternals })._core?._renderService;
  if (!rs) return true;
  try {
    if (typeof rs.hasRenderer === "function" && !rs.hasRenderer()) return false;
    if ("_renderer" in rs && !rs._renderer?.value?.dimensions) return false;
    return "dimensions" in rs ? Boolean(rs.dimensions) : true;
  } catch {
    return false;
  }
}

export function safeProposeDimensions(
  fit: { proposeDimensions: () => { cols: number; rows: number } | undefined } | null | undefined,
  term: unknown,
): { cols: number; rows: number } | undefined {
  if (!fit || !hasXtermRendererDims(term)) return undefined;
  try { return fit.proposeDimensions(); } catch { return undefined; }
}

export function safeFitTerminal(fit: { fit: () => void } | null | undefined, term: unknown): boolean {
  if (!fit || !hasXtermRendererDims(term)) return false;
  try { fit.fit(); return true; } catch { return false; }
}

export function safeResizeTerminal(term: { resize: (cols: number, rows: number) => void } | null | undefined, cols: number, rows: number): boolean {
  if (!term || cols <= 0 || rows <= 0 || !hasXtermRendererDims(term)) return false;
  try { term.resize(cols, rows); return true; } catch { return false; }
}

/**
 * Safely refreshes visible xterm rows without throwing
 * `TypeError: undefined is not an object (evaluating 'this._renderer.value.dimensions')`
 * when the active renderer is detached, disposed, or mid-WebGL handoff.
 */
export function safeRefreshXterm(
  term: { rows?: number; refresh?: (start: number, end: number) => void } | null | undefined,
  start = 0,
  end?: number,
): boolean {
  installXtermMouseDimensionsGuard(term as Parameters<typeof installXtermMouseDimensionsGuard>[0]);
  if (!term || typeof term.refresh !== "function" || !hasXtermRendererDims(term)) return false;
  const lastRow = end !== undefined ? end : Math.max(0, (term.rows ?? 1) - 1);
  try {
    term.refresh(start, lastRow);
    return true;
  } catch {
    return false;
  }
}

export function wakeTerminalRendererImmediate(term: Pick<XTerm, "cols" | "rows"> | null | undefined): boolean {
  if (!term) return false;
  try {
    const rs = (term as unknown as { _core?: XTermCoreInternals })._core?._renderService;
    if (!rs) return false;
    const wasPaused = Boolean(rs._isPaused);
    const needsFull = Boolean(rs._needsFullRefresh);
    if (wasPaused) {
      rs._isPaused = false;
      if (rs._charSizeService && !rs._charSizeService.hasValidSize) {
        rs._charSizeService.measure?.();
      }
      rs._pausedResizeTask?.flush?.();
    }
    const dims = readSafeXtermRenderDimensions(term);
    const cellH = dims?.css?.cell?.height ?? 0;
    const canvasH = dims?.css?.canvas?.height ?? 0;
    if ((cellH <= 0 || canvasH <= 0) && term.cols > 0 && term.rows > 0) {
      rs.handleResize?.(term.cols, term.rows);
    }
    return wasPaused || needsFull;
  } catch {
    return false;
  }
}

/**
 * Synchronously paints the visible viewport rows (`0..term.rows - 1`) without waiting for xterm's
 * next requestAnimationFrame render debouncer. Used both when waking a hidden tab in useLayoutEffect
 * and right after promoting DomRenderer -> WebglRenderer so no blank white frame appears in between.
 */
export function paintTerminalViewportImmediate(term: Pick<XTerm, "cols" | "rows"> | null | undefined): boolean {
  if (!term) return false;
  try {
    const rs = (term as unknown as { _core?: XTermCoreInternals })._core?._renderService;
    if (!rs || term.rows <= 0 || typeof rs._renderRows !== "function") return false;
    rs._needsFullRefresh = false;
    rs._renderRows(0, Math.max(0, term.rows - 1));
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns true once xterm's active renderer is unpaused and holds non-zero CSS cell/canvas dimensions.
 * While hidden in a `.v3-tab-layer.is-hidden` layer, IntersectionObserver pauses `_renderService` and
 * `detachWebgl` installs a fresh DOM renderer whose `handleResize` stays deferred at 0x0.
 */
export function isTerminalRendererReady(term: Pick<XTerm, "buffer"> | null | undefined): boolean {
  if (!term) return false;
  const rs = (term as unknown as { _core?: XTermCoreInternals })._core?._renderService;
  if (!rs) return true;
  if (rs._isPaused) return false;
  const dims = readSafeXtermRenderDimensions(term);
  const cellH = dims?.css?.cell?.height ?? 0;
  const canvasH = dims?.css?.canvas?.height ?? 0;
  return cellH > 0 && canvasH > 0;
}

/**
 * Immediately synchronizes both xterm's logical `viewportY` and its internal `SmoothScrollableElement`
 * `scrollTop` without smooth-scroll animation, recovering from hidden-tab 0-height clamps where
 * `_latestYDisp` stays equal to `baseY` while `_scrollableElement._state.scrollTop` was clamped to `0`.
 * Returns `false` if the renderer is still paused/unmeasured so the caller can complete on next render.
 */
export function snapTerminalViewportImmediate(
  term: Pick<XTerm, "buffer" | "scrollToLine">,
  stickToBottom = true,
  savedOffsetFromBottom = 0,
): boolean {
  const buf = term.buffer;
  if (buf.active !== buf.normal) return true;
  const baseY = Math.max(0, buf.normal.baseY);
  const targetY = stickToBottom
    ? baseY
    : Math.max(0, Math.min(baseY, baseY - Math.max(0, savedOffsetFromBottom)));

  const core = (term as unknown as { _core?: XTermCoreInternals })._core;
  const bs = core?._bufferService;
  const vp = core?._viewport;

  const syncLogicalBuffer = (): boolean => {
    if (bs && typeof bs.scrollLines === "function") {
      const curY = bs.buffer?.ydisp ?? buf.normal.viewportY;
      if (curY !== targetY) {
        bs.scrollLines(targetY - curY, true);
      }
      bs.isUserScrolling = !stickToBottom && targetY < baseY;
      return curY !== targetY;
    }
    if (buf.normal.viewportY !== targetY) {
      term.scrollToLine(targetY);
      return true;
    }
    return false;
  };

  if (!isTerminalRendererReady(term)) {
    syncLogicalBuffer();
    return false;
  }

  if (vp) {
    // Sync Scrollable dimensions before touching viewportY so stale 0-height state cannot clamp to 0.
    vp._latestYDisp = undefined;
    vp._sync?.(targetY);
  }
  const moved = syncLogicalBuffer();
  if (bs && moved) {
    safeRefreshXterm(term as unknown as { refresh?: (start: number, end: number) => void; rows?: number });
  }
  if (vp) {
    vp._latestYDisp = undefined;
    vp._sync?.(targetY);
    vp.scrollToLine?.(targetY, true);
  }
  return true;
}

export interface StickyScrollState {
  wasAtBottom: boolean;
  savedOffsetFromBottom: number;
}

export interface ReconcileStickyInput {
  prev: StickyScrollState;
  isAltBuffer: boolean;
  baseY: number;
  viewportY: number;
  hasUserScrollUpIntent: boolean;
  hasUserScrollAdjustIntent: boolean;
  /** When false, only exact `viewportY >= baseY` re-arms `wasAtBottom` (never cancels wheel inertia at `baseY - 1`). */
  allowNearBottomSnap?: boolean;
}

export interface ReconcileStickyResult extends StickyScrollState {
  shouldSnapToBottom: boolean;
}

/**
 * Reconciles sticky bottom scroll tracking without letting passive programmatic reflows,
 * hidden-tab clamps, or renderer swaps poison `wasAtBottom` into scrolling to the top,
 * while immediately honoring explicit user upward scrolls even on the very first line (`baseY - 1`).
 */
export function reconcileTerminalBottomSticky(input: ReconcileStickyInput): ReconcileStickyResult {
  if (input.isAltBuffer) {
    return { wasAtBottom: true, savedOffsetFromBottom: 0, shouldSnapToBottom: false };
  }
  const safeBaseY = Math.max(0, input.baseY);
  const safeViewportY = Math.max(0, Math.min(safeBaseY, input.viewportY));
  const atExactBottom = safeViewportY >= safeBaseY;
  const nearBottom = safeViewportY >= safeBaseY - 1;

  if (input.prev.wasAtBottom) {
    if (atExactBottom) {
      return {
        wasAtBottom: true,
        savedOffsetFromBottom: 0,
        shouldSnapToBottom: false,
      };
    }
    if (input.hasUserScrollUpIntent) {
      return {
        wasAtBottom: false,
        savedOffsetFromBottom: Math.max(1, safeBaseY - safeViewportY),
        shouldSnapToBottom: false,
      };
    }
    // Programmatic resize reflow, hidden-tab clamp, or multi-line TUI rewrite — stay pinned to bottom!
    return {
      wasAtBottom: true,
      savedOffsetFromBottom: 0,
      shouldSnapToBottom: true,
    };
  }

  const allowNear = input.allowNearBottomSnap !== false;
  if (atExactBottom || (allowNear && nearBottom && !input.hasUserScrollUpIntent && input.hasUserScrollAdjustIntent)) {
    return {
      wasAtBottom: true,
      savedOffsetFromBottom: 0,
      shouldSnapToBottom: safeViewportY < safeBaseY,
    };
  }
  if (input.hasUserScrollAdjustIntent) {
    return {
      wasAtBottom: false,
      savedOffsetFromBottom: Math.max(1, safeBaseY - safeViewportY),
      shouldSnapToBottom: false,
    };
  }
  if (safeViewportY === 0 && input.prev.savedOffsetFromBottom < safeBaseY - 5) {
    return {
      wasAtBottom: false,
      savedOffsetFromBottom: input.prev.savedOffsetFromBottom,
      shouldSnapToBottom: false,
    };
  }
  return {
    wasAtBottom: false,
    savedOffsetFromBottom: Math.max(1, safeBaseY - safeViewportY),
    shouldSnapToBottom: false,
  };
}

/**
 * Returns true when a bottom-pinned normal-buffer terminal has drifted from `baseY`
 * or its internal `SmoothScrollableElement` dimensions/position fell out of sync.
 * Avoids redundant double `_sync` + `scrollToLine` calls on steady-state in-place redraws.
 */
export function needsTerminalBottomSnap(term: Pick<XTerm, "buffer"> | null | undefined): boolean {
  if (!term) return false;
  const buf = term.buffer;
  if (buf.active !== buf.normal) return false;
  const baseY = Math.max(0, buf.normal.baseY);
  if (buf.normal.viewportY !== baseY) return true;
  if (!isTerminalRendererReady(term)) return false;

  const core = (term as unknown as { _core?: XTermCoreInternals })._core;
  const scrollable = core?._viewport?._scrollableElement;
  const cellH = readSafeXtermRenderDimensions(term)?.css?.cell?.height ?? 0;
  if (!scrollable || cellH <= 0) return true;

  const pos = scrollable.getScrollPosition?.();
  const dims = scrollable.getScrollDimensions?.();
  if (!pos || !dims) return true;

  const expectedTop = baseY * cellH;
  const maxScrollTop = Math.max(0, dims.scrollHeight - dims.height);
  const roundingTolerancePx = Math.max(2, Math.ceil(cellH * 0.25));
  const atScrollableBottom = Math.abs(pos.scrollTop - maxScrollTop) <= roundingTolerancePx;
  if (!atScrollableBottom && Math.abs(pos.scrollTop - expectedTop) > roundingTolerancePx) return true;

  const lineCount = core?._bufferService?.buffer?.lines?.length ?? buf.normal.length;
  if (typeof lineCount === "number" && lineCount > 0) {
    const expectedScrollH = Math.round(lineCount * cellH);
    if (Math.abs(dims.scrollHeight - expectedScrollH) > Math.max(2, Math.floor(cellH * 0.5))) return true;
  }
  return false;
}

const MOUSE_REPORT_SEQ_RE = /^(?:\x1b\[<[0-9;]+[Mm]|\x1b\[M[\s\S]{3})+$/;
const TERMINAL_FOCUS_REPORT_RE = /^(?:\x1b\[[IO])+$/;
const TERMINAL_DA_REPORT_RE = /^\x1b\[[?>=][0-9;]*c$/;
const TERMINAL_WIN_SIZE_REPORT_RE = /^\x1b\[(?:4|6|8);[0-9]+;[0-9]+t$/;
const TERMINAL_OSC_COLOR_REPORT_RE = /^\x1b\](?:10|11|12);rgb:[^\x07\x1b]+(?:\x07|\x1b\\)$/;
const TERMINAL_BARE_MODIFIER_KEYS: ReadonlySet<string> = new Set([
  "Meta",
  "Control",
  "Alt",
  "Shift",
]);

/** Matches SGR (`ESC[<...M/m`) and X10/VT200 (`ESC[M...`) mouse tracking escape sequences. */
export function isTerminalMouseReport(data: string): boolean {
  return MOUSE_REPORT_SEQ_RE.test(data);
}

/**
 * Matches non-user terminal protocol replies (DECSET 1004 focus in/out, DA1/DA2, CSI 4/6/8 t
 * window/cell metrics, and OSC 10/11/12 color replies) emitted automatically by xterm `onData`.
 * Forwarding these must preserve the user's current scrollback viewport instead of snapping to bottom.
 */
export function isTerminalNonInputReport(data: string): boolean {
  return (
    TERMINAL_FOCUS_REPORT_RE.test(data) ||
    TERMINAL_DA_REPORT_RE.test(data) ||
    TERMINAL_WIN_SIZE_REPORT_RE.test(data) ||
    TERMINAL_OSC_COLOR_REPORT_RE.test(data)
  );
}

/**
 * Returns true for bare modifier key events (`Meta`, `Control`, `Alt`, `Shift`) that never emit
 * PTY input bytes and must not trigger xterm `_keyDown`/`_keyUp` scroll-to-bottom or focus side effects.
 */
export function isTerminalBareModifierKey(e: { key?: string }): boolean {
  return Boolean(e.key && TERMINAL_BARE_MODIFIER_KEYS.has(e.key));
}

/**
 * Focuses an xterm instance without letting the browser scroll the enclosing viewport toward
 * `.xterm-helper-textarea` (important when Cmd+Clicking file links while scrolled up).
 */
export function focusTerminalWithoutScroll(
  term: { textarea?: Pick<HTMLTextAreaElement, "focus"> | null; focus: () => void } | null | undefined,
): void {
  if (!term) return;
  if (term.textarea) {
    term.textarea.focus({ preventScroll: true });
  } else {
    term.focus();
  }
}

export interface TerminalWheelEventLike {
  deltaX: number;
  deltaY: number;
  deltaMode: number;
  wheelDeltaY?: number;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
}

export interface TerminalWheelControllerOptions {
  now?: () => number;
  requestFrame?: (cb: (ts: number) => void) => number;
  cancelFrame?: (id: number) => void;
  discreteAnimMs?: number;
}

export interface NormalWheelResult {
  handled: boolean;
  direction: "up" | "down" | "none";
  animated: boolean;
}

const TRACKPAD_RECENT_WINDOW_MS = 350;
const ALT_WHEEL_IDLE_RESET_MS = 180;
const DEFAULT_DISCRETE_ANIM_MS = 95;
const DOM_DELTA_PIXEL = 0;
const DOM_DELTA_LINE = 1;
const DOM_DELTA_PAGE = 2;

function hasTrackpadSignature(e: TerminalWheelEventLike): boolean {
  if (e.deltaMode !== DOM_DELTA_PIXEL) return false;
  if (e.deltaX !== 0) return true;
  if (!Number.isInteger(e.deltaY)) return true;
  if (Math.abs(e.deltaY) < 16) return true;
  if (typeof e.wheelDeltaY === "number" && e.wheelDeltaY !== 0 && Math.abs(e.wheelDeltaY) % 120 !== 0) {
    return true;
  }
  return false;
}

function isDiscreteMouseWheel(e: TerminalWheelEventLike, recentTrackpad: boolean): boolean {
  if (recentTrackpad) return false;
  if (e.deltaMode === DOM_DELTA_LINE || e.deltaMode === DOM_DELTA_PAGE) return true;
  return (
    typeof e.wheelDeltaY === "number" &&
    e.wheelDeltaY !== 0 &&
    Math.abs(e.wheelDeltaY) % 120 === 0 &&
    Math.abs(e.deltaY) >= 16
  );
}

function resolveWheelDeltaPx(
  e: TerminalWheelEventLike,
  cellHeight: number,
  viewportHeight: number,
  scrollSensitivity = 1,
  fastScrollSensitivity = 5,
): number {
  let px: number;
  if (e.deltaMode === DOM_DELTA_LINE) {
    px = e.deltaY * cellHeight;
  } else if (e.deltaMode === DOM_DELTA_PAGE) {
    px = e.deltaY * Math.max(cellHeight, viewportHeight);
  } else {
    px = e.deltaY;
  }
  const sens = scrollSensitivity > 0 ? scrollSensitivity : 1;
  const mult = e.altKey && fastScrollSensitivity > 0 ? sens * fastScrollSensitivity : sens;
  return px * mult;
}

/**
 * Handles smooth, floating-point normal-buffer wheel scrolling on xterm v6's `SmoothScrollableElement`
 * (avoiding xterm's legacy `wheelDeltaY` + away-from-zero `Math.ceil`/`Math.floor` quantization on
 * macOS trackpads while smoothly easing discrete notched mouse-wheel clicks) and accumulates
 * sub-row deltas cleanly for alternate-screen fallback scrolling.
 */
export function createTerminalWheelController(options: TerminalWheelControllerOptions = {}) {
  const getNow = options.now ?? (() => (typeof performance !== "undefined" ? performance.now() : Date.now()));
  const reqFrame =
    options.requestFrame ??
    ((cb: (ts: number) => void) => (typeof requestAnimationFrame === "function" ? requestAnimationFrame(cb) : 0));
  const canFrame =
    options.cancelFrame ??
    ((id: number) => {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(id);
    });
  const animDurationMs = Math.max(0, options.discreteAnimMs ?? DEFAULT_DISCRETE_ANIM_MS);

  let lastTrackpadAt = -Infinity;
  let animRaf = 0;
  let animStartAt = 0;
  let animFrom = 0;
  let animTarget = 0;
  let animTerm: Pick<XTerm, "buffer" | "options"> | null = null;
  let animOnStepUp: (() => void) | null = null;

  let altRemainder = 0;
  let altLastAt = -Infinity;
  let altLastSign = 0;

  const cancelAnimation = () => {
    if (animRaf) {
      canFrame(animRaf);
      animRaf = 0;
    }
    animTerm = null;
    animOnStepUp = null;
  };

  const applyScrollTop = (
    term: Pick<XTerm, "buffer" | "options">,
    scrollTop: number,
  ): boolean => {
    const scrollable = (term as unknown as { _core?: XTermCoreInternals })._core?._viewport?._scrollableElement;
    if (!scrollable || typeof scrollable.setScrollPosition !== "function") return false;
    scrollable.setScrollPosition({ scrollTop, reuseAnimation: false });
    return true;
  };

  const stepAnimation = (ts: number) => {
    animRaf = 0;
    const term = animTerm;
    if (!term || term.buffer.active !== term.buffer.normal || !isTerminalRendererReady(term)) {
      cancelAnimation();
      return;
    }
    const elapsed = Math.max(0, ts - animStartAt);
    const t = animDurationMs > 0 ? Math.min(1, elapsed / animDurationMs) : 1;
    const eased = 1 - Math.pow(1 - t, 3);
    const nextTop = animFrom + (animTarget - animFrom) * eased;
    if (animTarget < animFrom) {
      animOnStepUp?.();
    }
    if (!applyScrollTop(term, nextTop) || t >= 1) {
      cancelAnimation();
      return;
    }
    animRaf = reqFrame(stepAnimation);
  };

  const handleNormalWheel = (
    term: Pick<XTerm, "buffer" | "options">,
    e: TerminalWheelEventLike,
    onStepUp?: () => void,
  ): NormalWheelResult => {
    // Only ctrlKey is trackpad pinch-to-zoom; metaKey (macOS Command) is held during Cmd+Scroll/Cmd+Click link jumps.
    if (e.ctrlKey) return { handled: false, direction: "none", animated: false };
    if (e.deltaY === 0 || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      return { handled: false, direction: "none", animated: false };
    }
    const direction: "up" | "down" = e.deltaY < 0 ? "up" : "down";
    if (term.buffer.active !== term.buffer.normal || !isTerminalRendererReady(term)) {
      cancelAnimation();
      return { handled: false, direction, animated: false };
    }

    const core = (term as unknown as { _core?: XTermCoreInternals })._core;
    const vp = core?._viewport;
    const scrollable = vp?._scrollableElement;
    if (
      !scrollable ||
      typeof scrollable.getScrollPosition !== "function" ||
      typeof scrollable.setScrollPosition !== "function" ||
      typeof scrollable.getScrollDimensions !== "function"
    ) {
      cancelAnimation();
      return { handled: false, direction, animated: false };
    }

    let dims = scrollable.getScrollDimensions();
    if (dims.height <= 0 || dims.scrollHeight <= 0) {
      vp?._sync?.();
      dims = scrollable.getScrollDimensions();
    }
    const renderDims = readSafeXtermRenderDimensions(term);
    const cellH = renderDims?.css?.cell?.height ?? 16;
    const viewportH = dims.height > 0 ? dims.height : (renderDims?.css?.canvas?.height ?? cellH * 24);
    const maxTop = Math.max(0, dims.scrollHeight - dims.height);
    const now = getNow();

    if (hasTrackpadSignature(e)) {
      lastTrackpadAt = now;
    }
    const recentTrackpad = now - lastTrackpadAt <= TRACKPAD_RECENT_WINDOW_MS;
    const discrete = isDiscreteMouseWheel(e, recentTrackpad);
    const deltaPx = resolveWheelDeltaPx(
      e,
      cellH > 0 ? cellH : 16,
      viewportH,
      term.options?.scrollSensitivity ?? 1,
      term.options?.fastScrollSensitivity ?? 5,
    );

    const curTop = scrollable.getScrollPosition().scrollTop;
    const baseTop = animRaf && animTerm === term ? animTarget : curTop;
    const nextTop = Math.max(0, Math.min(maxTop, baseTop + deltaPx));

    if (!discrete || animDurationMs <= 0 || Math.abs(nextTop - curTop) < 1) {
      cancelAnimation();
      if (Math.abs(nextTop - curTop) > 1e-4) {
        scrollable.setScrollPosition({ scrollTop: nextTop, reuseAnimation: false });
      }
      return { handled: true, direction, animated: false };
    }

    animTerm = term;
    animFrom = curTop;
    animTarget = nextTop;
    animStartAt = now;
    animOnStepUp = onStepUp ?? null;
    if (!animRaf) {
      animRaf = reqFrame(stepAnimation);
      if (!animRaf) {
        // Environment without RAF support falls back immediately.
        cancelAnimation();
        scrollable.setScrollPosition({ scrollTop: nextTop, reuseAnimation: false });
        return { handled: true, direction, animated: false };
      }
    }
    return { handled: true, direction, animated: true };
  };

  const consumeAltWheelTicks = (e: TerminalWheelEventLike, cellHeight: number): number => {
    if (e.ctrlKey) return 0;
    if (e.deltaY === 0 || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return 0;
    const now = getNow();
    const sign = e.deltaY < 0 ? -1 : 1;
    if (now - altLastAt > ALT_WHEEL_IDLE_RESET_MS || (altLastSign !== 0 && altLastSign !== sign)) {
      altRemainder = 0;
    }
    altLastAt = now;
    altLastSign = sign;

    const unitPx = Math.max(18, Math.round((cellHeight > 0 ? cellHeight : 16) * 1.5));
    const deltaPx = resolveWheelDeltaPx(e, cellHeight > 0 ? cellHeight : 16, unitPx * 10, 1, 5);
    altRemainder += deltaPx / unitPx;
    const rawTicks = Math.trunc(altRemainder);
    if (rawTicks === 0) return 0;
    altRemainder -= rawTicks;
    return Math.max(-5, Math.min(5, rawTicks));
  };

  const resetAltAccumulator = () => {
    altRemainder = 0;
    altLastSign = 0;
    altLastAt = -Infinity;
  };

  const dispose = () => {
    cancelAnimation();
    resetAltAccumulator();
  };

  return {
    handleNormalWheel,
    consumeAltWheelTicks,
    cancelAnimation,
    resetAltAccumulator,
    dispose,
  };
}

/**
 * Measures CSS cell width & height from xterm's authoritative `RenderService.dimensions.css.cell`
 * (matching `@xterm/addon-fit`). Falls back to `.xterm-screen` division only when RenderService
 * metrics are unavailable AND the ratio stays within sane bounds for the configured fontSize,
 * preventing stale pre-resize DOM dimensions (e.g. default 80x24 divided by 175x41) from poisoning
 * `cellSizeRef` and triggering `368x71` / `84x24` layout jumps.
 */
export function measureTerminalCellCss(
  hostEl: Pick<HTMLElement, "querySelector"> | null | undefined,
  term: Pick<XTerm, "cols" | "rows" | "options">,
): [number, number] {
  const cell = readSafeXtermRenderDimensions(term)?.css?.cell;
  if (
    cell &&
    typeof cell.width === "number" &&
    Number.isFinite(cell.width) &&
    cell.width > 0 &&
    typeof cell.height === "number" &&
    Number.isFinite(cell.height) &&
    cell.height > 0
  ) {
    return [cell.width, cell.height];
  }

  const fs = typeof term.options?.fontSize === "number" && term.options.fontSize > 0 ? term.options.fontSize : 14;
  const lh = typeof term.options?.lineHeight === "number" && term.options.lineHeight > 0 ? term.options.lineHeight : 1.15;
  const estW = Math.max(5, fs * 0.6);
  const estH = Math.max(10, fs * lh);

  const screen = hostEl?.querySelector<HTMLElement>(".xterm-screen");
  if (screen && term.cols > 0 && term.rows > 0 && screen.clientWidth > 0 && screen.clientHeight > 0) {
    const domW = screen.clientWidth / term.cols;
    const domH = screen.clientHeight / term.rows;
    const widthSane = domW >= fs * 0.38 && domW <= fs * 1.15;
    const heightSane = domH >= fs * 0.8 && domH <= fs * lh * 1.6;
    if (widthSane && heightSane) {
      return [domW, domH];
    }
  }
  return [estW, estH];
}

/**
 * Computes vertical centering margin ONLY for true sub-row slack (`1 < spare < cellHeight`,
 * i.e. at most half a row). Large multi-row differences caused by transient resizes or stale
 * `.xterm-screen` DOM heights return `0` so the terminal is never pushed down by ~180px and clipped.
 */
export function computeVerticalCenterMarginPx(
  hostHeight: number,
  screenHeight: number,
  termRows: number,
  cellHeight: number,
): number {
  if (hostHeight <= 0 || termRows <= 0) return 0;
  const validCellH = Number.isFinite(cellHeight) && cellHeight > 0 ? cellHeight : 0;
  const expectedH = validCellH > 0 ? Math.round(termRows * validCellH) : 0;
  const effectiveScreenH =
    screenHeight > 0 && validCellH > 0 && Math.abs(screenHeight - expectedH) <= validCellH
      ? screenHeight
      : expectedH > 0
        ? expectedH
        : screenHeight;
  if (effectiveScreenH <= 0) return 0;
  const spare = hostHeight - effectiveScreenH;
  const maxSubRowSlack = validCellH > 0 ? validCellH : 20;
  if (spare <= 1 || spare >= maxSubRowSlack) return 0;
  return Math.floor(spare / 2);
}

/**
 * Returns the usable terminal content width for `proposeGridFast`, matching `@xterm/addon-fit`
 * by reserving xterm v6's vertical scrollbar gutter (`overviewRuler.width || 14`) when scrollback > 0.
 */
export function resolveLiveResizeContentWidth(
  hostWidth: number,
  term: Pick<XTerm, "options">,
): number {
  if (hostWidth <= 0) return 0;
  const scrollback = term.options?.scrollback ?? 0;
  const scrollbarW = scrollback === 0 ? 0 : term.options?.overviewRuler?.width || 14;
  return Math.max(0, hostWidth - scrollbarW);
}
