import assert from "node:assert/strict";
import test from "node:test";
import {
  hasLiveXtermRenderDimensions,
  installXtermMouseDimensionsGuard,
} from "../src/lib/terminalMouseGuard.ts";
import { safeRefreshXterm } from "../src/lib/terminalScroll.ts";

function makeMockXterm(opts: { hasRenderer: boolean; width?: number; height?: number; disposed?: boolean }) {
  const renderer = opts.hasRenderer
    ? {
        dimensions: {
          css: {
            canvas: { width: opts.width ?? 800, height: opts.height ?? 600 },
            cell: { width: 8, height: 18 },
          },
        },
      }
    : undefined;
  const renderService = {
    _renderer: { value: renderer },
    hasRenderer() {
      return Boolean(this._renderer.value);
    },
    get dimensions() {
      // Mirrors @xterm/xterm v6 RenderService.dimensions which throws when _renderer.value is undefined.
      return (this._renderer.value as { dimensions: NonNullable<typeof renderer>["dimensions"] }).dimensions;
    },
  };
  let mouseReportCalls = 0;
  let coordsCalls = 0;
  const mouseService = {
    getMouseReportCoords(_ev: unknown, _el: unknown) {
      mouseReportCalls += 1;
      const w = renderService.dimensions.css.canvas.width;
      return { col: 1, row: 1, x: Math.min(10, w - 1), y: 10 };
    },
    getCoords(_ev: unknown, _el: unknown, _cols: number, _rows: number) {
      coordsCalls += 1;
      const cw = renderService.dimensions.css.cell.width;
      return [Math.floor(16 / cw), 1];
    },
  };
  return {
    term: {
      cols: 80,
      rows: 24,
      refresh() {},
      _core: {
        _isDisposed: Boolean(opts.disposed),
        _renderService: renderService,
        _mouseService: mouseService,
      },
    },
    setRenderer(next: typeof renderer) {
      renderService._renderer.value = next;
    },
    setDisposed(v: boolean) {
      this.term._core._isDisposed = v;
    },
    getCounts() {
      return { mouseReportCalls, coordsCalls };
    },
  };
}

test("xterm mouse dimensions guard prevents 5,315x getMouseReportCoords / getCoords TypeError on detached/hidden/disposed renderers", () => {
  const unguarded = makeMockXterm({ hasRenderer: false });
  assert.throws(
    () => unguarded.term._core._mouseService.getMouseReportCoords({ type: "mouseup" }, {}),
    TypeError,
    "unguarded xterm v6 throws when _renderer.value is undefined",
  );

  const mock = makeMockXterm({ hasRenderer: true });
  assert.equal(hasLiveXtermRenderDimensions(mock.term._core._renderService), true);
  assert.equal(installXtermMouseDimensionsGuard(mock.term), true);
  // Idempotent double install must not wrap twice or break live coords.
  assert.equal(installXtermMouseDimensionsGuard(mock.term), true);

  // Live renderer returns real coordinates.
  assert.deepEqual(mock.term._core._mouseService.getMouseReportCoords({ type: "mouseup" }, {}), {
    col: 1,
    row: 1,
    x: 10,
    y: 10,
  });
  assert.deepEqual(mock.term._core._mouseService.getCoords({ type: "mousemove" }, {}, 80, 24), [2, 1]);
  assert.deepEqual(mock.getCounts(), { mouseReportCalls: 1, coordsCalls: 1 });

  // WebGL context disposal / tab hide clears _renderer.value -> returns undefined cleanly with zero throw.
  mock.setRenderer(undefined);
  assert.equal(hasLiveXtermRenderDimensions(mock.term._core._renderService), false);
  assert.equal(mock.term._core._mouseService.getMouseReportCoords({ type: "mouseup" }, {}), undefined);
  assert.equal(mock.term._core._mouseService.getCoords({ type: "mousemove" }, {}, 80, 24), undefined);
  assert.deepEqual(mock.getCounts(), { mouseReportCalls: 1, coordsCalls: 1 });

  // Zero-sized hidden canvas must also short-circuit safely.
  mock.setRenderer({
    dimensions: { css: { canvas: { width: 0, height: 0 }, cell: { width: 8, height: 18 } } },
  });
  assert.equal(hasLiveXtermRenderDimensions(mock.term._core._renderService), false);
  assert.equal(mock.term._core._mouseService.getMouseReportCoords({ type: "mouseup" }, {}), undefined);

  // Disposed terminal with stale renderer dimensions still returns undefined cleanly.
  mock.setRenderer({
    dimensions: { css: { canvas: { width: 800, height: 600 }, cell: { width: 8, height: 18 } } },
  });
  mock.setDisposed(true);
  assert.equal(mock.term._core._mouseService.getMouseReportCoords({ type: "mouseup" }, {}), undefined);
  assert.equal(mock.term._core._mouseService.getCoords({ type: "mouseup" }, {}, 80, 24), undefined);
});

test("safeRefreshXterm installs mouse dimensions guard defensively on any xterm instance", () => {
  const mock = makeMockXterm({ hasRenderer: false });
  assert.equal(safeRefreshXterm(mock.term), false);
  assert.equal(mock.term._core._mouseService.getMouseReportCoords({ type: "mouseup" }, {}), undefined);
});
