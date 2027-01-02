import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import WebSocket from "ws";
import type { AssistantItem, AssistantOrigin } from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";
import { Assistant } from "../src/assistant/assistant.ts";
import { Store } from "../src/store.ts";
import {
  PrivacyTelemetryCollector,
  validateTelemetryEvent,
} from "../src/privacyTelemetry.ts";
import {
  PrivacyTelemetryStore,
  mapClientLogToPrivacyTelemetry,
  mapRelayEventToPrivacyTelemetry,
} from "../src/telemetryPersistence.ts";
import { NOISY_INFO_EVENT_KINDS } from "../src/eventRetention.ts";
import {
  RelayEventLoopMonitor,
  WsSnapshotTelemetryTracker,
  instrumentSqliteDatabase,
} from "../src/relayRuntimeMetrics.ts";
import {
  setSqliteBusyRetryObserver,
  withSqliteBusyRetry,
} from "../src/assistant/socialPhoneStoreSchema.ts";
import { runTracedPhoneReply } from "../src/assistant/phoneTurnTelemetry.ts";
import { AssistantTelemetryTree } from "../src/assistant/telemetryTree.ts";
import { CollabBotCrudScope } from "../src/assistant/collabBotCrudTools.ts";
import { ProjectBotRuntime } from "../src/assistant/projectBotRuntime.ts";
import { ProjectBotStore } from "../src/assistant/projectBotStore.ts";
import {
  isVerifiedOwnerDirectItem,
  registerDirectChat,
} from "../src/assistant/directOwnerChat.ts";
import type { Llm } from "../src/assistant/llmTypes.ts";

const FAST_POLL_INTERVAL_MS = 20;
const RELAY_WAIT_TIMEOUT_MS = 4_000;
const SLOW_SQLITE_TEST_THRESHOLD_MS = 10;

async function waitUntil(predicate: () => boolean, timeoutMs = RELAY_WAIT_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, FAST_POLL_INTERVAL_MS));
  }
  assert.fail("condition timed out");
}

function makeMinimalAssistant(llm: Llm): { assistant: Assistant; store: Store } {
  const store = new Store(":memory:");
  const assistant = new Assistant({
    store,
    llm,
    model: "test-model",
    name: "小助",
    confirm: "never",
    host: {
      devices: () => [],
      agents: () => [],
      call: async () => ({} as never),
      toViewers: () => {},
      log: () => {},
    },
  });
  return { assistant, store };
}

test("Assistant.run closes rootSpan in finally on uncaught LLM error and abort with zero active trace leaks", async () => {
  // 1. Thrown LLM error closes rootSpan with status="error" immediately.
  {
    const { assistant, store } = makeMinimalAssistant(async () => {
      throw new Error("synthetic_upstream_crash");
    });
    try {
      await assert.rejects(
        () => (assistant as unknown as { run: (msgs: unknown[], opts: Record<string, unknown>) => Promise<unknown> }).run(
          [{ role: "user", content: "检查状态" }],
          { occasion: "text", explicitTraceId: "tr_err_leak_check" },
        ),
        /synthetic_upstream_crash/,
      );
      const stats = assistant.telemetryStats();
      assert.equal(stats.activeTraces, 0, "errored turn must never leak an active rootSpan");
      const trace = assistant.recentTraces(20).find((tr) => tr.traceId === "tr_err_leak_check");
      assert.ok(trace);
      assert.equal(trace?.status, "error");
      assert.ok((trace?.durationMs ?? -1) >= 0 && (trace?.durationMs ?? 999_999) < 10_000);
    } finally {
      assistant.close();
      store.close();
    }
  }

  // 2. Mid-flight abort closes rootSpan with status="aborted".
  {
    const ctrl = new AbortController();
    const { assistant, store } = makeMinimalAssistant(async () => {
      ctrl.abort();
      throw new Error("aborted_by_user");
    });
    try {
      await assert.rejects(
        () => (assistant as unknown as { run: (msgs: unknown[], opts: Record<string, unknown>) => Promise<unknown> }).run(
          [{ role: "user", content: "停止测试" }],
          { occasion: "text", signal: ctrl.signal, explicitTraceId: "tr_abort_leak_check" },
        ),
      );
      assert.equal(assistant.telemetryStats().activeTraces, 0);
      const trace = assistant.recentTraces(20).find((tr) => tr.traceId === "tr_abort_leak_check");
      assert.equal(trace?.status, "aborted");
    } finally {
      assistant.close();
      store.close();
    }
  }
});

