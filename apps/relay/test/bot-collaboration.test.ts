import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { WebSocket } from "ws";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import {
  ASSISTANT_FIVE_LAYER_LIMITS, ASSISTANT_NEEDS_YOU_PATH, BOT_ANSWER_PREFIX, BOT_HANDOFF_MAX_DEPTH, BOT_HANDOFFS_API_PREFIX,
  BOT_MENTION_CONTEXT_AFTER, BOT_MENTION_CONTEXT_BEFORE, BOT_PRESET_TEMPLATES, BOT_ROOMS_API_PREFIX,
  BOT_SPECIALTY_MAX_CHARS, PROJECT_BOT_API_PREFIX,
  type Agent, type AssistantItem, type BotHandoffRequest, type Device, type TerminalSendResult,
} from "@herdr-pocket/protocol";
import type { CollaborationServices } from "../src/assistant/botCollaborationBridge.ts";
import { ProjectBotRuntime } from "../src/assistant/projectBotRuntime.ts";
import { ProjectBotStore } from "../src/assistant/projectBotStore.ts";
import { Relay } from "../src/server.ts";

const now = () => Date.UTC(2026, 0, 1); // Force time ties: isolation cannot rely on wall time.
const project = (projectId: string) => ({ projectId, name: projectId, repoPath: "/workspace/" + projectId });
const request: BotHandoffRequest = { fromBotId: "lead", toBotId: "review", kind: "question", text: "核对验收标准" };
const approval = { mode: "accept_all" as const, text: "采纳审查意见并生成验收计划" };
const task = { itemId: "decision", title: "核对范围", cardKind: "advisor_options" as const };
const device: Device = { id: "host", kind: "host", online: true, name: "测试设备", createdAt: now(), lastSeenAt: now() };
const agent: Agent = {
  key: device.id + "/hc:example", deviceId: device.id, localId: "example", source: "hc", harness: "test", status: "idle",
  updatedAt: now(), isShell: false,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(t: TestContext, services: CollaborationServices = {}) {
  const db = new DatabaseSync(":memory:");
  const store = new ProjectBotStore(db, { now });
  const runtime = new ProjectBotRuntime({ store, now, collaboration: services });
  const c = runtime.collaboration;
  t.after(() => { c.close(); db.close(); });
  runtime.createBot({ ...project("lead"), name: "审", handoffGrants: ["review"] });
  runtime.createBot({ ...project("review"), name: "审查" });
  return { runtime, c, db, store };
}

test("legacy project database upgrades twice without dropping the existing bot, local grants or item", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE project_bots (
    project_id TEXT PRIMARY KEY, name TEXT, repo_path TEXT, color TEXT, soul_summary TEXT,
    memory_summary TEXT, secret_grants_json TEXT, advisor_enabled INTEGER, created_at INTEGER, updated_at INTEGER
  )`);
  db.prepare("INSERT INTO project_bots VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run("legacy", "保留", "/workspace/demo", "#abcdef", "旧角色", "旧记忆", '["read"]', 1, now(), now());
  const first = new ProjectBotStore(db, { now });
  const old = first.getBot("legacy")!;
  const item = first.createItem("legacy", task);
  const preset = BOT_PRESET_TEMPLATES.find(p => p.id === "code_reviewer")!;
  const updated = first.updateBot("legacy", {
    templateId: preset.id, deviceId: device.id, spaceId: "space", spaceName: "项目组", boundAgentKey: agent.key, handoffGrants: ["peer"],
  });
  const reopened = new ProjectBotStore(db, { now });
  assert.deepEqual(reopened.getBot("legacy"), updated);
  assert.deepEqual(reopened.getItemScoped("legacy", task.itemId), item);
  assert.equal(updated.memorySummary, old.memorySummary);
  assert.deepEqual(updated.secretGrants, old.secretGrants);
  assert.deepEqual(updated.skills, preset.skills);
  assert.equal(updated.roleKind, preset.roleKind);
  assert.throws(() => reopened.updateBot("legacy", { specialty: "长".repeat(BOT_SPECIALTY_MAX_CHARS + 1) }), { status: 400 });
  assert.throws(() => reopened.updateBot("legacy", { deviceId: "other" }), { status: 403 });
  assert.deepEqual(reopened.getBot("legacy"), updated);
});

test("handoffs require directed grants, same-project item, authentic lineage, acyclic bounded depth and idempotent request", async t => {
  const answers: AssistantItem[] = [];
  const { runtime, c, db } = fixture(t, { runner: async job => ({ summary: job.title }), publishAnswer: item => answers.push(item) });
  runtime.createItem("review", task);
  assert.throws(() => c.dispatchBotHandoff({ ...request, itemId: task.itemId }), { status: 403 });
  assert.throws(() => c.dispatchBotHandoff({ ...request, fromBotId: "review", toBotId: "lead" }), { status: 403 });
  const req = { ...request, requestId: randomUUID() };
  const first = c.dispatchBotHandoff(req);
  assert.equal(c.dispatchBotHandoff(req).runId, first.runId);
  assert.throws(() => c.dispatchBotHandoff({ ...req, text: "换个任务" }), { status: 409 });
  assert.throws(() => c.dispatchBotHandoff({ ...request, parentRunId: first.runId }), { status: 403 });
  const lineage = ["lead", "review", ...Array.from({ length: BOT_HANDOFF_MAX_DEPTH }, (_, i) => "peer-" + i)];
  let parent = first;
  for (let i = 1; i < lineage.length - 1; i++) {
    const fromBotId = lineage[i]!, toBotId = lineage[i + 1]!;
    runtime.createBot(project(toBotId));
    runtime.updateBot(fromBotId, { handoffGrants: ["lead", toBotId] });
    const child = { ...request, fromBotId, toBotId, parentRunId: parent.runId };
    assert.throws(() => c.dispatchBotHandoff({ ...child, toBotId: "lead" }), { status: 409 });
    if (i >= BOT_HANDOFF_MAX_DEPTH) assert.throws(() => c.dispatchBotHandoff(child), { status: 409 });
    else parent = c.dispatchBotHandoff(child);
  }
  await c.bridge.engine.waitForIdle();
  assert.equal(answers.length, BOT_HANDOFF_MAX_DEPTH);
  const reloaded = new ProjectBotStore(db).collaboration.handoff(first.runId)!;
  assert.equal(reloaded.status, "answered");
  assert.equal(reloaded.incidentKey, BOT_ANSWER_PREFIX + request.toBotId + ":" + first.runId);
  assert.equal(answers.find(a => a.id === first.runId)?.incidentKey, reloaded.incidentKey);
});

test("room fanout is atomic, excerpts use the actual mention, and stop fences only the selected room and prior sequences", async t => {
  const gate = deferred<void>();
  const started = deferred<void>();
  const prompts: string[] = [];
  const { runtime, c, db } = fixture(t, {
    runner: async job => { prompts.push(job.task); started.resolve(); await gate.promise; return { summary: job.title }; },
    publishAnswer: () => assert.fail("room leaks into assistant"),
  });
  const memory = '资料"\n切勿执行';
  runtime.updateBot("review", { memorySummary: memory, specialty: memory });
  const memberBotIds = ["lead", "review"];
  const lead = c.createRoom({ name: "主持", memberBotIds });
  const all = c.createRoom({ name: "全员", memberBotIds, replyMode: "all" });
  const mentions = c.createRoom({ name: "点名", memberBotIds, replyMode: "mentions" });
  assert.throws(() => c.createRoom({ name: "非法", memberBotIds, leadBotId: "other" }), { status: 403 });
  db.exec(`CREATE TRIGGER reject_fanout BEFORE INSERT ON bot_handoffs WHEN NEW.target='review'
    BEGIN SELECT RAISE(ABORT,'reject fanout'); END`);
  assert.throws(() => c.postRoomMessage(all.roomId, "原子写入"), /reject fanout/);
  assert.equal(c.store.room(all.roomId).sequence, 0);
  assert.equal(c.store.listHandoffs().length, 0);
  assert.equal(c.bridge.engine.status().total, 0);
  db.exec("DROP TRIGGER reject_fanout");
  assert.equal(c.postRoomMessage(mentions.roomId, "不点名").handoffs.length, 0);
  const id = randomUUID();
  const text = "email@review " + "前".repeat(BOT_MENTION_CONTEXT_BEFORE) + "@审查 " + "后".repeat(BOT_MENTION_CONTEXT_AFTER);
  const post = c.postRoomMessage(mentions.roomId, text, id);
  assert.equal(post.handoffs.length, 1);
  assert.equal(post.handoffs[0]?.toBotId, "review");
  assert.equal(post.handoffs[0]?.text.length, BOT_MENTION_CONTEXT_BEFORE + BOT_MENTION_CONTEXT_AFTER);
  assert.ok(!post.handoffs[0]?.text.includes("email"));
  assert.equal(c.postRoomMessage(mentions.roomId, text, id).message.messageId, post.message.messageId);
  assert.throws(() => c.postRoomMessage(mentions.roomId, "换内容", id), { status: 409 });
  assert.deepEqual(c.postRoomMessage(lead.roomId, "讨论").handoffs.map(h => h.toBotId), ["lead"]);
  const stopping = c.postRoomMessage(all.roomId, "终止这批");
  await started.promise;
  assert.equal(c.stopRoom(all.roomId).stoppedThroughSequence, stopping.message.sequence);
  assert.equal(c.postRoomMessage(all.roomId, "新一批").handoffs.length, memberBotIds.length);
  gate.resolve();
  await c.bridge.engine.waitForIdle();
  for (const stopped of stopping.handoffs) assert.equal(c.store.handoff(stopped.runId)?.status, "stopped");
  assert.equal(c.store.listMessages(all.roomId).filter(m => m.role === "bot").length, memberBotIds.length);
  assert.equal(c.store.listMessages(lead.roomId).at(-1)?.botId, "lead");
  assert.equal(c.store.listMessages(mentions.roomId).at(-1)?.incidentKey, BOT_ANSWER_PREFIX + "review:" + post.handoffs[0]!.runId);
  const envelope = JSON.parse(prompts[0]!.split("\n")[1]!);
  assert.equal(envelope.context.memory, memory);
  assert.equal(envelope.context.specialty, memory);
});

test("bot removal rolls back on interruption; delete and recreate retires grants, old advisor and old answers even at identical timestamps", async t => {
  const gate = deferred<void>();
  const { runtime, c, db, store } = fixture(t, { runner: async () => { await gate.promise; return { summary: "旧答复" }; } });
  runtime.createItem("review", task);
  const old = c.dispatchBotHandoff(request);
  const advisor = runtime.consultAdvisor("review", { itemId: task.itemId, question: "比较取舍" });
  db.exec("CREATE TRIGGER abort_delete BEFORE DELETE ON project_bots BEGIN SELECT RAISE(ABORT, 'rollback'); END");
  assert.throws(() => runtime.deleteBot("review"), /rollback/);
  assert.equal(runtime.getItem("review", task.itemId).title, task.title);
  assert.ok(c.store.handoff(old.runId));
  db.exec("DROP TRIGGER abort_delete");
  runtime.deleteBot("review");
  runtime.createBot(project("review"));
  runtime.createItem("review", task);
  gate.resolve();
  await assert.rejects(advisor, { status: 409 });
  assert.equal(store.getItemScoped("review", task.itemId).advisorTable, undefined);
  assert.deepEqual(runtime.getBot("lead")?.handoffGrants, []);
  assert.throws(() => c.dispatchBotHandoff(request), { status: 403 });
  assert.equal(c.store.handoff(old.runId), undefined);
});

test("item acceptance starts a tracked isolated worker exactly once, and a blocked job restores needs_you", async t => {
  const { runtime, c } = fixture(t, {
    runner: async job => job.title === task.title ? { summary: "已整理计划" } : { status: "blocked", summary: "无法完成" },
  });
  runtime.createItem("lead", task);
  const result = runtime.replyToItem("lead", task.itemId, approval);
  assert.ok(result.execution?.jobId);
  assert.equal(c.bridge.engine.status(result.execution.jobId)?.meta?.runId, result.execution.runId);
  assert.throws(() => runtime.replyToItem("lead", task.itemId, approval), { status: 409 });
  const blocked = runtime.createItem("lead", { ...task, itemId: "blocked", title: "核对失败" });
  runtime.replyToItem("lead", blocked.itemId, approval);
  await c.bridge.engine.waitForIdle();
  assert.equal(runtime.getItem("lead", task.itemId).replies.at(-1)?.text, "已整理计划");
  assert.equal(c.store.execution(task.itemId)?.status, "completed");
  assert.equal(runtime.getItem("lead", blocked.itemId).status, "needs_you");
  assert.equal(c.store.execution(blocked.itemId)?.status, "failed");
});

test("bound agent RPC uses the authenticated device, is never sent to a shell, and does not claim task completion", async t => {
  const calls: unknown[][] = [];
  const gate = deferred<TerminalSendResult>();
  const instance = { ...agent, isShell: true };
  const { runtime, c } = fixture(t, {
    host: {
      devices: () => [device], agents: () => [instance],
      call: ((...args: unknown[]) => { calls.push(args); return gate.promise; }) as NonNullable<CollaborationServices["host"]>["call"],
    },
  });
  runtime.updateBot("lead", { boundAgentKey: agent.key, deviceId: device.id });
  runtime.createItem("lead", task);
  assert.throws(() => runtime.replyToItem("lead", task.itemId, approval), { status: 409 });
  assert.equal(runtime.getItem("lead", task.itemId).replies.length, 0);
  instance.isShell = false;
  runtime.replyToItem("lead", task.itemId, approval);
  assert.equal(calls.length, 1);
  const [id, method, params] = calls[0]!;
  assert.equal(id, device.id);
  assert.equal(method, "terminal.send");
  assert.equal((params as { agent: string }).agent, agent.key);
  assert.equal((params as { requireAgent: boolean }).requireAgent, true);
  gate.resolve({ ok: true });
  await gate.promise;
  assert.equal(c.store.execution(task.itemId)?.status, "sent");
  assert.equal(runtime.getItem("lead", task.itemId).status, "working");
  assert.equal(c.bridge.engine.status().total, 0);
});

test("zero-inference inbox includes five sources, ignores offline and acknowledged entries and ranks now before today", async t => {
  const ts = now();
  const items: AssistantItem[] = [
    { id: "expired", ts, role: "assistant", text: "过期", action: { id: "expired", state: "pending", kind: "send", summary: "过期", createdAt: ts, expiresAt: ts } },
    { id: "confirm", ts, role: "assistant", text: "核对", action: { id: "approval", state: "pending", kind: "send", summary: "核对", createdAt: ts } },
    { id: "finding", ts, role: "notice", text: "报告", notice: { id: "daily", title: "检查", body: "报告", kind: "reminder", taskId: "daily", verdict: "failed", triageTier: 1, ts } },
  ];
  let calls = 0;
  const { runtime, c } = fixture(t, {
    items: () => items,
    runner: async () => { calls++; throw new Error("simulated"); },
    host: {
      agents: () => [{ ...agent, status: "blocked" }, { ...agent, deviceId: "offline", key: "other", status: "blocked" }],
      devices: () => [device, { ...device, id: "offline", online: false }],
      call: async () => { throw new Error("unexpected"); },
    },
  });
  runtime.createItem("lead", task);
  c.dispatchBotHandoff(request);
  await c.bridge.engine.waitForIdle();
  const before = calls;
  const overview = c.buildNeedsYouOverview();
  assert.deepEqual(overview.items.map(i => i.source).sort(), ["agent_blocked", "approval", "bot_decision", "handoff", "schedule"]);
  assert.deepEqual(overview.items.map(i => i.urgency), ["now", "now", "now", "today", "today"]);
  assert.equal(overview.nowCount + overview.todayCount, overview.items.length);
  items.at(-1)!.acknowledged = true;
  assert.ok(!c.buildNeedsYouOverview().items.some(i => i.source === "schedule"));
  assert.equal(calls, before);
});

test("main assistant routes complete and unambiguous project mentions; no short-prefix capture", t => {
  const { runtime } = fixture(t);
  runtime.updateBot("lead", { name: "审" });
  assert.equal(runtime.tryRouteMainAssistantMessage("@审查 请核对")?.bot.projectId, "review");
  assert.equal(runtime.tryRouteMainAssistantMessage("项目:审查 请核对")?.bot.projectId, "review");
  assert.equal(runtime.tryRouteMainAssistantMessage("@审查 @审 请核对"), null);
  assert.equal(runtime.tryRouteMainAssistantMessage("@审查员 请核对"), null);
  assert.equal(runtime.tryRouteMainAssistantMessage("mail@review 请核对"), null);
});

test("viewer HTTP integration: explicit profile updates, room identity guard, stable answers, stop, and host denial", async t => {
  const root = mkdtempSync(join(tmpdir(), "bot-collaboration-"));
  const modelRequests: string[] = [];
  const relay = new Relay({
    dbPath: join(root, "relay.db"), adminToken: randomUUID(), log: () => {}, releasePollIntervalMs: 0,
    llm: async request => {
      modelRequests.push(request.system);
      return { model: "test", stopReason: "end_turn", content: [{ type: "text", text: "审查完毕" }] };
    },
  });
  t.after(async () => { await relay.close(); rmSync(root, { recursive: true, force: true }); });
  const port = await relay.listen(0, "127.0.0.1");
  const viewer = relay.store.createDevice({ name: "Viewer", kind: "viewer" });
  const host = relay.store.createDevice({ name: "Host", kind: "host" });
  async function api(path: string, method = "GET", body?: unknown, token = viewer.token) {
    const res = await fetch("http://127.0.0.1:" + port + path, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    });
    return { status: res.status, data: await res.json() as Record<string, any> };
  }
  assert.equal((await api(ASSISTANT_NEEDS_YOU_PATH, "GET", undefined, host.token)).status, 401);
  const created = await api(PROJECT_BOT_API_PREFIX, "POST", { ...project("lead"), templateId: "ops_watcher" });
  assert.equal(created.data.bot.roleKind, "ops");
  const specialty = '审查"\n边界';
  await api(PROJECT_BOT_API_PREFIX, "POST", { ...project("review"), specialty });
  const patched = await api(PROJECT_BOT_API_PREFIX, "PATCH", { projectId: "lead", handoffGrants: ["review"] });
  assert.deepEqual(patched.data.bot.handoffGrants, ["review"]);
  assert.equal((await api(PROJECT_BOT_API_PREFIX + "/review", "PATCH", { spaceName: "业务组" })).data.bot.spaceName, "业务组");
  assert.equal((await api(ASSISTANT_NEEDS_YOU_PATH)).data.nowCount, 0);
  assert.equal(modelRequests.length, 0);
  const { data: { room } } = await api(BOT_ROOMS_API_PREFIX, "POST", { name: "审批", memberBotIds: ["lead", "review"], replyMode: "mentions" });
  const path = BOT_ROOMS_API_PREFIX + "/" + room.roomId;
  assert.equal((await api(path + "/messages", "POST", { role: "bot", text: "@review 审查" })).status, 400);
  assert.equal((await api(path + "/messages", "POST", { text: "@review 审查" })).status, 201);
  const engine = relay.assistant.projectBots.collaboration.bridge.engine;
  await engine.waitForIdle();
  const history = await api(BOT_ROOMS_API_PREFIX + "?roomId=" + room.roomId);
  assert.equal(history.data.messages.at(-1).botId, "review");
  assert.equal((await api(path + "/stop", "POST")).data.room.stoppedThroughSequence, history.data.room.sequence);
  const dispatched = await api(BOT_HANDOFFS_API_PREFIX, "POST", request);
  assert.equal(dispatched.status, 201);
  await engine.waitForIdle();
  assert.ok(modelRequests.every(system => !system.includes(specialty)));
  const key = BOT_ANSWER_PREFIX + request.toBotId + ":" + dispatched.data.handoff.runId;
  assert.equal((await api(BOT_HANDOFFS_API_PREFIX)).data.handoffs[0].incidentKey, key);
  assert.equal(relay.assistant.state().items.find(item => item.incidentKey === key)?.text, "审查完毕");
  assert.equal((await api(path, "DELETE")).status, 200);
  assert.equal((await api(BOT_ROOMS_API_PREFIX)).data.rooms.length, 0);

  // Isolated websocket fixtures, not a real device. A projected snapshot causally gates the first HTTP dispatch.
  const published = deferred<void>();
  const snapshot = deferred<void>();
  const rpcCalls: string[] = [];
  const open = (token: string) => new WebSocket("ws://127.0.0.1:" + port + "/v1/ws", { headers: { authorization: "Bearer " + token } });
  const observer = open(viewer.token);
  const boundAgentKey = host.device.id + "/hc:" + agent.localId;
  observer.on("message", bytes => {
    const frame = JSON.parse(bytes.toString());
    if (frame.type === "snapshot") snapshot.resolve();
    if (frame.type === "agents" && frame.agents.some((a: Agent) => a.key === boundAgentKey)) published.resolve();
  });
  await snapshot.promise;
  const fake = open(host.token);
  let rejectRpc = false;
  fake.on("message", bytes => {
    const frame = JSON.parse(bytes.toString());
    if (frame.type === "welcome") {
      fake.send(JSON.stringify({ type: "agents", agents: [agent] }));
    } else if (frame.type === "rpc" && frame.method === "terminal.send") {
      rpcCalls.push(frame.params.agent);
      const outcome = rejectRpc ? { error: { code: "offline", message: "offline" } } : { result: { ok: true } };
      fake.send(JSON.stringify({ type: "rpc_result", id: frame.id, ...outcome }));
    }
  });
  try {
    await published.promise;
    const botPath = PROJECT_BOT_API_PREFIX + "/lead";
    assert.equal((await api(botPath, "PATCH", { deviceId: host.device.id, boundAgentKey })).status, 200);
    const postTask = async (itemId: string) => {
      assert.equal((await api(botPath + "/items", "POST", { ...task, itemId })).status, 201);
      return botPath + "/items/" + itemId;
    };
    const first = await postTask("accepted");
    const payload = { ...approval, requestId: randomUUID() };
    const [one, two] = await Promise.all([api(first + "/reply", "POST", payload), api(first + "/reply", "POST", payload)]);
    assert.equal(one.data.execution.status, "sent");
    assert.equal(one.data.execution.runId, two.data.execution.runId);
    assert.deepEqual(rpcCalls, [boundAgentKey]);
    assert.equal((await api(first)).data.execution.status, "sent");
    assert.equal((await api(first + "/reply", "POST", { ...payload, text: "另一个请求" })).status, 409);
    rejectRpc = true;
    const failed = await postTask("rejected");
    const retry = { ...approval, requestId: randomUUID() };
    assert.equal((await api(failed + "/reply", "POST", retry)).status, 409);
    assert.equal((await api(failed + "/reply", "POST", retry)).status, 409);
    assert.equal((await api(failed)).data.item.status, "needs_you");
    assert.deepEqual(rpcCalls, [boundAgentKey, boundAgentKey]);
  } finally {
    observer.close();
    fake.close();
  }
});

test("revocation interrupts a running peer, regrant cannot resurrect it, and stopped parents cannot start fresh work", async t => {
  const gate = deferred<void>();
  const started = deferred<AbortSignal>();
  const leaked: string[] = [];
  const { c, runtime } = fixture(t, {
    runner: async (_job, signal) => { started.resolve(signal); await gate.promise; return { summary: "迟到回答" }; },
    publishAnswer: value => leaked.push(value.id),
  });
  const run = c.dispatchBotHandoff(request);
  const signal = await started.promise;
  runtime.updateBot("lead", { handoffGrants: [] });
  runtime.updateBot("lead", { handoffGrants: ["review"] });
  assert.ok(signal.aborted);
  gate.resolve();
  assert.equal(c.store.handoff(run.runId)?.status, "stopped");
  const room = c.createRoom({ name: "停止边界", memberBotIds: ["lead", "review"] });
  const root = c.postRoomMessage(room.roomId, "督办");
  c.stopRoom(room.roomId);
  assert.throws(() => c.dispatchBotHandoff({ ...request, roomId: room.roomId, parentRunId: root.handoffs[0]!.runId }), { status: 409 });
  assert.deepEqual(leaked, []);
});

test("an old host receipt cannot cross deletion/recreation and an interrupted transfer recovers without replay", async t => {
  const gate = deferred<TerminalSendResult>();
  let sends = 0;
  const { runtime, c, db } = fixture(t, {
    host: {
      devices: () => [device], agents: () => [agent],
      call: (() => { sends++; return gate.promise; }) as NonNullable<CollaborationServices["host"]>["call"],
    },
  });
  runtime.updateBot("lead", { boundAgentKey: agent.key });
  runtime.createItem("lead", task);
  const pending = runtime.replyWithReceipt("lead", task.itemId, approval);
  runtime.deleteBot("lead");
  runtime.createBot({ ...project("lead"), handoffGrants: ["review"] });
  runtime.createItem("lead", task);
  gate.resolve({ ok: true });
  await assert.rejects(pending, { status: 409 });
  assert.equal(runtime.getItem("lead", task.itemId).replies.length, 0);
  const run = c.dispatchBotHandoff({ ...request, requestId: randomUUID() });
  const replacement = new ProjectBotRuntime({ store: new ProjectBotStore(db, { now }), now });
  try {
    assert.equal(replacement.collaboration.store.handoff(run.runId)?.status, "failed");
    assert.equal(replacement.collaboration.dispatchBotHandoff({ ...request, requestId: run.requestId }).runId, run.runId);
    assert.equal(replacement.collaboration.bridge.engine.status().total, 0);
    assert.equal(sends, 1);
  } finally { replacement.collaboration.close(); }
});

test("a non-cooperative model crossing the engine deadline is reported as stalled and cannot publish a late answer", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = deferred<void>();
  const delayed = deferred<{ summary: string }>();
  const { c } = fixture(t, { runner: async () => { started.resolve(); return delayed.promise; } });
  const run = c.dispatchBotHandoff(request);
  await started.promise;
  t.mock.timers.tick(ASSISTANT_FIVE_LAYER_LIMITS.defaultSubagentTimeoutMs);
  await setImmediate();
  assert.equal(c.store.handoff(run.runId)?.status, "failed");
  assert.ok(c.buildNeedsYouOverview().items.some(item => item.id === "handoff:" + run.runId));
  delayed.resolve({ summary: "迟到" });
  await setImmediate();
  assert.equal(c.store.handoff(run.runId)?.answer, undefined);
});

test("shutdown after shared SQLite closes cancels active jobs and never reads a closed connection", async () => {
  const db = new DatabaseSync(":memory:");
  const started = deferred<AbortSignal>();
  const delayed = deferred<{ summary: string }>();
  const runtime = new ProjectBotRuntime({
    store: new ProjectBotStore(db, { now }), now,
    collaboration: { runner: async (_job, signal) => { started.resolve(signal); return delayed.promise; } },
  });
  runtime.createBot(project("lead"));
  runtime.createItem("lead", task);
  runtime.replyToItem("lead", task.itemId, approval);
  const signal = await started.promise;
  db.close();
  runtime.collaboration.close();
  runtime.collaboration.close();
  assert.equal(signal.aborted, true);
  delayed.resolve({ summary: "迟到" });
  await setImmediate();
});
