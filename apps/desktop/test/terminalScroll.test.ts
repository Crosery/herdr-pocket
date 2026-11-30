import assert from "node:assert/strict";
import { test } from "node:test";
import {
  computeVerticalCenterMarginPx,
  createTerminalWheelController,
  isTerminalMouseReport,
  isTerminalRendererReady,
  measureTerminalCellCss,
  needsTerminalBottomSnap,
  reconcileTerminalBottomSticky,
  resolveLiveResizeContentWidth,
  snapTerminalViewportImmediate,
} from "../src/lib/terminalScroll.ts";

function makeMockTerm({
  baseY = 240,
  viewportY = 240,
  alt = false,
  isPaused = false,
  hasRenderer = true,
  cellHeight = 18,
  canvasHeight = 720,
  initialLatestYDisp = viewportY as number | undefined,
  withBufferService = false,
  isUserScrolling = false,
} = {}) {
  const calls: Array<{ op: string; args: unknown[] }> = [];
  const normalBuf = {
    get baseY() {
      return baseY;
    },
    get viewportY() {
      return viewportY;
    },
    get ydisp() {
      return viewportY;
    },
    set ydisp(v: number) {
      viewportY = v;
    },
    get ybase() {
      return baseY;
    },
  };
  const altBuf = {
    get baseY() {
      return 0;
    },
    get viewportY() {
      return 0;
    },
  };
  const viewport = {
    _latestYDisp: initialLatestYDisp,
    _sync(y?: number) {
      calls.push({ op: "_sync", args: [y] });
      viewport._latestYDisp = y ?? viewportY;
    },
    scrollToLine(line: number, immediate?: boolean) {
      calls.push({ op: "vp.scrollToLine", args: [line, immediate] });
      if (immediate) viewport._latestYDisp = line;
    },
  };
  const bufferService = {
    isUserScrolling,
    buffer: normalBuf,
    scrollLines(disp: number, suppressScrollEvent?: boolean) {
      calls.push({ op: "bs.scrollLines", args: [disp, suppressScrollEvent] });
      viewportY = Math.max(0, Math.min(baseY, viewportY + disp));
    },
  };
  const term = {
    rows: 40,
    buffer: {
      normal: normalBuf,
      alternate: altBuf,
      active: alt ? altBuf : normalBuf,
    },
    scrollToLine(line: number) {
      calls.push({ op: "term.scrollToLine", args: [line] });
      viewportY = line;
    },
    refresh(start: number, end: number) {
      calls.push({ op: "term.refresh", args: [start, end] });
    },
    _core: {
      _renderService: {
        _isPaused: isPaused,
        hasRenderer: () => hasRenderer,
        dimensions: {
          css: {
            cell: { height: cellHeight },
            canvas: { height: canvasHeight },
          },
        },
      },
      _viewport: viewport,
      ...(withBufferService ? { _bufferService: bufferService } : {}),
    },
  };
  return { term, calls, getViewportY: () => viewportY, viewport, bufferService };
}

test("isTerminalRendererReady rejects paused or 0-height hidden renderers", () => {
  assert.equal(isTerminalRendererReady(null), false);
  assert.equal(isTerminalRendererReady(makeMockTerm().term as never), true);
  assert.equal(isTerminalRendererReady(makeMockTerm({ isPaused: true }).term as never), false);
  assert.equal(isTerminalRendererReady(makeMockTerm({ hasRenderer: false }).term as never), false);
  assert.equal(isTerminalRendererReady(makeMockTerm({ cellHeight: 0 }).term as never), false);
  assert.equal(isTerminalRendererReady(makeMockTerm({ canvasHeight: 0 }).term as never), false);
});

test("snapTerminalViewportImmediate recovers 0-clamped Scrollable even when viewportY already equals baseY", () => {
  const { term, calls, getViewportY } = makeMockTerm({ baseY: 320, viewportY: 320, initialLatestYDisp: 320 });
  const ok = snapTerminalViewportImmediate(term as never, true, 0);
  assert.equal(ok, true);
  assert.equal(getViewportY(), 320);
  assert.deepEqual(calls, [
    { op: "_sync", args: [320] },
    { op: "_sync", args: [320] },
    { op: "vp.scrollToLine", args: [320, true] },
  ]);
});