test("Structured tool failures ({ ok: false } / { error }) propagate to toolSpan.status, traceSteps.status, and assistant.tool warn events", async () => {
  let round = 0;
  const recordedEvents: Array<{ kind: string; level?: string; msg: string; data?: Record<string, unknown> }> = [];
  const store = new Store(":memory:");
  const assistant = new Assistant({
    store,
    llm: async () => {
      round += 1;
      if (round === 1) {
        return {
          model: "test-model",
          stopReason: "tool_use",
          content: [{ type: "tool_use", id: "tu_fail_1", name: "list_agents", input: {} }],
        };
      }
      return {
        model: "test-model",
        stopReason: "end_turn",
        content: [{ type: "text", text: "刚才查询失败了，我已记录错误。" }],
      };
    },
    model: "test-model",
    name: "小助",
    confirm: "never",
    host: {
      devices: () => [],
      agents: () => [],
      call: async () => ({} as never),
      toViewers: () => {},
      log: () => {},
      event: (ev) => recordedEvents.push(ev),
    },
  });

  // Override internal tool dispatcher to return a structured JSON error without throwing.
  (assistant as unknown as { tool: () => Promise<{ out: string; step: string }> }).tool = async () => ({
    out: JSON.stringify({ error: "agent_directory_unavailable", errorCode: "dir_offline" }),
    step: "查看会话列表",
  });

  try {
    const res = await (assistant as unknown as {
      run: (msgs: unknown[], opts: Record<string, unknown>) => Promise<{ traceSteps?: Array<{ status: string; title: string }> }>;
    }).run(
      [{ role: "user", content: "看看当前有哪些 agent" }],
      { occasion: "text", explicitTraceId: "tr_structured_fail" },
    );

    const step = res.traceSteps?.find((s) => s.title === "查看会话列表");
    assert.equal(step?.status, "error", "traceSteps must mark structured { error } outputs as error");

    const trace = assistant.recentTraces(20).find((tr) => tr.traceId === "tr_structured_fail");
    const toolSpan = trace?.tree.children.find((node) => node.span.op === "list_agents");
    assert.equal(toolSpan?.span.status, "error", "toolSpan must record error for structured tool failure");

    const toolWarn = recordedEvents.find((e) => e.kind === "assistant.tool" && e.level === "warn");
    assert.equal(toolWarn?.data?.errorCode, "dir_offline");
  } finally {
    assistant.close();
    store.close();
  }
});

