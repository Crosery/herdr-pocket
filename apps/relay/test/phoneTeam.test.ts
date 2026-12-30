import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import {
  ASSISTANT_FIVE_LAYER_LIMITS, PROJECT_BOT_LIMITS, REDACTED_SECRET_MARKER, phoneTeamBadgePath, phoneTeamIdentity, phoneTeamPath, UNBOUND_BOT_REPO,
  type AssistantItem, type PhoneTeamIdentity, type PhoneTeamPage,
} from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";
import type { CollabBotModels } from "../src/assistant/collabBotModelResolver.ts";
import type { LlmRequest } from "../src/assistant/llm.ts";
import { RuntimeVaultInjector } from "../src/assistant/safetyBoundary.ts";
import { ProjectBotRuntime } from "../src/assistant/projectBotRuntime.ts";
import { ProjectBotStore } from "../src/assistant/projectBotStore.ts";
import { handleProjectBotRoutes, type ProjectBotRouteDeps } from "../src/assistant/projectBotRoutes.ts";
import type { SubagentRunnerFn } from "../src/assistant/subagentEngine.ts";
import { buildPhoneTeamTools, type PhoneTeamToolScope } from "../src/assistant/phoneTeamTools.ts";

const main = { id: "main" };
const specialist = (projectId: string) => ({
  projectId, name: "核验员", specialty: "核对验收事项", roleKind: "specialist" as const,
  repoPath: UNBOUND_BOT_REPO, memorySummary: "此私有记忆不得出现在内聊",
});
const source: PhoneTeamToolScope = {
  assistantId: "main", source: "phone", partitionId: "bound-account/group/topic", turnId: "first-message",
  originalText: "这是原始外部消息，请勿逐字传递。", forbiddenIds: ["external-sender"], authorized: () => true,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(t: TestContext, runner?: SubagentRunnerFn, models?: CollabBotModels) {
  const db = new DatabaseSync(":memory:");
  const now = () => Date.UTC(2025, 0, 1); // Force generation collisions in naive timestamp-based implementations.
  const store = new ProjectBotStore(db, { now });
  const published: AssistantItem[] = [];
  const runtime = new ProjectBotRuntime({ store, now, collaboration: { runner, models, publishAnswer: item => published.push(item) } });
  const c = runtime.collaboration;
  t.after(() => { c.close(); db.close(); });
  const team = c.store.phoneTeam;
  function add(id: string) {
    runtime.createBot(specialist(id));
    return { id, generationUid: c.store.generation(id)! };
  }
  function tools(scope: Partial<PhoneTeamToolScope> = {}) {
    const { execute } = buildPhoneTeamTools(c, { ...source, ...scope });
    return async (action: "list" | "read" | "send", args: Record<string, unknown> = {}) =>
      JSON.parse((await execute("phone_team_" + action, args)).out);
  }
  async function http(self: PhoneTeamIdentity, body?: Record<string, unknown>, may = () => true, suffix = "") {
    const url = phoneTeamPath(self) + suffix;
    let status = 0, payload: unknown;
    const handled = await handleProjectBotRoutes({
      req: { method: body ? "POST" : "GET", url } as ProjectBotRouteDeps["req"], res: {} as ProjectBotRouteDeps["res"],
      path: url.split("?")[0]!, authorized: may, runtime, readJson: async () => body,
      sendJson: (_, code, data) => { status = code; payload = data; }, sendError: (_, code) => { status = code; },
    });
    assert.ok(handled);
    return { status, payload: payload as PhoneTeamPage };
  }
  return { db, store, runtime, c, team, add, tools, published, http };
}

test("new persistent assistants see the main phone and vice versa, not user topics, other specialists or external rooms", async t => {
  const { team, add, http, c } = fixture(t);
  assert.deepEqual(team.overview(main).contacts, []);
  const first = add("first"), second = add("second");
  c.openDirectRoom(first.id);
  c.createRoom({ name: "机主协作群", memberBotIds: [first.id, second.id] });
  assert.deepEqual(team.overview(first).contacts.map(phoneTeamIdentity), [main]);
  assert.deepEqual(team.overview(main).contacts.map(phoneTeamIdentity), [first, second]);
  assert.deepEqual(team.overview(main).rooms, []);
  assert.equal((await http(first, { action: "direct", peer: second })).status, 403);
  assert.equal((await http({ id: first.id })).status, 409);
  assert.equal((await http(main, undefined, () => false)).status, 401);
  assert.equal((await http(main, undefined, () => true, "&assistantId=second")).status, 400);
  const open = (await http(main, { action: "direct", peer: first })).payload;
  assert.equal(open.room.roomId, (await http(first, { action: "direct", peer: main })).payload.room.roomId);
  const roomId = open.room.roomId;
  const write = { action: "takeover", roomId, requestId: "first-send", text: "请核对" };
  assert.equal((await http(main, { ...write, origin: "assistant" })).status, 400);
  assert.equal((await http(second, write)).status, 403);
  assert.equal((await http(main, write)).payload.messages[0]?.origin, "owner_takeover");
  assert.equal((await http(main, write)).payload.messages.length, 1);
  assert.equal((await http(main, { ...write, text: "冲突" })).status, 409);
  assert.equal(team.overview(first).rooms[0]?.unread, 1);
  assert.equal(team.overview(main).rooms[0]?.unread, 0);
  const reply = await http(first, { ...write, text: "已核对" });
  assert.deepEqual(team.page(main, roomId).messages, reply.payload.messages);
  assert.equal(reply.payload.messages[1]?.sender.id, first.id);
  assert.equal((await http(first, { action: "read", roomId, through: 99 })).status, 400);
  assert.equal((await http(first, { action: "read", roomId, through: 1 })).payload.room.unread, 0);
  assert.equal(team.overview(main).rooms[0]?.unread, 1);
  assert.equal(c.store.listRooms("all").length, 2);
});

test("one real specialist answer is committed to both phones, never published to user chat; conversation stays on source matter", async t => {
  const jobs: string[] = [];
  const { tools, team, add, c, published, db } = fixture(t, async job => {
    jobs.push(job.task);
    return { summary: "概要", output: jobs.length === 1 ? "缺少日期" : "按补充日期核对完成" };
  });
  const peer = add("first"), other = add("second");
  const ask = tools();
  const contactId = peer.generationUid;
  const contacts = (await ask("list")).contacts;
  assert.deepEqual(contacts[0], { contactId, name: "核验员", specialty: "核对验收事项" });
  const send = { contactId, text: "核对排期" };
  const first = await ask("send", send);
  assert.deepEqual(first, { status: "answered", answer: "缺少日期" });
  assert.deepEqual(await ask("send", send), first);
  assert.equal((await ask("send", { ...send, contactId: other.generationUid })).status, "rejected");
  const next = tools({ turnId: "second-message" });
  assert.equal((await next("send", { contactId, text: "周三" })).answer, "按补充日期核对完成");
  assert.match(jobs[1]!, /缺少日期/);
  assert.equal(jobs.length, 2);
  assert.equal((await next("read", { contactId })).messages.length, 4);
  for (const scope of [{ partitionId: "other-topic" }, { source: "chatui" as const }]) {
    assert.deepEqual((await tools(scope)("read", { contactId })).messages, []);
  }
  const mainRoom = team.overview(main).rooms[0]!;
  const peerRoom = team.overview(peer).rooms[0]!;
  assert.equal(peerRoom.roomId, mainRoom.roomId);
  const page = team.page(main, peerRoom.roomId);
  assert.deepEqual(page.messages.map(m => m.sender.id), ["main", peer.id, "main", peer.id]);
  assert.ok(page.messages.every(m => m.origin === "assistant" && m.matterId === page.messages[0]!.matterId));
  assert.equal(page.messages[1]?.replyTo, page.messages[0]?.id);
  assert.equal(mainRoom.unread, 2);
  assert.equal(peerRoom.unread, 2);
  const stored = db.prepare("SELECT * FROM phone_team_messages").all();
  assert.doesNotMatch(JSON.stringify({ stored, jobs, page }), /bound-account|first-message|external-sender|原始外部|私有记忆/);
  assert.deepEqual(c.store.listRooms("all"), []);
  assert.deepEqual(c.store.listHandoffs(), []);
  assert.deepEqual(published, []);
});

test("only explicit internal groups receive group traffic, duplicate requests and recreated ids cannot gain access", async t => {
  const { add, team, http, runtime } = fixture(t);
  const a = add("first"), b = add("second"), outsider = add("third");
  const input = { action: "group", members: [a, b], name: "交接", requestId: "group-create" };
  const room = (await http(main, input)).payload.room;
  assert.equal(room.kind, "group");
  assert.equal(room.members.length, 3);
  assert.equal((await http(main, input)).payload.room.roomId, room.roomId);
  assert.equal((await http(main, { ...input, name: "另一个群" })).status, 409);
  assert.equal((await http(main, { ...input, members: [a, { id: "external" }] })).status, 409);
  const write = { action: "takeover", text: "给组内", roomId: room.roomId, requestId: "group-message" };
  assert.equal((await http(a, write)).payload.room.unread, 0);
  assert.equal(team.overview(b).rooms[0]?.unread, 1);
  assert.equal(team.overview(outsider).rooms.length, 0);
  const privateId = (await http(main, { action: "direct", peer: a })).payload.room.roomId;
  assert.equal((await http(main, { ...write, roomId: privateId })).status, 200);
  assert.ok(runtime.deleteBot(a.id));
  const replacement = add(a.id);
  assert.notDeepEqual(a, replacement);
  assert.equal((await http(a)).status, 409);
  assert.deepEqual(team.overview(replacement).rooms, []);
  assert.equal((await http(replacement, write)).status, 403);
  assert.equal((await http(main, { action: "direct", peer: a })).status, 409);
  assert.notEqual((await http(main, { action: "direct", peer: replacement })).payload.room.roomId, privateId);
});

test("authorization, copy protection, disabled state, empty output and replacement fence specialist execution", async t => {
  const started = deferred<void>();
  const finish = deferred<string>();
  let calls = 0;
  const { tools, add, runtime, team } = fixture(t, async () => {
    if (!calls++) return { summary: "not an answer", output: "" };
    started.resolve();
    return { summary: await finish.promise };
  });
  const peer = add("first");
  const sender = tools();
  const send = { contactId: peer.generationUid, text: "请核实" };
  for (const args of [{ ...send, senderId: "main" }, { ...send, text: source.originalText }, { ...send, text: "见 external-sender" }]) {
    assert.equal((await sender("send", args)).status, "rejected");
  }
  assert.equal((await tools({ authorized: () => false })("list")).status, "rejected");
  assert.equal((await tools({ partitionId: undefined })("send", send)).status, "rejected");
  assert.equal(calls, 0);
  assert.equal((await sender("send", send)).status, "failed");
  assert.equal(team.overview(main).rooms[0]?.sequence, 1);
  runtime.updateBot(peer.id, { enabled: false });
  assert.equal((await sender("send", { ...send, text: "重试" })).status, "rejected");
  runtime.updateBot(peer.id, { enabled: true });
  const pending = sender("send", { ...send, text: "继续核实" });
  await started.promise;
  runtime.deleteBot(peer.id);
  const replacement = add(peer.id);
  finish.resolve("旧代迟到的回复");
  assert.equal((await pending).status, "stopped");
  assert.deepEqual(team.overview(replacement).rooms, []);
  assert.deepEqual(team.overview(main).rooms, []);
  assert.equal((await sender("send", send)).status, "rejected");
});

test("configured specialist uses a fresh session and only supplied task context: no connectors, actor tools, private data or raw vault values", async t => {
  const vault = new RuntimeVaultInjector();
  const privateValue = randomUUID();
  vault.setSecret("internal", privateValue);
  const calls: LlmRequest[] = [];
  const models: CollabBotModels = {
    vault, devices: () => [],
    acp: { timeoutMs: ASSISTANT_FIVE_LAYER_LIMITS.defaultSubagentTimeoutMs, callAcpPrompt: async () => assert.fail("unexpected host operation") },
    main: () => ({ llm: async req => {
      calls.push(req);
      if (calls.length === 2) return {
        content: [{ type: "tool_use", name: "phone_team_send", input: {}, id: "loop" }, { type: "text", text: "不允许的转交" }],
        model: "offline", stopReason: "tool_use",
      };
      if (calls.length === 3) return { content: [{ type: "text", text: "半截" }], model: "offline", stopReason: "length" };
      return { content: [{ type: "text", text: "仅供核验：" + privateValue }], model: "offline", stopReason: "end_turn" };
    } }),
  };
  const { tools, add, team, c, published } = fixture(t, undefined, models);
  const peer = add("specialist");
  const send = (text: string) => tools()("send", { contactId: peer.generationUid, text });
  assert.equal((await send("不要把密钥传给专项：" + privateValue)).status, "rejected");
  assert.deepEqual(await send("确认时间"), { status: "answered", answer: "仅供核验：" + REDACTED_SECRET_MARKER });
  assert.equal((await send("禁止形成循环")).status, "failed");
  assert.equal((await send("确认完成性")).status, "failed");
  assert.equal(calls.length, 3);
  for (const req of calls) {
    assert.equal(req.forceNewSession, true);
    assert.equal(req.requireFinalEvent, true);
    assert.equal(req.toolChoice, "none");
    assert.deepEqual(req.tools, []);
    assert.ok(!JSON.stringify(req).includes(privateValue));
    assert.doesNotMatch(JSON.stringify(req), /bound-account|external-sender|私有记忆|原始外部/);
  }
  assert.doesNotMatch(JSON.stringify(calls.at(-1)), /禁止形成循环/);
  const page = team.page(main, team.overview(main).rooms[0]!.roomId);
  assert.ok(!JSON.stringify(page).includes(privateValue));
  assert.doesNotMatch(JSON.stringify(page), /不允许的转交|半截/);
  assert.equal(page.messages.filter(m => m.sender.id === peer.id).length, 1);
  assert.deepEqual(c.store.listRooms("all"), []);
  assert.deepEqual(published, []);
});

test("same-turn concurrency, budget exhaustion and revocation never fork jobs or expose an aborted result", async t => {
  const started = deferred<void>();
  const result = deferred<string>();
  let runs = 0;
  const { team, runtime, tools, add, c } = fixture(t, async () => {
    runs++;
    started.resolve();
    return { summary: await result.promise };
  });
  const peer = add("first");
  runtime.updateBot(peer.id, { dailyTurnLimit: 1 });
  const controller = new AbortController();
  const invoke = tools({ signal: controller.signal });
  const input = { contactId: peer.generationUid, text: "请等候确认" };
  const first = invoke("send", input);
  const duplicate = invoke("send", input);
  await started.promise;
  assert.equal((await invoke("send", { ...input, text: "另一项" })).status, "rejected");
  controller.abort();
  result.resolve("迟到的内部内容");
  assert.equal((await first).status, "stopped");
  assert.equal((await duplicate).status, "stopped");
  assert.equal(runs, 1);
  assert.equal(team.overview(main).rooms[0]?.sequence, 1);
  assert.deepEqual((await tools()("read", { contactId: peer.generationUid })).messages, []);
  assert.equal(c.bridge.engine.status().running, 0);
});

test("same turn can clarify with the selected specialist; account, topic, external thread and owner views never inherit it", async t => {
  const calls: string[] = [];
  const { add, team, tools } = fixture(t, async job => {
    calls.push(job.task);
    return { summary: calls.length === 1 ? "缺少截止时刻" : "核实完成" };
  });
  const peer = add("specialist"), other = add("second");
  const contactId = peer.generationUid;
  const ask = tools();
  await ask("send", { contactId, text: "核实本月排期" });
  const roomId = team.overview(main).rooms[0]!.roomId;
  team.command(main, { action: "takeover", text: "机主补充不可自动外发", roomId, requestId: "manual" });
  await ask("send", { contactId, text: "截止到周日" });
  assert.equal(calls.length, 2);
  assert.match(calls[1]!, /缺少截止时刻/);
  assert.doesNotMatch(calls[1]!, /机主补充/);
  assert.equal((await ask("read", { contactId })).messages.length, 4);
  assert.equal((await ask("send", { contactId: other.generationUid, text: "不能群发" })).status, "rejected");
  for (const partitionId of ["next-account/group/topic", "bound-account/other/topic", "bound-account/group/other"]) {
    const otherSource = tools({ partitionId });
    assert.deepEqual((await otherSource("read", { contactId })).messages, []);
    assert.equal((await otherSource("send", { contactId, text: "不同来源" })).status, "answered");
    assert.doesNotMatch(calls.at(-1)!, /机主补充|截止到周日|本月排期/);
  }
  const messages = team.page(main, roomId).messages.filter(m => m.origin === "assistant");
  assert.equal(new Set(messages.map(m => m.matterId)).size, 4);
  assert.deepEqual(messages.filter(m => m.replyTo).map(m => m.replyTo), messages.filter(m => !m.replyTo).map(m => m.id));
});

test("SQLite reopen preserves member cursors and paginates tied timestamps by sequence, not by wall clock", t => {
  const { team, add, db } = fixture(t);
  const peer = add("first");
  const { room } = team.command(main, { action: "direct", peer });
  const { roomId } = room;
  const expected: string[] = [];
  for (let i = 0; i < PROJECT_BOT_LIMITS.maxHandoverMessages + 1; i++) {
    const body = "记录" + i;
    expected.push(body);
    team.command(main, { action: "takeover", text: body, roomId, requestId: String(i) });
  }
  const newer = team.page(peer, roomId);
  assert.equal(newer.messages.length, PROJECT_BOT_LIMITS.maxHandoverMessages);
  const older = team.page(peer, roomId, newer.before);
  assert.deepEqual([...older.messages, ...newer.messages].map(m => m.text), expected);
  assert.equal(older.before, undefined);
  team.command(peer, { action: "read", roomId, through: expected.length - 1 });
  team.command(peer, { action: "read", roomId, through: 0 });
  const reopened = new ProjectBotStore(db).collaboration.phoneTeam;
  assert.equal(reopened.overview(peer).rooms[0]?.unread, 1);
  assert.deepEqual(reopened.overview(main).unreadById, { [peer.id]: 1 });
  assert.equal(reopened.page(main, roomId).messages.at(-1)?.text, expected.at(-1));
});

test("loopback viewer API: authenticated phone badge survives reopen, read cursor advances once, replacement cannot restore an old thread", async t => {
  const root = mkdtempSync(join(tmpdir(), "phone-team-"));
  const relay = new Relay({
    dbPath: join(root, "relay.db"), adminToken: randomUUID(), log: () => {},
    releasePollIntervalMs: 0, pluginModelSyncIntervalMs: 0, autoSyncUiBundles: false,
  });
  t.after(async () => { await relay.close(); rmSync(root, { recursive: true, force: true }); });
  const host = "127.0.0.1";
  const port = await relay.listen(0, host);
  const viewer = relay.store.createDevice({ kind: "viewer", name: "本地机主" });
  const other = relay.store.createDevice({ kind: "viewer", name: "另一台手机" });
  const computer = relay.store.createDevice({ kind: "host", name: "本地电脑" });
  const runtime = relay.assistant.projectBots;
  const create = () => {
    const bot = runtime.createBot(specialist("reviewer"));
    return { id: bot.projectId, generationUid: runtime.store.collaboration.generation(bot.projectId)! };
  };
  const peer = create();
  async function api<T>(path: string, command?: unknown, token = viewer.token, expected = 200) {
    const res = await fetch("http://" + host + ":" + port + path, {
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      method: command ? "POST" : "GET", body: command ? JSON.stringify(command) : undefined,
    });
    assert.equal(res.status, expected);
    return await res.json() as T;
  }
  const room = (await api<PhoneTeamPage>(phoneTeamPath(main), { action: "direct", peer })).room;
  const post = { action: "takeover", roomId: room.roomId, requestId: "send-once", text: "只在本机内部可见" };
  const response = await api<PhoneTeamPage>(phoneTeamPath(main), post);
  assert.equal(response.room.sequence, 1);
  assert.equal(response.messages[0]?.origin, "owner_takeover");
  assert.match(response.room.preview, /机主代发/);
  await api(phoneTeamBadgePath(main), undefined, computer.token, 401);
  await api(phoneTeamBadgePath(main) + "&roomId=" + room.roomId, undefined, viewer.token, 400);
  const badges = await api(phoneTeamBadgePath(peer), undefined, other.token);
  assert.deepEqual(badges, { self: peer, unreadById: { [peer.id]: 1 } });
  const read = await api<PhoneTeamPage>(phoneTeamPath(peer, room.roomId), undefined, other.token);
  assert.deepEqual(read.messages, response.messages);
  await api(phoneTeamPath(peer), { action: "read", roomId: room.roomId, through: 1 }, other.token);
  assert.deepEqual(await api(phoneTeamBadgePath(main)), { self: main, unreadById: {} });
  assert.equal(runtime.deleteBot(peer.id), true);
  const replacement = create();
  await api(phoneTeamBadgePath(peer), undefined, viewer.token, 409);
  await api(phoneTeamPath(replacement, room.roomId), undefined, viewer.token, 403);
  assert.deepEqual(await api(phoneTeamBadgePath(replacement)), { self: replacement, unreadById: {} });
});

test("an owner-created persistent assistant is reachable from the main phone without entering user ChatUI or granting a connector", async t => {
  const relay = new Relay({
    dbPath: ":memory:", adminToken: randomUUID(), log: () => {},
    releasePollIntervalMs: 0, pluginModelSyncIntervalMs: 0, autoSyncUiBundles: false,
    llm: async () => ({ model: "offline", stopReason: "end_turn", content: [{ type: "text", text: "仅内部的专项答复" }] }),
  });
  t.after(() => relay.close());
  const host = "127.0.0.1";
  const port = await relay.listen(0, host);
  const viewer = relay.store.createDevice({ kind: "viewer", name: "本地主人" });
  const created = await fetch("http://" + host + ":" + port + "/v1/assistant/messages", {
    method: "POST", headers: { authorization: "Bearer " + viewer.token, "content-type": "application/json" },
    body: JSON.stringify({ text: "请新建协作助理小夏，负责复核" }),
  });
  assert.equal(created.status, 200);
  await (relay.assistant as unknown as { chain: Promise<void> }).chain;
  const runtime = relay.assistant.projectBots;
  const c = runtime.collaboration;
  const peer = c.store.phoneTeam.overview(main).contacts.find(m => m.name === "小夏");
  assert.ok(peer?.generationUid);
  const profile = runtime.getBot(peer.id);
  assert.equal(profile?.specialty, "复核");
  assert.equal(profile?.deviceId, undefined);
  assert.deepEqual(c.store.phoneTeam.overview(phoneTeamIdentity(peer)).contacts.map(phoneTeamIdentity), [main]);
  assert.deepEqual(relay.socialPhone.getState().assistants.find(a => a.id === peer.id)?.accounts, []);
  const ownerBefore = relay.assistant.state().items.map(i => i.id);
  const tools = buildPhoneTeamTools(c, source);
  const { out } = await tools.execute("phone_team_send", { contactId: peer.generationUid, text: "只核实三项进度" });
  assert.deepEqual(JSON.parse(out), { status: "answered", answer: "仅内部的专项答复" });
  assert.deepEqual(c.store.listRooms("all"), []);
  assert.deepEqual(relay.socialPhone.getState().threads, []);
  assert.deepEqual(relay.assistant.state().items.map(i => i.id), ownerBefore);
});

test("one consultant per turn covers reading as well as sending, even after another inbound event consulted a different specialist", async t => {
  const { add, tools } = fixture(t, async () => ({ summary: "已核实" }));
  const first = add("first"), second = add("second");
  for (const peer of [first, second]) {
    const prior = tools({ turnId: "old-" + peer.id });
    assert.equal((await prior("send", { contactId: peer.generationUid, text: "请核实" })).status, "answered");
  }
  const ask = tools();
  assert.equal((await ask("read", { contactId: first.generationUid })).messages.length, 2);
  assert.equal((await ask("read", { contactId: second.generationUid })).status, "rejected");
  assert.equal((await ask("send", { contactId: second.generationUid, text: "不要串聊" })).status, "rejected");
  assert.equal((await ask("send", { contactId: first.generationUid, text: "再补充一次" })).status, "answered");
  assert.equal((await tools()("read", { contactId: second.generationUid })).status, "rejected");
});
