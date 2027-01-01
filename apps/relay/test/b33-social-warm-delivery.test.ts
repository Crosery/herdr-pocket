import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { WebSocket } from "ws";
import type { Notice, NotifyFrame, Reminder } from "@herdr-pocket/protocol";
import type { Llm } from "../src/assistant/llm.ts";
import { classifyNoticeForPushGate, PUSH_GATE_STARTUP_SILENCE_MS } from "../src/pushAlertGate.ts";
import { Relay } from "../src/server.ts";
import { Store } from "../src/store.ts";

const lastColdMs = PUSH_GATE_STARTUP_SILENCE_MS - 1;
// Bound a broken local socket; no assertion depends on wall-clock duration.
const watchdog = { timeout: PUSH_GATE_STARTUP_SILENCE_MS };

async function listen(t: TestContext, elapsedMs: number, llm: Llm, reminder?: Reminder) {
  const dir = mkdtempSync(join(tmpdir(), "pocket-social-notify-"));
  const dbPath = join(dir, "relay.db");
  const now = reminder?.dueAt ?? Date.now();
  if (reminder) {
    const seed = new Store(dbPath);
    try { seed.putReminder(reminder.id, reminder); } finally { seed.close(); }
  }
  const relay = new Relay({
    dbPath, adminToken: randomUUID(), log() {}, llm,
    // Only control the age of the relay. Keep all three real push windows intact.
    pushAlertGate: { startedAtMs: now - elapsedMs, now: () => now },
    assistantTiming: reminder ? { reminderTickMs: elapsedMs, now: () => now } : {},
  });
  let socket: WebSocket | undefined;
  t.after(async () => {
    socket?.terminate();
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const port = await relay.listen(0, "127.0.0.1");
  const { token } = relay.store.createDevice({ kind: "viewer", name: "测试手机" });
  const url = new URL(`ws://127.0.0.1:${port}/v1/notify`);
  url.searchParams.set("token", token);
  const ws = new WebSocket(url);
  socket = ws;
  const wire: Notice[] = [];
  ws.on("message", raw => {
    const frame = JSON.parse(String(raw)) as NotifyFrame;
    if (frame.type === "notice") wire.push(frame.notice);
  });
  const [raw] = await once(ws, "message", { signal: t.signal });
  assert.equal((JSON.parse(String(raw)) as NotifyFrame).type, "hello");
  const emitted: Notice[] = [];
  const unsubscribe = relay.assistant.onNotice(n => emitted.push(n));
  t.after(() => { unsubscribe(); });

  // A pong on this same WS follows any frames enqueued by onNotice. This also
  // proves absence of a live frame without inferring it from a sleep or replay.
  async function received() {
    const marker = randomUUID();
    const pong = once(ws, "pong", { signal: t.signal });
    ws.ping(marker);
    const [payload] = await pong;
    assert.equal(String(payload), marker);
    return wire;
  }
  return { relay, emitted, received };
}

for (const category of ["completion", "blocking"] as const) {
  for (const cold of [true, false]) {
    test(`notify_owner: ${category} is ${cold ? "silent just before" : "delivered at"} the startup boundary`, watchdog, async t => {
      const urgent = category === "blocking";
      const dedupKey = randomUUID();
      let requested = false;
      const { relay, emitted, received } = await listen(t, cold ? lastColdMs : PUSH_GATE_STARTUP_SILENCE_MS, async () => {
        if (requested) return { model: "local", stopReason: "end_turn", content: [{ type: "text", text: "已记录。" }] };
        requested = true;
        const input = urgent
          ? { urgency: "urgent", dedupKey, title: "订单队列积压告警", summary: "订单消费队列持续积压，请确认是否扩容。" }
          : { urgency: "normal", dedupKey, title: "例行构建完成", summary: "自动化回归已跑完，常规同步进度。" };
        return { model: "local", stopReason: "tool_use", content: [{ type: "tool_use", id: randomUUID(), name: "notify_owner", input }] };
      });
      relay.ownerActivity.record({ surface: "desktop", kind: "app_focus" });
      assert.equal(relay.ownerActivity.snapshot().isActiveInPocket, true);
      await relay.assistant.ingestChannelMessage({
        text: urgent ? "线上订单消费队列持续积压，急需拍板是否扩容！" : "把今天的例行构建进度同步一下",
        origin: urgent ? { channel: "agent", chatType: "system" } : { channel: "app", chatType: "dm" },
        senderRole: urgent ? "system" : "owner",
        flushImmediately: true,
      });
      const audit = relay.assistant.getOutboundAuditLog().find(a => a.kind === "notify_owner" && a.dedupKey === dedupKey);
      assert.equal(audit?.status, "sent");
      assert.deepEqual([...audit.deliveredChannels].sort(), ["desktop_notify", "phone_push"]);
      assert.equal(emitted.length, 1);
      const source = emitted[0]!;
      assert.equal(source.dedupKey, dedupKey);
      assert.equal(classifyNoticeForPushGate(source).category, category);
      assert.equal(source.urgent, urgent);
      const frames = await received();
      assert.deepEqual(frames.map(n => [n.id, n.dedupKey, n.kind, n.urgent]), cold ? [] : [
        [source.id, dedupKey, urgent ? "blocked" : "done", urgent],
      ]);
    });
  }
}

test("a due user reminder still reaches the real notify socket inside startup silence", watchdog, async t => {
  // Mock both halves of the shared timer queue: the WS heartbeat starts as a
  // timeout and is later cleared as an interval. The loopback socket stays real.
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const createdAt = Date.now();
  const reminder = { id: randomUUID(), text: "复查发版清单", createdAt, dueAt: createdAt + lastColdMs };
  const { relay, emitted, received } = await listen(t, lastColdMs, async () => assert.fail("reminders need no model"), reminder);
  assert.deepEqual(relay.assistant.state().reminders, [reminder]);
  const fired = new Promise<Notice>(resolve => {
    const stop = relay.assistant.onNotice(n => { stop(); resolve(n); });
  });
  t.mock.timers.tick(lastColdMs);
  const source = await fired;
  assert.equal(source.kind, "reminder");
  assert.equal(emitted.length, 1);
  const frames = await received();
  assert.deepEqual(frames.map(n => [n.id, n.kind]), [[source.id, "reminder"]]);
  assert.ok(frames[0]!.body.includes(reminder.text));
  assert.deepEqual(relay.assistant.state().reminders, []);
});
