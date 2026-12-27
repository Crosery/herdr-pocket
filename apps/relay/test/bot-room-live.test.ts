import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  BOT_ROOM_LIVE_PREVIEW_CHARS, BOT_ROOMS_API_PREFIX, MAX_CONCURRENT_SUBAGENTS,
  REDACTED_SECRET_MARKER, type BotRoomRecord, type BotRoomMessagePage,
} from "@herdr-pocket/protocol";
import { handleBotCollaborationRoutes } from "../src/assistant/botCollaborationRoutes.ts";
import { ProjectBotRuntime } from "../src/assistant/projectBotRuntime.ts";
import { ProjectBotStore } from "../src/assistant/projectBotStore.ts";
import { createLlmSubagentRunner } from "../src/assistant/fiveLayerTools.ts";
import { RuntimeVaultInjector } from "../src/assistant/safetyBoundary.ts";
import { DELTA_STREAM_THROTTLE_MS } from "../src/assistant/deltaBuffer.ts";
import type { LlmRequest, LlmResult } from "../src/assistant/llm.ts";

const lead = "planner", peer = "partner";
function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function result(text: string, stopReason = "end_turn"): LlmResult {
  return { content: [{ type: "text", text }], model: "local", stopReason };
}

function fixture(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  const vault = new RuntimeVaultInjector();
  const calls: { req: LlmRequest; done: (r: LlmResult) => void }[] = [];
  const events: unknown[][] = [];
  const runner = createLlmSubagentRunner(() => async req => {
    const response = deferred<LlmResult>();
    calls.push({ req, done: response.resolve });
    return response.promise;
  }, vault);
  const runtime = new ProjectBotRuntime({ store: new ProjectBotStore(db), collaboration: {
    runner, onRoomChange: (...args) => { events.push(args); },
  } });
  const c = runtime.collaboration;
  t.after(() => { c.close(); db.close(); });
  for (const projectId of [lead, peer]) runtime.createBot({ projectId, name: projectId, repoPath: "/workspace/" + projectId });
  const direct = c.openDirectRoom(lead);
  const group = c.createRoom({ name: "讨论", memberBotIds: [lead, peer], replyMode: "all" });
  const page = async (room: BotRoomRecord, query = "") => {
    const path = BOT_ROOMS_API_PREFIX + "/" + room.roomId + "/messages";
    let response: unknown;
    const ok = await handleBotCollaborationRoutes({
      runtime, path, authorized: () => true, req: { method: "GET", url: path + query } as never, res: {} as never,
      sendJson(_, status, body) { assert.equal(status, 200); response = body; },
      sendError() { assert.fail("read failed"); }, readJson: async () => null,
    });
    assert.ok(ok && response);
    return response as BotRoomMessagePage;
  };
  const post = (room: BotRoomRecord, allowed?: () => boolean) => c.postRoomMessage(room.roomId, "给我一段文字", randomUUID(), allowed);
  const idle = () => c.bridge.engine.waitForIdle();
  const control = () => new Promise<void>(done => setImmediate(done)); // let dispatched microtasks reach the model
  return { runtime, vault, calls, events, c, direct, group, page, post, idle, control };
}

test("a live direct preview is replace-only and cannot contaminate saved history or a second room", async t => {
  const f = fixture(t);
  const posted = f.post(f.direct);
  await f.control();
  const { req, done } = f.calls[0]!;
  const first = await f.page(f.direct);
  const scope = { roomId: f.direct.roomId, runId: posted.message.runId, botId: lead,
    sourceSequence: posted.message.sequence, runRevision: first.room.runRevision };
  assert.deepEqual(first.liveReplies, [{ ...scope, revision: 1, phase: "thinking" }]);
  assert.equal(req.onReasoning, undefined);
  assert.equal(typeof req.onText, "function");
  const draft = randomUUID();
  req.onText!(draft);
  const prefix = await f.page(f.direct, "?afterSequence=" + posted.message.sequence);
  assert.deepEqual(prefix.messages, []);
  assert.deepEqual(prefix.liveReplies, [{ ...scope, revision: 2, phase: "responding", text: draft }]);
  assert.deepEqual((await f.page(f.group)).liveReplies, []);
  assert.equal((await f.page(f.direct, "?beforeSequence=" + posted.message.sequence)).liveReplies, undefined);
  assert.equal((await f.page(f.direct, "?requestId=" + posted.message.requestId)).liveReplies, undefined);
  assert.ok(!JSON.stringify(f.c.openDirectRoom(lead)).includes(draft));
  assert.ok(!JSON.stringify(f.c.store.listHandoffs(f.direct.roomId)).includes(draft));
  req.onText!("第二段");
  const partial = await f.page(f.direct);
  assert.equal(partial.liveReplies?.[0]?.text, draft + "第二段");
  assert.equal(partial.room.runRevision, first.room.runRevision);
  assert.equal(partial.room.sequence, first.room.sequence);
  done(result("最终答复"));
  await f.idle();
  req.onText!("迟到片段");
  const final = await f.page(f.direct);
  assert.deepEqual(final.liveReplies, []);
  assert.equal(final.messages.at(-1)?.text, "最终答复");
  assert.equal(final.messages.at(-1)?.runId, posted.message.runId);
  assert.ok(!JSON.stringify(final).includes(draft));
  assert.ok(f.events.length);
  assert.ok(f.events.every(args => args.length === 1 && args[0] === f.direct.roomId));
});