test("snapTerminalViewportImmediate restores user scroll offset from bottom when not sticking to bottom", () => {
  const { term, calls, getViewportY } = makeMockTerm({ baseY: 300, viewportY: 0, initialLatestYDisp: 0 });
  const ok = snapTerminalViewportImmediate(term as never, false, 45);
  assert.equal(ok, true);
  assert.equal(getViewportY(), 255);
  assert.deepEqual(calls, [
    { op: "_sync", args: [255] },
    { op: "term.scrollToLine", args: [255] },
    { op: "_sync", args: [255] },
    { op: "vp.scrollToLine", args: [255, true] },
  ]);
});

test("snapTerminalViewportImmediate defers cleanly when renderer is paused or 0-height", () => {
  const { term, calls, getViewportY } = makeMockTerm({
    baseY: 180,
    viewportY: 0,
    isPaused: true,
    canvasHeight: 0,
  });
  const ok = snapTerminalViewportImmediate(term as never, true, 0);
  assert.equal(ok, false);
  assert.equal(getViewportY(), 180);
  assert.deepEqual(calls, [{ op: "term.scrollToLine", args: [180] }]);
});

test("snapTerminalViewportImmediate treats alternate screen buffer as a safe no-op", () => {
  const { term, calls } = makeMockTerm({ alt: true });
  assert.equal(snapTerminalViewportImmediate(term as never, true, 0), true);
  assert.deepEqual(calls, []);
});

test("snapTerminalViewportImmediate uses _bufferService on paused renderer without smooth term.scrollToLine", () => {
  const { term, calls, getViewportY, bufferService } = makeMockTerm({
    baseY: 300,
    viewportY: 120,
    isPaused: true,
    canvasHeight: 0,
    withBufferService: true,
    isUserScrolling: true,
  });
  const ok = snapTerminalViewportImmediate(term as never, true, 0);
  assert.equal(ok, false);
  assert.equal(getViewportY(), 300);
  assert.equal(bufferService.isUserScrolling, false);
  assert.deepEqual(calls, [{ op: "bs.scrollLines", args: [180, true] }]);
});

test("snapTerminalViewportImmediate sets isUserScrolling based on stickToBottom on ready renderer", () => {
  const { term, calls, getViewportY, bufferService } = makeMockTerm({
    baseY: 400,
    viewportY: 400,
    withBufferService: true,
    isUserScrolling: false,
  });
  assert.equal(snapTerminalViewportImmediate(term as never, false, 35), true);
  assert.equal(getViewportY(), 365);
  assert.equal(bufferService.isUserScrolling, true);
  assert.deepEqual(calls, [
    { op: "_sync", args: [365] },
    { op: "bs.scrollLines", args: [-35, true] },
    { op: "term.refresh", args: [0, 39] },
    { op: "_sync", args: [365] },
    { op: "vp.scrollToLine", args: [365, true] },
  ]);

  calls.length = 0;
  assert.equal(snapTerminalViewportImmediate(term as never, true, 0), true);
  assert.equal(getViewportY(), 400);
  assert.equal(bufferService.isUserScrolling, false);
  assert.deepEqual(calls, [
    { op: "_sync", args: [400] },
    { op: "bs.scrollLines", args: [35, true] },
    { op: "term.refresh", args: [0, 39] },
    { op: "_sync", args: [400] },
    { op: "vp.scrollToLine", args: [400, true] },
  ]);
});

