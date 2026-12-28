import assert from "node:assert/strict";
import { test } from "node:test";
import { createTerminalGridLease, ownsTerminalGrid, splitBoxInMotion } from "../src/lib/terminalGridLease.ts";

const host = (animations: Partial<CSSTransition>[]) => ({
  closest: (s: string) => s === ".v3-split-slot" ? { getAnimations: () => animations } : null,
}) as unknown as HTMLElement;

test("only the focused foreground pane may own a PTY; unrelated animations do not block it", () => {
  for (const active of [false, true]) for (const focused of [false, true])
    for (const hidden of [false, true]) for (const foreground of [false, true]) {
      const actual = ownsTerminalGrid(active, focused, {hidden, hasFocus: () => foreground});
      assert.equal(actual, active && focused && !hidden && foreground);
    }
  for (const transitionProperty of ["left", "width", "top", "height", "color"]) {
    for (const playState of ["running", "idle", "paused", "finished"] as const) {
      assert.equal(splitBoxInMotion(host([{transitionProperty,playState}])), playState === "running" && transitionProperty !== "color");
    }
  }
});

test("focus storms, cancelled frames, reversed split animations and lost ownership publish only a settled live grid", () => {
  let live = true, moving = true;
  const grid = { cols: 80, rows: 24 };
  const callbacks = new Map<number,FrameRequestCallback>();
  const sent: number[] = [];
  let next = 0;
  const lease = createTerminalGridLease({
    read: () => live ? moving ? "moving" : grid.cols + "x" + grid.rows : null,
    publish: () => sent.push(grid.cols),
    request: cb => { callbacks.set(++next,cb);return next; },
    cancel: id => { callbacks.delete(id); },
  });
  const tick = () => { const q=[...callbacks.values()];callbacks.clear();for (const fn of q) fn(next); };
  lease.ask();
  const late = [...callbacks.values()][0]!;
  lease.cancel();
  lease.ask();
  late(next);
  // Triangular path with frequent focus and layout notifications.
  for (let i=0;i<grid.rows;i++) {
    grid.cols += i<grid.rows/2 ? 1 : -1;
    lease.ask();
    assert.equal(callbacks.size,1);
    tick();
  }
  moving=false;
  tick();
  grid.cols++;
  tick();
  assert.deepEqual(sent,[]);
  tick();
  assert.deepEqual(sent,[grid.cols]);
  assert.equal(callbacks.size,0);
  lease.ask();
  tick();
  live=false;
  tick();
  live=true;
  tick();
  assert.equal(sent.length,1);
  lease.ask();
  lease.cancel();
  tick();
  assert.equal(callbacks.size,0);
  assert.equal(sent.length,1);
});

test("temporary image refresh owns size echoes before IPC settles, not other attachments or inactive panes", async () => {
  for (const outcome of ["active", "blur", "reattach", "failed"]) {
    let grid: string | null = "moving";
    const sent: string[] = [];
    const callbacks: FrameRequestCallback[] = [];
    const lease = createTerminalGridLease({
      read: () => grid, publish: () => sent.push("restore " + grid),
      request: fn => callbacks.push(fn), cancel: () => { callbacks.length = 0; },
    });
    const deferred = Promise.withResolvers<void>();
    const send = () => { sent.push("nudge"); return deferred.promise; };
    const tick = () => callbacks.splice(0).forEach(cb => cb(0));
    assert.equal(lease.pulse(send), false);
    grid = "visible";
    assert.equal(lease.pulse(send), true);
    assert.equal(lease.pulse(send), false);
    assert.ok(lease.pending);
    lease.ask();
    tick(); tick();
    assert.deepEqual(sent, ["nudge"]);
    if (outcome === "reattach") lease.cancel();
    if (outcome === "blur") grid = null;
    if (outcome === "failed") deferred.reject(new Error("IPC closed")); else deferred.resolve();
    await Promise.resolve();
    tick(); tick();
    assert.deepEqual(sent, outcome === "active" || outcome === "failed" ? ["nudge","restore visible"] : ["nudge"]);
    assert.equal(lease.pending, false);
  }
});
