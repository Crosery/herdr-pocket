import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  clearSessionEventsCache, createSessionPrefetcher, getCachedSessionEvents,
  MAX_BACKGROUND_CACHED_SESSIONS, PREFETCH_TTL_MS, setCachedSessionEvents,
  trimSessionEventsCacheForBackground,
} from "../src/lib/sessionEventsCache.ts";
import { logger, logStore } from "../src/lib/log.ts";
import {
  recordClickPaintSample, recordClientRpcSample, recordKeyPaintSample,
  resetPerfTelemetryForTest, startDesktopPerfTelemetry,
} from "../src/lib/perfTelemetry.ts";

const agents = Array.from({ length: 32 }, (_, i) => `agent-${i}`);
const events = (id: string) => [{ id, kind: "user" as const, ts: 1, text: id, session: "session", pos: id }];

test("queued workers skip live-filled sessions and release their deduplication slots", async (t) => {
  clearSessionEventsCache();
  t.after(clearSessionEventsCache);
  let now = 1;
  let calls = 0;
  const gate = Promise.withResolvers<void>();
  const worker = createSessionPrefetcher(async () => {
    calls++;
    await gate.promise;
    return { events: events("rpc") };
  }, { concurrency: 2, now: () => now });
  const pending = agents.map((key) => worker.prefetch("host", key, "session"));
  assert.equal(calls, 2);
  for (const key of agents.slice(2)) setCachedSessionEvents(key, "session", events("live"), null, now);
  gate.resolve();
  await Promise.all(pending);
  assert.equal(calls, 2);
  for (const key of agents.slice(2)) assert.equal(getCachedSessionEvents(key, "session")?.events[0]?.id, "live");
  now += PREFETCH_TTL_MS;
  await worker.prefetch("host", agents[2]!, "session");
  assert.equal(calls, 3);
});

test("sidebar idle warm set survives repeated pressure trims within the freshness TTL", async (t) => {
  clearSessionEventsCache();
  t.after(clearSessionEventsCache);
  const sidebar = readFileSync(new URL("../src/shell/ShellSidebar.tsx", import.meta.url), "utf8");
  assert.match(sidebar, /\.slice\(0, SIDEBAR_IDLE_PREWARM_LIMIT\)/);
  assert.match(sidebar, /const SIDEBAR_IDLE_PREWARM_LIMIT = MAX_BACKGROUND_CACHED_SESSIONS;/);
  let calls = 0;
  const worker = createSessionPrefetcher(async () => {
    calls++;
    return { events: events("rpc") };
  }, { now: () => 1 });
  const warm = () => Promise.all(agents.slice(0, MAX_BACKGROUND_CACHED_SESSIONS)
    .map((key) => worker.prefetch("host", key, "session")));
  await warm();
  assert.equal(calls, 12);
  for (let i = 0; i < 100; i++) {
    assert.equal(trimSessionEventsCacheForBackground(), 0);
    await warm();
  }
  assert.equal(calls, 12);
});

test("periodic FPS and RPC records survive the real logger with every field intact", (t) => {
  resetPerfTelemetryForTest();
  let start!: () => void;
  let frame!: FrameRequestCallback;
  const browser = Object.assign(new EventTarget(), {
    innerWidth: 1280, innerHeight: 720,
    setTimeout(fn: () => void) { start = fn; return 1; },
    setInterval() { return 2; }, clearTimeout() {}, clearInterval() {},
  });
  const globals = { window: browser, requestAnimationFrame(fn: FrameRequestCallback) { frame = fn; return 1; }, cancelAnimationFrame() {} };
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : Reflect.deleteProperty(globalThis, key));
  }
  const info = t.mock.method(logger, "info");
  const stop = startDesktopPerfTelemetry();
  try {
    recordClientRpcSample("session.events", 42, true, true);
    recordClickPaintSample(12, "open");
    recordKeyPaintSample(8, "a");
    start();
    for (let i = 0; i <= 313; i++) frame(1 + i * 16);
    const stored = (scope: string) => {
      const raw = info.mock.calls.find((call) => call.arguments[0] === scope)?.arguments[2];
      assert.ok(raw, scope);
      assert.ok(Object.keys(raw).length <= 24, `${scope}: ${Object.keys(raw).length} fields`);
      const rawData = logStore.get().entries.findLast((entry) => entry.scope === scope)?.data;
      const { _run: _dropRun, _seq: _dropSeq, ...data } = (rawData ?? {}) as Record<string, unknown>;
      assert.deepEqual(data, raw);
      return data;
    };
    const fps = stored("perf.fps");
    const rpc = stored("perf.rpc");
    assert.equal(Object.keys({ ...fps, ...rpc }).length, 41);
    assert.equal(fps.frames, 313);
    assert.equal(rpc.rpcCount, 1);
    assert.equal(rpc.rpcP95Ms, 42);
    assert.equal(rpc.totalAgents, 0);
    assert.equal(rpc.clickCount, 1);
    assert.equal(rpc.keyCount, 1);
  } finally {
    stop();
    resetPerfTelemetryForTest();
  }
});