test("reconcileTerminalBottomSticky resists programmatic clamps and honors real user scroll", () => {
  // Programmatic reflow or clamp leaves viewportY < baseY while user did not scroll up.
  assert.deepEqual(
    reconcileTerminalBottomSticky({
      prev: { wasAtBottom: true, savedOffsetFromBottom: 0 },
      isAltBuffer: false,
      baseY: 500,
      viewportY: 0,
      hasUserScrollUpIntent: false,
      hasUserScrollAdjustIntent: false,
    }),
    { wasAtBottom: true, savedOffsetFromBottom: 0, shouldSnapToBottom: true },
  );

  // Explicit user upward scroll unsticks cleanly and records offset.
  assert.deepEqual(
    reconcileTerminalBottomSticky({
      prev: { wasAtBottom: true, savedOffsetFromBottom: 0 },
      isAltBuffer: false,
      baseY: 500,
      viewportY: 440,
      hasUserScrollUpIntent: true,
      hasUserScrollAdjustIntent: true,
    }),
    { wasAtBottom: false, savedOffsetFromBottom: 60, shouldSnapToBottom: false },
  );

  // Streaming output while scrolled up adjusts savedOffsetFromBottom to track the user's line.
  assert.deepEqual(
    reconcileTerminalBottomSticky({
      prev: { wasAtBottom: false, savedOffsetFromBottom: 60 },
      isAltBuffer: false,
      baseY: 510,
      viewportY: 440,
      hasUserScrollUpIntent: false,
      hasUserScrollAdjustIntent: false,
    }),
    { wasAtBottom: false, savedOffsetFromBottom: 70, shouldSnapToBottom: false },
  );

  // Sudden viewportY === 0 clamp without user intent while scrolled up preserves previous offset.
  assert.deepEqual(
    reconcileTerminalBottomSticky({
      prev: { wasAtBottom: false, savedOffsetFromBottom: 60 },
      isAltBuffer: false,
      baseY: 500,
      viewportY: 0,
      hasUserScrollUpIntent: false,
      hasUserScrollAdjustIntent: false,
    }),
    { wasAtBottom: false, savedOffsetFromBottom: 60, shouldSnapToBottom: false },
  );

  // Scrolling back within 1 line of baseY restores sticky bottom tracking.
  assert.deepEqual(
    reconcileTerminalBottomSticky({
      prev: { wasAtBottom: false, savedOffsetFromBottom: 60 },
      isAltBuffer: false,
      baseY: 500,
      viewportY: 499,
      hasUserScrollUpIntent: false,
      hasUserScrollAdjustIntent: true,
    }),
    { wasAtBottom: true, savedOffsetFromBottom: 0, shouldSnapToBottom: true },
  );

  // Fine-grained 1-line trackpad scroll up from the bottom unsticks immediately instead of snapping back.
  assert.deepEqual(
    reconcileTerminalBottomSticky({
      prev: { wasAtBottom: true, savedOffsetFromBottom: 0 },
      isAltBuffer: false,
      baseY: 500,
      viewportY: 499,
      hasUserScrollUpIntent: true,
      hasUserScrollAdjustIntent: true,
    }),
    { wasAtBottom: false, savedOffsetFromBottom: 1, shouldSnapToBottom: false },
  );

  // Staying paused 1 line above bottom while reading is not yanked back to baseY by passive redraws.
  assert.deepEqual(
    reconcileTerminalBottomSticky({
      prev: { wasAtBottom: false, savedOffsetFromBottom: 1 },
      isAltBuffer: false,
      baseY: 500,
      viewportY: 499,
      hasUserScrollUpIntent: false,
      hasUserScrollAdjustIntent: false,
    }),
    { wasAtBottom: false, savedOffsetFromBottom: 1, shouldSnapToBottom: false },
  );

  // Reaching exact baseY always re-attaches sticky bottom tracking even without active adjust intent.
  assert.deepEqual(
    reconcileTerminalBottomSticky({
      prev: { wasAtBottom: false, savedOffsetFromBottom: 1 },
      isAltBuffer: false,
      baseY: 500,
      viewportY: 500,
      hasUserScrollUpIntent: false,
      hasUserScrollAdjustIntent: false,
    }),
    { wasAtBottom: true, savedOffsetFromBottom: 0, shouldSnapToBottom: false },
  );
});

