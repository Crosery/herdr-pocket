import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import {
  BOT_ROOMS_API_PREFIX, PROJECT_BOT_API_PREFIX, PROJECT_BOT_LIMITS,
  type BotRoomRecord, type BotRoomMessage, type BotHandoffRecord,
} from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";
import { MAX_PROJECT_BOT_BODY_BYTES } from "../src/assistant/botCollaborationRuntime.ts";

type RoomResponse = {
  rooms: BotRoomRecord[];
  room: BotRoomRecord;
  message: BotRoomMessage;
  messages: BotRoomMessage[];
  handoffs: BotHandoffRecord[];
  deduplicated: boolean;
  hasMore: boolean;
  nextBeforeSequence?: number;
  nextAfterSequence?: number;
};

async function fixture(t: TestContext) {
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const relay = new Relay({
    dbPath: ":memory:", adminToken: randomUUID(), releasePollIntervalMs: 0, log: () => {},
    llm: async () => {
      await gate;
      return { model: "test", stopReason: "end_turn", content: [{ type: "text", text: "检查完成" }] };
    },
  });
  t.after(async () => { finish(); await relay.close(); });
  const port = await relay.listen(0, "127.0.0.1");
  const viewer = relay.store.createDevice({ name: "Viewer", kind: "viewer" });
  const host = relay.store.createDevice({ name: "Host", kind: "host" });
  async function api(path: string, body?: unknown, token = viewer.token, method = body === undefined ? "GET" : "POST") {
    const response = await fetch("http://127.0.0.1:" + port + path, {
      method, headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() as RoomResponse };
  }
  const memberBotIds = ["lead", "review"];
  for (const projectId of memberBotIds) {
    assert.equal((await api(PROJECT_BOT_API_PREFIX, { projectId, name: projectId, repoPath: "/workspace/" + projectId })).status, 201);
  }
  const create = (extra: object = {}) => api(BOT_ROOMS_API_PREFIX, { name: "评审", memberBotIds, replyMode: "mentions", ...extra });
  return { api, create, host, finish, c: relay.assistant.projectBots.collaboration };
}

test("mobile and desktop null-lead drafts pick a real member but never accept a foreign lead", async t => {
  const { create } = await fixture(t);
  const response = await create({ leadBotId: null });
  assert.equal(response.status, 201);
  assert.equal(response.data.room.leadBotId, "lead");
  assert.equal(response.data.room.busy, false);
  assert.equal((await create({ leadBotId: "foreign" })).status, 403);
  assert.equal((await create({ memberBotIds: [] })).status, 400);
});

test("message and list snapshots reflect pending, answered and stopped work; only text selects mentions", async t => {
  const { api, create, finish, c } = await fixture(t);
  const { data: { room } } = await create();
  const path = BOT_ROOMS_API_PREFIX + "/" + room.roomId + "/messages";
  const draft = { text: "请 @review 检查，@review", mentions: ["lead", "outside"], requestId: randomUUID() };
  const first = await api(path, draft);
  assert.equal(first.status, 201);
  assert.deepEqual(first.data.message.mentions, ["review"]);
  assert.deepEqual(first.data.handoffs.map(h => h.toBotId), ["review"]);
  assert.equal(first.data.room.busy, true);
  assert.equal((await api(BOT_ROOMS_API_PREFIX)).data.rooms[0]?.busy, true);
  const replay = await api(path, draft);
  assert.equal(replay.status, 200);
  assert.equal(replay.data.deduplicated, true);
  assert.deepEqual(replay.data.message, first.data.message);
  finish();
  await c.bridge.engine.waitForIdle();
  const { data } = await api(path);
  assert.equal(data.room.busy, false);
  assert.deepEqual(data.messages.map(m => m.role), ["user", "bot"]);
  assert.deepEqual(data.messages[0], first.data.message);
  assert.equal(data.messages[1]?.botId, "review");
  assert.equal(data.messages[1]?.sequence, data.room.sequence);
  assert.ok(data.messages.every(m => m.messageId && Number.isFinite(m.createdAt)));
  assert.deepEqual((await api(path + "?afterSequence=" + first.data.message.sequence)).data.messages, data.messages.slice(1));
});

test("room stop fences an in-flight response immediately, without waiting for the runner", async t => {
  const { api, create, finish, c } = await fixture(t);
  const { data: { room } } = await create();
  const path = BOT_ROOMS_API_PREFIX + "/" + room.roomId;
  assert.equal((await api(path + "/messages", { text: "@lead 处理" })).data.room.busy, true);
  const stopped = (await api(path + "/stop", {})).data.room;
  assert.equal(stopped.busy, false);
  assert.equal(stopped.stoppedThroughSequence, stopped.sequence);
  finish();
  await c.bridge.engine.waitForIdle();
  assert.deepEqual((await api(path + "/messages")).data.messages.map(m => m.role), ["user"]);
});

test("wire aliases cannot spoof room identities; malformed bodies, cross-room IDs and host tokens fail closed", async t => {
  const { api, create, host } = await fixture(t);
  const { data: { room } } = await create();
  const path = BOT_ROOMS_API_PREFIX + "/" + room.roomId + "/messages";
  for (const key of ["senderType", "senderId", "senderName", "messageId", "id", "createdAt", "role", "botId", "sequence"]) {
    assert.equal((await api(path, { text: "检查", [key]: "bot" })).status, 400, key);
  }
  assert.equal((await api(path, "not an object")).status, 400);
  assert.equal((await api(path, { roomId: randomUUID(), text: "检查" })).status, 403);
  assert.equal((await api(path, undefined, host.token)).status, 401);
  assert.equal((await api(path, { text: "检查" }, host.token)).status, 401);
  assert.deepEqual((await api(path)).data.messages, []);
});

test("bounded history pages preserve order across sequence holes and do not include unrelated rooms", async t => {
  const { api, create, c } = await fixture(t);
  const { data: { room } } = await create();
  const other = (await create()).data.room;
  c.store.appendMessage({ roomId: other.roomId, role: "system", text: "另一个房间" });
  const path = BOT_ROOMS_API_PREFIX + "/" + room.roomId + "/messages";
  const ids: string[] = [];
  for (let i = 0; i <= PROJECT_BOT_LIMITS.maxHandoverMessages; i++) {
    c.store.nextSequence(room.roomId); // handoff-only sequences do not produce messages
    ids.push(c.store.appendMessage({ roomId: room.roomId, role: "system", text: String(i) }).messageId);
  }
  const recent = (await api(path)).data;
  assert.equal(recent.rooms, undefined);
  assert.equal(recent.hasMore, true);
  assert.deepEqual(recent.messages.map(m => m.messageId), ids.slice(1));
  const first = (await api(path + "?beforeSequence=" + recent.nextBeforeSequence)).data;
  assert.deepEqual(first.messages.map(m => m.messageId), ids.slice(0, 1));
  assert.equal(first.hasMore, false);
  const fromStart = (await api(path + "?afterSequence=0")).data;
  assert.deepEqual(fromStart.messages.map(m => m.messageId), ids.slice(0, -1));
  const tail = (await api(path + "?afterSequence=" + fromStart.nextAfterSequence)).data;
  assert.deepEqual(tail.messages.map(m => m.messageId), ids.slice(-1));
  assert.equal(tail.hasMore, false);
  for (const query of ["afterSequence=-1", "beforeSequence=x", "afterSequence=0&beforeSequence=1", "afterSequence=1&afterSequence=2"]) {
    assert.equal((await api(path + "?" + query)).status, 400);
  }
});

test("the wire byte budget admits one full-size row and advances in both directions, without splitting UTF-8", async t => {
  const { api, create, c } = await fixture(t);
  const { data: { room } } = await create();
  const path = BOT_ROOMS_API_PREFIX + "/" + room.roomId + "/messages";
  const glyph = "验";
  const text = glyph.repeat(Math.floor(MAX_PROJECT_BOT_BODY_BYTES / Buffer.byteLength(glyph)));
  const append = (body: string) => c.store.appendMessage({ roomId: room.roomId, role: "system", text: body });
  const head = append("前");
  const large = append(text);
  const tail = append("后");
  for (const [key, cursor, expected] of [
    ["beforeSequence", tail.sequence, head], ["afterSequence", head.sequence, tail],
  ] as const) {
    const page = (await api(path + "?" + key + "=" + cursor)).data;
    assert.equal(page.messages.length, 1);
    assert.equal(page.messages[0]?.text === text, true);
    assert.equal(page.hasMore, true);
    const next = key === "beforeSequence" ? page.nextBeforeSequence : page.nextAfterSequence;
    assert.equal(next, large.sequence);
    const last = (await api(path + "?" + key + "=" + next)).data;
    assert.deepEqual(last.messages, [expected]);
    assert.equal(last.hasMore, false);
  }
});

test("unexpected collaboration storage errors never expose internal detail over HTTP", async t => {
  const { api, create, c } = await fixture(t);
  const { data: { room } } = await create();
  const marker = randomUUID();
  t.mock.method(c.store, "messagePage", () => { throw new Error(marker); });
  const result = await api(BOT_ROOMS_API_PREFIX + "/" + room.roomId + "/messages");
  assert.equal(result.status, 500);
  assert.ok(!JSON.stringify(result.data).includes(marker));
});
