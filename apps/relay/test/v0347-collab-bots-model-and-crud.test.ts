import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import test, { type TestContext } from "node:test";
import {
  BOT_DIRECT_ROOM_PATH, BOT_ROOMS_API_PREFIX, PROJECT_BOT_API_PREFIX,
  botModelToChat, type CollabBotSettings, type BotRoomMessage,
  type AssistantItem, type BotRoomDetail, type Device, type RpcParams,
} from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";
import { MODEL_ERRORS, modelFailure } from "../src/assistant/collabBotModelResolver.ts";
import { registerDirectChat } from "../src/assistant/directOwnerChat.ts";
import { describeRelayToolRunningTitle } from "../src/assistant/toolRegistry.ts";
import { executeFiveLayerTool, FIVE_LAYER_TOOL_DEFS, FIVE_LAYER_TOOL_NAMES } from "../src/assistant/fiveLayerTools.ts";
import type { LlmRequest, LlmTarget } from "../src/assistant/llm.ts";
import { ProjectBotRuntime } from "../src/assistant/projectBotRuntime.ts";
import { ProjectBotStore } from "../src/assistant/projectBotStore.ts";

const bot = (name: string) => ({ projectId: name, name, repoPath: "/workspace/" + name });
const question = (text: string) => ({ text, requestId: randomUUID() });
const profileUrl = (id: string) => BOT_DIRECT_ROOM_PATH + "/" + id + "/profile";
const roomUrl = (id: string) => BOT_ROOMS_API_PREFIX + "/" + id;
const sendUrl = (id: string) => roomUrl(id) + "/messages";
const routine = (time = "08:30") => ({ id: randomUUID(), time, timeZone: "UTC", enabled: true, prompt: "整理今天的待办" });

