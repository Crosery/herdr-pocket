import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionHints } from "../src/sessionhint.ts";

const oldSession = "11111111-1111-4111-8111-111111111111";
const newSession = "22222222-2222-4222-8222-222222222222";
const cached = { pid: 101, harness: "antigravity" };
const newcomer = { pid: 102, harness: "antigravity" };
const hitTtl = 15_000;
const missTtl = 2_500;
const callers = 1_024;

for (const initial of [oldSession, undefined]) {
  test(`Darwin refresh includes a ${initial ? "hit" : "miss"} expiring during another PID's probe`, async () => {
    let now = 0;
    let session = initial;
    let active = 0;
    let peak = 0;
    const batches: number[][] = [];
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const hints = new SessionHints("/fixture", {
      platform: "darwin",
      now: () => now,
      darwinFdHitTtlMs: hitTtl,
      darwinFdMissTtlMs: missTtl,
      statSync: () => ({ mtimeMs: 1 }),
      runLsof: async (pids) => {
        batches.push(pids);
        peak = Math.max(peak, ++active);
        if (pids.includes(newcomer.pid)) await blocked;
        active--;
        return pids.includes(cached.pid) && session
          ? `p${cached.pid}\nn/fixture/.gemini/antigravity-cli/presence/${session}.lock\n`
          : "";
      },
    });

    await hints.refreshDarwinFds([cached]);
    const targets = [cached, newcomer];
    now = (initial ? hitTtl : missTtl) - 1;
    const first = hints.refreshDarwinFds(targets);
    assert.deepEqual(batches, [[cached.pid], [newcomer.pid]]);

    // The next publish has identical targets, but the cached PID just became due.
    now++;
    session = newSession;
    const overlap = Array.from({ length: callers }, () => hints.refreshDarwinFds(targets));
    assert.equal(hints.fdSession(cached.harness, cached.pid), initial, "keep the old binding until revalidated");
    release();
    const changed = await Promise.all([first, ...overlap]);
    assert.deepEqual(batches, [[cached.pid], [newcomer.pid], [cached.pid]]);
    assert.equal(peak, 1);
    assert.ok(changed.every(Boolean), "all callers should observe the queued binding change");
    assert.equal(hints.fdSession(cached.harness, cached.pid), newSession);
    assert.equal(await hints.refreshDarwinFds(targets), false);
    assert.equal(batches.length, 3, "both results are fresh");
  });
}

test("Darwin refresh cannot enqueue into a completed batch awaiting cleanup", async () => {
  // Advance one microtask at a time through the runner, cache update and completion.
  for (let turns = 0; turns <= 5; turns++) {
    const batches: number[][] = [];
    const hints = new SessionHints("/fixture", {
      platform: "darwin",
      runLsof: async pids => {
        batches.push(pids);
        return "";
      },
    });
    const first = hints.refreshDarwinFds([cached]);
    for (let i = 0; i < turns; i++) await Promise.resolve();
    await Promise.all([first, hints.refreshDarwinFds([newcomer])]);
    assert.deepEqual(batches, [[cached.pid], [newcomer.pid]], `missed a request after ${turns} turns`);
    await hints.refreshDarwinFds([cached, newcomer]);
    assert.equal(batches.length, 2, "no stale follow-up or duplicate probe");
  }
});

test("a PID changing harness during a probe follows up once for its new owner", async () => {
  const batches: number[][] = [];
  const hints = new SessionHints("/fixture", {
    platform: "darwin",
    runLsof: async pids => {
      batches.push(pids);
      return `p${cached.pid}\nn/fixture/.gemini/antigravity-cli/presence/${newSession}.lock\n`;
    },
  });
  const old = hints.refreshDarwinFds([{ pid: cached.pid, harness: "codex" }]);
  const current = Array.from({ length: callers }, () => hints.refreshDarwinFds([cached]));
  await Promise.all([old, ...current]);
  assert.deepEqual(batches, [[cached.pid], [cached.pid]]);
  assert.equal(hints.fdSession(cached.harness, cached.pid), newSession);
  assert.equal(hints.fdSession("codex", cached.pid), undefined);
});

test("a reentrant probe cannot start an overlapping lsof process", async () => {
  let active = 0;
  let peak = 0;
  let joined: Promise<boolean> | undefined;
  const batches: number[][] = [];
  const hints = new SessionHints("/fixture", {
    platform: "darwin",
    runLsof: async pids => {
      batches.push(pids);
      peak = Math.max(peak, ++active);
      if (pids.includes(cached.pid)) joined = hints.refreshDarwinFds([newcomer]);
      await Promise.resolve();
      active--;
      return "";
    },
  });
  await hints.refreshDarwinFds([cached]);
  await joined;
  assert.deepEqual(batches, [[cached.pid], [newcomer.pid]]);
  assert.equal(peak, 1);
});