test("stop, delete, revoke, and a replacement run reject even a provider that ignores abort", async t => {
  const f = fixture(t);
  let valid = true;
  f.post(f.direct, () => valid);
  await f.control();
  const old = f.calls[0]!;
  old.req.onText?.("我的前一条");
  valid = false;
  assert.deepEqual((await f.page(f.direct)).liveReplies, []);
  old.done(result("撤权后到达"));
  await f.idle();
  assert.equal((await f.page(f.direct)).messages.at(-1)?.runStatus, "stopped");
  f.post(f.direct);
  await f.control();
  const late = f.calls[1]!;
  late.req.onText?.("停止前");
  f.c.stopRoom(f.direct.roomId);
  assert.deepEqual((await f.page(f.direct)).liveReplies, []);
  const next = f.post(f.direct);
  await f.control();
  late.req.onText?.("我不能回来");
  late.done(result("不该出现"));
  const current = f.calls[2]!;
  current.req.onText?.("现在");
  const snap = await f.page(f.direct);
  assert.equal(snap.liveReplies?.length, 1);
  assert.equal(snap.liveReplies?.[0]?.text, "现在");
  assert.equal(snap.liveReplies?.[0]?.runId, next.message.runId);
  f.c.deleteRoom(f.direct.roomId);
  const another = f.c.openDirectRoom(lead);
  current.req.onText?.("删除后");
  current.done(result("删除后到达"));
  await f.idle();
  assert.notEqual(f.direct.roomId, another.roomId);
  assert.deepEqual((await f.page(another)).liveReplies, []);
  assert.deepEqual((await f.page(another)).messages, []);
});

test("group replies advance independently; preview caps never clip a real final answer or complete a failed run", async t => {
  const f = fixture(t);
  const { handoffs } = f.post(f.group);
  await f.control();
  assert.equal(f.calls.length, handoffs.length);
  const a = f.calls[0]!, b = f.calls[1]!;
  const text = "字".repeat(BOT_ROOM_LIVE_PREVIEW_CHARS - 1) + "𠮷" + "长回答".repeat(MAX_CONCURRENT_SUBAGENTS * BOT_ROOM_LIVE_PREVIEW_CHARS);
  a.req.onText?.(text);
  b.req.onText?.("未完成");
  const first = await f.page(f.group);
  assert.equal(first.liveReplies?.length, handoffs.length);
  const preview = first.liveReplies?.find(x => x.botId === lead);
  assert.equal(preview?.truncated, true);
  assert.equal(preview?.text, text.slice(0, BOT_ROOM_LIVE_PREVIEW_CHARS - 1));
  a.done(result(text));
  await f.control();
  const second = await f.page(f.group);
  assert.equal(second.messages.at(-1)?.text, text);
  assert.equal(second.liveReplies?.length, 1);
  assert.equal(second.liveReplies?.[0]?.runRevision, second.room.runRevision);
  assert.equal(second.liveReplies?.[0]?.botId, peer);
  b.done(result("未完成", "length"));
  await f.idle();
  const last = await f.page(f.group);
  assert.deepEqual(last.liveReplies, []);
  assert.equal(last.messages.filter(m => m.role === "bot").length, 1);
  assert.equal(f.c.store.handoff(handoffs[1]!.runId)?.status, "failed");
});

test("split vault values are never disclosed, tool envelopes stay hidden and arbitrary jobs cannot opt into streaming", async t => {
  const f = fixture(t);
  const key = "test";
  const secret = "密封-" + randomUUID();
  f.vault.setSecret(key, secret);
  f.post(f.direct);
  await f.control();
  const { req, done } = f.calls[0]!;
  const safe = "普通说明：";
  const part = secret.slice(0, -1);
  req.onText?.(safe + part);
  assert.equal((await f.page(f.direct)).liveReplies?.[0]?.text, safe);
  req.onText?.(secret.at(-1)!);
  f.vault.deleteSecret(key);
  req.onText?.('{"tool_calls":[');
  const page = await f.page(f.direct);
  assert.equal(page.liveReplies?.[0]?.text, safe + REDACTED_SECRET_MARKER);
  assert.ok(!JSON.stringify(page).includes(part));
  done(result(safe + secret));
  await f.idle();
  assert.equal((await f.page(f.direct)).messages.at(-1)?.text, safe + REDACTED_SECRET_MARKER);
  const job = f.c.bridge.engine.status().jobs[0]!;
  const runner = createLlmSubagentRunner(() => async input => {
    assert.equal(input.onText, undefined);
    return result("普通子任务");
  }, f.vault);
  await runner({ ...job, meta: { ...job.meta, live: true } }, t.signal, () => {});
});

test("change notifications are coalesced per room, carry no content, and stop clears a trailing timer", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t);
  f.post(f.direct);
  await f.control();
  const { req, done } = f.calls[0]!;
  const before = f.events.length;
  for (const c of "这是短时间内连续到达的一组文本片段") req.onText?.(c);
  t.mock.timers.tick(DELTA_STREAM_THROTTLE_MS);
  assert.deepEqual(f.events.slice(before), [[f.direct.roomId]]);
  req.onText?.("迟到");
  f.c.stopRoom(f.direct.roomId);
  const stopped = f.events.length;
  assert.ok(stopped > before + 1);
  t.mock.timers.tick(DELTA_STREAM_THROTTLE_MS);
  assert.equal(f.events.length, stopped);
  done(result("不应重放"));
  assert.deepEqual((await f.page(f.direct)).liveReplies, []);
});
