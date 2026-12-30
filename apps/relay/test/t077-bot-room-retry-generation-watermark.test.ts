import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import {
  BOT_ROOMS_API_PREFIX,
  botRoomRetryPath,
  mergeBotRoomLiveReplies,
  type BotRoomLiveReply,
  type BotRoomMessage,
  type BotRoomMessagePage,
  type BotRoomRecord,
  type BotRoomRetryResponse,
} from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";
import {
  isRunStoppedByRoom,
  nextRetryGeneration,
  runQuestionSequence,
  type DirectRunRecord,
} from "../src/assistant/botCollaborationRooms.ts";
import { ProjectBotRuntime } from "../src/assistant/projectBotRuntime.ts";
import { ProjectBotStore } from "../src/assistant/projectBotStore.ts";
import { createLlmSubagentRunner } from "../src/assistant/fiveLayerTools.ts";
import { RuntimeVaultInjector } from "../src/assistant/safetyBoundary.ts";
import type { LlmRequest, LlmResult } from "../src/assistant/llm.ts";

const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";

const sendUrl = (roomId: string) => `${BOT_ROOMS_API_PREFIX}/${roomId}/messages`;
const stopUrl = (roomId: string) => `${BOT_ROOMS_API_PREFIX}/${roomId}/stop`;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function llmText(text: string): LlmResult {
  return { model: "fixture-model", stopReason: "end_turn", content: [{ type: "text", text }] };
}

