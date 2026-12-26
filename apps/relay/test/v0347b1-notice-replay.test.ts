import assert from "node:assert/strict";
import { on, once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { WebSocket } from "ws";
import { noticeIdentity, type Agent, type NotifyFrame, type ServerFrame } from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";

const second = 1000, minute = 60 * second;
const epoch = Date.now();

async function loopback(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "notice-loopback-"));
  const relay = new Relay({
    dbPath: join(dir, "relay.db"), adminToken: randomUUID(), log() {},
    llm: async () => ({ model: "fixture", stopReason: "end_turn",
      content: [{ type: "text", text: "成了\n已核实打包结果，全部检查通过。" }] }),
    assistantTiming: { noticeGapMs: 0, minTurnMs: 0, deskTurnMs: 0, promptEpoch: 0 },
  });
  const sockets = new Set<WebSocket>();
  t.after(async () => {
    for (const ws of sockets) ws.terminate();
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const wakes: Array<() => Promise<void>> = [];
  relay.assistant["later"] = (_ms, fn) => { wakes.push(fn); };
  const port = await relay.listen(0, "127.0.0.1");
  const host = relay.store.createDevice({ kind: "host", name: "test sender" });
  const viewer = relay.store.createDevice({ kind: "viewer", name: "test observer" });
  function open(token: string, notify = false, since?: number) {
    const url = new URL(`ws://127.0.0.1:${port}/v1/${notify ? "notify" : "ws"}`);
    url.searchParams.set("token", token);
    if (since) url.searchParams.set("since", String(since));
    const ws = new WebSocket(url);
    sockets.add(ws);
    const frames = on(ws, "message", { signal: t.signal });
    const next = async <K extends (ServerFrame | NotifyFrame)["type"]>(type: K) => {
      for (;;) {
        const [data] = (await frames.next()).value!;
        const frame = JSON.parse(String(data)) as ServerFrame | NotifyFrame;
        if (frame.type === type) return frame as Extract<ServerFrame | NotifyFrame, { type: K }>;
      }
    };
    return { ws, next };
  }
  const monitor = open(viewer.token);
  await monitor.next("snapshot");
  async function connect() {
    const { ws, next } = open(host.token);
    ws.on("message", data => {
      const f = JSON.parse(String(data));
      if (f.type !== "rpc") return;
      const result = f.method === "session.events" ? { events: [{
        id: f.id, ts: epoch, kind: "assistant_message", text: "已完成打包和校验，产物已归档。",
      }] } : { text: "已完成打包和校验，产物已归档。" };
      ws.send(JSON.stringify({ type: "rpc_result", id: f.id, result }));
    });
    await next("welcome");
    async function publish(status: Agent["status"], statusSince: number, extra: Partial<Agent> & { elapsedMs?: number } = {}) {
      const row = { source: "hc", localId: "build", title: "构建检查", harness: "codex", status,
        sessionKey: "codex:build", statusSince, updatedAt: statusSince, turn: 1, isShell: false, ...extra };
      ws.send(JSON.stringify({ type: "agents", agents: [row] }));
      // A previous connection's offline broadcast may precede the new snapshot.
      let frame = await monitor.next("agents");
      while (!frame.agents.length) frame = await monitor.next("agents");
      assert.equal(frame.agents[0]!.status, status);
      return frame.agents[0]!;
    }
    return { ws, publish };
  }
  return { relay, host, wakes, connect, async notify(since?: number) {
    const viewerSocket = open(viewer.token, true, since);
    await viewerSocket.next("hello");
    return viewerSocket.next;
  } };
}

// The outer timeout only bounds a broken socket. Every step awaits a real
// frame/close edge; there is no assumed delivery order between viewers.
test("live notifications, concurrent subscribers and durable since replay carry one identical frozen stop", { timeout: minute }, async t => {
  const { host, wakes, connect, notify } = await loopback(t);
  const { publish } = await connect();
  const primary = await notify();
  const companion = await notify();
  await publish("working", epoch - second, { title: "子代理 · 构建" });
  const a = await publish("done", epoch, { key: "foreign", deviceId: "foreign", elapsedMs: minute });
  assert.equal(wakes.length, 1);
  for (const wake of wakes.splice(0)) await wake();
  const { notice } = await primary("notice");
  assert.equal(notice.agent, host.device.id + "/hc:build");
  assert.equal(notice.targetIdentity, noticeIdentity(a));
  assert.equal(notice.elapsedMs, second);
  assert.equal(notice.isSubagent, true);
  assert.deepEqual((await companion("notice")).notice, notice);
  const replay = await notify(notice.ts - 1);
  assert.deepEqual((await replay("notice")).notice, notice);
});

for (const replace of [false, true]) {
  test(`${replace ? "replacement" : "disconnect"} retires work without clearing a successor's new observation`, { timeout: minute }, async t => {
    const { host, relay, wakes, connect } = await loopback(t);
    const first = await connect();
    await first.publish("working", epoch - minute);
    const closing = once(relay["hostConns"].get(host.device.id)!.ws, "close");
    if (!replace) {
      first.ws.close();
      await closing;
    }
    const secondHost = await connect();
    await secondHost.publish("done", epoch);
    assert.equal(wakes.length, 0);
    await secondHost.publish("working", epoch, { turn: 2 });
    await closing;
    await secondHost.publish("done", epoch + second, { turn: 2 });
    assert.equal(wakes.length, 1);
    await wakes.shift()!();
    assert.deepEqual(relay.assistant.noticesSince(epoch - 1).map(n => n.elapsedMs), [second]);
  });
}
