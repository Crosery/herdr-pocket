import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test, type TestContext } from "node:test";
import type { Notice } from "@herdr-pocket/protocol";
import type { WebSocket } from "ws";
import { Relay } from "../src/server.ts";

class Peer extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  pings = 0;
  frames: string[] = [];
  socket() { return this as unknown as WebSocket; }
  send(data: string) { this.frames.push(data); }
  ping() { this.pings++; }
  close() { this.readyState = 3; this.emit("close"); }
  terminate() { this.close(); }
}

const period = 30_000;
function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  t.mock.method(performance, "now", () => Date.now());
  const relay = new Relay({ dbPath: ":memory:", releasePollIntervalMs: 0, log() {} });
  const sweep = t.mock.method(relay as unknown as { sweep(): void }, "sweep");
  t.after(async () => {
    if (!relay["closing"]) await relay.close();
  });
  return { relay, advance: (ms: number) => t.mock.timers.tick(ms), sweeps: () => sweep.mock.callCount() };
}

test("heartbeat sleeps with no sockets, keeps the original cadence on join, and stops on last disconnect or revocation", async t => {
  const { relay, advance, sweeps } = setup(t);
  advance(period * 2 + 1);
  assert.equal(sweeps(), 0);
  const { device } = relay.store.createDevice({ name: "host", kind: "host" });
  const host = new Peer();
  relay["onConnection"](host.socket(), device);
  advance(period - 2);
  assert.equal(host.pings, 0);
  const viewer = new Peer();
  const phone = relay.store.createDevice({ name: "phone", kind: "viewer" }).device;
  relay["onConnection"](viewer.socket(), phone);
  advance(1);
  assert.deepEqual([host.pings, viewer.pings], [1, 1]);
  const replacement = new Peer();
  relay["onConnection"](replacement.socket(), device);
  assert.equal(host.readyState, 3);
  viewer.close();
  advance(period);
  assert.equal(replacement.pings, 1);
  assert.equal(relay["removeDevice"](device.id, "revoked"), true);
  advance(period * 3);
  assert.equal(sweeps(), 2);
  const reconnect = new Peer();
  relay["onConnection"](reconnect.socket(), phone);
  advance(period - 1);
  reconnect.close();
  advance(period);
  assert.equal(sweeps(), 2, "a pending first heartbeat must also be cancellable");
  relay["onConnection"](new Peer().socket(), phone);
  await relay.close();
  advance(period * 2);
  assert.equal(sweeps(), 2);
});

test("a notify-only socket gets pings, inbound traffic resets misses, and silent or failed sockets release the timer", t => {
  const { relay, advance, sweeps } = setup(t);
  advance(period - 1);
  const push = new Peer();
  relay["onNotifyConnection"](push.socket(), 0);
  advance(1);
  assert.equal(push.pings, 1);
  push.emit("pong");
  advance(period);
  push.emit("message");
  advance(period);
  advance(period);
  assert.equal(push.readyState, 1);
  assert.equal(push.pings, 4);
  advance(period);
  assert.equal(push.readyState, 3);
  advance(period);
  assert.equal(sweeps(), 5);
  const failed = new Peer();
  relay["onNotifyConnection"](failed.socket(), 0);
  failed.emit("error", new Error("disconnected"));
  advance(period);
  assert.equal(sweeps(), 5);
});

test("notice encoding is lazy, shared by open subscribers, and skipped after the last one closes", t => {
  const { relay } = setup(t);
  const [send] = relay.assistant["sinks"];
  const body: Notice = { id: "n", ts: 1, kind: "reminder", title: "提醒", body: "消息𠮷" };
  let encodings = 0;
  const notice = { ...body, toJSON() { encodings++; return body; } };
  send!(notice);
  assert.equal(encodings, 0);
  const pending = new Peer();
  relay["onNotifyConnection"](pending.socket(), 0);
  pending.readyState = 2;
  send!(notice);
  assert.equal(encodings, 0);
  const clients = Array.from({ length: 32 }, () => new Peer());
  for (const c of clients) relay["onNotifyConnection"](c.socket(), 0);
  send!(notice);
  assert.equal(encodings, 1);
  assert.equal(pending.frames.length, 1);
  for (const c of clients) {
    assert.equal(c.frames[1], JSON.stringify({ type: "notice", notice: body }));
    c.close();
  }
  pending.close();
  send!(notice);
  assert.equal(encodings, 1);
});