function makeScrollableMockTerm({
  baseY = 200,
  viewportY = 200,
  rows = 40,
  cellHeight = 18,
  alt = false,
  scrollTop = viewportY * cellHeight,
  scrollHeight = (baseY + rows) * cellHeight,
  height = rows * cellHeight,
} = {}) {
  let curTop = scrollTop;
  let curScrollH = scrollHeight;
  let curH = height;
  const setPositions: Array<{ scrollTop: number; reuseAnimation?: boolean }> = [];
  let syncCalls = 0;

  const normalBuf = {
    get baseY() {
      return baseY;
    },
    get viewportY() {
      return viewportY;
    },
    get length() {
      return baseY + rows;
    },
  };
  const altBuf = {
    baseY: 0,
    viewportY: 0,
    length: rows,
  };
  const term = {
    rows,
    options: { scrollSensitivity: 1, fastScrollSensitivity: 5 },
    buffer: {
      normal: normalBuf,
      alternate: altBuf,
      active: alt ? altBuf : normalBuf,
    },
    _core: {
      _renderService: {
        _isPaused: false,
        hasRenderer: () => true,
        dimensions: {
          css: {
            cell: { height: cellHeight },
            canvas: { height: rows * cellHeight },
          },
        },
      },
      _bufferService: {
        buffer: {
          ydisp: viewportY,
          ybase: baseY,
          lines: { length: baseY + rows },
        },
      },
      _viewport: {
        _sync() {
          syncCalls += 1;
          curH = rows * cellHeight;
          curScrollH = (baseY + rows) * cellHeight;
        },
        _scrollableElement: {
          getScrollPosition: () => ({ scrollTop: curTop }),
          getScrollDimensions: () => ({ height: curH, scrollHeight: curScrollH }),
          setScrollPosition(pos: { scrollTop: number; reuseAnimation?: boolean }) {
            setPositions.push(pos);
            curTop = Math.max(0, Math.min(Math.max(0, curScrollH - curH), pos.scrollTop));
            viewportY = Math.round(curTop / cellHeight);
          },
        },
      },
    },
  };
  return {
    term,
    setPositions,
    getScrollTop: () => curTop,
    getViewportY: () => viewportY,
    getSyncCalls: () => syncCalls,
  };
}

test("needsTerminalBottomSnap skips redundant snaps when aligned and detects drift or height changes", () => {
  const aligned = makeScrollableMockTerm({ baseY: 200, viewportY: 200, rows: 40, cellHeight: 18 });
  assert.equal(needsTerminalBottomSnap(aligned.term as never), false);

  const driftedLogical = makeScrollableMockTerm({ baseY: 200, viewportY: 198, rows: 40, cellHeight: 18 });
  assert.equal(needsTerminalBottomSnap(driftedLogical.term as never), true);

  const clampedScrollTop = makeScrollableMockTerm({
    baseY: 200,
    viewportY: 200,
    rows: 40,
    cellHeight: 18,
    scrollTop: 0,
  });
  assert.equal(needsTerminalBottomSnap(clampedScrollTop.term as never), true);

  const staleScrollHeight = makeScrollableMockTerm({
    baseY: 200,
    viewportY: 200,
    rows: 40,
    cellHeight: 18,
    scrollHeight: 200 * 18,
  });
  assert.equal(needsTerminalBottomSnap(staleScrollHeight.term as never), true);

  const altTerm = makeScrollableMockTerm({ alt: true });
  assert.equal(needsTerminalBottomSnap(altTerm.term as never), false);
});

