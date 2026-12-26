import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { ASSISTANT_FIVE_LAYER_LIMITS, MAX_CONCURRENT_SUBAGENTS, type BotRoomMessage } from "@herdr-pocket/protocol";
import { ProjectBotRuntime } from "../src/assistant/projectBotRuntime.ts";
import { ProjectBotStore } from "../src/assistant/projectBotStore.ts";
import { resultOf } from "../src/assistant/botCollaborationBridge.ts";
import type { SubagentRunnerFn } from "../src/assistant/subagentEngine.ts";

const bot = (projectId = "lead") => ({ projectId, name: "协作", repoPath: "/workspace/" + projectId });
const now = () => 0; // Deliberate ties: no identity, ordering or freshness from timestamps.
function gate() {
  let resolve!: (value: { summary: string }) => void;
  const promise = new Promise<{ summary: string }>(done => { resolve = done; });
  return { promise, resolve };
}
function fixture(t: TestContext, runner: SubagentRunnerFn = async () => ({ summary: "完成" }), setup?: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  setup?.(db);
  const open = () => {
    const store = new ProjectBotStore(db, { now });
    const service = new ProjectBotRuntime({ now, store,
      collaboration: { runner, publishAnswer: () => assert.fail("direct answer leaked into the main assistant") } });
    t.after(() => service.collaboration.close());
    return service;
  };
  const service = open();
  const { projectId } = service.getBot(bot().projectId) ?? service.createBot(bot());
  const c = service.collaboration;
  const direct = c.openDirectRoom(projectId);
  return { db, service, c, direct, open };
}

function verifyReceipt(messages: BotRoomMessage[], status: BotRoomMessage["runStatus"]) {
  const [user, receipt] = messages;
  assert.equal(messages.length, 2);
  assert.equal(user?.runStatus, "sent");
  assert.equal(receipt?.runStatus, status);
  assert.equal(receipt?.replyToMessageId, user?.messageId);
  assert.equal(receipt?.runId, user?.runId);
  assert.equal(receipt?.role, "system");
  assert.ok(receipt?.failureReason);
}

