import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import test, { type TestContext } from "node:test";
import {
  BOT_DIRECT_ROOM_PATH,
  BOT_ROOMS_API_PREFIX,
  BOT_TURN_FAILURE_CODES,
  botRoomRetryPath,
  isBotTurnFailureCode,
  type BotRoomMessage,
  type BotRoomRetryResponse,
  type CollabBotSettings,
} from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";
import { MODEL_ERRORS } from "../src/assistant/collabBotModelResolver.ts";
import type { Llm, LlmRequest, LlmResult } from "../src/assistant/llm.ts";

const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";

const bot = (name: string) => ({ projectId: name, name, repoPath: "/workspace/" + name });
const profileUrl = (id: string) => BOT_DIRECT_ROOM_PATH + "/" + id + "/profile";
const sendUrl = (roomId: string) => BOT_ROOMS_API_PREFIX + "/" + roomId + "/messages";
const stopUrl = (roomId: string) => BOT_ROOMS_API_PREFIX + "/" + roomId + "/stop";

async function startFixture(t: TestContext, mainLlm: Llm) {
  const relay = new Relay({
    dbPath: ":memory:",
    adminToken: randomUUID(),
    releasePollIntervalMs: 0,
    autoSyncUiBundles: false,
    pluginModelSyncIntervalMs: 0,
    log: () => {},
    llm: mainLlm,
  });
  t.after(() => relay.close());
  const url = "http://localhost:" + (await relay.listen(0, "localhost"));
  const viewer = relay.store.createDevice({ name: "Owner", kind: "viewer" });
  const app = relay.assistant;
  const runtime = app.projectBots;
  const c = runtime.collaboration;
  const store = c.store;

  async function api<T = Record<string, unknown>>(
    path: string,
    method = "GET",
    body?: unknown,
    expected = 200,
    token = viewer.token,
  ): Promise<T> {
    const res = await fetch(url + path, {
      method,
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = (await res.json()) as T;
    assert.equal(res.status, expected, `${method} ${path} -> ${res.status}: ${JSON.stringify(data)}`);
    return data;
  }

  return { relay, url, viewer, app, runtime, c, store, api, idle: () => c.bridge.engine.waitForIdle() };
}

test("protocol single-source retry path & failure code runtime guard", () => {
  assert.equal(botRoomRetryPath("room/a b"), `${BOT_ROOMS_API_PREFIX}/room%2Fa%20b/retry`);
  assert.ok(BOT_TURN_FAILURE_CODES.includes("empty_reply"));
  assert.ok(BOT_TURN_FAILURE_CODES.includes("rate_limited_429"));
  assert.ok(BOT_TURN_FAILURE_CODES.includes("timeout"));
  assert.ok(BOT_TURN_FAILURE_CODES.includes("stopped"));
  assert.ok(BOT_TURN_FAILURE_CODES.includes("unverified"));
  assert.equal(isBotTurnFailureCode("empty_reply"), true);
  assert.equal(isBotTurnFailureCode("not_a_real_code"), false);
  assert.equal(isBotTurnFailureCode(null), false);
});

test("preserves exact failureCode & failureReason for empty_reply, rate_limited_429, and timeout without flattening", async (t) => {
  const modes: Array<"empty" | "429" | "timeout"> = ["empty", "429", "timeout"];
  const f = await startFixture(t, async () => {
    const mode = modes.shift();
    if (mode === "empty") {
      return { model: "m", stopReason: "end_turn", content: [{ type: "text", text: "   " }] };
    }
    if (mode === "429") {
      throw new Error("HTTP 429 rate limit exceeded");
    }
    throw new Error("first_token_timeout after 120000ms");
  });

  const peer = f.runtime.createBot(bot("analyst"));
  const room = f.c.openDirectRoom(peer.projectId);

  for (const [label, expectedCode, expectedReason] of [
    ["空回复场景", "empty_reply", MODEL_ERRORS.empty_reply],
    ["限流场景", "rate_limited_429", MODEL_ERRORS.limited],
    ["超时场景", "timeout", MODEL_ERRORS.timeout],
  ] as const) {
    await f.api(sendUrl(room.roomId), "POST", { text: label, requestId: randomUUID() }, 201);
    await f.idle();
    const msgs = f.store.listMessages(room.roomId);
    const userMsg = msgs.filter((m) => m.role === "user").at(-1)!;
    const sysMsg = msgs.at(-1)!;
    assert.equal(sysMsg.role, "system");
    assert.equal(sysMsg.runStatus, "failed");
    assert.equal(sysMsg.replyToMessageId, userMsg.messageId);
    assert.equal(sysMsg.failureCode, expectedCode);
    assert.equal(sysMsg.failureReason, expectedReason);
    assert.notEqual(sysMsg.failureReason, "未收到有效回复，请检查模型后重试。");
  }
});

test("POST /v1/assistant/bot-rooms/:roomId/retry retries in-place without duplicating user bubble, preserves images, supports model switch, idempotency, and 409 guards", async (t) => {
  const mainCalls: LlmRequest[] = [];
  const f = await startFixture(t, async (req) => {
    mainCalls.push(req);
    throw new Error("HTTP 429 quota exceeded");
  });

  // Start a working backup cloud provider that echoes user text + counts received image blocks.
  const backupRequests: Array<{ model: string; hasImage: boolean; text: string }> = [];
  const backupServer = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const parsed = JSON.parse(raw) as { model: string; messages: Array<{ role: string; content: unknown }> };
    const lastUser = parsed.messages.filter((m) => m.role === "user").at(-1);
    const content = lastUser?.content;
    const hasImage = Array.isArray(content) && content.some((p: { type?: string }) => p.type === "image_url");
    const text = Array.isArray(content)
      ? content.map((p: { text?: string }) => p.text ?? "").join("")
      : String(content ?? "");
    backupRequests.push({ model: parsed.model, hasImage, text });
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunk = {
      model: parsed.model,
      choices: [{ index: 0, delta: { content: `新模型已回复(图=${hasImage})` }, finish_reason: "stop" }],
    };
    res.end("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n");
  });
  backupServer.listen(0, "localhost");
  await once(backupServer, "listening");
  t.after(() => {
    backupServer.closeAllConnections();
    backupServer.close();
  });
  const addr = backupServer.address();
  assert.ok(addr && typeof addr === "object");

  const providerId = "backup-openai";
  f.relay.config.apply(
    {
      rev: f.relay.config.rev(),
      providers: [{ id: providerId, protocol: "openai", auth: "none", baseUrl: `http://localhost:${addr.port}/v1` }],
    },
    "viewer",
  );

  const peer = f.runtime.createBot(bot("designer"));
  const room = f.c.openDirectRoom(peer.projectId);

  // 1) Initial turn with image fails with 429 on follow_main.
  const posted = await f.api<{ message: BotRoomMessage; handoffs: Array<{ runId: string }> }>(
    sendUrl(room.roomId),
    "POST",
    {
      text: "请点评这张海报排版",
      requestId: randomUUID(),
      images: [{ name: "poster.png", mime: "image/png", data: ONE_PIXEL_PNG_BASE64 }],
    },
    201,
  );
  await f.idle();

  const failedRunId = posted.handoffs[0]!.runId;
  const origUserMsgId = posted.message.messageId;
  const afterFail = f.store.listMessages(room.roomId);
  assert.equal(afterFail.filter((m) => m.role === "user").length, 1);
  assert.equal(afterFail.at(-1)?.failureCode, "rate_limited_429");
  assert.equal(mainCalls.length, 1);

  // 2) Switch the bot's model to the backup cloud provider before retrying.
  const { profile } = await f.api<CollabBotSettings>(profileUrl(peer.projectId), "GET");
  await f.api(profileUrl(peer.projectId), "PATCH", {
    revision: profile.revision,
    executionMode: "cloud",
    providerId,
    model: "backup-vision-v1",
    thinkingEffort: "default",
  });

  // 3) Call locked retry endpoint using protocol single-source path helper.
  const retryReqId = randomUUID();
  const retryPath = botRoomRetryPath(room.roomId);
  const retried = await f.api<BotRoomRetryResponse>(
    retryPath,
    "POST",
    { requestId: retryReqId, messageId: origUserMsgId, runId: failedRunId },
    202,
  );
  assert.ok(retried.runId && retried.runId !== failedRunId);
  assert.equal(retried.room.roomId, room.roomId);

  // 4) Same requestId while running or completed is strictly idempotent (returns same runId, 200).
  const idempotent = await f.api<BotRoomRetryResponse>(
    retryPath,
    "POST",
    { requestId: retryReqId, messageId: origUserMsgId, runId: failedRunId },
    200,
  );
  assert.equal(idempotent.runId, retried.runId);

  await f.idle();

  // Verify: NO duplicate user message inserted; original image forwarded to new model; reply links to original user messageId.
  const afterRetry = f.store.listMessages(room.roomId);
  assert.equal(afterRetry.filter((m) => m.role === "user").length, 1, "retry must NEVER insert a duplicate user bubble");
  const botReply = afterRetry.at(-1)!;
  assert.equal(botReply.role, "bot");
  assert.equal(botReply.runStatus, "answered");
  assert.equal(botReply.runId, retried.runId);
  assert.equal(botReply.replyToMessageId, origUserMsgId);
  assert.equal(botReply.text, "新模型已回复(图=true)");
  assert.equal(backupRequests.length, 1);
  assert.equal(backupRequests[0]!.model, "backup-vision-v1");
  assert.equal(backupRequests[0]!.hasImage, true);
  assert.match(backupRequests[0]!.text, /请点评这张海报排版/);

  // 5) Retrying the already-superseded failedRunId with a NEW requestId returns 409!
  await f.api(
    retryPath,
    "POST",
    { requestId: randomUUID(), messageId: origUserMsgId, runId: failedRunId },
    409,
  );

  // 6) Retrying the succeeded runId also returns 409!
  await f.api(
    retryPath,
    "POST",
    { requestId: randomUUID(), messageId: origUserMsgId, runId: retried.runId },
    409,
  );

  // 7) GET on retry path returns 405 method not allowed.
  await f.api(retryPath, "GET", undefined, 405);
});

