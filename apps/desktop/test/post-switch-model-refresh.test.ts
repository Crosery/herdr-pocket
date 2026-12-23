import assert from "node:assert/strict";
import test from "node:test";
import {
  POST_SWITCH_MODEL_REFRESH_DELAYS_MS,
  createPostSwitchModelRefresher,
} from "../src/lib/postSwitchModelRefresh.ts";

interface FakeTimer {
  id: number;
  ms: number;
  fn: () => void;
  cleared: boolean;
}

function createFakeTimers() {
  let nextId = 1;
  const scheduled: FakeTimer[] = [];
  const clearedIds: number[] = [];
  return {
    scheduled,
    clearedIds,
    timers: {
      setTimeout(fn: () => void, ms: number): number {
        const timer: FakeTimer = { id: nextId++, ms, fn, cleared: false };
        scheduled.push(timer);
        return timer.id;
      },
      clearTimeout(id: number): void {
        clearedIds.push(id);
        const hit = scheduled.find((t) => t.id === id);
        if (hit) hit.cleared = true;
      },
    },
    fire(index: number): void {
      const hit = scheduled[index];
      if (!hit || hit.cleared) return;
      hit.fn();
    },
  };
}

test("desktop post-switch model refresher runs immediately and schedules 800ms / 2000ms follow-ups", () => {
  const fake = createFakeTimers();
  const refresher = createPostSwitchModelRefresher(fake.timers);
  const calls: string[] = [];

  refresher.schedule(() => calls.push("refresh"), () => true);

  assert.equal(calls.length, 1);
  assert.deepEqual(fake.scheduled.map((t) => t.ms), [...POST_SWITCH_MODEL_REFRESH_DELAYS_MS]);
  assert.deepEqual(fake.scheduled.map((t) => t.ms), [800, 2000]);
  assert.equal(refresher.pendingCount(), 2);

  fake.fire(0);
  assert.equal(calls.length, 2);
  assert.equal(refresher.pendingCount(), 1);

  fake.fire(1);
  assert.equal(calls.length, 3);
  assert.equal(refresher.pendingCount(), 0);
});

test("desktop post-switch model refresher cancels stale sequences, supersedes prior schedules, and clears cleanly", () => {
  const fake = createFakeTimers();
  const refresher = createPostSwitchModelRefresher(fake.timers);
  let seq = 1;
  const calls: number[] = [];

  const firstSeq = seq;
  refresher.schedule(() => calls.push(firstSeq), () => seq === firstSeq);
  assert.equal(calls.length, 1);
  assert.equal(refresher.pendingCount(), 2);

  // Supersede cancels the previous two timers before scheduling the new switch's timers.
  const secondSeq = ++seq;
  refresher.schedule(() => calls.push(secondSeq), () => seq === secondSeq);
  assert.deepEqual(fake.clearedIds, [1, 2]);
  assert.equal(refresher.pendingCount(), 2);
  assert.deepEqual(calls, [1, 2]);

  // Becoming stale after scheduling skips the refresh callback when the timer fires.
  seq++;
  fake.fire(2);
  assert.deepEqual(calls, [1, 2]);
  assert.equal(refresher.pendingCount(), 1);

  // Explicit clear (unmount/rebind) cancels remaining pending timer handles.
  refresher.clear();
  assert.deepEqual(fake.clearedIds, [1, 2, 4]);
  assert.equal(refresher.pendingCount(), 0);
});

test("desktop post-switch model refresher does not schedule timers if immediate refresh invalidates sequence", () => {
  const fake = createFakeTimers();
  const refresher = createPostSwitchModelRefresher(fake.timers);
  let alive = true;
  let calls = 0;

  refresher.schedule(() => {
    calls += 1;
    alive = false;
  }, () => alive);

  assert.equal(calls, 1);
  assert.equal(fake.scheduled.length, 0);
  assert.equal(refresher.pendingCount(), 0);
});