test("legacy single-member group is not reclassified; unique index and membership rules hold across migrations", t => {
  const legacy = randomUUID();
  const prior: BotRoomMessage = { roomId: legacy, messageId: randomUUID(), sequence: 1, role: "user", text: "旧房信息", createdAt: now() };
  const { db, open, direct } = fixture(t, undefined, connection => {
    connection.exec(`CREATE TABLE project_bots (
      project_id TEXT PRIMARY KEY, name TEXT, repo_path TEXT, color TEXT, soul_summary TEXT,
      memory_summary TEXT, secret_grants_json TEXT, advisor_enabled INTEGER, created_at INTEGER, updated_at INTEGER
    ); CREATE TABLE bot_rooms (
      room_id TEXT PRIMARY KEY, name TEXT NOT NULL, lead TEXT NOT NULL, mode TEXT NOT NULL,
      sequence INTEGER NOT NULL DEFAULT 0, stopped INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    ); CREATE TABLE bot_room_members (
      room_id TEXT NOT NULL, bot_id TEXT NOT NULL, PRIMARY KEY(room_id,bot_id)
    ); CREATE TABLE bot_room_messages (
      room_id TEXT NOT NULL, sequence INTEGER NOT NULL, request_id TEXT, data TEXT NOT NULL,
      PRIMARY KEY(room_id,sequence), UNIQUE(room_id,request_id)
    );`);
    connection.prepare("INSERT INTO project_bots VALUES(?,?,?,?,?,?,?,?,?,?)")
      .run(bot().projectId, bot().name, bot().repoPath, "#abcdef", "既有角色", "旧记忆", "[]", 1, now(), now());
    connection.prepare("INSERT INTO bot_rooms(room_id,name,lead,mode,sequence,created_at,updated_at) VALUES(?,?,?,?,?,?,?)")
      .run(legacy, bot().name, bot().projectId, "lead", prior.sequence, now(), now());
    connection.prepare("INSERT INTO bot_room_members VALUES(?,?)").run(legacy, bot().projectId);
    connection.prepare("INSERT INTO bot_room_messages VALUES(?,?,?,?)").run(legacy, prior.sequence, null, JSON.stringify(prior));
  });
  assert.notEqual(legacy, direct.roomId);
  const service = open();
  assert.equal(service.getBot(bot().projectId)?.soulSummary, "既有角色");
  const reopened = service.collaboration;
  assert.deepEqual(reopened.store.listMessages(legacy), [prior]);
  assert.deepEqual(direct.messages, []);
  assert.deepEqual(reopened.store.listRooms().map(r => [r.roomId, r.kind]), [[legacy, "group"]]);
  assert.equal(reopened.openDirectRoom(bot().projectId).roomId, direct.roomId);
  const insert = db.prepare(`INSERT INTO bot_rooms(room_id,name,lead,mode,created_at,updated_at,kind,owner_scope,direct_bot_id,bot_generation)
    SELECT ?,name,lead,mode,created_at,updated_at,kind,owner_scope,direct_bot_id,bot_generation FROM bot_rooms WHERE room_id=?`);
  assert.throws(() => insert.run(randomUUID(), direct.roomId), /UNIQUE/);
  for (const field of ["owner_scope", "direct_bot_id", "bot_generation"]) {
    assert.throws(() => db.prepare("UPDATE bot_rooms SET " + field + "=NULL WHERE room_id=?").run(direct.roomId), /constraint/i);
  }
  assert.throws(() => db.prepare("INSERT INTO bot_room_members VALUES(?,?)").run(direct.roomId, "peer"));
  db.prepare("INSERT INTO bot_room_members VALUES(?,?)").run(legacy, "peer");
  assert.deepEqual(reopened.store.room(direct.roomId).memberBotIds, [bot().projectId]);
});

test("failed handoff insert rolls back user bubble, busy and idempotency claim before any inference", async t => {
  let calls = 0;
  const { db, c, direct } = fixture(t, async () => { calls++; return { summary: "完成" }; });
  const id = randomUUID();
  db.exec("CREATE TRIGGER reject_turn BEFORE INSERT ON bot_handoffs BEGIN SELECT RAISE(ABORT,'reject turn'); END");
  assert.throws(() => c.postRoomMessage(direct.roomId, "请核对", id), /reject turn/);
  assert.deepEqual(c.openDirectRoom(bot().projectId), direct);
  assert.equal(c.bridge.engine.status().total, 0);
  db.exec("DROP TRIGGER reject_turn");
  assert.equal(c.postRoomMessage(direct.roomId, "请核对", id).deduplicated, false);
  await c.bridge.engine.waitForIdle();
  assert.equal(calls, 1);
});

test("stop is final despite a late answer; a new independent turn starts immediately", async t => {
  const delayed = gate();
  const late = randomUUID();
  let calls = 0;
  const { c, direct } = fixture(t, async () => ++calls === 1 ? delayed.promise : { summary: "第二答复" });
  const before = c.postRoomMessage(direct.roomId, "第一问", randomUUID());
  await setImmediate();
  assert.equal(calls, 1);
  const stopped = c.stopRoom(direct.roomId);
  assert.equal(stopped.busy, false);
  assert.ok(stopped.runRevision! > before.room.runRevision!);
  verifyReceipt(c.store.listMessages(direct.roomId), "stopped");
  c.stopRoom(direct.roomId);
  const next = c.postRoomMessage(direct.roomId, "第二问", randomUUID());
  delayed.resolve({ summary: late });
  await c.bridge.engine.waitForIdle();
  const messages = c.store.listMessages(direct.roomId);
  assert.deepEqual(messages.map(m => m.runStatus), ["sent", "stopped", "sent", "answered"]);
  assert.equal(messages.at(-1)?.replyToMessageId, next.message.messageId);
  assert.equal(JSON.stringify(messages).includes(late), false);
});

