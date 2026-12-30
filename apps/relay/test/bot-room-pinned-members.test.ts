import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import {
  BOT_ROOMS_API_PREFIX, appendBotRoomMention, botRoomComposerPath, botRoomMemberMessagePath,
  botRoomTurnStopPath, botRoomTurnTarget, checkBotRoomTurnResult, type BotRoomReplyMode,
} from "@herdr-pocket/protocol";
import { ProjectBotRuntime } from "../src/assistant/projectBotRuntime.ts";
import { ProjectBotStore } from "../src/assistant/projectBotStore.ts";
import { handleProjectBotRoutes, type ProjectBotRouteDeps } from "../src/assistant/projectBotRoutes.ts";
import { subagentMessages } from "../src/assistant/roomContext.ts";

function setup(t: TestContext, replyMode: BotRoomReplyMode = "lead") {
  const db = new DatabaseSync(":memory:");
  const now = () => 1000;
  const delivered: string[] = [];
  const runtime = new ProjectBotRuntime({
    store: new ProjectBotStore(db, { now }), now,
    collaboration: {
      runner: async job => {
        delivered.push(String(subagentMessages(job).at(-1)?.content));
        return { summary: "本地答复" };
      },
      publishAnswer: () => assert.fail("room leaked to chat"),
    },
  });
  const c = runtime.collaboration;
  t.after(() => { c.close(); db.close(); });
  const add = (projectId: string, name: string) => runtime.createBot({ projectId, name, repoPath: "/workspace/" + projectId });
  add("alpha", "主持人"); add("beta", "小青"); add("gamma", "小蓝"); add("extra", "未加入");
  const room = c.createRoom({ name: "内部", memberBotIds: ["alpha", "beta", "gamma"], leadBotId: "alpha", replyMode });
  const targeted = botRoomMemberMessagePath(room.roomId), legacy = BOT_ROOMS_API_PREFIX + "/" + room.roomId + "/messages";
  async function send(body: Record<string, unknown>, path = targeted, method = "POST") {
    let status = 0, data: unknown;
    assert.ok(await handleProjectBotRoutes({
      req: { method, url: path } as ProjectBotRouteDeps["req"], res: {} as ProjectBotRouteDeps["res"],
      path: path.split("?")[0]!, authorized: () => true, runtime, readJson: async () => body,
      sendJson: (_, code, payload) => { status = code; data = payload; },
      sendError: (_, code) => { status = code; },
    }));
    return { status, data: data as ReturnType<typeof c.postRoomMessage> };
  }
  return { runtime, c, room, add, send, legacy, targeted, delivered };
}

test("exact id deletion and single-room readback agree, without exposing a list or history", async t => {
  const { room, send } = setup(t);
  const { roomId } = room;
  const verify = BOT_ROOMS_API_PREFIX + "?verifyDeleted=" + roomId;
  assert.deepEqual((await send({}, verify, "GET")).data, { ok: true, deleted: false, roomId });
  assert.equal((await send({}, verify + "&kind=direct", "GET")).status, 400);
  const receipt = { ok: true, deleted: true, roomId };
  assert.deepEqual((await send({}, BOT_ROOMS_API_PREFIX + "/" + roomId, "DELETE")).data, receipt);
  assert.deepEqual((await send({}, verify, "GET")).data, receipt);
});