test("createTerminalWheelController preserves sub-pixel trackpad deltas without ceil inflation or false animation", () => {
  let clock = 1000;
  const mock = makeScrollableMockTerm({ baseY: 200, viewportY: 200, rows: 40, cellHeight: 18 });
  const ctrl = createTerminalWheelController({ now: () => clock });

  // Gentle sub-pixel macOS trackpad inertial frames must accumulate exact floating-point scrollTop.
  const r1 = ctrl.handleNormalWheel(mock.term as never, { deltaX: 0, deltaY: -0.5, deltaMode: 0, wheelDeltaY: 2 });
  assert.deepEqual(r1, { handled: true, direction: "up", animated: false });
  assert.equal(mock.getScrollTop(), 200 * 18 - 0.5);

  clock += 8;
  const r2 = ctrl.handleNormalWheel(mock.term as never, { deltaX: 0, deltaY: -1.25, deltaMode: 0, wheelDeltaY: 4 });
  assert.deepEqual(r2, { handled: true, direction: "up", animated: false });
  assert.equal(mock.getScrollTop(), 200 * 18 - 1.75);

  // Fast trackpad flick that momentarily hits wheelDeltaY=120 stays immediate (no animation stutter).
  clock += 8;
  const r3 = ctrl.handleNormalWheel(mock.term as never, { deltaX: 0, deltaY: -40, deltaMode: 0, wheelDeltaY: 120 });
  assert.deepEqual(r3, { handled: true, direction: "up", animated: false });
  assert.equal(mock.getScrollTop(), 200 * 18 - 41.75);

  // Pinch-to-zoom (ctrlKey) and predominantly horizontal swipes are left unhandled.
  assert.equal(
    ctrl.handleNormalWheel(mock.term as never, { deltaX: 0, deltaY: -10, deltaMode: 0, ctrlKey: true }).handled,
    false,
  );
  assert.equal(
    ctrl.handleNormalWheel(mock.term as never, { deltaX: -24, deltaY: -4, deltaMode: 0 }).handled,
    false,
  );

  ctrl.dispose();
});

test("createTerminalWheelController eases discrete notched mouse-wheel clicks and retargets cleanly", () => {
  let clock = 5000;
  let nextFrameId = 1;
  const frames = new Map<number, (ts: number) => void>();
  const mock = makeScrollableMockTerm({ baseY: 200, viewportY: 200, rows: 40, cellHeight: 18 });
  const ctrl = createTerminalWheelController({
    now: () => clock,
    discreteAnimMs: 100,
    requestFrame: (cb) => {
      const id = nextFrameId++;
      frames.set(id, cb);
      return id;
    },
    cancelFrame: (id) => {
      frames.delete(id);
    },
  });

  let stepUpCalls = 0;
  const res = ctrl.handleNormalWheel(
    mock.term as never,
    { deltaX: 0, deltaY: -3, deltaMode: 1 },
    () => {
      stepUpCalls += 1;
    },
  );
  assert.deepEqual(res, { handled: true, direction: "up", animated: true });
  assert.equal(frames.size, 1);

  // Advance halfway (50ms -> cubic ease-out 1 - 0.5^3 = 0.875 of -54px = -47.25px).
  const [id1, cb1] = [...frames.entries()][0]!;
  frames.delete(id1);
  clock = 5050;
  cb1(clock);
  assert.equal(stepUpCalls, 1);
  assert.equal(mock.getScrollTop(), 200 * 18 - 47.25);
  assert.equal(frames.size, 1);

  // Finish animation at 100ms.
  const [id2, cb2] = [...frames.entries()][0]!;
  frames.delete(id2);
  clock = 5100;
  cb2(clock);
  assert.equal(mock.getScrollTop(), 200 * 18 - 54);
  assert.equal(frames.size, 0);

  ctrl.dispose();
});

test("consumeAltWheelTicks accumulates sub-row trackpad deltas and resets on reversal or pause", () => {
  let clock = 100;
  const ctrl = createTerminalWheelController({ now: () => clock });

  // cellHeight=18 -> unitPx=27px. Small 8px trackpad events accumulate rather than firing 1 tick each.
  assert.equal(ctrl.consumeAltWheelTicks({ deltaX: 0, deltaY: -8, deltaMode: 0 }, 18), 0);
  clock += 10;
  assert.equal(ctrl.consumeAltWheelTicks({ deltaX: 0, deltaY: -10, deltaMode: 0 }, 18), 0);
  clock += 10;
  assert.equal(ctrl.consumeAltWheelTicks({ deltaX: 0, deltaY: -10, deltaMode: 0 }, 18), -1);

  // Reversal resets fractional remainder.
  clock += 10;
  assert.equal(ctrl.consumeAltWheelTicks({ deltaX: 0, deltaY: 12, deltaMode: 0 }, 18), 0);

  // Idle pause >180ms resets remainder.
  clock += 300;
  assert.equal(ctrl.consumeAltWheelTicks({ deltaX: 0, deltaY: 20, deltaMode: 0 }, 18), 0);
});

