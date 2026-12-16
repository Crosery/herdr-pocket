import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import type { ConvEvent } from "@herdr-pocket/protocol";
import { PeerTimeline, peerEnvelope, peerReplyEnvelope, scanPeerEnvelopeSlices } from "../src/peerTimeline.ts";
import { cleanTitle } from "../src/util.ts";

test("PeerTimeline projects peer_reply envelopes and reconciles same-cwd sibling swaps once without allowing replay", () => {
  const tl = new PeerTimeline();
  const sender = { agent: "dev1/hc:t53j", programPid: 7335, sessionKey: "antigravity:pm" };
  const t544 = { agent: "dev1/hc:t544", programPid: 19254, sessionKey: "codex:952f" };
  const t545 = { agent: "dev1/hc:t545", programPid: 19371, sessionKey: "codex:9c56" };

  // Reproduces the exact PixPin 10-29-31 same-cwd swap:
  // msg1 was recorded under t544/952f, but the PTY actually wrote it into sibling t545/9c56;
  // msg2 was recorded under t545/9c56, but landed in t544/952f.
  const id1 = randomUUID();
  const id2 = randomUUID();
  const env1 = peerEnvelope(id1, sender.agent, "请完整阅读 explore_w1.md");
  const env2 = peerEnvelope(id2, sender.agent, "请完整阅读 explore_w2.md");

  tl.record({ id: id1, sender, alias: "Native Builder PM" }, t544, env1, { baselinePos: 6357211 });
  tl.record({ id: id2, sender, alias: "Native Builder PM" }, t545, env2, { baselinePos: 5738836 });

  const evInT545: ConvEvent = { id: "msg_w1", session: t545.sessionKey, ts: 100, pos: "5744067", kind: "user_message", text: env1 };
  const evInT544: ConvEvent = { id: "msg_w2", session: t544.sessionKey, ts: 101, pos: "6362837", kind: "user_message", text: env2 };

  const p1 = tl.projectMany(evInT545, t545);
  const p2 = tl.projectMany(evInT544, t544);
  assert.equal(p1[0]?.kind, "system");
  assert.equal(p1[0]?.kind === "system" && p1[0].text, "请完整阅读 explore_w1.md");
  assert.equal(p2[0]?.kind, "system");
  assert.equal(p2[0]?.kind === "system" && p2[0].text, "请完整阅读 explore_w2.md");

  // Duplicate paste replay MUST still be rejected after one-shot binding
  const replay = tl.projectMany({ ...evInT545, id: "msg_paste_dup" }, t545);
  assert.equal(replay[0]?.kind, "user_message");

  // peer_reply scanning & projection
  const replyId = randomUUID();
  const replyRaw = peerReplyEnvelope(replyId, sender.agent, "Awesome work Worker 1!");
  const slices = scanPeerEnvelopeSlices(replyRaw);
  assert.equal(slices.length, 1);
  assert.equal(slices[0]?.parsed.type, "peer_reply");
  assert.equal(slices[0]?.parsed.id, replyId);
  assert.equal(slices[0]?.parsed.text, "Awesome work Worker 1!");

  tl.record(
    { id: `reply:${replyId}`, sender, alias: "Native Builder PM", isReply: true, channelLabel: "HRP 协作回复" },
    t545,
    replyRaw,
    { baselinePos: 5700000 },
  );
  const replyEv: ConvEvent = { id: "msg_reply_1", session: t545.sessionKey, ts: 102, pos: "5726804", kind: "user_message", text: replyRaw };
  const pr = tl.projectMany(replyEv, t545);
  assert.equal(pr[0]?.kind, "system");
  assert.equal(pr[0]?.kind === "system" && pr[0].text, "Awesome work Worker 1!");
  assert.equal(pr[0]?.kind === "system" && pr[0].peer?.isReply, true);
});

test("cleanTitle unwraps raw peer_message/peer_reply/Uniflo/truncated JSON titles cleanly", () => {
  assert.equal(cleanTitle('{"type":"peer_mess...'), "协作任务");
  assert.equal(cleanTitle('{"type":"peer_reply","replyTo":"abc'), "协作回复");
  assert.equal(
    cleanTitle('{"type":"peer_message","id":"6b640c8e-328d-45fc-904f-e0b18b3d03c3","from":"dev/hc:t1","text":"修复渲染问题\\n补充单测","replyVia":"hrp agents reply <id> <text>"}'),
    "修复渲染问题",
  );
  assert.equal(
    cleanTitle("[Uniflo 跨会话消息 id=m-173 from=human:crosery] 核对今日上线清单 （请直接简洁回复正文，Uniflo 会自动转回给对方）"),
    "核对今日上线清单",
  );
  assert.equal(cleanTitle('<hc from="t4jm">检查构建产物</hc>'), "检查构建产物");
  assert.equal(cleanTitle("✳ Normal Agent Title"), "Normal Agent Title");
});