test("restart fences an unknown outcome once, preserves the request id and does not replay the old model", async t => {
  const delayed = gate();
  let calls = 0;
  const { c, direct, open } = fixture(t, async () => { calls++; return delayed.promise; });
  const requestId = randomUUID();
  const initial = c.postRoomMessage(direct.roomId, "第一次", requestId);
  await setImmediate();
  assert.equal(calls, 1);
  const replacement = open().collaboration;
  const recovered = replacement.openDirectRoom(bot().projectId);
  assert.equal(recovered.roomId, direct.roomId);
  assert.equal(recovered.busy, false);
  verifyReceipt(recovered.messages, "unverified");
  const replay = replacement.postRoomMessage(recovered.roomId, "第一次", requestId);
  assert.equal(replay.deduplicated, true);
  assert.deepEqual(replay.message, initial.message);
  assert.equal(replay.handoffs[0]?.status, "unverified");
  assert.equal(replacement.bridge.engine.status().total, 0);
  delayed.resolve({ summary: "不得写回" });
  await c.bridge.engine.waitForIdle();
  assert.deepEqual(open().collaboration.openDirectRoom(bot().projectId), recovered);
  assert.equal(calls, 1);
});

test("deleting the room or recreating its member never admits a previous generation or its late result", async t => {
  const delayed = gate();
  const { service, c, direct } = fixture(t, async () => delayed.promise);
  const first = c.postRoomMessage(direct.roomId, "旧问", randomUUID());
  await setImmediate();
  c.deleteRoom(direct.roomId);
  const replacement = c.openDirectRoom(bot().projectId);
  assert.notEqual(replacement.roomId, direct.roomId);
  const next = c.postRoomMessage(replacement.roomId, "另一问", randomUUID());
  await setImmediate();
  const generation = c.store.generation(bot().projectId);
  assert.equal(service.deleteBot(bot().projectId), true);
  service.createBot(bot());
  const fresh = c.openDirectRoom(bot().projectId);
  assert.notEqual(generation, c.store.generation(bot().projectId));
  assert.notEqual(fresh.roomId, replacement.roomId);
  delayed.resolve({ summary: "旧答复" });
  await setImmediate();
  for (const old of [first, next]) {
    assert.equal(c.store.handoff(old.message.runId!), undefined);
    assert.throws(() => c.store.listMessages(old.room.roomId), { status: 404 });
    assert.throws(() => c.postRoomMessage(old.room.roomId, "不得重试", randomUUID()), { status: 404 });
  }
  assert.deepEqual(c.store.listMessages(fresh.roomId), []);
});

test("room access, legacy handoff reads and model delivery all recheck owner scope and generation", async t => {
  const delayed = gate();
  let calls = 0;
  const { db, c, direct } = fixture(t, async () => { calls++; return delayed.promise; });
  const sent = c.postRoomMessage(direct.roomId, "不可跨域", randomUUID());
  await setImmediate();
  assert.equal(calls, 1);
  db.prepare("UPDATE bot_rooms SET owner_scope=? WHERE room_id=?").run(randomUUID(), direct.roomId);
  delayed.resolve({ summary: "迟到" });
  await c.bridge.engine.waitForIdle();
  assert.throws(() => c.store.room(direct.roomId), { status: 404 });
  assert.throws(() => c.store.listHandoffs(direct.roomId), { status: 404 });
  assert.throws(() => c.stopRoom(direct.roomId), { status: 404 });
  assert.throws(() => c.deleteRoom(direct.roomId), { status: 404 });
  assert.equal(c.store.handoff(sent.message.runId!), undefined);
  assert.deepEqual(c.store.listRooms("direct"), []);
  const fresh = c.openDirectRoom(bot().projectId);
  assert.notEqual(fresh.roomId, direct.roomId);
  c.postRoomMessage(fresh.roomId, "代际失效", randomUUID());
  db.prepare("UPDATE project_bots SET generation=? WHERE project_id=?").run(randomUUID(), bot().projectId);
  await c.bridge.engine.waitForIdle();
  assert.equal(calls, 1);
  assert.throws(() => c.store.listMessages(fresh.roomId), { status: 404 });
  assert.deepEqual(c.store.listRooms("direct"), []);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM bot_room_messages").get()?.n, 2);
});

