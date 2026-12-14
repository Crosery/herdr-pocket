import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate as drain } from "node:timers/promises";
import { createStageWheelQueue } from "../src/lib/browserUx.ts";

// WebKit can continue delivering wheel events while display callbacks are paused.
// Retain cancelled callbacks too, simulating an already queued callback on wake.
function setup(t: TestContext) {
  const clock = t.mock.timers;
  clock.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2026, 0, 1) });
  t.mock.method(performance, "now", () => Date.now() - Date.UTC(2026, 0, 1));
  const frames = new Map<number, () => void>();
  const retired: Array<() => void> = [];
  let next = 0;
  const q = createStageWheelQueue(
    (cb) => {
      frames.set(++next, cb);
      return next;
    },
    (id) => {
      const fn = frames.get(id);
      if (fn) retired.push(fn);
      frames.delete(id);
    },
  );
  t.after(() => q.clear());
  const paint = () => {
    const queued = [...frames.values()];
    frames.clear();
    for (const fn of queued) fn();
  };
  const stalePaint = () => {
    for (const fn of retired.splice(0)) fn();
  };
  const sent: number[] = [];
  const send = ({ deltaY }: { deltaY: number }) => {
    sent.push(deltaY);
  };
  const wheel = (deltaY: number) => ({ type: "wheel" as const, nx: 0.5, ny: 0.5, deltaX: 0, deltaY });
  return { q, clock, frames, paint, stalePaint, sent, send, wheel };
}

for (const route of ["lan-p2p", "relay", "vpn-p2p"] as const) {
  test(`${route} still drains accepted motion with suspended display ticks and never resends on wake`, async (t) => {
    const { q, clock, frames, paint, stalePaint, sent, send, wheel } = setup(t);
    for (let sample = 0; sample < 100; sample++) {
      q.push(wheel(8), send, route, true);
      clock.tick(8);
      await drain();
      assert.ok(frames.size <= 1);
    }
    clock.tick(50);
    await drain();
    assert.equal(
      sent.reduce((a, b) => a + b, 0),
      800,
      "motion must reach the source before rAF resumes",
    );
    assert.ok(sent.length >= 16 && sent.length <= 30, "coalesce without queuing seconds of stale scroll");
    assert.ok(Math.max(...sent) <= 48, "bounded deltas while rendering is suspended");
    const before = [...sent];
    stalePaint();
    paint();
    clock.tick(60_000);
    assert.deepEqual(sent, before);
    assert.equal(frames.size, 0);
  });
}

test("a retired frame and timer cannot flush the next tab, including a relay to LAN promotion", (t) => {
  const { q, clock, frames, paint, stalePaint, sent, send, wheel } = setup(t);
  q.push(wheel(10), send, "relay", true);
  clock.tick(10);
  q.push(wheel(3), send, "lan-p2p", true);
  assert.deepEqual(sent, [13]);
  q.push(wheel(5), send, "lan-p2p", true);
  q.clear();
  q.push(wheel(4), send, "lan-p2p", true);
  q.push(wheel(6), send, "lan-p2p", true);
  stalePaint();
  assert.deepEqual(sent, [13, 4]);
  assert.equal(frames.size, 1);
  paint();
  assert.deepEqual(sent, [13, 4, 6]);
  q.push(wheel(9), send, "lan-p2p", true);
  q.clear();
  clock.tick(60_000);
  stalePaint();
  assert.equal(frames.size, 0);
  assert.deepEqual(sent, [13, 4, 6]);
});

test("a missing rAF plus an unresponsive LAN still admits at most four RPCs and one cumulative tail", async (t) => {
  const { q, clock, frames, paint, stalePaint, sent, wheel } = setup(t);
  const replies: Array<() => void> = [];
  const hold = ({ deltaY }: { deltaY: number }) => {
    sent.push(deltaY);
    return new Promise<void>((resolve) => replies.push(resolve));
  };
  for (let i = 0; i < 8192; i++) {
    q.push(wheel(0.125), hold, "lan-p2p", true);
    clock.tick(8);
    assert.ok(frames.size <= 1);
  }
  clock.tick(50);
  assert.equal(sent.length, 4);
  replies.shift()!();
  await drain();
  assert.equal(sent.length, 5);
  assert.equal(
    sent.reduce((a, b) => a + b, 0),
    1024,
  );
  q.clear();
  for (const resolve of replies) resolve();
  await drain();
  stalePaint();
  paint();
  assert.equal(sent.length, 5);
});