test("runTracedPhoneReply creates connector/feishu.turn trace and persists social.turn + expanded telemetry kinds to SQLite", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const telStore = new PrivacyTelemetryStore(db);
    const collector = new PrivacyTelemetryCollector({ store: telStore });
    const tree = new AssistantTelemetryTree();
    const relayEvents: Array<{ kind: string; level?: string; msg: string; data?: Record<string, unknown> }> = [];

    const origin: AssistantOrigin = {
      channel: "feishu",
      chatType: "dm",
      senderId: "ou_owner_1",
      threadId: "oc_dm_1",
      externalMessageId: "om_1",
      connectorId: "feishu_1",
      channelLabel: "飞书",
      direction: "inbound",
    };
    const reply = await runTracedPhoneReply({
      telemetryTree: tree,
      recordEvent: (ev) => {
        relayEvents.push(ev);
        const mapped = mapRelayEventToPrivacyTelemetry(
          { kind: ev.kind, level: ev.level ?? "info", ts: Date.now(), data: ev.data },
          { appVersion: "0.3.46-beta.34", nowMs: Date.now() },
        );
        if (mapped) collector.recordInternal(mapped);
      },
      assistantName: "小助",
      llm: async () => ({ model: "m", stopReason: "end_turn", content: [{ type: "text", text: "下午三点准时见。" }] }),
      origin,
      boundary: {
        partitionKey: { assistantId: "main", bindingId: "fb_1", channel: "feishu", connectorId: "feishu_1", roomOrThreadId: "oc_dm_1", contactScope: "owner_dm" },
        currentInbound: { text: "下午三点见", origin, createdAt: Date.now() },
      },
      partitionId: "part_trace_1",
      signal: new AbortController().signal,
      maxTokens: 256,
      explicitTraceId: "tr_fs_shared_1",
    });

    assert.equal(reply, "下午三点准时见。");
    assert.equal(tree.stats().activeTraces, 0);
    const summary = tree.getTraceTree("tr_fs_shared_1");
    assert.equal(summary?.module, "connector");
    assert.equal(summary?.op, "feishu.turn");
    assert.equal(summary?.status, "ok");

    assert.ok(relayEvents.some((e) => e.kind === "social.turn" && e.data?.traceId === "tr_fs_shared_1"));
    assert.equal(collector.stats().byEvent["social.turn"]?.count, 1);

    // Verify all newly expanded client & relay telemetry events validate and map cleanly,
    // including client-specific duration fields (blockMs, latencyMs, bootDurationMs, frameMaxMs, rpcP95Ms).
    const nowMs = Date.now();
    const clientDurationCases: Array<{
      kind: string;
      event: string;
      level: string;
      data: Record<string, unknown>;
      expectedDurationMs: number;
    }> = [
      { kind: "app.boundary", event: "app.boundary", level: "error", data: { ms: 42 }, expectedDurationMs: 42 },
      { kind: "perf.freeze", event: "perf.freeze", level: "warn", data: { blockMs: 318 }, expectedDurationMs: 318 },
      { kind: "perf.tap", event: "perf.tap", level: "warn", data: { latencyMs: 145 }, expectedDurationMs: 145 },
      { kind: "sys.mobile_boot", event: "app.boot", level: "info", data: { bootDurationMs: 1240 }, expectedDurationMs: 1240 },
      { kind: "perf.fps", event: "perf.fps", level: "warn", data: { frameMaxMs: 92, frameP95Ms: 48 }, expectedDurationMs: 92 },
      { kind: "perf.fps", event: "perf.fps", level: "warn", data: { frameP95Ms: 55 }, expectedDurationMs: 55 },
      { kind: "perf.rpc", event: "rpc.latency", level: "info", data: { rpcP95Ms: 210, rpcAvgMs: 74 }, expectedDurationMs: 210 },
      { kind: "perf.click", event: "perf.click", level: "warn", data: { ms: 88 }, expectedDurationMs: 88 },
      { kind: "perf.host_lag", event: "perf.host_lag", level: "warn", data: { maxMs: 260 }, expectedDurationMs: 260 },
      { kind: "chat.deliver", event: "chat.deliver", level: "info", data: { ms: 64 }, expectedDurationMs: 64 },
    ];
    for (const tc of clientDurationCases) {
      const mapped = mapClientLogToPrivacyTelemetry(
        { kind: tc.kind, level: tc.level, ts: nowMs, data: tc.data },
        { platform: "macos", appVersion: "0.3.46-beta.34", nowMs },
      );
      assert.ok(mapped, `expected client event ${tc.kind} to map into privacy telemetry`);
      assert.equal(mapped?.event, tc.event);
      assert.equal(mapped?.durationMs, tc.expectedDurationMs, `expected ${tc.kind} durationMs=${tc.expectedDurationMs}`);
    }
    for (const kind of ["social.delivery", "perf.relay_lag", "perf.sqlite", "perf.ws_snapshot", "assistant.wake"] as const) {
      const mapped = mapRelayEventToPrivacyTelemetry(
        { kind, level: "warn", ts: nowMs, data: { ms: 120, bytesBucket: "256k_4m" } },
        { platform: "linux", appVersion: "0.3.46-beta.34", nowMs },
      );
      assert.ok(mapped, `expected relay event ${kind} to map into privacy telemetry`);
      assert.equal(mapped?.event, kind);
      assert.equal(mapped?.bytesBucket, "256k_4m");
    }
    assert.ok(validateTelemetryEvent({ event: "perf.fps", durationMs: 16, platform: "macos", appVersion: "0.3.46-beta.34" }, nowMs).ok);
    assert.ok(NOISY_INFO_EVENT_KINDS.includes("perf.fps"));
    assert.ok(!NOISY_INFO_EVENT_KINDS.includes("perf.frame"));
  } finally {
    db.close();
  }
});