test("deadline and model bootstrap failure emit exactly one failure receipt, never a late answer", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const delayed = gate();
  const { c, direct } = fixture(t, async () => delayed.promise);
  const posted = c.postRoomMessage(direct.roomId, "请求", randomUUID());
  await setImmediate();
  t.mock.timers.tick(ASSISTANT_FIVE_LAYER_LIMITS.defaultSubagentTimeoutMs);
  await setImmediate();
  verifyReceipt(c.store.listMessages(direct.roomId), "failed");
  assert.equal(c.store.handoff(posted.message.runId!)?.status, "failed");
  delayed.resolve({ summary: "过期" });
  await setImmediate();
  verifyReceipt(c.store.listMessages(direct.roomId), "failed");
  t.mock.method(c.bridge.engine, "spawn", () => { throw new Error("internal"); });
  const second = c.postRoomMessage(direct.roomId, "重试", randomUUID());
  assert.equal(second.room.busy, false);
  const tail = c.store.listMessages(direct.roomId).slice(-2);
  verifyReceipt(tail, "failed");
  assert.ok(!JSON.stringify(tail).includes("internal"));
});

test("queued direct work rechecks credentials before model entry and increments revision without a new question", async t => {
  const delayed = gate();
  let calls = 0;
  const { service, c, direct } = fixture(t, async () => { calls++; return delayed.promise; });
  for (let i = 0; i < MAX_CONCURRENT_SUBAGENTS; i++) {
    const { projectId } = service.createBot(bot("worker-" + i));
    c.postRoomMessage(c.openDirectRoom(projectId).roomId, "占用执行位", randomUUID());
  }
  let authorized = true;
  const queued = c.postRoomMessage(direct.roomId, "排队", randomUUID(), () => authorized);
  assert.equal(queued.handoffs[0]?.status, "queued");
  authorized = false;
  delayed.resolve({ summary: "结束" });
  await c.bridge.engine.waitForIdle();
  assert.equal(calls, MAX_CONCURRENT_SUBAGENTS);
  verifyReceipt(c.store.listMessages(direct.roomId), "stopped");
  assert.ok(c.store.room(direct.roomId).runRevision! > queued.room.runRevision!);
});

test("a deliberately empty output must not be turned into an answer from a diagnostic summary", async t => {
  const diagnostic = randomUUID();
  const { c, direct } = fixture(t, async () => ({ summary: diagnostic, output: "" }));
  c.postRoomMessage(direct.roomId, "核对输出", randomUUID());
  await c.bridge.engine.waitForIdle();
  const messages = c.store.listMessages(direct.roomId);
  verifyReceipt(messages, "failed");
  assert.ok(!JSON.stringify(messages).includes(diagnostic));
  assert.equal(resultOf(c.bridge.engine.status().jobs[0]!).answer, undefined);
});

test("claiming a queued run changes runRevision but not the message sequence", async t => {
  const occupying = gate(), working = gate();
  const { service, c, direct } = fixture(t, async job => job.task === "排队" ? working.promise : occupying.promise);
  for (let i = 0; i < MAX_CONCURRENT_SUBAGENTS; i++) {
    const { projectId } = service.createBot(bot("occupy-" + i));
    c.postRoomMessage(c.openDirectRoom(projectId).roomId, "占用", randomUUID());
  }
  const queued = c.postRoomMessage(direct.roomId, "排队", randomUUID());
  assert.equal(queued.handoffs[0]?.status, "queued");
  occupying.resolve({ summary: "释放" });
  await setImmediate();
  const current = c.store.room(direct.roomId);
  assert.equal(c.store.handoff(queued.message.runId!)?.status, "running");
  assert.equal(current.sequence, queued.room.sequence);
  assert.ok(current.runRevision! > queued.room.runRevision!);
  working.resolve({ summary: "释放" });
  await c.bridge.engine.waitForIdle();
});

