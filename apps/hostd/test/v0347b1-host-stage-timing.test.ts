import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { HOSTD_EVENT_LOOP_LAG_WARN_MS, HOSTD_EVENT_LOOP_SAMPLE_MS } from "@herdr-pocket/protocol";
import { HOSTD_SLEEP_JUMP_GUARD_MS, startHostEventLoopMonitor } from "../src/eventLoopMonitor.ts";
import { Host } from "../src/host.ts";
import { getUsageQuotaRevision } from "../src/usage.ts";
import { MAX_AUTH_FILE_BYTES, readNonEmptySmallFile, readSmallJsonFile } from "../src/usageLocalAuth.ts";
import { measureHostStage } from "../src/hostStages.ts";
import { BoundedUnifloSemaphore, parseStreamRecord } from "../src/unifloTransport.ts";

type Stage = { count: number; maxMs: number; totalMs: number; maxDepth?: number; maxKiB?: number };
function observe(t: TestContext) {
  let mono = 0, wall = 0;
  const events: Record<string, unknown>[] = [];
  const monitor = startHostEventLoopMonitor({
    emit: (_, kind, __, data) => { if (kind === "perf.host_lag") events.push(data); },
    monotonicNowMs: () => mono, wallNowMs: () => wall, readMemory: () => ({ rss: 0, heapUsed: 0 }),
  });
  t.after(() => monitor.stop());
  const tick = (delay = HOSTD_EVENT_LOOP_LAG_WARN_MS, jump = 0) => {
    mono += HOSTD_EVENT_LOOP_SAMPLE_MS + delay;
    wall += HOSTD_EVENT_LOOP_SAMPLE_MS + delay + jump;
    return monitor.sampleNow();
  };
  const latest = () => events.at(-1)?.stages as Record<string, Stage> | undefined;
  return { events, tick, latest };
}

const sentinel = "private-fixture-not-telemetry";
function decode() {
  const text = Buffer.from("data: " + JSON.stringify({ type: "event", text: sentinel }));
  const data = parseStreamRecord({ kind: "frame", length: text.length, parts: [text] }, new AbortController().signal);
  assert.ok(data && !(data instanceof Promise) && data.data.text === sentinel);
}

test("the lag window sees actual quota revalidation, collection, serialization and decoding, never input data", t => {
  const home = mkdtempSync(join(tmpdir(), "host-stage-"));
  const saved = { HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME, USERPROFILE: process.env.USERPROFILE };
  t.after(() => {
    for (const [k, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[k];
      else process.env[k] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });
  const dir = join(home, sentinel);
  mkdirSync(dir);
  process.env.HOME = process.env.USERPROFILE = home;
  process.env.CODEX_HOME = dir;
  const file = join(dir, "auth.json");
  writeFileSync(file, JSON.stringify({ auth_mode: sentinel }));
  const h = new Host({ autoStartUniflo: false, log() {},
    config: { deviceId: "host", name: sentinel, server: "https://pocket.example.com", token: "fixture" } });
  t.after(() => h.stop());
  const { tick, events, latest } = observe(t);
  h["publishNow"]();
  const before = getUsageQuotaRevision();
  assert.equal(getUsageQuotaRevision(), before);
  writeFileSync(file, JSON.stringify({ auth_mode: sentinel + "-replacement" }));
  assert.ok(getUsageQuotaRevision() > before, "warm timing does not weaken identity validation");
  decode();
  tick();
  assert.equal(events.length, 1);
  const stages = latest();
  assert.ok(stages);
  for (const name of ["usageIdentity", "usageRead", "collect", "snapshotJSON", "streamDecode"]) {
    const stage = stages[name];
    assert.ok(stage && stage.count > 0 && stage.maxMs >= 0 && stage.totalMs >= stage.maxMs, name);
  }
  assert.equal(stages.streamDecode?.maxKiB, 1);
  assert.ok(!JSON.stringify(events).includes(sentinel));
  assert.ok(!JSON.stringify(events).includes(home));
  for (const entry of Object.values(stages)) assert.ok(Object.values(entry).every(Number.isFinite));
  tick();
  assert.equal(latest(), undefined, "no carryover into the next warning");
});

test("quota readers are bounded on the actual file, reject oversized or malformed content and close every path", t => {
  const dir = mkdtempSync(join(tmpdir(), "stage-quota-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "auth.json");
  const exact = "{}".padEnd(MAX_AUTH_FILE_BYTES);
  writeFileSync(path, exact);
  assert.deepEqual(readSmallJsonFile(path), {});
  assert.equal(readNonEmptySmallFile(path), "{}");
  writeFileSync(path, exact + " ");
  assert.equal(readSmallJsonFile(path), null);
  assert.equal(readNonEmptySmallFile(path), null);
  for (const value of ["", "  ", "[{}]", "{", "null"]) {
    writeFileSync(path, value);
    assert.equal(readSmallJsonFile(path), null);
  }
  rmSync(path);
  for (const invalid of [path, dir]) assert.equal(readNonEmptySmallFile(invalid), null);
});

test("timing records failures without changing the thrown error or accepting arbitrary labels", t => {
  const { tick, latest } = observe(t);
  const error = new Error(sentinel);
  assert.throws(() => measureHostStage("pageProject", () => { throw error; }), e => e === error);
  for (const invalid of [sentinel, "__proto__", "constructor"]) {
    assert.equal(measureHostStage(invalid as "collect", () => invalid), invalid);
  }
  tick();
  const window = latest();
  assert.deepEqual(Object.keys(window ?? {}), ["pageProject"]);
  assert.equal(window?.pageProject?.count, 1);
  assert.ok(!JSON.stringify(window).includes(sentinel));
});

test("drain on quiet and sleep windows too; do not misattribute earlier work to a later stall", t => {
  const { tick, events, latest } = observe(t);
  decode();
  tick(0);
  decode();
  assert.equal(tick(0, HOSTD_SLEEP_JUMP_GUARD_MS), null);
  assert.equal(events.length, 0);
  tick();
  assert.equal(latest(), undefined);
  decode();
  tick();
  assert.equal(latest()?.streamDecode?.count, 1);
});

test("cancelled and admitted waiters each contribute once; queue waits stay separate from synchronous costs", async t => {
  const { tick, latest } = observe(t);
  const semaphore = new BoundedUnifloSemaphore(1);
  const signal = new AbortController().signal;
  const release = await semaphore.acquire(signal);
  const next = semaphore.acquire(signal);
  const cancelled = new AbortController();
  const fail = semaphore.acquire(cancelled.signal);
  cancelled.abort(new Error(sentinel));
  await assert.rejects(fail, new RegExp(sentinel));
  release();
  (await next)();
  tick();
  const stages = latest();
  assert.equal(stages?.httpWait?.count, 2);
  assert.equal(stages?.httpWait?.maxDepth, 2);
  assert.ok(!JSON.stringify(stages).includes(sentinel));
  assert.equal(semaphore.inFlight, 0);
});