test("Relay runtime metrics emit perf.relay_lag, perf.sqlite (slow query + busy retry), perf.ws_snapshot, and real ws.connect durationMs", async (t) => {
  // 1. RelayEventLoopMonitor emits perf.relay_lag when thresholds are exceeded (0ms test threshold).
  const elEvents: Array<{ kind: string; level: string; data?: Record<string, unknown> }> = [];
  const monitor = new RelayEventLoopMonitor({
    onEvent: (ev) => elEvents.push(ev),
    warnMs: 0,
    errorMs: 10_000,
    sampleIntervalMs: 60_000,
  });
  monitor.start();
  const sample = monitor.sample();
  monitor.stop();
  assert.equal(sample.emitted, true);
  assert.equal(elEvents[0]?.kind, "perf.relay_lag");

  // 2. instrumentSqliteDatabase reports sanitized SQL op on slow queries without leaking literals.
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE items (id TEXT, secret TEXT)");
  const slowQueries: Array<{ op: string; durationMs: number }> = [];
  let fakeClock = 0;
  instrumentSqliteDatabase(db, {
    slowThresholdMs: SLOW_SQLITE_TEST_THRESHOLD_MS,
    nowMs: () => {
      fakeClock += 25;
      return fakeClock;
    },
    onSlowQuery: (info) => slowQueries.push(info),
  });
  db.prepare("INSERT INTO items (id, secret) VALUES (?, ?)").run("1", "sk-never-leak-this");
  assert.equal(slowQueries.length, 1);
  assert.equal(slowQueries[0]?.op, "INSERT items");
  assert.ok(!slowQueries[0]!.op.includes("sk-never-leak-this"));

  // 3. withSqliteBusyRetry reports retries via observer.
  const busyReports: Array<{ retries: number; waitedMs: number; exhausted: boolean }> = [];
  setSqliteBusyRetryObserver((info) => busyReports.push(info));
  t.after(() => setSqliteBusyRetryObserver(null));
  let busyAttempts = 0;
  const val = withSqliteBusyRetry(() => {
    busyAttempts += 1;
    if (busyAttempts === 1) throw new Error("SQLITE_BUSY: database is locked");
    return "recovered";
  });
  assert.equal(val, "recovered");
  assert.equal(busyReports.length, 1);
  assert.equal(busyReports[0]?.retries, 1);
  assert.equal(busyReports[0]?.exhausted, false);

  // 4. WsSnapshotTelemetryTracker emits warn on >=256KiB spike with bytesBucket.
  const wsEvents: Array<{ kind: string; level: string; data?: Record<string, unknown> }> = [];
  const tracker = new WsSnapshotTelemetryTracker({ onEvent: (ev) => wsEvents.push(ev) });
  tracker.observe({ frameType: "snapshot", payloadBytes: 300 * 1024, agentCount: 18, recipientCount: 2 });
  assert.equal(wsEvents.length, 1);
  assert.equal(wsEvents[0]?.kind, "perf.ws_snapshot");
  assert.equal(wsEvents[0]?.level, "warn");
  assert.equal(wsEvents[0]?.data?.bytesBucket, "256k_4m");

  // 5. Real Relay records ws.connect with durationMs >= 1 (never hardcoded 0).
  const relay = new Relay({ dbPath: ":memory:", adminToken: "adm_b34_tel", log: () => {} });
  const port = await relay.listen(0, "127.0.0.1");
  t.after(async () => { await relay.close(); });
  const paired = relay.store.createDevice({ kind: "viewer", name: "MacBook Pro", platform: "macos" });
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, { headers: { authorization: `Bearer ${paired.token}` } });
  t.after(() => { try { ws.terminate(); } catch {} });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  ws.send(JSON.stringify({ type: "hello", platform: "macos", appVersion: "0.3.46-beta.34" }));
  await waitUntil(() => relay.official.telemetry.recentEvents(20).some((e) => e.event === "ws.connect"));
  const connectEv = relay.official.telemetry.recentEvents(20).find((e) => e.event === "ws.connect");
  assert.ok(connectEv);
  assert.ok((connectEv?.durationMs ?? 0) >= 1, "ws.connect durationMs must be a real measured positive value");
});