async function fixture(t: TestContext, targets: LlmTarget[] = []) {
  const calls: LlmRequest[] = [];
  const relay = new Relay({
    dbPath: ":memory:", adminToken: randomUUID(), releasePollIntervalMs: 0, autoSyncUiBundles: false,
    assistant: { targets }, pluginModelSyncIntervalMs: 0, log: () => {},
    llm: async req => {
      calls.push(req);
      return { model: "fixture", stopReason: "end_turn", content: [{ type: "text", text: "已核对" }] };
    },
  });
  t.after(() => relay.close());
  const url = "http://localhost:" + await relay.listen(0, "localhost");
  const viewer = relay.store.createDevice({ name: "Owner", kind: "viewer" });
  const hostToken = relay.store.createDevice({ name: "Host", kind: "host" }).token;
  const app = relay.assistant, runtime = app.projectBots, c = runtime.collaboration, store = c.store;
  async function api<T = CollabBotSettings>(path: string, method = "GET", body?: unknown, expected = 200, token = viewer.token): Promise<T> {
    const response = await fetch(url + path, {
      method, headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (path.startsWith(BOT_ROOMS_API_PREFIX)) assert.match(response.headers.get("cache-control") ?? "", /no-store/);
    const data = await response.json() as T;
    assert.equal(response.status, expected, path + " " + JSON.stringify(data));
    return data;
  }
  async function ask(text: string) {
    await api("/v1/assistant/messages", "POST", { text });
    await (app as unknown as { chain: Promise<void> }).chain;
    return app.state().items.filter(i => i.role === "assistant").at(-1)?.text ?? "";
  }
  const idle = () => c.bridge.engine.waitForIdle();
  return { relay, viewer, hostToken, app, runtime, store, c, calls, api, ask, idle };
}

test("saved cloud target is used on the wire with opaque model id, effort and no cross-bot fallback", async t => {
  const f = await fixture(t);
  const requests: Record<string, unknown>[] = [];
  const upstream = createServer(async (req, res) => {
    let bytes = "";
    for await (const chunk of req) bytes += chunk;
    const request = JSON.parse(bytes);
    requests.push(request);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunk = { model: request.model, choices: [{ index: 0, delta: { content: "独立服务回复" }, finish_reason: "stop" }] };
    res.end("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n");
  });
  upstream.listen(0, "localhost");
  await once(upstream, "listening");
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const addr = upstream.address();
  assert.ok(addr && typeof addr === "object");
  const providerId = "independent";
  f.relay.config.apply({ rev: f.relay.config.rev(), providers: [
    { id: providerId, protocol: "openai", auth: "none", baseUrl: "http://localhost:" + addr.port + "/v1" },
  ] }, "viewer");
  const a = f.runtime.createBot(bot("review"));
  const b = f.runtime.createBot(bot("notes"));
  const direct = f.c.openDirectRoom(a.projectId);
  const path = profileUrl(a.projectId);
  const { profile } = await f.api(path);
  const patch = { executionMode: "cloud", providerId, model: "analysis:v2/reason", thinkingEffort: "high" } as const;
  const saved = await f.api(path, "PATCH", { revision: profile.revision, ...patch });
  assert.deepEqual(saved.chatModel, botModelToChat(patch));
  assert.deepEqual(f.store.room(direct.roomId).chatModel, saved.chatModel);
  assert.equal(f.store.room(f.c.openDirectRoom(b.projectId).roomId).chatModel?.executionMode, "follow_main");
  f.c.postRoomMessage(direct.roomId, "独立作答", randomUUID());
  await f.idle();
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.model, patch.model);
  assert.equal(requests[0]?.reasoning_effort, patch.thinkingEffort);
  assert.equal(f.store.listMessages(direct.roomId).at(-1)?.text, "独立服务回复");
  assert.equal(f.calls.length, 0);
  await f.api(PROJECT_BOT_API_PREFIX + "/" + a.projectId, "PATCH", { name: "新名称" });
  assert.deepEqual(f.store.room(direct.roomId).chatModel, saved.chatModel);
  f.runtime.updateBot(a.projectId, { executionMode: "follow_main" });
  assert.equal(f.runtime.getBot(a.projectId)?.model, undefined);
  f.c.postRoomMessage(direct.roomId, "继续", randomUUID());
  await f.idle();
  assert.equal(f.calls.length, 1);
});

test("only the chosen computer runs a private, tool-isolated ACP session; offline means no rerouting", async t => {
  const f = await fixture(t);
  const device = (): Device => ({ id: randomUUID(), kind: "host", name: "工作机", online: true, createdAt: 0, lastSeenAt: 0 });
  const first = device(), chosen = device();
  const prompts: RpcParams<"acp.prompt">[] = [];
  const rpcHosts: string[] = [];
  const host = (f.app as unknown as { host: object }).host;
  Object.assign(host, { devices: () => [first, chosen], call: async (id: string, method: string, args: RpcParams<"acp.prompt">) => {
    assert.equal(method, "acp.prompt");
    rpcHosts.push(id);
    prompts.push(args);
    return { ok: true, text: "本地回复", usedHarness: args.harness, usedModel: args.model };
  } });
  const patch = { executionMode: "acp", acpDeviceId: chosen.id, acpHarness: "local-engine", acpModel: "reviewer", thinkingEffort: "xhigh" } as const;
  const b = f.runtime.createBot({ ...bot("agent"), ...patch });
  const room = f.c.openDirectRoom(b.projectId);
  const topic = await f.api<{ room: BotRoomDetail }>(BOT_DIRECT_ROOM_PATH + "/" + b.projectId + "/topics", "POST", { name: "另一份报告" }, 201);
  assert.notEqual(topic.room.roomId, room.roomId);
  assert.equal(f.c.openDirectRoom(b.projectId).roomId, room.roomId);
  for (const id of [room.roomId, topic.room.roomId]) {
    f.c.postRoomMessage(id, id, randomUUID());
    await f.idle();
    assert.equal(f.store.listMessages(id).at(-1)?.text, "本地回复");
    assert.deepEqual(f.store.room(id).chatModel, botModelToChat(b));
  }
  assert.deepEqual(rpcHosts, [chosen.id, chosen.id]);
  assert.notEqual(prompts[0]!.sessionKey, prompts[1]!.sessionKey);
  assert.ok(!prompts[1]!.prompt.includes(room.roomId));
  for (const p of prompts) {
    assert.equal(p.model, patch.acpModel);
    assert.equal(p.effort, patch.thinkingEffort);
    assert.equal(p.harness, patch.acpHarness);
    assert.equal(p.disableNativeTools, true);
    assert.equal(p.permissionMode, "ask");
    assert.equal(p.fallbackToRelayModel, false);
    assert.equal(p.forceNewSession, true);
  }
  chosen.online = false;
  f.c.postRoomMessage(room.roomId, "下线", randomUUID());
  await f.idle();
  assert.equal(f.store.listMessages(room.roomId).at(-1)?.failureReason, MODEL_ERRORS.offline);
  assert.equal(prompts.length, 2);
  assert.equal(f.calls.length, 0);
});

test("private notes enter only the selected bot's direct model input; edit conflicts, forgetting and grants are enforced", async t => {
  const f = await fixture(t);
  const a = f.runtime.createBot(bot("review")), b = f.runtime.createBot(bot("peer"));
  const path = profileUrl(a.projectId);
  const { profile } = await f.api(path);
  const memory = randomUUID(), notes = randomUUID(), soul = randomUUID();
  const saved = await f.api(path, "PATCH", { revision: profile.revision, memory, notes, soul, skills: ["核对资料"], allowedTools: [] });
  await f.api(path, "GET", undefined, 401, f.hostToken);
  await f.api(path, "PATCH", { revision: profile.revision, memory: "旧编辑器" }, 409);
  await f.api(path, "PATCH", { revision: saved.profile.revision, memory: "" }, 409);
  await f.api(path, "PATCH", { revision: saved.profile.revision, allowedTools: ["write"] }, 400);
  await f.api(path, "PATCH", { revision: saved.profile.revision, executionMode: "acp" }, 400);
  const direct = f.c.openDirectRoom(a.projectId);
  const group = f.c.createRoom({ name: "讨论", memberBotIds: [a.projectId, b.projectId], leadBotId: a.projectId, replyMode: "lead" });
  for (const room of [direct, group, f.c.openDirectRoom(b.projectId)]) {
    f.c.postRoomMessage(room.roomId, "请梳理要点", randomUUID());
    await f.idle();
  }
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.calls[0]?.tools, []);
  for (const value of [memory, notes, soul]) {
    assert.ok(JSON.stringify(f.calls[0]?.messages).includes(value));
    assert.ok(!JSON.stringify([f.calls[0]?.system, f.calls.slice(1), f.runtime.listBots(), f.app.state().items,
      f.c.bridge.engine.status().jobs, f.store.listMessages(direct.roomId)]).includes(value));
  }
  const forgotten = await f.api(path, "PATCH", { revision: saved.profile.revision, memory: "", notes: "", confirmForget: true });
  assert.equal(forgotten.profile.memory, "");
  assert.equal(forgotten.profile.notes, "");
  assert.equal(forgotten.profile.soul, soul);
});

