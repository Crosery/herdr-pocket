import assert from "node:assert/strict";
import test from "node:test";
import {
  BOT_AVATAR_IDS, BOT_DIRECT_ROOM_PATH, BOT_ROOMS_API_PREFIX, isBotAvatarId,
  type BotRoomDetail, type BotRoomSummary, type CreateProjectBotRequest, type UpdateProjectBotRequest,
} from "../src/index.ts";

test("the collaboration profile accepts only the twenty-four bundled asset ids in catalog order", () => {
  const ids = ["xiaoyang-color", "xiaoyang-night", "kuro-cat", "shiba-dev", "fox-architect", "panda-ops",
    "bunny-pm", "owl-research", "otter-qa", "deer-design", "hamster-release", "penguin-sec",
    "corgi-frontend", "calico-writer", "redpanda-data", "alpaca-cloud", "husky-debug", "bear-mentor",
    "duck-helper", "koala-calm", "squirrel-fast", "dolphin-flow", "hedgehog-guard", "dragon-chief"];
  assert.deepEqual(BOT_AVATAR_IDS, ids);
  for (const avatarId of ids) {
    const create: CreateProjectBotRequest = { name: "协作", repoPath: "/workspace/demo", avatarId };
    const update: UpdateProjectBotRequest = { avatarId: create.avatarId };
    assert.ok(isBotAvatarId(update.avatarId));
    for (const invalid of [avatarId.toUpperCase(), " " + avatarId, avatarId + ".webp", "../" + avatarId,
      "https://pocket.example.com/" + avatarId, "data:image/webp," + avatarId, [avatarId], null]) {
      assert.equal(isBotAvatarId(invalid), false);
    }
  }
});

test("direct open is a distinct endpoint and a room detail extends a legacy summary", () => {
  assert.equal(BOT_DIRECT_ROOM_PATH, BOT_ROOMS_API_PREFIX + "/direct");
  const legacy: BotRoomSummary = {
    roomId: "room", name: "协作", memberBotIds: ["lead"], leadBotId: "lead", replyMode: "lead",
    sequence: 0, stoppedThroughSequence: 0, createdAt: 0, updatedAt: 0,
  };
  const detail: BotRoomDetail = { ...legacy, kind: "direct", directBotId: legacy.leadBotId,
    runRevision: legacy.sequence, messages: [], hasMore: false };
  assert.equal(legacy.kind ?? "group", "group");
  assert.deepEqual([detail.directBotId], detail.memberBotIds);
});