test("#34 Auth fixes: /v1/assistant/queue registers direct owner session, collabBotCrud allows verified app owner, and registerDirectChat logs safe rejection warn", async (t) => {
  // 1. registerDirectChat emits structured warn with unknownKeys and zero message content when rejecting a viewer.
  const store = new Store(":memory:");
  t.after(() => store.close());
  const viewer = store.createDevice({ kind: "viewer", name: "iPhone", platform: "ios" });
  const rejections: Array<{ reason: string; unknownKeys?: string[] }> = [];
  const fakeItem: AssistantItem = {
    id: `u_${randomUUID()}`,
    role: "user",
    text: "绝密消息正文绝对不能出现在日志里",
    ts: Date.now(),
    via: "text",
    sourceDevice: { viewerDeviceId: viewer.device.id },
    origin: { channel: "app", chatType: "dm", direction: "inbound" },
  };
  registerDirectChat(
    {
      store,
      onRejected: (info: { reason: string; unknownKeys?: string[] }) => rejections.push(info),
    } as unknown as Parameters<typeof registerDirectChat>[0],
    { headers: { authorization: `Bearer ${viewer.token}` } } as IncomingMessage,
    viewer.device,
    { text: fakeItem.text, extraClientField: "x" },
    fakeItem,
  );
  assert.equal(rejections.length, 1);
  assert.equal(rejections[0]?.reason, "unknown_body_keys");
  assert.deepEqual(rejections[0]?.unknownKeys, ["extraClientField"]);
  assert.ok(!JSON.stringify(rejections).includes("绝密消息正文"));
  assert.equal(isVerifiedOwnerDirectItem(fakeItem), false);

  // 2. CollabBotCrudScope allows verified paired app owner even without an exact projectChat ticket, while still blocking unverified/external callers.
  const botDb = new DatabaseSync(":memory:");
  t.after(() => botDb.close());
  const botStore = new ProjectBotStore(botDb);
  const runtime = new ProjectBotRuntime({ store: botStore });
  t.after(() => runtime.collaboration.close());
  const scope = new CollabBotCrudScope();
  const ownerAppMsg: AssistantItem = {
    id: `u_${randomUUID()}`,
    role: "user",
    text: "新建一个协作助理，叫「阿蓝」，负责代码审查",
    ts: Date.now(),
    via: "text",
    origin: { channel: "app", chatType: "dm", direction: "inbound" },
  };
  scope.bind({
    runtime,
    host: { devices: () => [], agents: () => [], call: async () => ({}) } as never,
    items: () => [ownerAppMsg],
  });

  // Unverified caller on app channel MUST still be rejected.
  const unverifiedRes = await scope.execute(
    "collab_bot_create",
    { name: "阿蓝" },
    false,
    {
      verifiedOwner: false,
      senderRole: "external",
      isExternal: false,
      channel: "app",
      chatType: "dm",
      userQuery: ownerAppMsg.text,
      askFirst: false,
      humanApproved: false,
    },
  );
  assert.match(unverifiedRes?.out ?? "", /unverified/);
  assert.equal(runtime.listBots().bots.length, 0);

  // Verified paired owner on app channel falls through to Section 3 and succeeds cleanly.
  const verifiedRes = await scope.execute(
    "collab_bot_create",
    { name: "阿蓝", specialty: "代码审查" },
    false,
    {
      verifiedOwner: true,
      senderRole: "owner",
      isExternal: false,
      channel: "app",
      chatType: "dm",
      userQuery: ownerAppMsg.text,
      askFirst: false,
      humanApproved: false,
    },
  );
  assert.match(verifiedRes?.out ?? "", /verified/);
  assert.equal(runtime.listBots().bots.some((b) => b.name === "阿蓝"), true);

  // 3. POST /v1/assistant/queue registers direct owner session & ticket so queued projectChat succeeds on drain.
  const relay = new Relay({
    dbPath: ":memory:",
    adminToken: "adm_b34_queue",
    llm: async () => ({ model: "m", stopReason: "end_turn", content: [{ type: "text", text: "好的" }] }),
    log: () => {},
  });
  const port = await relay.listen(0, "127.0.0.1");
  t.after(async () => { await relay.close(); });
  const qViewer = relay.store.createDevice({ kind: "viewer", name: "Desktop", platform: "macos" });

  // Pause main queue first so enqueue stays queued, then resume so it drains through mailboxEntryId!
  const authHeaders = {
    authorization: `Bearer ${qViewer.token}`,
    "content-type": "application/json",
  };
  const pauseRes = await fetch(`http://127.0.0.1:${port}/v1/assistant/queue`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ action: "pause", channel: "main" }),
  });
  assert.equal(pauseRes.status, 200);

  const enqRes = await fetch(`http://127.0.0.1:${port}/v1/assistant/queue`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      action: "enqueue",
      channel: "main",
      text: "新建一个协作助理，叫「小青」，负责发布核查",
      sourceDevice: { viewerDeviceId: qViewer.device.id },
    }),
  });
  assert.equal(enqRes.status, 200);
  const enqJson = (await enqRes.json()) as { entry?: { id: string; text: string } };
  assert.ok(enqJson.entry?.id);

  // Verify the queued entry is immediately recognized as a verified owner direct item by ID.
  assert.equal(
    isVerifiedOwnerDirectItem({
      id: enqJson.entry!.id,
      role: "user",
      text: enqJson.entry!.text,
      ts: Date.now(),
      via: "text",
    }),
    true,
  );

  const resumeRes = await fetch(`http://127.0.0.1:${port}/v1/assistant/queue`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ action: "resume", channel: "main" }),
  });
  assert.equal(resumeRes.status, 200);

  await waitUntil(() => relay.assistant.projectBots.listBots().bots.some((b) => b.name === "小青"));
  assert.equal(relay.assistant.projectBots.listBots().bots.some((b) => b.name === "小青"), true);
});
