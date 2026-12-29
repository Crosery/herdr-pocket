import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import type { BrowserEvent } from "../src/lib/bridge.ts";
import { createBrowserZoom } from "../src/lib/browserPanelZoom.ts";
import {
  BROWSER_ZOOM_LEVELS, DEFAULT_TOOLBAR_OVERFLOW_STAGES, TOOLBAR_MIN_ADDRESS_WIDTH,
  createToolbarOverflowState, formatZoomBadge, stepToolbarOverflow,
} from "../src/lib/browserUx.ts";

const panel = "browser-panel";
const nativeLimit = 3; // browser_set_zoom's public maximum.

function harness(read: (id: string) => Promise<number>, native = true) {
  const writes: number[] = [];
  const listeners = new Set<(e: BrowserEvent) => void>();
  const session = createBrowserZoom(panel, {
    kind: native ? "native-wkwebview" : "ai-browser",
    async setZoom(zoom) { writes.push(zoom); },
  }, {
    read,
    listen(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  });
  const disconnect = session.connect();
  const send = (event: BrowserEvent) => listeners.forEach((cb) => cb(event));
  return { writes, listeners, session, send, disconnect };
}

test("native panel remount reads the live zoom; pinch changes the badge without compounding page zoom", async () => {
  const { session, send, writes, disconnect, listeners } = harness(async (id) => {
    assert.equal(id, panel);
    return 1.25;
  });
  await Promise.resolve();
  assert.equal(formatZoomBadge(session.value()), "125%");
  send({ id: panel, kind: "zoom", zoom: 1.25 * 1.5 });
  assert.equal(formatZoomBadge(session.value()), "188%");
  assert.deepEqual(writes, []);
  send({ id: panel, kind: "zoom-step", step: "in" });
  assert.equal(session.value(), 2);
  send({ id: panel, kind: "zoom-step", step: "reset" });
  assert.deepEqual(writes, [2, 1]);
  disconnect?.();
  assert.equal(listeners.size, 0);
});

test("stale lookups, other tabs and closed panels cannot overwrite an active zoom command", async () => {
  const saved = Promise.withResolvers<number>();
  const { session, send, writes, disconnect } = harness(() => saved.promise);
  send({ id: "different-panel", kind: "zoom-step", step: "out" });
  send({ id: "different-panel", kind: "zoom", zoom: nativeLimit });
  assert.equal(session.value(), 1);
  session.step("in");
  saved.resolve(nativeLimit);
  await saved.promise;
  assert.equal(session.value(), 1.1);
  disconnect?.();
  send({ id: panel, kind: "zoom-step", step: "reset" });
  assert.deepEqual(writes, [1.1]);
});

test("native step and displayed zoom stop at the same Rust bound without limiting the other engine", () => {
  for (const native of [true, false]) {
    const { session, writes } = harness(async () => 1, native);
    for (const _ of BROWSER_ZOOM_LEVELS) session.step("in");
    const max = native ? nativeLimit : BROWSER_ZOOM_LEVELS.at(-1)!;
    assert.equal(session.value(), max);
    assert.ok(writes.every((v) => v <= max));
    for (const _ of BROWSER_ZOOM_LEVELS) session.step("out");
    assert.equal(session.value(), BROWSER_ZOOM_LEVELS[0]);
    session.step("reset");
    assert.equal(session.value(), 1);
  }
});

test("isolated child only consumes trusted zoom keydown, never wheel, composition or unrelated shortcuts", () => {
  const source = readFileSync(new URL("../src-tauri/src/browser/zoom-shortcuts.js", import.meta.url), "utf8");
  const calls: { kind: string; step: string; token: string }[] = [];
  const token = "isolated-fixture";
  let keydown!: (event: Partial<KeyboardEvent>) => void;
  const window = {
    addEventListener(name: string, fn: typeof keydown, capture: boolean) {
      assert.equal(name, "keydown");
      assert.equal(capture, true);
      keydown = fn;
    },
    webkit: { messageHandlers: { hpGuest: { postMessage(raw: string) { calls.push(JSON.parse(raw)); } } } },
  };
  runInNewContext(source, { window, TOKEN: token });
  function dispatch(key: string, flags: Partial<KeyboardEvent> = {}) {
    let prevented = false;
    let stopped = false;
    keydown({
      key, metaKey: true, isTrusted: true,
      preventDefault() { prevented = true; },
      stopPropagation() { stopped = true; },
      ...flags,
    });
    assert.equal(prevented, stopped);
    return prevented;
  }
  for (const flags of [
    { metaKey: false }, { isTrusted: false }, { isComposing: true }, { altKey: true },
    { defaultPrevented: true }, { ctrlKey: true }, { shiftKey: true },
  ]) assert.equal(dispatch("-", flags), false);
  assert.equal(dispatch("f"), false);
  assert.equal(dispatch("="), true);
  assert.equal(dispatch("+", { shiftKey: true }), true);
  assert.equal(dispatch("-"), true);
  assert.equal(dispatch("0"), true);
  assert.deepEqual(calls, ["in", "in", "out", "reset"].map((step) => ({ step, kind: "zoom-step", token })));
});

test("at constant pane width, each collapsed toolbar stage must be remeasured before paint", () => {
  // A compact import button has no label to hide; multiple consecutive stages
  // can reclaim no space. A ResizeObserver on the toolbar itself then stays silent.
  const narrow = { addressWidth: TOOLBAR_MIN_ADDRESS_WIDTH / 2, overflow: TOOLBAR_MIN_ADDRESS_WIDTH / 2 };
  let state = createToolbarOverflowState();
  for (const [index] of DEFAULT_TOOLBAR_OVERFLOW_STAGES.entries()) {
    state = stepToolbarOverflow(state, narrow);
    assert.equal(state.level, index + 1);
  }
  const stable = stepToolbarOverflow(state, { addressWidth: TOOLBAR_MIN_ADDRESS_WIDTH, overflow: 0 });
  assert.equal(stable.level, state.level);
  const source = readFileSync(new URL("../src/lib/useBrowserParityController.ts", import.meta.url), "utf8");
  assert.match(source,
    /useLayoutEffect\(\(\) => \{[^]*?stepToolbarOverflow\([^]*?\}, \[[^\]]*toolbarOverflow\.level[^\]]*\]\)/,
    "A single observer callback leaves the zoom menu beyond the right edge of a narrow panel");
});
