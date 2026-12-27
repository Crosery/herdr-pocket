import { test } from "node:test";
import assert from "node:assert/strict";
import { seeded } from "../../../tests/_seed.ts";
import {
  BOT_ROOM_LIVE_PREVIEW_CHARS, mergeBotRoomLiveReplies as merge,
  type BotRoomLiveReply, type ServerFrame,
} from "../src/index.ts";

const room = { roomId: "design", memberBotIds: ["planner", "reviewer"], busy: true,
  sequence: 3, stoppedThroughSequence: 1, runRevision: 4 };
const draft: BotRoomLiveReply = { roomId: room.roomId, runId: "current", botId: "planner",
  sourceSequence: 2, runRevision: room.runRevision, revision: 1, phase: "thinking" };
const part: BotRoomLiveReply = { ...draft, revision: draft.revision + 1, phase: "responding", text: "初稿" };
const other: BotRoomLiveReply = { ...draft, botId: "reviewer", runId: "parallel", phase: "reading_project" };

test("live replies are replacement snapshots; absence, empty and final receipt are distinct", () => {
  const frame: ServerFrame = { type: "bot_room_changed", roomId: room.roomId };
  const first = merge(room, [{ ...draft, text: "private", debug: true }, other]);
  assert.deepEqual(first, [draft, other]);
  const next = merge(room, [other, part], first, [{ role: "user", runId: part.runId }]);
  assert.equal(frame.roomId, part.roomId);
  assert.deepEqual(next, [other, part]);
  assert.deepEqual(merge(room, undefined, next), next);
  assert.deepEqual(merge(room, [], next), []);
  assert.deepEqual(merge(room, null, next), []);
  for (const role of ["bot", "system"]) {
    assert.deepEqual(merge(room, next, first, [{ role, runId: part.runId }]), [other]);
  }
  const end = { ...part, revision: part.revision + 1, text: "定稿前", truncated: true };
  assert.deepEqual(merge(room, [end, part, draft], next), [end]);
  assert.deepEqual(merge(room, [{ ...part, text: "冲突" }], next), [part]);
  assert.deepEqual(merge(room, [draft], next), [part]);
  assert.deepEqual(merge(room, [{ ...part, text: "中".repeat(BOT_ROOM_LIVE_PREVIEW_CHARS + 1) }]), []);
  assert.deepEqual(merge(room, [{ ...part, text: "" }]), []);
  assert.deepEqual(merge(room, [{ ...part, role: "bot", token: "extra" }]), [part]);
});

test("invalid or superseded live data cannot cross a room, participant, run or stop boundary", () => {
  for (const changed of [{ busy: false }, { busy: undefined }, { memberBotIds: ["reviewer"] },
    { roomId: "other" }, { stoppedThroughSequence: part.sourceSequence }, { sequence: 1 },
    { runRevision: room.runRevision + 1 }, { runRevision: undefined }, { sequence: NaN },
    { stoppedThroughSequence: -1 }]) {
    assert.deepEqual(merge({ ...room, ...changed }, [part], [part]), []);
    assert.deepEqual(merge({ ...room, ...changed }, undefined, [part]), []);
  }
  for (const invalid of [{ runId: "" }, { botId: "stranger" }, { roomId: "other" }, { phase: "finished" },
    { revision: 0 }, { revision: Infinity }, { revision: "1" }, { revision: 1.5 },
    { runRevision: 0 }, { sourceSequence: 1 }, { sourceSequence: 4 }, { sourceSequence: NaN }]) {
    assert.deepEqual(merge(room, [{ ...part, ...invalid }]), []);
  }
  for (const change of [{ botId: "reviewer" }, { sourceSequence: room.sequence }]) {
    const forged = { ...part, ...change, revision: part.revision + 1 };
    assert.deepEqual(merge(room, [forged], [part]), []);
    assert.deepEqual(merge(room, [part, forged]), []);
  }
});

test("seeded reordering leaves one latest snapshot per run, never a concatenation", () => {
  const samples = 1_024; // exercise reorder, duplicate and stale delivery in both directions
  const random = seeded(samples);
  const value = (revision: number) => ({ ...part, revision, text: String(revision) });
  for (let i = 0; i < samples; i++) {
    const a = random(samples) + 1, b = random(samples) + 1, c = random(samples) + 1;
    const highest = value(Math.max(a, b, c));
    const seen = merge(room, [value(a), value(b), value(a)], [value(c)]);
    assert.deepEqual(seen, [highest]);
    assert.deepEqual(merge(room, [value(b), value(a)], seen), [highest]);
  }
});