test("isTerminalMouseReport distinguishes SGR/X10 mouse sequences from regular user input", () => {
  assert.equal(isTerminalMouseReport("\x1b[<64;12;8M"), true);
  assert.equal(isTerminalMouseReport("\x1b[<65;12;8M\x1b[<65;12;8M"), true);
  assert.equal(isTerminalMouseReport("\x1b[M !#"), true);
  assert.equal(isTerminalMouseReport("ls -la\r"), false);
  assert.equal(isTerminalMouseReport("\x1b[A"), false);
});

test("measureTerminalCellCss prefers RenderService cell metrics and rejects stale DOM resize ratios", () => {
  const staleSmallDomHost = {
    querySelector: () => ({ clientWidth: 672, clientHeight: 408 }) as unknown as HTMLElement,
  };
  const staleLargeDomHost = {
    querySelector: () => ({ clientWidth: 1470, clientHeight: 705 }) as unknown as HTMLElement,
  };

  // Authoritative RenderService metrics win even when DOM still holds stale 80x24 size after resize(175, 41).
  const termWithMetrics = {
    cols: 175,
    rows: 41,
    options: { fontSize: 14, lineHeight: 1.15 },
    _core: {
      _renderService: {
        dimensions: { css: { cell: { width: 8.4, height: 17.2 } } },
      },
    },
  };
  assert.deepEqual(measureTerminalCellCss(staleSmallDomHost, termWithMetrics as never), [8.4, 17.2]);

  // Without RenderService metrics, poisoned 672/175=3.84px (which previously blew up grid to 368x71) is rejected.
  const termNoMetricsExpanded = {
    cols: 175,
    rows: 41,
    options: { fontSize: 14, lineHeight: 1.15 },
  };
  assert.deepEqual(measureTerminalCellCss(staleSmallDomHost, termNoMetricsExpanded as never), [14 * 0.6, 14 * 1.15]);

  // Reverse stale DOM (1470/80=18.375px, which previously collapsed grid to 84x24) is also rejected.
  const termNoMetricsShrunk = {
    cols: 80,
    rows: 24,
    options: { fontSize: 14, lineHeight: 1.15 },
  };
  assert.deepEqual(measureTerminalCellCss(staleLargeDomHost, termNoMetricsShrunk as never), [14 * 0.6, 14 * 1.15]);

  // Sane DOM ratio is accepted when RenderService metrics are unavailable.
  const saneDomHost = {
    querySelector: () => ({ clientWidth: 840, clientHeight: 408 }) as unknown as HTMLElement,
  };
  assert.deepEqual(
    measureTerminalCellCss(saneDomHost, { cols: 100, rows: 24, options: { fontSize: 14, lineHeight: 1.15 } } as never),
    [8.4, 17],
  );
});

test("computeVerticalCenterMarginPx clamps to sub-row slack and never creates multi-row top gaps", () => {
  // Normal sub-row slack (10px left over with 17px rows) centers cleanly by 5px.
  assert.equal(computeVerticalCenterMarginPx(707, 697, 41, 17), 5);
  assert.equal(computeVerticalCenterMarginPx(700, 699, 41, 17), 0);

  // Transient 24-row resize inside 765px host (375px spare) must return 0, NOT 187px top white gap!
  assert.equal(computeVerticalCenterMarginPx(765, 390, 24, 17), 0);

  // Stale 390px screen height while logical term already grew to 44 rows x 17px (=748px) uses expected height cleanly.
  assert.equal(computeVerticalCenterMarginPx(758, 390, 44, 17), 5);
  assert.equal(computeVerticalCenterMarginPx(765, 390, 41, 17), 0);
});

test("resolveLiveResizeContentWidth matches FitAddon scrollbar gutter reservation", () => {
  assert.equal(resolveLiveResizeContentWidth(1414, { options: { scrollback: 1500 } } as never), 1400);
  assert.equal(
    resolveLiveResizeContentWidth(1414, { options: { scrollback: 1500, overviewRuler: { width: 10 } } } as never),
    1404,
  );
  assert.equal(resolveLiveResizeContentWidth(1414, { options: { scrollback: 0 } } as never), 1414);
});