test("retrying a stopped run succeeds without re-tripping prior stop fence, and 409 busy is enforced while running", async (t) => {
  let gate: { resolve: (r: LlmResult) => void } | null = null;
  let callIndex = 0;
  const f = await startFixture(t, async (_req) => {
    callIndex += 1;
    if (callIndex === 1) {
      return await new Promise<LlmResult>((resolve) => {
        gate = { resolve };
      });
    }
    return await new Promise<LlmResult>((resolve) => {
      gate = { resolve };
    });
  });

  const peer = f.runtime.createBot(bot("coder"));
  const room = f.c.openDirectRoom(peer.projectId);

  const posted = await f.api<{ message: BotRoomMessage; handoffs: Array<{ runId: string }> }>(
    sendUrl(room.roomId),
    "POST",
    { text: "分析构建日志", requestId: randomUUID() },
    201,
  );
  // Wait until first run enters LLM
  while (!gate) await new Promise((r) => setTimeout(r, 10));
  const stoppedRunId = posted.handoffs[0]!.runId;

  // Stop the room while run #1 is in flight
  await f.api(stopUrl(room.roomId), "POST", {}, 200);
  (gate as { resolve: (r: LlmResult) => void }).resolve({
    model: "m",
    stopReason: "end_turn",
    content: [{ type: "text", text: "迟到的输出" }],
  });
  gate = null;
  await f.idle();

  const stoppedReceipt = f.store.listMessages(room.roomId).at(-1)!;
  assert.equal(stoppedReceipt.runStatus, "stopped");
  assert.equal(stoppedReceipt.failureCode, "stopped");

  // Retry the stopped run in place
  const retryPath = botRoomRetryPath(room.roomId);
  const retried = await f.api<BotRoomRetryResponse>(
    retryPath,
    "POST",
    { requestId: randomUUID(), messageId: posted.message.messageId, runId: stoppedRunId },
    202,
  );
  while (!gate) await new Promise((r) => setTimeout(r, 10));

  // While retry is active, another retry with different requestId must get 409 busy!
  await f.api(
    retryPath,
    "POST",
    { requestId: randomUUID(), messageId: posted.message.messageId, runId: stoppedRunId },
    409,
  );

  // Resolve retry run — it must NOT be tripped by the earlier stoppedThroughSequence!
  (gate as { resolve: (r: LlmResult) => void }).resolve({
    model: "m",
    stopReason: "end_turn",
    content: [{ type: "text", text: "重试后分析完成" }],
  });
  await f.idle();

  const msgs = f.store.listMessages(room.roomId);
  assert.equal(msgs.filter((m) => m.role === "user").length, 1);
  const last = msgs.at(-1)!;
  assert.equal(last.role, "bot");
  assert.equal(last.runStatus, "answered");
  assert.equal(last.runId, retried.runId);
  assert.equal(last.replyToMessageId, posted.message.messageId);
  assert.equal(last.text, "重试后分析完成");
});