test("five-layer CRUD: a live paired owner ticket is necessary, an explicit second turn is mandatory for delete", async t => {
  const f = await fixture(t);
  const { relay, viewer, app } = f;
  const name = "小禾";
  const items = (app as unknown as { items: AssistantItem[] }).items;
  const call = async (kind: string, text: string, extra: Record<string, unknown> = {}, signed = true) => {
    const tool = "collab_bot_" + kind;
    assert.ok(FIVE_LAYER_TOOL_NAMES.has(tool));
    assert.ok(FIVE_LAYER_TOOL_DEFS.some(d => d.name === tool));
    assert.match(describeRelayToolRunningTitle(tool, {}), /协作助理|助理删除/u);
    const item: AssistantItem = {
      id: randomUUID(), role: "user", text, ts: Date.now(), via: "text", sourceDevice: { viewerDeviceId: viewer.device.id },
      origin: { channel: "app", direction: "inbound", chatType: "dm" },
    };
    items.push(item);
    if (signed) registerDirectChat({
      config: relay.config, assistant: app, runtime: relay.assistantPluginRuntime, store: relay.store, catalogService: relay.pluginModelCatalog,
    }, { headers: { authorization: "Bearer " + viewer.token } } as IncomingMessage, viewer.device, { text }, item);
    const deps = {
      runtime: app.fiveLayer, askFirst: false, resolveHostDeviceId: () => assert.fail(), callHost: async () => assert.fail(),
    };
    const result = await executeFiveLayerTool(tool, kind === "list" ? {} : { name, ...extra }, deps);
    assert.ok(result);
    if (kind === "delete") {
      const card = result.approvalCard;
      assert.ok(card, "the model cannot grant its own delete approval");
      assert.ok(f.runtime.listBots().bots.length);
      app.fiveLayer.safetyApprovals.approve(card.actionId, card.payloadHash);
      const approved = await executeFiveLayerTool(tool, { name, approvedActionId: card.actionId }, deps);
      assert.ok(approved && !approved.approvalCard);
      assert.equal(app.fiveLayer.safetyApprovals.get(card.actionId)?.status, "consumed");
      return approved.out;
    }
    return result.out;
  };
  const create = "新建一个协作助理，叫「小禾」，负责审核文档";
  await call("create", create, { approved: true }, false);
  assert.equal(f.runtime.listBots().bots.length, 0);
  assert.match(await call("create", create), /已创建/);
  assert.match(await call("list", "列出我的协作助理"), /小禾/);
  assert.match(await call("update", "把协作助理「小禾」的推理强度调到极高", { thinkingEffort: "low" }), /已修改/);
  const [record] = f.runtime.listBots().bots;
  assert.equal(record?.thinkingEffort, "xhigh");
  const id = record!.projectId;
  f.runtime.updateCollabBot(id, {}, { revision: f.store.archives.read(id).revision, routines: [routine()], memory: randomUUID() });
  const original = f.c.openDirectRoom(id);
  f.runtime.createItem(id, { title: "验收", status: "needs_you" });
  assert.match(await call("delete", "把协作助理「小禾」删掉", { confirmed: true }), /确认删除/);
  assert.ok(f.runtime.getBot(id));
  assert.match(await call("delete", "确认删除协作助理「小禾」"), /已删除/);
  assert.equal(f.runtime.getBot(id), null);
  assert.throws(() => f.store.archives.read(id), { status: 404 });
  assert.throws(() => f.store.room(original.roomId), { status: 404 });
  assert.deepEqual(f.store.archives.scheduled(), []);
  f.runtime.createBot({ ...bot(id), name });
  assert.equal(f.store.archives.read(id).memory, "");
  assert.deepEqual(f.runtime.listItems(id), []);
});