async function startRelayFixture(t: TestContext) {
  const calls: Array<{ req: LlmRequest; resolve: (r: LlmResult) => void; reject: (err: unknown) => void }> = [];
  const relay = new Relay({
    dbPath: ":memory:",
    adminToken: randomUUID(),
    releasePollIntervalMs: 0,
    autoSyncUiBundles: false,
    pluginModelSyncIntervalMs: 0,
    log: () => {},
    llm: async (req) => {
      const gate = deferred<LlmResult>();
      calls.push({ req, resolve: gate.resolve, reject: gate.reject });
      return gate.promise;
    },
  });
  t.after(() => relay.close());
  const baseUrl = "http://localhost:" + (await relay.listen(0, "localhost"));
  const viewer = relay.store.createDevice({ name: "Owner", kind: "viewer" });
  const runtime = relay.assistant.projectBots;
  const c = runtime.collaboration;

  async function api<T = Record<string, unknown>>(
    path: string,
    method = "GET",
    body?: unknown,
    expected = 200,
  ): Promise<T> {
    const res = await fetch(baseUrl + path, {
      method,
      headers: { authorization: "Bearer " + viewer.token, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = (await res.json()) as T;
    assert.equal(res.status, expected, `${method} ${path} -> ${res.status}: ${JSON.stringify(data)}`);
    return data;
  }

  async function waitForCalls(count: number): Promise<void> {
    const deadline = Date.now() + 3000;
    while (calls.length < count) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for LLM call #${count}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  return { relay, runtime, c, store: c.store, calls, api, waitForCalls, idle: () => c.bridge.engine.waitForIdle() };
}

test("retry after stop, double-stop, and stopAgain preserves live phase/stream previews while fencing all older generations", async (t) => {
  const f = await startRelayFixture(t);
  const peer = f.runtime.createBot({ projectId: "planner", name: "协作助理", repoPath: "/workspace/planner" });
  const room = f.c.openDirectRoom(peer.projectId);
  const msgPath = sendUrl(room.roomId);
  const stopPath = stopUrl(room.roomId);
  const retryPath = botRoomRetryPath(room.roomId);

  // 1) Initial question with an attached image.
  const posted = await f.api<{ message: BotRoomMessage; handoffs: Array<{ runId: string }> }>(
    msgPath,
    "POST",
    {
      text: "请拟议程",
      requestId: randomUUID(),
      images: [{ name: "agenda.png", mime: "image/png", data: ONE_PIXEL_PNG_BASE64 }],
    },
    201,
  );
  await f.waitForCalls(1);
  const firstRunId = posted.handoffs[0]!.runId;
  const firstCall = f.calls[0]!;
  firstCall.req.onText?.("第一轮草稿");

  const firstLive = await f.api<BotRoomMessagePage>(msgPath);
  assert.equal(firstLive.liveReplies?.length, 1);
  assert.equal(firstLive.liveReplies?.[0]?.runId, firstRunId);
  assert.equal(firstLive.liveReplies?.[0]?.text, "第一轮草稿");

  // 2) Stop run #1 AND trigger a second idempotent stop while idle (advancing stoppedThrough === sequence).
  const stopped1 = await f.api<{ room: BotRoomRecord }>(stopPath, "POST", {}, 200);
  assert.equal(stopped1.room.busy, false);
  assert.equal(stopped1.room.stoppedThroughSequence, 1);
  const stopped1Again = await f.api<{ room: BotRoomRecord }>(stopPath, "POST", {}, 200);
  assert.equal(stopped1Again.room.stoppedThroughSequence, stopped1Again.room.sequence);
  // Old provider ignores abort and emits late text; must be completely invisible.
  firstCall.req.onText?.("停后迟到片段");
  assert.deepEqual((await f.api<BotRoomMessagePage>(msgPath)).liveReplies, []);

  // 3) Retry #1 in place after double-stop: must allocate fresh sequence > stoppedThroughSequence.
  const retry1ReqId = randomUUID();
  const retry1 = await f.api<BotRoomRetryResponse>(
    retryPath,
    "POST",
    { requestId: retry1ReqId, messageId: posted.message.messageId, runId: firstRunId },
    202,
  );
  await f.waitForCalls(2);
  const retry1Run = f.store.handoff(retry1.runId) as DirectRunRecord;
  assert.equal(retry1Run.retryGeneration, 1);
  assert.equal(runQuestionSequence(retry1Run), posted.message.sequence);
  assert.ok(retry1Run.sequence > retry1.room.stoppedThroughSequence, "retry1 sequence must exceed prior stop watermark");
  assert.equal(retry1.room.busy, true);

  // Idempotent replay with same requestId must return 200 and same runId without advancing sequence.
  const retry1Dup = await f.api<BotRoomRetryResponse>(
    retryPath,
    "POST",
    { requestId: retry1ReqId, messageId: posted.message.messageId, runId: firstRunId },
    200,
  );
  assert.equal(retry1Dup.runId, retry1.runId);
  assert.equal(retry1Dup.room.sequence, retry1.room.sequence);

  // Live phase ("thinking") and live stream ("responding") MUST be visible immediately on retry #1.
  const retry1Phase = await f.api<BotRoomMessagePage>(msgPath);
  assert.equal(retry1Phase.liveReplies?.length, 1);
  assert.equal(retry1Phase.liveReplies?.[0]?.runId, retry1.runId);
  assert.equal(retry1Phase.liveReplies?.[0]?.phase, "thinking");
  assert.ok(retry1Phase.liveReplies![0]!.sourceSequence > retry1Phase.room.stoppedThroughSequence);

  const secondCall = f.calls[1]!;
  // Verify original image is preserved across retry #1.
  assert.ok(JSON.stringify(secondCall.req.messages).includes(ONE_PIXEL_PNG_BASE64));
  secondCall.req.onText?.("重试一实时流");
  // Late emission + completion from firstCall must NEVER leak into liveReplies or messages.
  firstCall.req.onText?.("绝不能泄露的旧流");
  firstCall.resolve(llmText("旧轮迟到结果"));

  const retry1Stream = await f.api<BotRoomMessagePage>(msgPath);
  assert.equal(retry1Stream.liveReplies?.length, 1);
  assert.equal(retry1Stream.liveReplies?.[0]?.runId, retry1.runId);
  assert.equal(retry1Stream.liveReplies?.[0]?.phase, "responding");
  assert.equal(retry1Stream.liveReplies?.[0]?.text, "重试一实时流");

  // 4) Stop AGAIN while retry #1 is streaming, then start retry #2 ("stopAgain").
  const stopped2 = await f.api<{ room: BotRoomRecord }>(stopPath, "POST", {}, 200);
  assert.equal(stopped2.room.busy, false);
  assert.equal(stopped2.room.stoppedThroughSequence, retry1Run.sequence);

  const retry2 = await f.api<BotRoomRetryResponse>(
    retryPath,
    "POST",
    { requestId: randomUUID(), messageId: posted.message.messageId, runId: retry1.runId },
    202,
  );
  await f.waitForCalls(3);
  const retry2Run = f.store.handoff(retry2.runId) as DirectRunRecord;
  assert.equal(retry2Run.retryGeneration, 2);
  assert.equal(runQuestionSequence(retry2Run), posted.message.sequence);
  assert.ok(retry2Run.sequence > retry2.room.stoppedThroughSequence);

  // Late completion from retry #1 MUST be fenced by status + watermark and cannot displace retry #2.
  secondCall.req.onText?.("重试一停后迟到流");
  secondCall.resolve(llmText("重试一旧结果"));
  assert.equal(f.store.handoff(retry1.runId)?.status, "stopped");
  assert.equal(f.store.activeRunId(room.roomId), retry2.runId);

  // Protocol-level adversarial check: forged/delayed live packets from generations 0 and 1
  // carrying the current runRevision MUST still be rejected by stoppedThroughSequence!
  const activePage = await f.api<BotRoomMessagePage>(msgPath);
  const forgedOldLive: BotRoomLiveReply[] = [
    {
      roomId: room.roomId,
      runId: firstRunId,
      botId: peer.projectId,
      sourceSequence: posted.message.sequence,
      runRevision: activePage.room.runRevision!,
      revision: 99,
      phase: "responding",
      text: "零代迟到包",
    },
    {
      roomId: room.roomId,
      runId: retry1.runId,
      botId: peer.projectId,
      sourceSequence: retry1Run.sequence,
      runRevision: activePage.room.runRevision!,
      revision: 99,
      phase: "responding",
      text: "一代迟到包",
    },
  ];
  assert.deepEqual(mergeBotRoomLiveReplies(activePage.room, forgedOldLive, [], activePage.messages), []);

  // Live phase + streaming preview on retry #2 MUST succeed and preserve the original image.
  assert.equal(activePage.liveReplies?.length, 1);
  assert.equal(activePage.liveReplies?.[0]?.runId, retry2.runId);
  assert.equal(activePage.liveReplies?.[0]?.phase, "thinking");

  const thirdCall = f.calls[2]!;
  assert.ok(JSON.stringify(thirdCall.req.messages).includes(ONE_PIXEL_PNG_BASE64));
  thirdCall.req.onText?.("第二轮重试首段");
  const retry2Stream = await f.api<BotRoomMessagePage>(msgPath);
  assert.equal(retry2Stream.liveReplies?.length, 1);
  assert.equal(retry2Stream.liveReplies?.[0]?.runId, retry2.runId);
  assert.equal(retry2Stream.liveReplies?.[0]?.phase, "responding");
  assert.equal(retry2Stream.liveReplies?.[0]?.text, "第二轮重试首段");

  // Complete retry #2 and verify final timeline + follow-up directHistory continuity.
  thirdCall.resolve(llmText("新一轮最终结果"));
  await f.idle();

  const finalPage = await f.api<BotRoomMessagePage>(msgPath);
  assert.equal(finalPage.room.busy, false);
  assert.deepEqual(finalPage.liveReplies, []);
  const userMsgs = finalPage.messages.filter((m) => m.role === "user");
  const botMsgs = finalPage.messages.filter((m) => m.role === "bot");
  const sysMsgs = finalPage.messages.filter((m) => m.role === "system");
  assert.equal(userMsgs.length, 1, "retries must never insert duplicate user bubbles");
  assert.deepEqual(botMsgs.map((m) => m.text), ["新一轮最终结果"]);
  assert.equal(botMsgs[0]?.runId, retry2.runId);
  assert.equal(botMsgs[0]?.replyToMessageId, posted.message.messageId);
  assert.equal(sysMsgs.length, 2);
  assert.ok(sysMsgs.every((m) => m.runStatus === "stopped" && m.replyToMessageId === posted.message.messageId));

  // Follow-up user turn must see the retried answer in directHistory!
  await f.api(msgPath, "POST", { text: "接着补充第二项", requestId: randomUUID() }, 201);
  await f.waitForCalls(4);
  const fourthCall = f.calls[3]!;
  assert.deepEqual(
    fourthCall.req.messages.map((m) => m.role),
    ["user", "assistant", "user"],
  );
  assert.equal(fourthCall.req.messages[0]?.content, "请拟议程");
  assert.equal(fourthCall.req.messages[1]?.content, "新一轮最终结果");
  fourthCall.resolve(llmText("已补充第二项"));
  await f.idle();
});

test("SQLite bot_direct_writer trigger and store reject forged retry generations, stale sequences, and restart recovery stays retryable", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const vault = new RuntimeVaultInjector();
  const gates: Array<ReturnType<typeof deferred<LlmResult>>> = [];
  const openRuntime = () => {
    const store = new ProjectBotStore(db);
    const runner = createLlmSubagentRunner(() => async () => {
      const g = deferred<LlmResult>();
      gates.push(g);
      return g.promise;
    }, vault);
    const runtime = new ProjectBotRuntime({ store, collaboration: { runner } });
    t.after(() => runtime.collaboration.close());
    return runtime;
  };

  const rt1 = openRuntime();
  const bot = rt1.createBot({ projectId: "auditor", name: "审核员", repoPath: "/workspace/auditor" });
  const room = rt1.collaboration.openDirectRoom(bot.projectId);
  const sent = rt1.collaboration.postRoomMessage(room.roomId, "核对清单", randomUUID());
  const firstRunId = sent.handoffs[0]!.runId;
  await new Promise((r) => setImmediate(r));
  rt1.collaboration.stopRoom(room.roomId);

  // Direct storage forgery #1: reusing sequence <= stopped without advancing room sequence must abort.
  const forgedReuseSeq: DirectRunRecord = {
    kind: "question",
    fromBotId: "@viewer",
    toBotId: bot.projectId,
    text: "核对清单",
    roomId: room.roomId,
    parentRunId: firstRunId,
    requestId: `retry:${room.roomId}:forged-seq`,
    runId: randomUUID(),
    status: "queued",
    sequence: sent.message.sequence,
    questionSequence: sent.message.sequence,
    questionMessageId: sent.message.messageId,
    retryGeneration: 1,
    depth: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  assert.throws(() => rt1.collaboration.store.insertHandoff(forgedReuseSeq), /invalid direct turn/);

  // Direct storage forgery #2: wrong retryGeneration (jumping to 3 instead of 1) must abort.
  assert.throws(() => {
    rt1.collaboration.store.atomic(() => {
      const seq = rt1.collaboration.store.nextSequence(room.roomId);
      rt1.collaboration.store.insertHandoff({
        ...forgedReuseSeq,
        requestId: `retry:${room.roomId}:forged-gen`,
        runId: randomUUID(),
        sequence: seq,
        retryGeneration: 3,
      });
    });
  }, /invalid direct turn/);

  // Direct storage forgery #3: mismatched questionMessageId must abort.
  assert.throws(() => {
    rt1.collaboration.store.atomic(() => {
      const seq = rt1.collaboration.store.nextSequence(room.roomId);
      rt1.collaboration.store.insertHandoff({
        ...forgedReuseSeq,
        requestId: `retry:${room.roomId}:forged-msg`,
        runId: randomUUID(),
        sequence: seq,
        questionMessageId: randomUUID(),
      });
    });
  }, /invalid direct turn/);

  // Legitimate retry #1 interrupted by relay restart -> transitions to `unverified`, then retry #2 recovers cleanly!
  const retry1 = rt1.collaboration.retryDirectRoomMessage(room.roomId, {
    requestId: randomUUID(),
    messageId: sent.message.messageId,
    runId: firstRunId,
  });
  await new Promise((r) => setImmediate(r));
  rt1.collaboration.close();

  const rt2 = openRuntime();
  const afterRestart = rt2.collaboration.store.handoff(retry1.runId) as DirectRunRecord;
  assert.equal(afterRestart.status, "unverified");
  assert.equal(afterRestart.retryGeneration, 1);
  assert.equal(rt2.collaboration.store.listMessages(room.roomId).at(-1)?.replyToMessageId, sent.message.messageId);

  const retry2 = rt2.collaboration.retryDirectRoomMessage(room.roomId, {
    requestId: randomUUID(),
    messageId: sent.message.messageId,
    runId: retry1.runId,
  });
  const retry2Run = rt2.collaboration.store.handoff(retry2.runId) as DirectRunRecord;
  assert.equal(retry2Run.retryGeneration, 2);
  assert.equal(isRunStoppedByRoom(afterRestart, retry2.room), false);
  assert.equal(isRunStoppedByRoom(rt2.collaboration.store.handoff(firstRunId)!, retry2.room), true);

  await new Promise((r) => setImmediate(r));
  const liveBeforeFinish = rt2.collaboration.liveReplies(rt2.collaboration.store.room(room.roomId));
  assert.equal(liveBeforeFinish.length, 1);
  assert.equal(liveBeforeFinish[0]?.runId, retry2.runId);

  gates.at(-1)!.resolve(llmText("重启后重试成功"));
  await rt2.collaboration.bridge.engine.waitForIdle();
  const finalMsgs = rt2.collaboration.store.listMessages(room.roomId);
  assert.equal(finalMsgs.filter((m) => m.role === "user").length, 1);
  assert.equal(finalMsgs.at(-1)?.role, "bot");
  assert.equal(finalMsgs.at(-1)?.text, "重启后重试成功");
  assert.equal(finalMsgs.at(-1)?.replyToMessageId, sent.message.messageId);
});

test("multi-cycle stop/fail watermark invariant holds across N retry generations", async (t) => {
  const f = await startRelayFixture(t);
  const peer = f.runtime.createBot({ projectId: "multi", name: "多轮测试", repoPath: "/workspace/multi" });
  const room = f.c.openDirectRoom(peer.projectId);
  const msgPath = sendUrl(room.roomId);
  const stopPath = stopUrl(room.roomId);
  const retryPath = botRoomRetryPath(room.roomId);

  const posted = await f.api<{ message: BotRoomMessage; handoffs: Array<{ runId: string }> }>(
    msgPath,
    "POST",
    { text: "多轮水位核验", requestId: randomUUID() },
    201,
  );
  await f.waitForCalls(1);

  const history: Array<{ runId: string; sequence: number; stopped: boolean }> = [];
  let currentRunId = posted.handoffs[0]!.runId;
  const cycles = 5;

  for (let gen = 1; gen <= cycles; gen++) {
    const currentRun = f.store.handoff(currentRunId) as DirectRunRecord;
    const shouldStop = gen % 2 === 1;
    if (shouldStop) {
      await f.api(stopPath, "POST", {}, 200);
      if (gen === 3) await f.api(stopPath, "POST", {}, 200); // extra double-stop mid-chain
      f.calls[gen - 1]!.resolve(llmText(`第${gen - 1}轮迟到`));
    } else {
      f.calls[gen - 1]!.reject(new Error("HTTP 429 rate limit"));
    }
    await f.idle();
    history.push({ runId: currentRunId, sequence: currentRun.sequence, stopped: shouldStop });

    const retried = await f.api<BotRoomRetryResponse>(
      retryPath,
      "POST",
      { requestId: randomUUID(), messageId: posted.message.messageId, runId: currentRunId },
      202,
    );
    await f.waitForCalls(gen + 1);
    const nextRun = f.store.handoff(retried.runId) as DirectRunRecord;
    assert.equal(nextRun.retryGeneration, nextRetryGeneration(currentRun));
    assert.equal(nextRun.retryGeneration, gen);
    assert.ok(nextRun.sequence > retried.room.stoppedThroughSequence);
    assert.equal(nextRun.sequence, retried.room.sequence);

    // Every previously stopped generation must remain strictly <= stoppedThroughSequence.
    for (const prev of history) {
      if (prev.stopped) {
        assert.ok(prev.sequence <= retried.room.stoppedThroughSequence, `stopped gen ${prev.runId} must stay fenced`);
        assert.equal(isRunStoppedByRoom({ sequence: prev.sequence }, retried.room), true);
      }
    }

    // Current retry MUST produce a visible live preview.
    f.calls[gen]!.req.onText?.(`第${gen}代预览`);
    const page = await f.api<BotRoomMessagePage>(msgPath);
    assert.equal(page.liveReplies?.length, 1);
    assert.equal(page.liveReplies?.[0]?.runId, retried.runId);
    assert.equal(page.liveReplies?.[0]?.text, `第${gen}代预览`);

    currentRunId = retried.runId;
  }

  f.calls[cycles]!.resolve(llmText("最终稳定结果"));
  await f.idle();
  const finalMsgs = f.store.listMessages(room.roomId);
  assert.equal(finalMsgs.filter((m) => m.role === "user").length, 1);
  assert.deepEqual(finalMsgs.filter((m) => m.role === "bot").map((m) => m.text), ["最终稳定结果"]);
});