for (const mode of ["lead", "all", "mentions", "direct"] as const) {
  test("model receives full text including boundary emoji and final restriction: " + mode, async t => {
    const { room, send, c, delivered } = setup(t, mode === "direct" ? "lead" : mode);
    const target = mode === "direct" ? c.openDirectRoom("alpha") : room;
    const memberIds = mode === "mentions" ? ["beta"] : undefined;
    const prefix = mode === "mentions" ? "只核对，不执行。@{beta} " : "只核对，不执行。";
    const text = prefix + "节".repeat(3999 - prefix.length) + "🧪请不要发送，等我确认。";
    const path = botRoomComposerPath(target.roomId, text, target, memberIds);
    const result = await send({ text, requestId: "full", ...(memberIds && { memberIds }) }, path);
    assert.equal(result.status, 201);
    assert.equal(result.data.message.text, text);
    assert.equal(c.store.listHandoffs(target.roomId)[0]!.text, text);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(delivered.length, mode === "all" ? 3 : 1);
    for (const content of delivered) {
      const task = mode === "direct" ? content.split("本次问题：\n").at(-1) : JSON.parse(content.slice(content.indexOf("{"))).request.text;
      assert.equal(task, text);
    }
  });
}

test("oversize or malformed full tasks roll back all recipients, room history and sequence", async t => {
  const { room, send, c, delivered } = setup(t, "all");
  const path = BOT_ROOMS_API_PREFIX + "/" + room.roomId + "/complete-messages";
  for (const text of ["长".repeat(8001), '"'.repeat(4200), "不完整\ud83e"]) {
    assert.equal((await send({ text, requestId: "too-long" }, path)).status, 400);
    assert.equal(c.store.room(room.roomId).sequence, 0);
    assert.equal(c.store.listHandoffs(room.roomId).length, 0);
  }
  assert.deepEqual(delivered, []);
});

for (const kind of ["group", "direct"] as const) {
  test("stop before POST prevents only that request, even on replay: " + kind, async t => {
    const { room: group, c, delivered, send } = setup(t);
    const room = kind === "direct" ? c.openDirectRoom("alpha") : group;
    const path = botRoomTurnStopPath(room.roomId);
    const turn = botRoomTurnTarget(room, "held-request");
    const question = { text: "迟到的消息", requestId: "held-request" };
    const route = BOT_ROOMS_API_PREFIX + "/" + room.roomId + "/messages";
    assert.equal((await send({ ...turn, createdAt: room.createdAt + 1 }, path)).status, 409);
    assert.equal((await send({ ...turn, sequence: 3 }, path)).status, 400);
    for (let i = 0; i < 2; i++) {
      const ack = await send(turn, path);
      assert.equal(ack.status, 200);
      assert.equal(checkBotRoomTurnResult(room.roomId, turn, ack.data), "prevented");
      assert.equal((await send(question, route)).status, 409);
    }
    assert.equal(c.store.room(room.roomId).sequence, 0);
    assert.equal(c.store.listMessages(room.roomId).length, 0);
    assert.equal(c.store.listHandoffs(room.roomId).length, 0);
    assert.deepEqual(delivered, []);
    const other = c.createRoom({ name: "另一个", memberBotIds: ["alpha"] });
    assert.equal((await send(question, BOT_ROOMS_API_PREFIX + "/" + other.roomId + "/messages")).status, 201);
    assert.equal((await send({ ...question, requestId: "user-retry" }, route)).status, 201);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(delivered.length, 2);
    c.deleteRoom(room.roomId);
    assert.equal(c.store.prevented(room.roomId, "held-request"), false);
  });
}

test("a delayed stop cannot cancel the next question or silently accept a mismatched receipt", t => {
  const { room, c } = setup(t);
  const a = c.postRoomMessage(room.roomId, "甲", "a");
  const b = c.postRoomMessage(room.roomId, "乙", "b");
  assert.throws(() => c.stopTurn(room.roomId, botRoomTurnTarget(a.room)), { status: 409 });
  const target = botRoomTurnTarget(room, "a");
  const ack = c.stopTurn(room.roomId, target);
  assert.equal(checkBotRoomTurnResult(room.roomId, target, ack), "stopped");
  assert.throws(() => checkBotRoomTurnResult(room.roomId, target, { ...ack, requestId: "b" }), /未确认/);
  assert.equal(c.store.handoff(a.handoffs[0]!.runId)?.status, "stopped");
  assert.notEqual(c.store.handoff(b.handoffs[0]!.runId)?.status, "stopped");
  assert.equal(c.store.room(room.roomId).busy, true);
  assert.equal(c.stopTurn(room.roomId, target).result, "settled");
  assert.equal(c.stopTurn(room.roomId, botRoomTurnTarget(b.room)).result, "stopped");
  assert.equal(c.store.room(room.roomId).busy, false);
});

