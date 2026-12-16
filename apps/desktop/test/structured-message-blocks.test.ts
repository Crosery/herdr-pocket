import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import type { ConvEvent } from "@herdr-pocket/protocol";
import { foldConvEvents, foldConvEventsIncremental } from "../src/lib/chatFold.ts";
import { foldEvents, foldMobileConvEventsIncremental } from "../../mobile/src/lib/chatFold.ts";

test("Desktop & Mobile fold all structured protocol envelopes cleanly without breaking bare human JSON", () => {
  const uuid1 = randomUUID();
  const uuid2 = randomUUID();
  const peerMsgWire = JSON.stringify({
    type: "peer_message",
    id: uuid1,
    from: "32bfdcc1f909/hc:t53j",
    text: "请完整阅读 explore_w1.md 并提交方案",
    replyVia: "hrp agents reply <id> <text>",
  });
  const peerReplyWire = JSON.stringify({
    type: "peer_reply",
    replyTo: uuid2,
    from: "32bfdcc1f909/hc:t53j",
    text: "Zero GL errors and zero leaks after double disposal.",
    note: "Peer reply delivered automatically; do NOT call hrp agents reply on a peer_reply.",
  });
  const unifloMsg =
    "[Uniflo 跨会话消息 id=m-173 from=human:crosery] 请核对发布版本并更新文档 （请直接简洁回复正文，Uniflo 会自动转回给对方）";
  const watchdogMsg = "[GitHub Issue RSS 看门狗唤醒] 检测到 1 条新 Issue 动态：#89 周期性定时任务";
  const restartMsg =
    "Herdr restarted while you were in the middle of a task, and this conversation was restored. Continue the interrupted task from where it stopped. Check what already completed before redoing anything.";
  const bareHumanJson = JSON.stringify({ type: "peer_message", from: "host/hc:b", id: "a", text: "ordinary human snippet" });

  const events: ConvEvent[] = [
    { id: "e1", session: "codex:1", ts: 1, kind: "user_message", text: peerMsgWire },
    { id: "e2", session: "codex:1", ts: 2, kind: "assistant_message", text: "收到，开始探索。" },
    { id: "e3", session: "codex:1", ts: 3, kind: "user_message", text: peerReplyWire },
    { id: "e4", session: "codex:1", ts: 4, kind: "user_message", text: unifloMsg },
    { id: "e5", session: "codex:1", ts: 5, kind: "user_message", text: watchdogMsg },
    { id: "e6", session: "codex:1", ts: 6, kind: "user_message", text: restartMsg },
    { id: "e7", session: "codex:1", ts: 7, kind: "user_message", text: bareHumanJson },
  ];

  for (const mode of ["standard", "compact", "expanded"] as const) {
    const desk = foldConvEvents(events, mode);
    const mob = foldEvents(events, mode);

    assert.deepEqual(
      desk.map((r) => r.kind),
      ["peer", "assistant", "peer", "peer", "system", "system", "user"],
      `Desktop row kinds mismatch in ${mode}`,
    );
    assert.deepEqual(
      mob.map((r) => r.type),
      ["peer", "assistant", "peer", "peer", "system", "system", "user"],
      `Mobile row types mismatch in ${mode}`,
    );

    // Verify wire JSON stripped cleanly & badges set
    const dPeer1 = desk[0]!;
    const dReply = desk[2]!;
    const dUniflo = desk[3]!;
    const dWatch = desk[4]!;
    const dRestart = desk[5]!;
    const dHuman = desk[6]!;

    assert.equal(dPeer1.kind === "peer" && dPeer1.messages[0]?.text, "请完整阅读 explore_w1.md 并提交方案");
    assert.equal(dReply.kind === "peer" && dReply.peer.isReply, true);
    assert.equal(dReply.kind === "peer" && dReply.peer.channelLabel, "HRP 协作回复");
    assert.equal(dReply.kind === "peer" && dReply.messages[0]?.text, "Zero GL errors and zero leaks after double disposal.");
    assert.equal(dUniflo.kind === "peer" && dUniflo.peer.channelLabel, "Uniflo 协作");
    assert.equal(dUniflo.kind === "peer" && dUniflo.messages[0]?.text, "请核对发布版本并更新文档");
    assert.equal(dWatch.kind === "system" && dWatch.summary, "GitHub Issue 看门狗唤醒");
    assert.equal(dRestart.kind === "system" && dRestart.summary, "重启后自动续跑");
    assert.equal(dHuman.kind === "user" && dHuman.text, bareHumanJson);

    // Incremental parity on both Desktop and Mobile
    const firstPart = events.slice(0, 4);
    const deskInc = foldConvEventsIncremental(foldConvEventsIncremental(null, firstPart, mode).cache, events, mode).rows;
    assert.deepEqual(deskInc, desk, `Desktop incremental fold mismatch in ${mode}`);
    const mobInc = foldMobileConvEventsIncremental(foldMobileConvEventsIncremental(null, firstPart, mode).cache, events, mode).rows;
    assert.deepEqual(mobInc, mob, `Mobile incremental fold mismatch in ${mode}`);
  }
});