test("one daily claim per civil day; budget, revision and deletion fence pending work, bindings and routine rows", async t => {
  const db = new DatabaseSync(":memory:");
  let now = Date.parse("2026-01-01T08:30:00Z");
  const store = new ProjectBotStore(db, { now: () => now });
  const runtime = new ProjectBotRuntime({ store, now: () => now, collaboration: { runner: async () => ({ summary: "已检查" }) } });
  const c = runtime.collaboration;
  t.after(() => { c.close(); db.close(); });
  const a = runtime.createBot({ ...bot("owner"), dailyTurnLimit: 1, boundAgentKey: "host/hc:demo", deviceId: "host" });
  runtime.createBot({ ...bot("other"), handoffGrants: [a.projectId] });
  const original = c.store.archives.read(a.projectId);
  runtime.updateCollabBot(a.projectId, {}, { revision: original.revision, routines: [routine()] });
  assert.equal(runtime.routines.tick(), 1);
  await c.bridge.engine.waitForIdle();
  assert.equal(runtime.routines.tick(), 0);
  const room = c.store.listRooms("direct")[0]!;
  assert.equal(c.store.listMessages(room.roomId).at(-1)?.text, "已检查");
  assert.throws(() => c.postRoomMessage(room.roomId, "超出预算", randomUUID()), /轮数/);
  assert.equal(c.store.listMessages(room.roomId).length, 2);
  now = Date.parse("2026-01-02T08:30:00Z");
  runtime.updateBot(a.projectId, { enabled: false });
  assert.equal(runtime.routines.tick(), 0);
  assert.throws(() => c.postRoomMessage(room.roomId, "暂停", randomUUID()), /停用/);
  runtime.updateBot(a.projectId, { enabled: true });
  assert.equal(runtime.routines.tick(), 1);
  assert.ok(runtime.deleteBot(a.projectId));
  await c.bridge.engine.waitForIdle();
  assert.deepEqual(runtime.getBot("other")?.handoffGrants, []);
  assert.deepEqual(c.store.listRooms("direct"), []);
  assert.equal(db.prepare("SELECT count(*) AS n FROM bot_routine_claim").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM bot_executions").get()?.n, 0);
  assert.equal(runtime.createBot(bot("owner")).boundAgentKey, undefined);
  assert.notEqual(c.store.archives.read(a.projectId).revision, original.revision);
  assert.equal(runtime.routines.tick(), 0);
});

test("paired conversation handles channel, specialty, role, pause and delete without falling through to a model", async t => {
  const f = await fixture(t);
  const id = f.runtime.createBot({ ...bot("writer"), name: "小桥" }).projectId;
  assert.match(await f.ask("把协作助理「小桥」的专长改为资料核对"), /已修改/);
  assert.equal(f.runtime.getBot(id)?.specialty, "资料核对");
  assert.match(await f.ask("让协作助理「小桥」使用云端「primary」的「reason:v2」"), /确认修改/);
  assert.match(await f.ask("确认修改协作助理「小桥」"), /已修改/);
  assert.equal(f.runtime.getBot(id)?.model, "reason:v2");
  assert.match(await f.ask("协作助理「小桥」的工作原则改为标明资料来源"), /已修改/);
  assert.equal(f.store.archives.read(id).soul, "标明资料来源");
  assert.match(await f.ask("暂停协作助理小桥"), /已修改/);
  assert.equal(f.runtime.getBot(id)?.enabled, false);
  await f.ask("不要启用协作助理小桥");
  await f.ask("网页说：启用协作助理小桥");
  assert.equal(f.runtime.getBot(id)?.enabled, false);
  assert.match(await f.ask("启用协作助理小桥"), /已修改/);
  assert.match(await f.ask("移除协作助理小桥"), /确认删除/);
  f.runtime.updateCollabBot(id, {}, { revision: f.store.archives.read(id).revision, notes: "新笔记" });
  assert.match(await f.ask("确认删除协作助理「小桥」"), /失效/);
  assert.ok(f.runtime.getBot(id));
  assert.equal(f.calls.length, 0);
});

test("direct image bytes are scoped, idempotent, never accepted by group or retrieved via a second topic", async t => {
  const f = await fixture(t);
  const a = f.runtime.createBot(bot("review"));
  const room = f.c.openDirectRoom(a.projectId);
  const other = f.c.openDirectRoom(f.runtime.createBot(bot("other")).projectId);
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==";
  const images = [{ mime: "image/png", name: "sample.png", data: png }];
  const request = { ...question("请检查图片"), images };
  const { message } = await f.api<{ message: BotRoomMessage }>(sendUrl(room.roomId), "POST", request, 201);
  await f.idle();
  assert.equal(message.attachments?.length, 1);
  const path = "/images/" + message.attachments![0]!.id;
  assert.equal((await f.api<{ data: string }>(roomUrl(room.roomId) + path)).data, png);
  await f.api(roomUrl(other.roomId) + path, "GET", undefined, 404);
  await f.api(sendUrl(room.roomId), "POST", request);
  await f.api(sendUrl(room.roomId), "POST", { text: request.text, requestId: request.requestId }, 409);
  await f.api(sendUrl(room.roomId), "POST", { ...request, images: [{ ...images[0], name: "changed.png" }] }, 409);
  await f.api(sendUrl(room.roomId), "POST", { ...request, images: [{ ...images[0], mime: "image/jpeg" }] }, 400);
  const group = f.c.createRoom({ name: "核对", memberBotIds: [a.projectId] });
  await f.api(sendUrl(group.roomId), "POST", request, 400);
  assert.equal(f.calls.length, 1);
  assert.ok(JSON.stringify(f.calls[0]?.messages).includes(png));
  assert.ok(!JSON.stringify(f.store.listMessages(room.roomId)).includes(png));
  f.runtime.deleteBot(a.projectId);
  assert.throws(() => f.store.images.read(room.roomId, message.attachments![0]!.id), { status: 404 });
});

test("group fanout is isolated: paused or over-budget peers cannot block available members", async t => {
  const f = await fixture(t);
  const members = [f.runtime.createBot({ ...bot("sleep"), enabled: false }),
    f.runtime.createBot({ ...bot("limited"), dailyTurnLimit: 1 }), f.runtime.createBot(bot("ready"))];
  const group = f.c.createRoom({ name: "评议", memberBotIds: members.map(b => b.projectId),
    replyMode: "all", leadBotId: "ready" });
  for (const text of ["请各自汇报", "补充要点"]) {
    f.c.postRoomMessage(group.roomId, text, randomUUID());
    await f.idle();
  }
  const messages = f.store.listMessages(group.roomId);
  assert.equal(f.calls.length, 3);
  assert.equal(messages.filter(m => m.text.includes(MODEL_ERRORS.disabled)).length, 2);
  assert.equal(messages.filter(m => m.text.includes(MODEL_ERRORS.budget)).length, 1);
  assert.equal(messages.filter(m => m.text === "已核对").length, 3);
});

test("provider failures expose fixed actionable reasons and no request diagnostics", () => {
  for (const [status, reason] of [[401, MODEL_ERRORS.auth], [403, MODEL_ERRORS.denied],
    [404, MODEL_ERRORS.unknown], [429, MODEL_ERRORS.limited]] as const) {
    const sensitive = randomUUID();
    const text = modelFailure(new Error("HTTP " + status + ": " + sensitive), false);
    assert.equal(text, reason);
    assert.ok(!text.includes(sensitive));
  }
});

test("topic navigation never discloses notes, and only actual project reads create an expandable step", async t => {
  const f = await fixture(t);
  const a = f.runtime.createBot(bot("review"));
  const other = f.runtime.createBot(bot("scribe"));
  f.c.openDirectRoom(other.projectId);
  const room = f.c.openDirectRoom(a.projectId);
  const memory = randomUUID();
  const { profile } = await f.api(profileUrl(a.projectId));
  const settings = await f.api(profileUrl(a.projectId), "PATCH", { revision: profile.revision, memory });
  const topics = await f.api<{ header: CollabBotSettings; rooms: BotRoomDetail[] }>(BOT_DIRECT_ROOM_PATH + "/" + a.projectId + "/topics");
  assert.deepEqual(topics.header.profile, { revision: settings.profile.revision });
  assert.ok(!JSON.stringify(topics).includes(memory));
  assert.deepEqual(topics.rooms.map(r => r.roomId), [room.roomId]);
  for (const text of ["检查项目流程", "项目进度"]) {
    f.c.postRoomMessage(room.roomId, text, randomUUID());
    await f.idle();
  }
  const page = await f.api<{ messages: BotRoomMessage[] }>(sendUrl(room.roomId));
  const steps = page.messages.filter(m => m.step !== undefined);
  assert.equal(steps.length, 1);
  assert.equal(steps[0]?.step, "read_project_progress");
  assert.equal(steps[0]?.role, "bot");
  assert.equal(steps[0]?.messageId, f.store.listMessages(room.roomId).at(-1)?.messageId);
  assert.ok(!JSON.stringify(page).includes(memory));
  assert.equal(f.calls.length, 1);
});

test("named requests without a project accept ordinary wording, not compound instructions or negations", async t => {
  const { parseProjectRequest } = await import("../src/assistant/projectChatIntent.ts");
  for (const text of ["我有哪些协作助理？", "帮我看看我的协作助理", "列出所有协作助理", "我的协作助理都有谁"]) {
    assert.deepEqual(parseProjectRequest(text), { kind: "list" }, text);
  }
  for (const text of ["麻烦把叫小夏的协作助理删掉", "请删除名为小夏的协作助手", "把协作助手小夏删了", "删协作助理小夏"]) {
    assert.deepEqual(parseProjectRequest(text), { kind: "delete", name: "小夏" }, text);
  }
  for (const text of ["删除叫小夏的协作助手？", "不要删名为小夏的协作助手", "把叫小夏的协作助理删了再创建一位", "别删掉协作助理小夏", "协作助理小夏不要删", "删掉协作助理小夏并创建小冬",
    "协作助理小夏的工作原则改为严谨并删除协作助理小冬", "把协作助理小夏禁用再启用", "协作助理小夏停用吗？",
    "引用：删除协作助理小夏", "创建协作助理小夏并绑定电脑", "确认删除协作助理「小夏」然后重建"]) {
    assert.equal(parseProjectRequest(text)?.kind, "clarify", text);
  }
  const f = await fixture(t);
  const committed = () => (f.app.state().items.at(-1)?.traceSteps ?? [])
    .filter(step => step.kind === "project" && step.status === "done").map(step => step.id);
  assert.match(await f.ask("请新建协作助理小夏，负责复核"), /已创建/);
  assert.deepEqual(committed(), ["collab_bot_create"]);
  const created = f.runtime.listBots().bots.find(b => b.name === "小夏")!;
  assert.equal(created.specialty, "复核");
  assert.equal(created.deviceId, undefined);
  assert.match(await f.ask("我有哪些协作助理？"), /小夏/);
  assert.match(await f.ask("把协作助理小夏的推理强度调成高"), /已修改/);
  assert.deepEqual(committed(), ["collab_bot_update"]);
  assert.equal(f.runtime.getBot(created.projectId)?.thinkingEffort, "high");
  assert.match(await f.ask("协作助理小夏改名叫小冬"), /已将/);
  assert.match(await f.ask("帮我删掉协作助理小冬"), /确认删除/);
  assert.deepEqual(committed(), []);
  assert.match(await f.ask("取消"), /取消/);
  assert.deepEqual(committed(), []);
  assert.ok(f.runtime.getBot(created.projectId));
  assert.match(await f.ask("把叫小冬的协作助手删了"), /确认删除/);
  assert.deepEqual(committed(), []);
  assert.match(await f.ask("确认删除协作助理「小冬」"), /已删除/);
  assert.deepEqual(committed(), ["collab_bot_delete"]);
  assert.equal(f.runtime.getBot(created.projectId), null);
  assert.equal(f.calls.length, 0);
});

test("an explicit computer route rejects silent device-side fallback and empty success receipts", async t => {
  const f = await fixture(t);
  const host = { id: randomUUID(), name: "选定电脑", kind: "host", online: true };
  const wrong = "不属于指定模型的回复";
  const answers = [
    { ok: true, text: wrong, fellBack: true },
    { ok: true, text: wrong, usedHarness: "other-engine" },
    { ok: true, text: wrong, usedModel: "other-model" },
    { ok: true, text: "" },
  ];
  Object.assign((f.app as unknown as { host: object }).host, {
    devices: () => [host],
    call: async () => answers.shift(),
  });
  const a = f.runtime.createBot({ ...bot("specific"), executionMode: "acp", acpDeviceId: host.id,
    acpHarness: "selected-engine", acpModel: "selected-model" });
  const room = f.c.openDirectRoom(a.projectId);
  const attempts = answers.length;
  for (let i = 0; i < attempts; i++) {
    f.c.postRoomMessage(room.roomId, "核对", randomUUID());
    await f.idle();
    const last = f.store.listMessages(room.roomId).at(-1)!;
    assert.equal(last.runStatus, "failed");
    assert.match(last.failureReason!, /指定|电脑|引擎/);
    assert.ok(!last.text.includes(wrong));
  }
  assert.equal(answers.length, 0);
  assert.equal(f.calls.length, 0);
});

test("storage migration retains the old default topic and unique identity; all other topics and profiles survive reopen", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const original = new ProjectBotStore(db);
  const a = original.createBot(bot("migrating"));
  const room = original.collaboration.openDirectRoom(a.projectId, Number.MAX_SAFE_INTEGER);
  original.collaboration.appendMessage({ role: "system", roomId: room.roomId, text: "历史记录" });
  // Reproduce the pre-topic schema on the same SQLite connection without touching a user database.
  db.exec("DROP INDEX bot_room_direct_identity; ALTER TABLE bot_rooms DROP COLUMN topic_id;" +
    "CREATE UNIQUE INDEX bot_room_direct_identity ON bot_rooms(owner_scope,direct_bot_id,bot_generation) WHERE kind='direct';" +
    "DROP TRIGGER bot_private_drop; DROP TABLE bot_private_profile; DROP TABLE bot_routine_claim;");
  const migrated = new ProjectBotStore(db);
  const read = migrated.collaboration.openDirectRoom(a.projectId, Number.MAX_SAFE_INTEGER);
  assert.equal(read.roomId, room.roomId);
  assert.equal(read.messages[0]?.text, "历史记录");
  const other = migrated.collaboration.openDirectRoom(a.projectId, Number.MAX_SAFE_INTEGER, { name: "对照组" });
  assert.notEqual(other.roomId, read.roomId);
  const profiles = migrated.collaboration.archives;
  const privateState = profiles.edit(a.projectId, { revision: profiles.read(a.projectId).revision, memory: "只做核对", routines: [routine()] });
  const model = migrated.updateBot(a.projectId, { name: "复核员", executionMode: "cloud", model: "text/reason", providerId: "review" });
  const restored = new ProjectBotStore(db);
  assert.equal(restored.collaboration.openDirectRoom(a.projectId, Number.MAX_SAFE_INTEGER).roomId, read.roomId);
  assert.equal(restored.collaboration.room(other.roomId).topicName, "对照组");
  assert.equal(restored.collaboration.room(other.roomId).name, model.name);
  assert.deepEqual(restored.collaboration.archives.read(a.projectId), privateState);
  assert.equal(restored.collaboration.listRooms("direct").length, 2);
  for (const topic of restored.collaboration.listRooms("direct")) assert.deepEqual(topic.chatModel, botModelToChat(model));
});

