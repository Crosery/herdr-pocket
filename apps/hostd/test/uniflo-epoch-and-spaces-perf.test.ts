import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Host } from "../src/host.ts";
import { UnifloAdapter } from "../src/uniflo.ts";

const session = "codex:epoch-test";
function page(pos: number) {
  return { events: [{ session, kind: "assistant_message", id: `msg-${pos}`, pos, ts: pos, text: `reply ${pos}` }] };
}
function fixture(get: () => Promise<unknown>) {
  const adapter = new UnifloAdapter();
  Object.assign(adapter, { get, refreshSoon() {} });
  const frame = (data: unknown) => adapter["onLiveFrame"](`data: ${JSON.stringify(data)}`);
  return { adapter, frame };
}

for (const boundary of ["epoch eviction", "cold lagged", "stop"] as const) {
  test(`${boundary} fences a delayed first page from cache and watermark`, async () => {
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => { release = resolve; });
    let reads = 0;
    const { adapter, frame } = fixture(async () => {
      if (++reads !== 1) return page(20);
      await delayed;
      return page(10);
    });
    const pending = adapter.events(session);
    if (boundary === "epoch eviction") {
      adapter.invalidateSessionEventsCache(session);
      for (let i = 0; i < 256; i++) adapter.invalidateSessionEventsCache(`other-${i}`);
      assert.equal(adapter["eventsEpoch"].has(session), false);
    } else if (boundary === "cold lagged") frame({ type: "lagged" });
    else adapter.stop();
    const fresh = await adapter.events(session);
    assert.equal(fresh.events[0]?.id, "msg-20");
    release();
    await pending;
    assert.deepEqual(adapter.getSessionCausalWatermark(session), { baselinePos: 20, baselineEventId: "msg-20" });
    assert.deepEqual(await adapter.events(session), fresh);
    assert.equal(reads, 2);
  });
}

test("50 usage ticks preserve chat pages while a message invalidates them", async () => {
  let reads = 0;
  const usage = { kind: "usage", session, pos: 99, id: "tick" };
  const { adapter, frame } = fixture(async () => ({ events: [...page(++reads).events, usage] }));
  const first = await adapter.events(session);
  assert.deepEqual(first.events.map(e => e.id), ["msg-1"]);
  for (let i = 0; i < 50; i++) {
    frame({ type: "event", event: { ...usage, id: `tick-${i}` } });
    await adapter.events(session);
  }
  assert.equal(reads, 1);
  assert.deepEqual(adapter.getSessionCausalWatermark(session), { baselinePos: 1, baselineEventId: "msg-1" });
  frame({ type: "event", event: page(2).events[0] });
  assert.equal((await adapter.events(session)).events[0]?.id, "msg-2");
  assert.equal(reads, 2);
});

test("spaces.list returns built-ins during cold discovery and the last snapshot during refresh", async () => {
  const host = new Host({ config: { server: "http://127.0.0.1:9", token: "t", deviceId: "d", name: "test" }, log() {} });
  const spaces = [{ id: "s", name: "Space", tabs: 1, terminals: 1 }];
  host.app.spaces = async () => spaces;
  const list = () => host["handlers"]["spaces.list"]({}, "local");
  const discovered = [{ id: "claude", label: "Claude Code", takesTask: true }];
  for (const cold of [true, false]) {
    let finish!: () => void;
    const probe = new Promise<typeof discovered>((resolve) => { finish = () => resolve(discovered); });
    host["launchersCache"] = { at: Date.now(), list: probe };
    try {
      const result = await Promise.race([list(), setImmediate().then(() => null)]);
      assert.ok(result, "space listing must finish before the blocked probe is released");
      assert.deepEqual(result.spaces, spaces);
      assert.deepEqual(result.launchers.map(l => l.id), [cold ? "shell" : "claude"]);
    } finally {
      finish();
    }
    assert.deepEqual((await list()).launchers, discovered);
  }
});
