import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { on } from "node:events";
import { test, type TestContext } from "node:test";
import { WebSocket } from "ws";
import { PROTOCOL_VERSION, type ServerFrame, type RpcMethod } from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";

// Fail a broken handshake instead of waiting indefinitely on an open socket.
const WIRE_WATCHDOG_MS = 10_000;

async function fixture(t: TestContext) {
  const relay = new Relay({ dbPath: ":memory:", adminToken: randomUUID(), log: () => {},
    autoSyncUiBundles: false, releasePollIntervalMs: 0, pluginModelSyncIntervalMs: 0 });
  const hostName = "localhost";
  const port = await relay.listen(0, hostName);
  const clients: WebSocket[] = [];
  t.after(async () => {
    for (const ws of clients) ws.terminate();
    await relay.close();
  });
  async function connect(kind: "host" | "viewer") {
    const { device, token } = relay.store.createDevice({ name: kind, kind });
    const ws = new WebSocket(`ws://${hostName}:${port}/v1/ws`, { headers: { authorization: "Bearer " + token } });
    clients.push(ws);
    const events = on(ws, "message", { signal: t.signal });
    async function read<T extends ServerFrame["type"]>(type: T, match?: (frame: Extract<ServerFrame, { type: T }>) => boolean) {
      for (;;) {
        const event = await events.next();
        if (event.done) throw new Error("socket closed");
        const frame = JSON.parse(String(event.value[0])) as Extract<ServerFrame, { type: T }>;
        if (frame.type === type && (!match || match(frame))) return frame;
      }
    }
    const snapshot = await read("snapshot");
    const send = (frame: Record<string, unknown>) => ws.send(JSON.stringify(frame));
    return { ws, device, read, send, snapshot, hello: (capabilities?: unknown) => send({ type: "hello", version: PROTOCOL_VERSION, capabilities }) };
  }
  return { relay, connect };
}

test("only live host advertisements survive the hello, broadcast and snapshot paths", { timeout: WIRE_WATCHDOG_MS }, async t => {
  const { connect } = await fixture(t);
  const host = await connect("host");
  const viewer = await connect("viewer");
  const nextHost = () => viewer.read("device", f => f.device.id === host.device.id);
  const caps = { guardedIdleClose: true, workspaceImport: true };
  host.hello({ ...caps, rogue: "not public" });
  assert.deepEqual((await nextHost()).device.capabilities, caps);
  viewer.hello(caps);
  assert.equal((await viewer.read("device", f => f.device.id === viewer.device.id)).device.capabilities, undefined);
  const late = await connect("viewer");
  assert.deepEqual(late.snapshot.devices.find(d => d.id === host.device.id)?.capabilities, caps);
  host.hello({ guardedIdleClose: "true" });
  assert.equal((await nextHost()).device.capabilities?.guardedIdleClose, false);
  host.hello();
  assert.equal((await nextHost()).device.capabilities, undefined);
  host.hello(caps);
  assert.deepEqual((await nextHost()).device.capabilities, caps);
  host.ws.close();
  const offline = (await nextHost()).device;
  assert.equal(offline.online, false);
  assert.equal(offline.capabilities, undefined);
});

test("peer hosts and relay automation cannot invoke owner workspace or conditional-close operations", { timeout: WIRE_WATCHDOG_MS }, async t => {
  const { relay, connect } = await fixture(t);
  const target = await connect("host");
  const peer = await connect("host");
  const viewer = await connect("viewer");
  const to = target.device.id;
  const method = "terminal.closeIfIdle";
  const params = { agent: "hc:demo", operationId: randomUUID(), expectedStatus: "idle" as const };
  const old = randomUUID();
  viewer.send({ type: "rpc", id: old, method, to, params });
  const fallback = await viewer.read("rpc_result", f => f.id === old);
  assert.deepEqual(fallback.result, { outcome: "unsupported" });
  target.hello({ guardedIdleClose: true, workspaceImport: true });
  await viewer.read("device", f => f.device.id === to && f.device.capabilities?.guardedIdleClose === true);
  for (const protectedMethod of [method, "workspace.discoverImportable", "workspace.importSpaces", "workspace.undoImport"] satisfies RpcMethod[]) {
    const id = randomUUID();
    peer.send({ type: "rpc", id, method: protectedMethod, to, params });
    assert.equal((await peer.read("rpc_result", f => f.id === id)).error?.code, "forbidden");
  }
  await assert.rejects(relay.callHost(to, method, params), { code: "forbidden" });
  const id = randomUUID();
  viewer.send({ type: "rpc", id, method, to, params });
  const forwarded = await target.read("rpc");
  assert.equal(forwarded.from, viewer.device.id);
  assert.equal(forwarded.method, method);
  assert.deepEqual(forwarded.params, params);
  const result = { outcome: "notEligible", currentStatus: "working" };
  target.send({ type: "rpc_result", id: forwarded.id, result });
  assert.deepEqual((await viewer.read("rpc_result", f => f.id === id)).result, result);
});