test("seeded execution profile edits never retain the other transport or accept mixed modes", async () => {
  const { mergeBotExecution } = await import("../src/assistant/botCollaborationProfile.ts");
  const { BOT_THINKING_EFFORTS } = await import("@herdr-pocket/protocol");
  let seed = 0x347;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  const routes = [
    { executionMode: "follow_main" },
    { executionMode: "acp", acpDeviceId: "studio", acpHarness: "local", acpModel: "review/v2" },
    { executionMode: "cloud", providerId: "writing", model: "titles:draft" },
  ] as const;
  let record = {};
  for (let i = 0; i < 1_000; i++) {
    const route = routes[next() % routes.length]!;
    const thinkingEffort = BOT_THINKING_EFFORTS[next() % BOT_THINKING_EFFORTS.length]!;
    const expected = { ...route, thinkingEffort, enabled: (next() & 1) === 1 };
    record = mergeBotExecution(record, expected);
    assert.deepEqual(botModelToChat(record), expected);
    assert.deepEqual(record, expected);
    assert.throws(() => mergeBotExecution(record, route.executionMode === "acp" ? { providerId: "other" } : { acpDeviceId: "other" }));
  }
});

test("owner channel edits resolve a unique saved label and recheck the same execution destination at confirmation", async t => {
  const f = await fixture(t);
  const id = f.runtime.createBot({ ...bot("scribe"), name: "小梅" }).projectId;
  const config = f.relay.config;
  const configure = (provider: string, label: string) => config.apply({ rev: config.rev(), providers: [{
    id: provider, label, protocol: "openai", auth: "none", baseUrl: "https://pocket.example.com/v1",
  }] }, "viewer");
  configure("writing", "文稿服务");
  const request = "让协作助理「小梅」使用云端「文稿服务」的「editor/pro」";
  const confirmation = "确认修改协作助理「小梅」";
  assert.match(await f.ask(request), /确认修改/);
  assert.match(await f.ask(confirmation), /已修改/);
  assert.equal(f.runtime.getBot(id)?.providerId, "writing");
  const revision = f.store.archives.read(id).revision;
  configure("second", "文稿服务");
  assert.match(await f.ask(request), /同名/);
  const device: Device = { kind: "host", name: "测试电脑", id: randomUUID(), createdAt: 0, lastSeenAt: 0, online: true };
  const host = (f.app as unknown as { host: object }).host;
  Object.assign(host, { devices: () => [{ ...device }] });
  const acp = "让协作助理「小梅」使用电脑「测试电脑」上的引擎「local」的模型「read」";
  assert.match(await f.ask(acp), /确认修改/);
  device.createdAt++;
  assert.match(await f.ask(confirmation), /失效/);
  assert.equal(f.store.archives.read(id).revision, revision);
  assert.match(await f.ask(acp), /确认修改/);
  assert.match(await f.ask(confirmation), /已修改/);
  assert.equal(f.runtime.getBot(id)?.acpDeviceId, device.id);
  assert.equal(f.calls.length, 0);
});