test("deleteBot notifies room live listeners and cleans stale-generation orphan rooms and handoffs", async (t) => {
  const f = await startFixture(t, async () => ({
    model: "m",
    stopReason: "end_turn",
    content: [{ type: "text", text: "ok" }],
  }));
  const changedRooms: string[] = [];
  const origToViewers = (f.app as unknown as { host: { toViewers: (frame: { type: string; roomId?: string }) => void } }).host.toViewers;
  (f.app as unknown as { host: { toViewers: (frame: { type: string; roomId?: string }) => void } }).host.toViewers = (frame) => {
    if (frame.type === "bot_room_changed" && frame.roomId) changedRooms.push(frame.roomId);
    origToViewers(frame);
  };

  const a = f.runtime.createBot(bot("cleanup-bot"));
  const b = f.runtime.createBot(bot("peer-bot"));
  const directRoom = f.c.openDirectRoom(a.projectId);
  const groupRoom = f.c.createRoom({ name: "协作组", memberBotIds: [a.projectId, b.projectId], leadBotId: a.projectId, replyMode: "lead" });

  // Simulate an orphaned stale-generation direct room row for the same bot id.
  const db = f.relay.store.database();
  const staleRoomId = "stale_gen_room_" + randomUUID().slice(0, 8);
  const ownerScope = String((db.prepare("SELECT value FROM project_bot_meta WHERE key='bot_room_owner'").get() as { value: string }).value);
  db.prepare(
    `INSERT INTO bot_rooms(room_id,name,mode,lead,kind,owner_scope,direct_bot_id,bot_generation,sequence,stopped,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,0,0,1,1)`,
  ).run(staleRoomId, "stale", "lead", a.projectId, "direct", ownerScope, a.projectId, "stale-old-gen");
  db.prepare("INSERT INTO bot_room_members(room_id,bot_id) VALUES(?,?)").run(staleRoomId, a.projectId);

  changedRooms.length = 0;
  const removed = f.c.deleteBot(a.projectId);
  assert.equal(removed, true);
  assert.ok(changedRooms.includes(directRoom.roomId), "must emit bot_room_changed for deleted direct room");
  assert.ok(changedRooms.includes(groupRoom.roomId), "must emit bot_room_changed for updated group room");

  const remainingStaleRooms = db.prepare("SELECT room_id FROM bot_rooms WHERE direct_bot_id=?").all(a.projectId);
  assert.equal(remainingStaleRooms.length, 0, "must remove stale-generation orphan direct rooms");
  const remainingHandoffs = db.prepare("SELECT run_id FROM bot_handoffs WHERE sender=? OR target=?").all(a.projectId, a.projectId);
  assert.equal(remainingHandoffs.length, 0, "must remove all handoffs referencing deleted bot");
});