for (const mode of ["lead", "mentions", "all"] as const) {
  test("picked member survives rename + alias reuse; no lead fallback or unintended fan-out in " + mode, async t => {
    const { runtime, c, room, send } = setup(t, mode);
    const body = { text: appendBotRoomMention("", "beta") + "请整理摘要", memberIds: ["beta"], requestId: "picked" };
    runtime.updateBot("beta", { name: "新青" });
    runtime.updateBot("gamma", { name: "小青" });
    const res = await send(body);
    assert.equal(res.status, 201);
    assert.deepEqual(res.data.message.mentions, ["beta"]);
    assert.deepEqual(res.data.handoffs.map(h => h.toBotId), ["beta"]);
    assert.equal((await send(body)).status, 200);
    assert.equal((await send({ ...body, memberIds: ["gamma"] })).status, 409);
    assert.equal(c.store.listHandoffs(room.roomId).length, 1);
  });
  test("unaddressed messages keep the original " + mode + " policy", async t => {
    const { send, legacy } = setup(t, mode);
    const res = await send({ text: "普通讨论，联络人 mail@example.com" }, legacy);
    assert.equal(res.status, 201);
    assert.deepEqual(res.data.handoffs.map(h => h.toBotId), mode === "lead" ? ["alpha"] : mode === "all" ? ["alpha", "beta", "gamma"] : []);
  });
}

test("invalid member addresses reject atomically, including stale aliases on legacy requests", async t => {
  const { c, room, runtime, send, targeted, legacy } = setup(t);
  const valid = { text: "@{beta} 请核对", memberIds: ["beta"] };
  runtime.updateBot("beta", { name: "Tester" });
  runtime.updateBot("gamma", { name: "tester" });
  for (const text of ["@tester 请核对", "@Tester @alpha", "@{beTa}", "@{beta", "@{beta} @{beta}", "@失效成员"]) {
    assert.ok((await send({ ...valid, text })).status >= 400);
    assert.ok((await send({ text }, legacy)).status >= 400);
  }
  for (const body of [
    { ...valid, memberIds: ["beta", "beta"] }, { ...valid, memberIds: [] }, { ...valid, memberIds: "beta" },
    { ...valid, memberIds: ["alpha"] }, { ...valid, role: "bot" }, { ...valid, text: "普通消息" },
    { text: "@{extra}", memberIds: ["extra"] }, { text: "@{beta}" }, { text: "@{beta} @{gamma}", memberIds: ["beta"] },
  ]) assert.ok((await send(body)).status >= 400, JSON.stringify(body));
  assert.ok((await send(valid, legacy)).status >= 400);
  assert.ok((await send(valid, targeted, "GET")).status >= 400);
  assert.equal(c.store.room(room.roomId).sequence, 0);
  assert.equal(c.store.listHandoffs().length, 0);
  assert.equal((await send(valid)).status, 201, "picking an exact id still distinguishes names that differ only in case");
});

test("removed member cannot be targeted via a replacement with the same id or reused label", async t => {
  const { runtime, room, add, send, c } = setup(t);
  runtime.deleteBot("beta");
  add("beta", "小青");
  runtime.updateBot("gamma", { name: "小青" });
  assert.ok(!c.store.room(room.roomId).memberBotIds.includes("beta"));
  for (const text of ["@{beta} 核对", "@小青 核对"]) {
    assert.equal((await send({ text, memberIds: ["beta"] })).status, 409);
  }
  assert.equal(c.store.room(room.roomId).sequence, 0);
  assert.equal(c.store.listHandoffs().length, 0);
});
