import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import {
  ASSISTANT_NEEDS_YOU_PATH, BOT_AVATAR_IDS, BOT_DIRECT_ROOM_PATH, BOT_HANDOFFS_API_PREFIX, BOT_ROOMS_API_PREFIX,
  BOT_MENTION_CONTEXT_AFTER, BOT_MENTION_CONTEXT_BEFORE, PROJECT_BOT_API_PREFIX,
  type BotHandoffRecord, type BotRoomDetail, type BotRoomMessage, type BotRoomSummary, type ProjectBotRecord,
} from "@herdr-pocket/protocol";
import type { LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import { MAX_SUBAGENT_TASK_CHARS } from "../src/assistant/subagentEngine.ts";
import { Relay } from "../src/server.ts";

type Result = {
  room: BotRoomDetail; rooms: BotRoomSummary[]; message: BotRoomMessage; messages: BotRoomMessage[];
  handoffs: BotHandoffRecord[]; bot: ProjectBotRecord; deduplicated: boolean; activeRunId: string;
  error: string | { code: string; message: string };
};
const lead = "lead", peer = "review";
const post = (text: string) => ({ text, requestId: randomUUID() });
const bot = (projectId: string) => ({ projectId, name: "同名", repoPath: "/workspace/" + projectId });
const endpoint = (room: BotRoomSummary) => BOT_ROOMS_API_PREFIX + "/" + room.roomId;
const sendPath = (room: BotRoomSummary) => endpoint(room) + "/messages";
function resultGate() {
  let resolve!: (value: string) => void;
  const promise = new Promise<string>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t: TestContext, model: (req: LlmRequest) => Promise<string | LlmResult> = async () => "已答复") {
  const calls: LlmRequest[] = [];
  const admin = randomUUID();
  const relay = new Relay({
    dbPath: ":memory:", adminToken: admin, releasePollIntervalMs: 0, log: () => {},
    llm: async request => {
      calls.push(request);
      const text = await model(request);
      if (typeof text !== "string") return text;
      return { model: "fixture", stopReason: "end_turn", content: [{ type: "text", text }] };
    },
  });
  t.after(() => relay.close());
  const port = await relay.listen(0, "localhost");
  const viewer = relay.store.createDevice({ name: "Viewer", kind: "viewer" });
  const second = relay.store.createDevice({ name: "Tablet", kind: "viewer" });
  const host = relay.store.createDevice({ name: "Viewer", kind: "host" });
  async function api(path: string, body?: unknown, token = viewer.token, method = body === undefined ? "GET" : "POST") {
    const response = await fetch("http://localhost:" + port + path, {
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      method, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() as Result };
  }
  const open = async (botId = lead, token = viewer.token) => {
    const result = await api(BOT_DIRECT_ROOM_PATH, { botId }, token);
    assert.equal(result.status, 200);
    return result.data.room;
  };
  const memory = randomUUID();
  assert.equal((await api(PROJECT_BOT_API_PREFIX, { ...bot(lead), memorySummary: memory, handoffGrants: [peer] })).status, 201);
  assert.equal((await api(PROJECT_BOT_API_PREFIX, bot(peer))).status, 201);
  const c = relay.assistant.projectBots.collaboration;
  return { api, open, admin, calls, memory, relay, viewer, second, host, idle: () => c.bridge.engine.waitForIdle() };
}

test("official avatar ids survive create, either patch route and old-client edits; paths and URLs are rejected", async t => {
  const { api } = await fixture(t);
  const profile = bot("designer");
  const path = PROJECT_BOT_API_PREFIX + "/" + profile.projectId;
  const created = await api(PROJECT_BOT_API_PREFIX, { ...profile, avatarId: BOT_AVATAR_IDS[0] });
  assert.equal(created.status, 201);
  assert.equal(created.data.bot.avatarId, BOT_AVATAR_IDS[0]);
  for (const avatarId of BOT_AVATAR_IDS) {
    const patched = await api(PROJECT_BOT_API_PREFIX, { projectId: profile.projectId, avatarId }, undefined, "PATCH");
    assert.equal(patched.status, 200);
    assert.equal(patched.data.bot.avatarId, avatarId);
    const edited = await api(path, { name: "协作助理", templateId: "deep_researcher" }, undefined, "PATCH");
    assert.equal(edited.data.bot.avatarId, avatarId);
  }
  for (const patch of [{ avatarId: "data:image/webp,invalid" }, { avatarId: "../image.webp" }, { avatarId: null },
    { avatarId: "https://pocket.example.com/image.webp" }, { avatarUrl: "https://pocket.example.com/image.webp" },
    { avatarId: [BOT_AVATAR_IDS[0]] }, { avatarId: "" }, { avatarAssetId: randomUUID() }]) {
    assert.equal((await api(PROJECT_BOT_API_PREFIX, { ...bot("new-bot"), ...patch })).status, 400);
    assert.equal((await api(path, patch, undefined, "PATCH")).status, 400);
    assert.equal((await api(path)).data.bot.avatarId, BOT_AVATAR_IDS.at(-1));
  }
});

test("authenticated devices share one opaque direct per bot; legacy lists stay group-only and authority cannot be supplied", async t => {
  const { api, open, viewer, second, host, admin } = await fixture(t);
  const groupDraft = { name: bot(lead).name, memberBotIds: [lead], replyMode: "lead" };
  const group = (await api(BOT_ROOMS_API_PREFIX, groupDraft)).data.room;
  const opened = await Promise.all([viewer.token, second.token, admin, viewer.token].map(token => open(lead, token)));
  const direct = opened[0]!;
  assert.deepEqual(new Set(opened.map(r => r.roomId)), new Set([direct.roomId]));
  assert.notEqual(direct.roomId, group.roomId);
  assert.notEqual(direct.roomId, lead);
  assert.equal(direct.kind, "direct");
  assert.equal(direct.directBotId, lead);
  assert.deepEqual(direct.memberBotIds, [lead]);
  assert.equal(direct.busy, false);
  assert.equal(direct.runRevision, 0);
  assert.deepEqual(direct.messages, []);
  assert.equal(direct.hasMore, false);
  const other = await open(peer);
  assert.deepEqual((await api(BOT_ROOMS_API_PREFIX)).data.rooms.map(r => r.roomId), [group.roomId]);
  const all = (await api(BOT_ROOMS_API_PREFIX + "?includeDirect=1")).data.rooms;
  assert.deepEqual(new Set(all.map(r => r.roomId)), new Set([group.roomId, direct.roomId, other.roomId]));
  assert.ok(all.every(r => !("ownerScope" in r) && !("botGeneration" in r)));
  const directs = (await api(BOT_ROOMS_API_PREFIX + "?kind=direct")).data.rooms;
  assert.deepEqual(new Set(directs.map(r => r.directBotId)), new Set([lead, peer]));
  assert.equal((await api(BOT_ROOMS_API_PREFIX + "?roomId=" + direct.roomId)).status, 403);
  assert.equal((await api(BOT_ROOMS_API_PREFIX + "?roomId=" + direct.roomId, {}, undefined, "DELETE")).status, 403);
  assert.equal((await api(BOT_ROOMS_API_PREFIX, { ...groupDraft, kind: "direct", directBotId: lead })).status, 400);
  for (const extra of [{ ownerScope: "other" }, { owner_scope: "other" }, { memberBotIds: [lead, peer] },
    { botGeneration: randomUUID() }, { actorName: "viewer" }, { roomId: group.roomId }]) {
    assert.equal((await api(BOT_DIRECT_ROOM_PATH, { botId: lead, ...extra })).status, 400);
  }
  assert.equal((await api(BOT_DIRECT_ROOM_PATH, { botId: "absent" })).status, 404);
  assert.equal((await api(endpoint(direct), { memberBotIds: [lead, peer] }, undefined, "PATCH")).status, 405);
  for (const token of [host.token, randomUUID()]) {
    for (const path of [BOT_ROOMS_API_PREFIX + "?kind=direct", endpoint(direct), sendPath(direct),
      BOT_HANDOFFS_API_PREFIX + "?roomId=" + direct.roomId]) {
      assert.equal((await api(path, undefined, token)).status, 401);
    }
    assert.equal((await api(BOT_DIRECT_ROOM_PATH, { botId: lead }, token)).status, 401);
    assert.equal((await api(sendPath(direct), post("不可入库"), token)).status, 401);
    assert.equal((await api(endpoint(direct) + "/stop", {}, token)).status, 401);
    assert.equal((await api(endpoint(direct), undefined, token, "DELETE")).status, 401);
  }
  assert.equal((await open(lead, second.token)).roomId, direct.roomId);
});

test("one writer wins atomically; room-local idempotency outranks busy; no fanout or delegated continuation", async t => {
  const gate = resultGate();
  const { api, open, calls, second, idle } = await fixture(t, () => gate.promise);
  t.after(() => gate.resolve("结束"));
  const direct = await open();
  const path = sendPath(direct);
  for (const invalid of [{ text: "无请求号" }, { ...post("无效"), requestId: "  " }, { ...post("无效"), requestId: false },
    { ...post("无效"), requestId: "request\uD800" }, { ...post("无效"), requestId: " trimmed " },
    { ...post("无效"), ownerScope: "foreign" }, { ...post("伪造"), runStatus: "answered" }, { ...post("伪造"), replyToMessageId: randomUUID() },
    { ...post("伪造"), mentions: [peer] }, { ...post("伪造"), toBotId: peer }, post(" \n ")]) {
    assert.equal((await api(path, invalid)).status, 400);
  }
  const first = post("只问你，@review 不在这里");
  const replies = await Promise.all([api(path, first), api(path, first, second.token)]);
  assert.deepEqual(replies.map(r => r.status).sort(), [200, 201]);
  const original = replies.find(r => r.status === 201)!.data;
  const replay = replies.find(r => r.status === 200)!.data;
  assert.deepEqual(replay.message, original.message);
  assert.equal(replay.deduplicated, true);
  assert.equal(original.message.requestId, first.requestId);
  assert.equal(original.message.runStatus, "sent");
  assert.equal(original.message.runId, original.handoffs[0]?.runId);
  assert.equal(original.message.mentions, undefined);
  assert.deepEqual(original.handoffs.map(r => r.toBotId), [lead]);
  assert.equal(original.room.busy, true);
  assert.equal((await api(path, { ...first, text: first.text + " " })).status, 409);
  const busy = await api(path, post("下一条"), second.token);
  assert.equal(busy.status, 409);
  assert.deepEqual(busy.data, { error: "busy", activeRunId: original.message.runId });
  assert.deepEqual((await api(path + "?requestId=" + first.requestId)).data.messages, [original.message]);
  assert.deepEqual((await api(path + "?requestId=" + randomUUID())).data.messages, []);
  assert.deepEqual((await api(BOT_HANDOFFS_API_PREFIX)).data.handoffs, []);
  const handoff = { fromBotId: lead, toBotId: peer, text: "转交", kind: "handoff" };
  for (const extra of [{ roomId: direct.roomId }, { roomId: direct.roomId, toBotId: lead }, { parentRunId: original.message.runId },
    { roomId: direct.roomId, parentRunId: original.message.runId }]) {
    assert.equal((await api(BOT_HANDOFFS_API_PREFIX, { ...handoff, ...extra })).status, 403);
  }
  assert.equal(calls.length, 1);
  assert.equal((await api(sendPath(await open(peer)), first, second.token)).status, 201);
  gate.resolve("已核对");
  await idle();
  const reopened = await open(lead, second.token);
  assert.equal(reopened.busy, false);
  assert.ok(reopened.runRevision! > original.room.runRevision!);
  assert.deepEqual(reopened.messages.map(m => m.runStatus), ["sent", "answered"]);
  assert.equal(reopened.messages[1]?.replyToMessageId, original.message.messageId);
  assert.equal(reopened.messages[1]?.runId, original.message.runId);
  assert.equal((await api(path, first)).status, 200);
  assert.equal(calls.length, 2);
  assert.equal((await api(path, post(first.text))).status, 201);
  await idle();
  assert.equal(calls.length, 3);
});

test("real model adapter receives prior completed pairs as roles, full question and no group, foreign or profile memory", async t => {
  const firstAnswer = randomUUID();
  const { api, open, calls, memory, relay, idle } = await fixture(t, async () => firstAnswer);
  const room = await open();
  const path = sendPath(room);
  const group = (await api(BOT_ROOMS_API_PREFIX, { name: "讨论", memberBotIds: [lead] })).data.room;
  const groupOnly = randomUUID(), otherOnly = randomUUID(), question = randomUUID();
  for (const [target, text] of [[group, groupOnly], [await open(peer), otherOnly], [room, question]] as const) {
    assert.equal((await api(sendPath(target), post(text))).status, 201);
  }
  await idle();
  const tail = randomUUID();
  const current = "  " + "问".repeat(BOT_MENTION_CONTEXT_BEFORE + BOT_MENTION_CONTEXT_AFTER) + "\n\"𠮷" + tail + "  ";
  const response = await api(path, post(current));
  assert.equal(response.status, 201);
  assert.equal(response.data.message.text, current);
  await idle();
  const actual = calls.at(-1)!;
  assert.notEqual(actual.system, calls[0]!.system); // direct answers are not background handoff reports
  assert.equal(actual.system, calls[1]!.system); // no user text, names or role data embedded in system
  assert.deepEqual(actual.messages.map(m => m.role), ["user", "assistant", "user"]);
  assert.equal(actual.messages[0]?.content, question);
  assert.equal(actual.messages[1]?.content, firstAnswer);
  assert.ok(String(actual.messages.at(-1)?.content).endsWith(current));
  assert.deepEqual(actual.tools, []);
  assert.equal(actual.toolChoice, "none");
  for (const secret of [memory, groupOnly, otherOnly]) assert.equal(JSON.stringify(actual).includes(secret), false);
  assert.equal(actual.system.includes(question), false);
  assert.ok(!relay.assistant.state().items.some(item => item.text.includes(firstAnswer)));
  const before = await open();
  const over = await api(path, post("字".repeat(MAX_SUBAGENT_TASK_CHARS + 1)));
  assert.equal(over.status, 400);
  assert.match(JSON.stringify(over.data.error), /[0-9]+.*字/u);
  assert.deepEqual((await open()).messages, before.messages);
  assert.equal(calls.length, 4);
});

test("empty output, transport failure and revoked viewer leave safe, linked and final direct receipts", async t => {
  const sensitive = randomUUID();
  const gate = resultGate();
  let outcome: "empty" | "error" | "revoked" | "ok" = "empty";
  const { api, open, calls, second, viewer, relay, idle } = await fixture(t, async () => {
    if (outcome === "empty") return " ";
    if (outcome === "error") throw new Error(sensitive);
    if (outcome === "revoked") return gate.promise;
    return "已恢复";
  });
  t.after(() => gate.resolve("结束"));
  const room = await open();
  const path = sendPath(room);
  for (outcome of ["empty", "error", "revoked"] as const) {
    const request = post(randomUUID());
    const sent = await api(path, request);
    assert.equal(sent.status, 201);
    if (outcome === "revoked") {
      assert.ok(relay.store.deleteDevice(viewer.device.id));
      gate.resolve(sensitive);
      assert.equal((await api(path)).status, 401);
    }
    await idle();
    const result = await api(path, undefined, second.token);
    const receipt = result.data.messages.at(-1)!;
    assert.equal(result.data.room.busy, false);
    assert.ok(result.data.room.runRevision! > sent.data.room.runRevision!);
    assert.equal(receipt.runStatus, outcome === "revoked" ? "stopped" : "failed");
    assert.equal(receipt.role, "system");
    assert.equal(receipt.replyToMessageId, sent.data.message.messageId);
    assert.equal(receipt.runId, sent.data.message.runId);
    assert.match(receipt.failureReason!, /\p{Script=Han}/u);
    assert.match(receipt.text, /\p{Script=Han}/u);
    assert.ok(!JSON.stringify(result.data).includes(sensitive));
    assert.equal((await api(path, request, second.token)).status, 200);
  }
  outcome = "ok";
  assert.equal((await api(path, post("重新开始"), second.token)).status, 201);
  await idle();
  assert.equal(calls.length, 4);
  assert.equal(calls.at(-1)?.messages.length, 1);
  assert.ok(!JSON.stringify((await api(ASSISTANT_NEEDS_YOU_PATH, undefined, second.token)).data).includes(room.roomId));
});

test("two different devices racing with distinct intents obtain one reply and one recoverable busy error", async t => {
  const gate = resultGate();
  const { api, open, second, calls, idle } = await fixture(t, () => gate.promise);
  t.after(() => gate.resolve("结束"));
  const room = await open();
  const path = sendPath(room);
  const intents = [post("第一意图"), post("第二意图")];
  const outcomes = await Promise.all([api(path, intents[0]), api(path, intents[1], second.token)]);
  assert.deepEqual(outcomes.map(row => row.status).sort(), [201, 409]);
  const winner = outcomes.find(row => row.status === 201)!.data;
  const busy = outcomes.find(row => row.status === 409)!.data;
  assert.deepEqual(busy, { error: "busy", activeRunId: winner.message.runId });
  assert.deepEqual((await api(path)).data.messages, [winner.message]);
  assert.equal((await api(BOT_HANDOFFS_API_PREFIX + "?roomId=" + room.roomId)).status, 403);
  const scoped = await api(BOT_HANDOFFS_API_PREFIX + "?kind=direct&roomId=" + room.roomId);
  assert.deepEqual(scoped.data.handoffs.map(row => row.runId), [winner.message.runId]);
  gate.resolve("已处理");
  await idle();
  assert.equal(calls.length, 1);
  const retry = intents.find(req => req.requestId !== winner.message.requestId)!;
  assert.equal((await api(path, retry)).status, 201);
  await idle();
  assert.deepEqual((await open()).messages.map(m => m.runStatus), ["sent", "answered", "sent", "answered"]);
});

test("the longest admitted question and a long completed reply retain their ends through the real model adapter", async t => {
  const suffix = "\n\"𠮷" + randomUUID();
  const question = "问".repeat(MAX_SUBAGENT_TASK_CHARS - suffix.length) + suffix;
  const reply = "答".repeat(MAX_SUBAGENT_TASK_CHARS * 2) + suffix; // beyond the generic worker's clipped output
  const { api, calls, open, idle } = await fixture(t, async () => reply);
  const room = await open();
  assert.equal((await api(sendPath(room), post(question))).status, 201);
  await idle();
  assert.ok(String(calls.at(-1)?.messages.at(-1)?.content).endsWith(question));
  const restored = await open();
  assert.equal(restored.messages.at(-1)?.runStatus, "answered");
  assert.ok(restored.messages.at(-1)?.text === reply);
  assert.equal((await api(sendPath(room), post("下一轮"))).status, 201);
  await idle();
  assert.equal(calls.at(-1)?.messages.length, 1); // do not feed half of a pair back into the model
});

test("provider truncation or a tool request cannot be mistaken for a completed answer", async t => {
  const hidden = randomUUID();
  const text = { type: "text" as const, text: hidden };
  const model = "fixture";
  const replies: LlmResult[] = [
    { model, stopReason: "max_tokens", content: [text] },
    { model, stopReason: "tool_use", content: [text, { type: "tool_use", id: randomUUID(), name: "handoff", input: {} }] },
  ];
  const { api, calls, open, idle } = await fixture(t, async () => replies.shift()!);
  const direct = await open();
  const attempts = replies.length;
  for (let attempt = 0; attempt < attempts; attempt++) {
    assert.equal((await api(sendPath(direct), post("请求"))).status, 201);
    await idle();
    const room = await open();
    assert.equal(room.messages.at(-1)?.runStatus, "failed");
    assert.ok(!JSON.stringify(room).includes(hidden));
  }
  assert.equal(calls.length, attempts);
  assert.ok(calls.every(call => call.toolChoice === "none" && !call.tools.length && call.messages.length === 1));
});