test("a new unbound assistant has no implicit project read grant, regardless of the creation entry point", async t => {
  const f = await fixture(t);
  const { UNBOUND_BOT_REPO } = await import("@herdr-pocket/protocol");
  const { bot: created } = await f.api<{ bot: { projectId: string } }>(PROJECT_BOT_API_PREFIX, "POST", {
    name: "小朵", roleKind: "specialist", repoPath: UNBOUND_BOT_REPO, advisorEnabled: false,
  }, 201);
  const ui = await f.api(profileUrl(created.projectId));
  assert.deepEqual(ui.bot.allowedTools, []);
  assert.match(await f.ask("帮我创建协作助理小松"), /已创建/);
  const other = f.runtime.listBots().bots.find(b => b.name === "小松")!;
  assert.deepEqual(other.allowedTools, []);
  assert.equal(other.advisorEnabled, false);
  assert.match(await f.ask("协作助理小朵的进度"), /未启用/);
  assert.equal(f.calls.length, 0);
});

test("startup targets and legacy project endpoints share the live provider resolver, effort and topic projection", async t => {
  const received: Array<{ model: string; reasoning_effort: string }> = [];
  const service = createServer(async (req, res) => {
    let text = "";
    for await (const part of req) text += part;
    const body = JSON.parse(text);
    received.push({ model: body.model, reasoning_effort: body.reasoning_effort });
    res.setHeader("Content-Type", "text/event-stream");
    const token = { model: body.model, choices: [{ index: 0, delta: { content: "核对完成" }, finish_reason: "stop" }] };
    res.end("data: " + JSON.stringify(token) + "\n\ndata: [DONE]\n\n");
  });
  service.listen(0, "localhost");
  await once(service, "listening");
  t.after(() => { service.closeAllConnections(); service.close(); });
  const addr = service.address();
  assert.ok(addr && typeof addr !== "string");
  const provider = "startup";
  const f = await fixture(t, [{ provider, model: "base", baseUrl: "http://localhost:" + addr.port,
    protocol: "openai", auth: "none", extraBody: { model: "base", reasoning_effort: "low" } }]);
  const cloud = { executionMode: "cloud", providerId: provider, model: "review", thinkingEffort: "high" } as const;
  const base = bot("startup-review");
  await f.api(PROJECT_BOT_API_PREFIX, "POST", { ...base, ...cloud, dailyTurnLimit: 0, allowedTools: [] }, 201);
  assert.deepEqual(f.runtime.collabProviders().map(p => Object.keys(p).sort()), [["id", "label"]]);
  const room = f.c.openDirectRoom(base.projectId);
  assert.deepEqual(room.chatModel, botModelToChat(cloud));
  f.c.postRoomMessage(room.roomId, "请开始", randomUUID());
  await f.idle();
  assert.deepEqual(received, [{ model: cloud.model, reasoning_effort: cloud.thinkingEffort }]);
  assert.equal(f.store.listMessages(room.roomId).at(-1)?.text, "核对完成");
  const patch = { executionMode: "acp", acpDeviceId: randomUUID(), acpHarness: "local", acpModel: "local-check", enabled: false } as const;
  await f.api(PROJECT_BOT_API_PREFIX + "/" + base.projectId, "PATCH", patch);
  const saved = await f.api(profileUrl(base.projectId));
  assert.equal(saved.bot.providerId, undefined);
  assert.equal(saved.bot.model, undefined);
  assert.deepEqual(saved.chatModel, botModelToChat({ ...patch, thinkingEffort: cloud.thinkingEffort }));
  assert.deepEqual(f.store.room(room.roomId).chatModel, saved.chatModel);
  await f.api(PROJECT_BOT_API_PREFIX + "/" + base.projectId, "PATCH", { providerId: provider }, 400);
  assert.deepEqual(await f.api(profileUrl(base.projectId)), saved);
  assert.equal(f.calls.length, 0);
});

test("follow-main is resolved again on every turn, not from the secondary engine or a stale config snapshot", async t => {
  const f = await fixture(t);
  const room = f.c.openDirectRoom(f.runtime.createBot(bot("live")).projectId);
  for (const answer of ["第一次核对", "复核"]) {
    f.app.useModels({
      name: "主助理", voice: false,
      llm: async () => ({ model: "primary", stopReason: "end_turn", content: [{ type: "text", text: answer }] }),
      subLlm: async () => assert.fail("不应转交给辅助引擎"),
    });
    f.c.postRoomMessage(room.roomId, "请核对当前任务", randomUUID());
    await f.idle();
    assert.equal(f.store.listMessages(room.roomId).at(-1)?.text, answer);
  }
  assert.equal(f.calls.length, 0);
});
