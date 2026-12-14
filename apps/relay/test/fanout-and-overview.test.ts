import assert from "node:assert/strict";
import { test } from "node:test";
import { CONN_BUFFER_CLOSE_FACTOR, Relay } from "../src/server.ts";

test("multicast shares UTF-8 text while preserving order, exclusions, viewer privacy and per-socket queue limits", async (t) => {
  const frame = { type: "assistant_item", item: { text: "任务𠮷".repeat(2_000) } };
  const wire = JSON.stringify(frame);
  const limit = Buffer.byteLength(wire);
  const relay = new Relay({ dbPath: ":memory:", connBufferBytes: limit, log() {} });
  t.after(() => relay.close());
  const writes: [string, Buffer][] = [];
  const closed: string[] = [];
  function peer(id: string, tab: string, bufferedAmount = 0, readyState = 1) {
    return {
      device: { id, name: id },
      ws: {
        readyState, bufferedAmount,
        send(data: string | Buffer, options?: { binary?: boolean }) {
          assert.equal(options?.binary ?? typeof data !== "string", false, "the frame must remain a text message");
          writes.push([tab, typeof data === "string" ? Buffer.from(data) : data]);
        },
        terminate() { closed.push(tab); this.readyState = 3; },
      },
    };
  }
  type Peer = ReturnType<typeof peer>;
  const router = relay as unknown as {
    hostConns: Map<string, Peer>;
    viewerConns: Map<string, Set<Peer>>;
    broadcast(frame: unknown, exceptId?: string): void;
    toViewers(frame: unknown): void;
  };
  router.hostConns.set("host", peer("host", "host"));
  router.broadcast({ type: "agents", toJSON() { assert.fail("nothing to encode for a lone publisher"); } }, "host");
  const atBoundary = limit * CONN_BUFFER_CLOSE_FACTOR - limit;
  router.viewerConns.set("one", new Set([
    peer("one", "active"), peer("one", "boundary", atBoundary),
    peer("one", "overflow", atBoundary + 1), peer("one", "closed", 0, 3),
  ]));
  for (let i = 0; i < 256; i++) router.viewerConns.set(`v-${i}`, new Set([peer(`v-${i}`, `tab-${i}`, limit)]));
  router.toViewers(frame);
  const tabs = Array.from({ length: 256 }, (_, i) => `tab-${i}`);
  assert.deepEqual(closed, ["overflow"]);
  assert.deepEqual(writes.map(([tab]) => tab), ["active", "boundary", ...tabs]);
  assert.equal(writes[0]![1].toString(), wire);
  assert.equal(new Set(writes.map(([, payload]) => payload)).size, 1, "encode once, including for slow viewers");
  writes.length = 0;
  router.broadcast({ type: "device_removed", id: "removed", seq: 7 }, "one");
  assert.deepEqual(writes.map(([tab]) => tab), ["host", ...tabs]);
});

test("health reports a live count without reading device identity records", async (t) => {
  const relay = new Relay({ dbPath: ":memory:", log() {} });
  t.after(() => relay.close());
  const port = await relay.listen(0, "127.0.0.1");
  const reads = t.mock.method(relay.store, "listDevices");
  async function count(path: string) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`);
    assert.equal(response.status, 200);
    return (await response.json() as { devices: number }).devices;
  }
  assert.equal(await count("/v1/health"), 0);
  const { device } = relay.store.createDevice({ kind: "host", name: "host" });
  relay.store.createDevice({ kind: "viewer", name: "viewer" });
  assert.equal(await count("/"), 2);
  relay.store.deleteDevice(device.id);
  assert.equal(await count("/v1/health"), 1);
  assert.equal(reads.mock.callCount(), 0, "health must not materialize device rows");
});

test("overview counts only the last 5000 matching events by insertion order, without loading log bodies", (t) => {
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const cutoff = now - 86_400_000;
  const relay = new Relay({ dbPath: ":memory:", log() {} });
  t.after(() => relay.close());
  const reads = t.mock.method(relay.store, "queryEvents");
  const summary = () => relay["overview"]().last24h;
  const event = { ts: now, source: "host", level: "error", kind: "rpc", msg: "test", data: "invalid JSON" };
  assert.deepEqual(summary(), { warn: 0, error: 0 });
  relay.store.putEvents([
    event, event,
    ...Array.from({ length: 4999 }, () => ({ ...event, level: "warn" })),
    { ...event, ts: cutoff }, { ...event, ts: cutoff - 1 }, { ...event, level: "info" },
  ]);
  assert.deepEqual(summary(), { warn: 4999, error: 1 });
  relay.store.putEvents([{ ...event, ts: now + 1 }]);
  assert.deepEqual(summary(), { warn: 4998, error: 2 });
  relay.store.pruneEvents(cutoff + 1, 2);
  assert.deepEqual(summary(), { warn: 0, error: 1 });
  assert.equal(reads.mock.callCount(), 0, "summary must not fetch full rows");
});
