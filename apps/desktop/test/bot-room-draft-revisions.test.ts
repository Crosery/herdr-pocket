import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
  BOT_ROOMS_API_PREFIX, botRoomComposerPath, botRoomMemberIds, confirmBotRoomDeletion,
} from "@herdr-pocket/protocol";
import {
  botSideSurfaceStore, dispatchBotDraft, resetBotSideSurface, setBotDraftAttachments, setBotSideDraft,
} from "../src/lib/botLifecycle.ts";

const roomId = "room-a";
const path = BOT_ROOMS_API_PREFIX + "/" + roomId;
const key = "room:" + roomId;
const image = { mime: "image/png" as const, name: "a.png", data: "aGV5" };
const secondImage = { ...image, data: "Ynlh" };
const state = botSideSurfaceStore.get;

afterEach(() => resetBotSideSurface());

test("direct draft keeps text, exact image and original request id until receipt; a new edit is independent", async () => {
  const data = { roomId, text: "甲稿", images: [image] };
  const calls: string[] = [];
  setBotSideDraft(key, data.text);
  setBotDraftAttachments(key, [{ id: "a", kind: "image", name: image.name, previewUrl: "blob:local", uploadImage: image }]);
  const waiting = Promise.withResolvers<void>();
  const sending = dispatchBotDraft(key, data, async d => { calls.push(d.requestId); await waiting.promise; });
  await assert.rejects(dispatchBotDraft(key, data, async () => assert.fail("duplicated")), /正在发送/);
  waiting.reject(new Error("lost ack"));
  await assert.rejects(sending, /lost ack/);
  assert.equal(state().draftByKey[key], data.text);
  assert.equal(state().draftAttachmentsByKey[key]?.[0]?.previewUrl, "data:image/png;base64,aGV5");
  await assert.rejects(dispatchBotDraft(key, { ...data, images: [secondImage] }, async () => assert.fail("wrong image")), /变更/);
  assert.ok(await dispatchBotDraft(key, data, async d => { calls.push(d.requestId); }));
  assert.equal(calls.length, 2);
  assert.ok(calls[0] && calls[0] === calls[1]);
  assert.equal(state().draftByKey[key], "");
  assert.deepEqual(state().draftAttachmentsByKey[key], []);
  setBotSideDraft(key, data.text);
  await dispatchBotDraft(key, data, async d => { assert.notEqual(d.requestId, calls[0]); });
});

test("a late send cannot consume the next revision or a new pairing at the same room id", async () => {
  for (const reset of [false, true]) {
    setBotSideDraft(key, "原稿");
    const wait = Promise.withResolvers<void>();
    const sending = dispatchBotDraft(key, { roomId, text: "原稿" }, () => wait.promise);
    if (reset) resetBotSideSurface();
    setBotSideDraft(key, "新稿");
    wait.resolve();
    assert.equal(await sending, false);
    assert.equal(state().draftByKey[key], "新稿");
  }
});

test("lost or invalid deletion receipts need one read of this exact id; no blind delete replay", async () => {
  for (const bad of [null, {}, { ok: false, deleted: false }, { ok: true, deleted: true, roomId: "room-b" }, Error("lost")]) {
    const calls: string[] = [];
    await confirmBotRoomDeletion(roomId, false, () => true, async (url, method) => {
      calls.push(method + " " + url);
      if (method === "DELETE") { if (bad instanceof Error) throw bad; return bad; }
      return { ok: true, deleted: true, roomId };
    });
    assert.deepEqual(calls, ["DELETE " + path, "GET " + BOT_ROOMS_API_PREFIX + "?verifyDeleted=" + roomId]);
  }
});

test("empty or limited lists, mismatches and an unavailable lookup cannot confirm deletion", async () => {
  for (const bad of [
    {}, null, { rooms: [] }, { rooms: [], hasMore: true }, { ok: true, deleted: true }, { ok: true, deleted: false, roomId },
    { ok: true, deleted: true, roomId: "room-b" }, new Error("offline"),
  ]) await assert.rejects(confirmBotRoomDeletion(roomId, true, () => true, async (_url, method) => {
    if (method === "DELETE") throw Error("lost ack");
    if (bad instanceof Error) throw bad;
    return bad;
  }), /未确认删除/);
  let active = true, count = 0;
  await confirmBotRoomDeletion(roomId, true, () => active, async () => {
    count++; active = false; throw Error("old pairing");
  });
  assert.equal(count, 1);
  await assert.rejects(confirmBotRoomDeletion(roomId, true, () => true, async (_url, method) => {
    assert.equal(method, "DELETE");
    throw Object.assign(Error("unauthorized"), { httpStatus: 401 });
  }), /unauthorized/);
});

test("a long group request never uses a legacy clipping endpoint; mentions must route to actual members", () => {
  const room = { memberBotIds: ["alpha", "beta"], replyMode: "lead" };
  const list = [{ projectId: "alpha", name: "甲" }, { projectId: "beta", name: "乙" }];
  assert.equal(botRoomComposerPath(roomId, "文".repeat(4000), room), path + "/messages");
  assert.equal(botRoomComposerPath(roomId, "文".repeat(3999) + "🧪请勿发布", room), path + "/complete-messages");
  const ask = "请勿发布" + "文".repeat(999) + " @{beta}";
  const ids = botRoomMemberIds(ask, room, list);
  assert.deepEqual(ids, ["beta"]);
  assert.equal(botRoomComposerPath(roomId, ask, room, ids), path + "/complete-messages");
  assert.equal(botRoomComposerPath(roomId, ask, { ...room, kind: "direct" }), path + "/messages");
  assert.throws(() => botRoomComposerPath(roomId, "请勿发布", { ...room, replyMode: "mentions" }), /点名/);
  assert.throws(() => botRoomComposerPath(roomId, "🧪".repeat(4001), room), /8000/);
  assert.throws(() => botRoomComposerPath(roomId, "字\ud83e", room), /不完整/);
});
