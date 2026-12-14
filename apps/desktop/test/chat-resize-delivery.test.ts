import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// Run the observer installers themselves. A geometry read during delivery can
// force a second layout of content-visibility:auto rows in the same WebKit pass.
function observe(body: string, bindings: Record<string, unknown>) {
  let notify: () => void;
  const frames = new Map<number, () => void>();
  let sequence = 0;
  const context = {
    ResizeObserver: class {
      constructor(callback: () => void) { notify = callback; }
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame(fn: () => void) { frames.set(++sequence, fn); return sequence; },
    cancelAnimationFrame(id: number) { frames.delete(id); },
    ...bindings,
  };
  const cleanup = new Function(...Object.keys(context), body)(...Object.values(context));
  return {
    burst() { for (let i = 0; i < 512; i++) notify(); },
    frames,
    flush() { const queue = Array.from(frames.values()); frames.clear(); for (const fn of queue) fn(); },
    cleanup,
  };
}

test("history resize bursts cannot remeasure lazy rows inside observer delivery, pinned streams still follow immediately", () => {
  const view = readFileSync(new URL("../src/views/AgentsView.tsx", import.meta.url), "utf8");
  const start = view.indexOf("const ro = new ResizeObserver(() => {", view.indexOf("const syncPinnedBottomNow"));
  const end = view.indexOf("}, [activeMode, chatVisited,", start);
  assert.ok(start > 0 && end > start);
  let reads = 0;
  const stickRef = { current: false };
  const off = { current: false };
  const pane = { clientHeight: 640, scrollHeight: 3200 };
  const ro = observe("let rafId = 0;\n" + view.slice(start, end), {
    stickRef, visibleRef: { current: true }, activeMode: "chat", initialPositionedRef: { current: true },
    syncPinnedBottomNow: () => { reads++; }, scrollEl: pane, colEl: {}, chatScrollRef: { current: pane },
    activeSubRef: off, isPlainShellChatRef: off, olderCursorRef: { current: null }, loadingOlderRef: off,
    loadOlderErrorRef: off, autoFillCountRef: { current: 0 }, lastObservedClientHeightRef: { current: 640 },
    shouldAutoFillOlderHistory: () => false, measureAndReportChatLayoutGapRef: { current: () => {} },
  });
  ro.burst();
  assert.equal(reads, 0);
  assert.equal(ro.frames.size, 1);
  ro.flush();
  assert.equal(reads, 1);
  stickRef.current = true;
  ro.burst();
  assert.ok(reads > 1, "pin before the next paint");
  ro.cleanup();
  assert.equal(ro.frames.size, 0);
});

test("turn-rail fades cannot force a sibling chat layout during ResizeObserver delivery or after unmount", () => {
  const rail = readFileSync(new URL("../src/components/ChatTurnRail.tsx", import.meta.url), "utf8");
  const end = rail.indexOf("}, [turns.length, updateTrackFades]");
  const hook = "useEffect(() => {";
  const start = rail.lastIndexOf(hook, end);
  assert.ok(start > 0 && end > start);
  let reads = 0;
  const ro = observe(rail.slice(start + hook.length, end), {
    trackRef: { current: {} }, updateTrackFades: () => { reads++; },
  });
  const initial = reads;
  ro.burst();
  assert.equal(reads, initial);
  assert.equal(ro.frames.size, 1);
  ro.flush();
  assert.equal(reads, initial + 1);
  ro.burst();
  ro.cleanup();
  ro.flush();
  assert.equal(reads, initial + 1);
});
