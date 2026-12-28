import { test } from "node:test";
import assert from "node:assert/strict";
import { patchWebglAddonInstance, unregisterWebglAddonInstance } from "../src/lib/terminalWebglPatch.ts";
import type { Terminal } from "@xterm/xterm";
import { canPromoteTerminal, hasTerminalPixels, paintTerminalHandoff } from "../src/lib/terminalFrameHandoff.ts";

function rig() {
  const state = { attached: true, lost: false, silent: false, hiddenText: false, ink: "字", sample: [] as number[], paints: 0, reads: 0, dom: 0 };
  const cellW = 8, cellH = 16;
  const cols = 80, rows = 24;
  const width = cols * cellW, height = rows * cellH;
  const buffer = {
    viewportY: rows,
    getLine: (at: number) => at === rows * 2 - 1 ? {
      length: cols, translateToString: () => state.ink,
      getCell: (x: number) => ({ getChars: () => x === cols - 2 ? state.ink : "", isInvisible: () => +state.hiddenText }),
    } : undefined,
  };
  const modes = { synchronizedOutputMode: false };
  const service = { _isPaused: false, dimensions: { css: { cell: { height: cellH }, canvas: { height } } }, _renderRows() { state.paints++; } };
  const term = { cols, rows, modes, buffer: { active: buffer }, _core: { _renderService: service } } as unknown as Terminal;
  const host = { isConnected: true, clientWidth: width, clientHeight: height } as HTMLElement;
  const addon = { _renderer: {
    get _isAttached() { return state.attached; }, _canvas: host,
    _gl: { drawingBufferWidth: width, drawingBufferHeight: height, isContextLost: () => state.lost,
      readPixels(x: number, y: number, w: number, h: number, _fmt: number, _type: number, out: Uint8Array) {
        state.reads++;
        state.sample = [x, y, w, h];
        out.fill(255);
        if (!state.silent) out[out.length - 2] = 0;
      },
    },
  } };
  return { state, addon, modes, service, term, host, sample: [width - 2 * cellW, 0, 2 * cellW, cellH],
    paint: () => paintTerminalHandoff(term, addon, () => { state.dom++; }) };
}

test("a successful but empty draw is not a successful renderer handoff", () => {
  const { state, term, addon, paint, sample } = rig();
  assert.equal(paint(), true);
  assert.deepEqual(state.sample, sample);
  assert.equal(state.dom, 0);
  state.silent = true;
  assert.equal(paint(), false);
  assert.equal(state.dom, 1);
  state.hiddenText = true;
  assert.equal(hasTerminalPixels(term, addon), true);
  state.hiddenText = false;
  state.ink = " ";
  assert.equal(hasTerminalPixels(term, addon), true);
  state.ink = "a";
  state.silent = false;
  state.lost = true;
  assert.equal(paint(), false);
  state.lost = false;
  state.attached = false;
  assert.equal(paint(), false);
  assert.equal(state.dom, 3);
  assert.equal(state.reads, 2, "do not read blank, detached or lost buffers");
});

test("a synchronized update and an unmeasured host both keep their previous renderer", () => {
  const { state, term, host, paint, service, modes } = rig();
  assert.equal(canPromoteTerminal(term, host), true);
  service._isPaused = true;
  assert.equal(canPromoteTerminal(term, host), false);
  service._isPaused = false;
  modes.synchronizedOutputMode = true;
  assert.equal(canPromoteTerminal(term, host), false);
  assert.equal(paint(), false);
  assert.equal(state.paints + state.dom + state.reads, 0);
  modes.synchronizedOutputMode = false;
  Object.assign(host, {clientWidth:0});
  assert.equal(canPromoteTerminal(term, host), false);
});

test("device-pixel resize follows the backing store without discarding the warm renderer", () => {
  const cols = 132, rows = 37, width = cols * 8, height = rows * 20;
  const grid = { width, height };
  const viewport = [width, height];
  let resizing = 0, adjustments = 0, lost = false;
  const gl = {
    drawingBufferWidth: width, drawingBufferHeight: height,
    isContextLost: () => lost,
    viewport(left: number, top: number, w: number, h: number) {
      assert.deepEqual([left, top], [0, 0]);
      viewport.splice(0, 2, w, h);
      adjustments++;
    },
  };
  const renderer = {
    _terminal: { cols, rows }, _gl: gl, _canvas: { ...grid },
    _setCanvasDevicePixelDimensions(w: number, h: number) {
      resizing++;
      this._canvas.width = w;
      this._canvas.height = h;
      gl.drawingBufferWidth = w;
      gl.drawingBufferHeight = h;
    },
  };
  const addon = { _renderer: renderer };
  try {
    patchWebglAddonInstance(addon);
    patchWebglAddonInstance(addon);
    const zoom = [2, 1.25, 1.5, 1];
    for (const ratio of zoom) {
      const dims = [Math.round(width * ratio), Math.round(height * ratio)] as const;
      renderer._setCanvasDevicePixelDimensions(...dims);
      assert.deepEqual(viewport, dims, "top line must be drawn at the new buffer height");
    }
    lost = true;
    renderer._setCanvasDevicePixelDimensions(width * 2, height * 2);
    assert.equal(adjustments, zoom.length, "no duplicate hooks or writes to a lost context");
    assert.equal(resizing, zoom.length + 1, "retain the native redraw and loss path");
  } finally {
    unregisterWebglAddonInstance(addon);
  }
});