test("a second writer cannot bypass the direct room guard via the storage API", async t => {
  const delayed = gate();
  const { c, direct } = fixture(t, async () => delayed.promise);
  const first = c.postRoomMessage(direct.roomId, "第一位", randomUUID()).handoffs[0]!;
  assert.throws(() => c.store.insertHandoff({ ...first, runId: randomUUID() }));
  assert.deepEqual(c.store.activeHandoffs().map(run => run.runId), [first.runId]);
  delayed.resolve({ summary: "完成" });
  await c.bridge.engine.waitForIdle();
  assert.throws(() => c.store.insertHandoff({ ...first, runId: randomUUID(), toBotId: "other" }));
  assert.throws(() => c.store.insertHandoff({ ...first, runId: randomUUID(), fromBotId: "other" }));
  assert.equal(c.store.room(direct.roomId).busy, false);
});

test("a rolled-back receipt never commits a false terminal state or releases the writer", async t => {
  const delayed = gate();
  const { db, c, direct } = fixture(t, async () => delayed.promise);
  const original = c.postRoomMessage(direct.roomId, "持久化回执", randomUUID());
  db.exec("CREATE TRIGGER reject_receipt BEFORE INSERT ON bot_room_messages BEGIN SELECT RAISE(ABORT,'reject receipt'); END");
  assert.throws(() => c.stopRoom(direct.roomId), /reject receipt/);
  assert.deepEqual(c.store.room(direct.roomId), original.room);
  assert.equal(c.store.handoff(original.message.runId!)?.status, "running");
  assert.throws(() => c.postRoomMessage(direct.roomId, "新问", randomUUID()), { status: 409 });
  db.exec("DROP TRIGGER reject_receipt");
  delayed.resolve({ summary: "完成" });
  await c.bridge.engine.waitForIdle();
  assert.deepEqual(c.store.listMessages(direct.roomId).map(m => m.runStatus), ["sent", "answered"]);
});

test("shutdown revokes the previous runner even if the same public bot id is subsequently recycled", async t => {
  const delayed = gate();
  let signal: AbortSignal | undefined;
  const { c, direct, open } = fixture(t, async (_job, running) => { signal = running; return delayed.promise; });
  const sent = c.postRoomMessage(direct.roomId, "旧请求", randomUUID());
  await setImmediate();
  c.close();
  assert.equal(signal?.aborted, true);
  const restarted = open();
  const current = restarted.collaboration;
  verifyReceipt(current.openDirectRoom(bot().projectId).messages, "unverified");
  assert.ok(restarted.deleteBot(bot().projectId));
  restarted.createBot(bot());
  const replacement = current.openDirectRoom(bot().projectId);
  assert.notEqual(replacement.roomId, direct.roomId);
  delayed.resolve({ summary: "旧运行回复" });
  await setImmediate();
  assert.deepEqual(current.openDirectRoom(bot().projectId), replacement);
  assert.equal(current.store.handoff(sent.message.runId!), undefined);
});

test("a stored unknown avatar falls back without exposing paths and without dropping the remaining profile", t => {
  const { db, service } = fixture(t);
  const legacy = { roleKind: "reviewer", avatarId: "../invalid.webp", avatarUrl: "https://pocket.example.com/image" };
  db.prepare("UPDATE project_bots SET collaboration_json=? WHERE project_id=?").run(JSON.stringify(legacy), bot().projectId);
  const profile = service.getBot(bot().projectId)!;
  assert.equal(profile.roleKind, legacy.roleKind);
  assert.equal(profile.avatarId, undefined);
  assert.ok(!("avatarUrl" in profile));
  assert.equal(service.updateBot(bot().projectId, { specialty: "检查" }).bot.roleKind, legacy.roleKind);
});
