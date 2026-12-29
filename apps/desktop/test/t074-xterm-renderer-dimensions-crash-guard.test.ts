import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  hasXtermRendererDims,
  isTerminalRendererReady,
  measureTerminalCellCss,
  needsTerminalBottomSnap,
  readSafeXtermRenderDimensions,
  safeFitTerminal,
  safeProposeDimensions,
  safeResizeTerminal,
  wakeTerminalRendererImmediate,
} from "../src/lib/terminalScroll";

/**
 * Simulates xterm.js `RenderService` where `get dimensions()` dereferences
 * `this._renderer.value.dimensions` and throws the exact production WKWebView/Safari crash:
 *   TypeError: undefined is not an object (evaluating 'this._renderer.value.dimensions')
 */
function makeXtermWithRendererState(opts: {
  rendererValue?: { dimensions?: { css?: { cell?: { width: number; height: number }; canvas?: { width: number; height: number } } } };
  omitRendererProp?: boolean;
  hasRenderer?: () => boolean;
  isPaused?: boolean;
}) {
  const renderService: Record<string, unknown> = {
    _isPaused: Boolean(opts.isPaused),
    ...(opts.hasRenderer ? { hasRenderer: opts.hasRenderer } : {}),
  };
  if (!opts.omitRendererProp) {
    renderService._renderer = { value: opts.rendererValue };
  }
  Object.defineProperty(renderService, "dimensions", {
    enumerable: true,
    get() {
      const r = renderService._renderer as { value: { dimensions: unknown } } | undefined;
      return r!.value.dimensions;
    },
  });

  let resizeCalls = 0;
  return {
    term: {
      cols: 80,
      rows: 24,
      options: { fontSize: 14, lineHeight: 1.2 },
      buffer: { active: null as unknown, normal: { baseY: 10, viewportY: 10, length: 34 } },
      _core: { _renderService: renderService },
      resize(cols: number, rows: number) {
        resizeCalls += 1;
        // Touch dimensions like real xterm resize does
        const dims = renderService.dimensions;
        if (dims === null) throw new TypeError("null dimensions");
        this.cols = cols;
        this.rows = rows;
      },
    },
    getResizeCalls: () => resizeCalls,
  };
}

describe("Deliverable A.5: Guard xterm.js this._renderer.value.dimensions crash across TerminalSurface & terminalScroll", () => {
  test("never throws when _renderer.value is undefined (disposed / unmounted / mid-WebGL swap)", () => {
    const { term, getResizeCalls } = makeXtermWithRendererState({ rendererValue: undefined });
    term.buffer.active = term.buffer.normal;

    let fitCalls = 0;
    let proposeCalls = 0;
    const fitAddon = {
      fit() {
        fitCalls += 1;
        // Real FitAddon reads _renderService.dimensions
        if ((term._core._renderService as { dimensions: unknown }).dimensions === null) {
          throw new TypeError("null dimensions");
        }
      },
      proposeDimensions() {
        proposeCalls += 1;
        if ((term._core._renderService as { dimensions: unknown }).dimensions === null) {
          throw new TypeError("null dimensions");
        }
        return { cols: 100, rows: 30 };
      },
    };

    assert.equal(hasXtermRendererDims(term), false);
    assert.equal(safeFitTerminal(fitAddon, term), false);
    assert.equal(safeProposeDimensions(fitAddon, term), undefined);
    assert.equal(safeResizeTerminal(term, 100, 30), false);
    assert.equal(fitCalls, 0, "must short-circuit before calling FitAddon.fit()");
    assert.equal(proposeCalls, 0, "must short-circuit before calling FitAddon.proposeDimensions()");
    assert.equal(getResizeCalls(), 0, "must short-circuit before calling term.resize()");

    assert.equal(readSafeXtermRenderDimensions(term), undefined);
    assert.equal(isTerminalRendererReady(term as never), false);
    assert.equal(wakeTerminalRendererImmediate(term as never), false);
    assert.equal(needsTerminalBottomSnap(term as never), false);
    const [cw, ch] = measureTerminalCellCss(null, term as never);
    assert.ok(cw > 0 && ch > 0, "measureTerminalCellCss must fall back to sane positive estimates");
  });

  test("catches getter TypeError even when _renderer prop is hidden/omitted or hasRenderer() returns false", () => {
    const hidden = makeXtermWithRendererState({ omitRendererProp: true });
    assert.equal(hasXtermRendererDims(hidden.term), false);
    assert.equal(readSafeXtermRenderDimensions(hidden.term), undefined);
    assert.equal(isTerminalRendererReady(hidden.term as never), false);

    const noRenderer = makeXtermWithRendererState({
      rendererValue: { dimensions: { css: { cell: { width: 8, height: 16 }, canvas: { width: 640, height: 384 } } } },
      hasRenderer: () => false,
    });
    assert.equal(hasXtermRendererDims(noRenderer.term), false);
    assert.equal(readSafeXtermRenderDimensions(noRenderer.term), undefined);

    assert.equal(hasXtermRendererDims(null), false);
    assert.equal(hasXtermRendererDims(undefined), false);

    // Even if fitAddon.fit throws mid-call during async WebGL context loss, safeFitTerminal catches cleanly
    const ready = makeXtermWithRendererState({
      rendererValue: { dimensions: { css: { cell: { width: 8, height: 16 }, canvas: { width: 640, height: 384 } } } },
    });
    const throwingFit = {
      fit() { throw new TypeError("undefined is not an object (evaluating 'this._renderer.value.dimensions')"); },
      proposeDimensions() { throw new TypeError("undefined is not an object (evaluating 'this._renderer.value.dimensions')"); },
    };
    assert.equal(safeFitTerminal(throwingFit, ready.term), false);
    assert.equal(safeProposeDimensions(throwingFit, ready.term), undefined);
  });

  test("executes fit, proposeDimensions, resize & cell measurement normally when renderer dimensions are ready", () => {
    const { term, getResizeCalls } = makeXtermWithRendererState({
      rendererValue: {
        dimensions: {
          css: {
            cell: { width: 8.5, height: 17 },
            canvas: { width: 850, height: 510 },
          },
        },
      },
      hasRenderer: () => true,
    });
    term.buffer.active = term.buffer.normal;

    let fitted = false;
    const fitAddon = {
      fit() { fitted = true; },
      proposeDimensions() { return { cols: 100, rows: 30 }; },
    };

    assert.equal(hasXtermRendererDims(term), true);
    assert.equal(isTerminalRendererReady(term as never), true);
    assert.deepEqual(safeProposeDimensions(fitAddon, term), { cols: 100, rows: 30 });
    assert.equal(safeFitTerminal(fitAddon, term), true);
    assert.equal(fitted, true);
    assert.equal(safeResizeTerminal(term, 100, 30), true);
    assert.equal(getResizeCalls(), 1);
    assert.deepEqual(measureTerminalCellCss(null, term as never), [8.5, 17]);

    // Even if term.resize() throws synchronously during mid-WebGL swap, safeResizeTerminal catches cleanly
    const throwingTerm = {
      ...term,
      resize() {
        throw new TypeError("undefined is not an object (evaluating 'this._renderer.value.dimensions')");
      },
    };
    assert.equal(safeResizeTerminal(throwingTerm, 100, 30), false);
  });
});
