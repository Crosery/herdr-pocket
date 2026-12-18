import assert from "node:assert/strict";
import test from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";
import { foldConvEvents, type ChatRow } from "../src/lib/chatFold.ts";
import {
  interleaveOptimisticSends,
  reconcileOutgoingSends,
  type OutgoingSendLike,
} from "../src/lib/chatQueueLogic.ts";

function buildLongSwarmPrompt(): string {
  return [
    "/swarm **需求清单**：",
    "1. **头像状态稳定**：切换会话与侧边栏时头像背景不闪烁；",
    "2. **引导流程**：完整走通初始化流程并记录服务端状态；",
    "3. **图标主题**：提供默认图标主题并支持二次定制；",
    "4. **文案约束**：保持界面文案简洁清晰，无多余调试文本；",
    "5. **好友协作网络**：支持多客户端私人助理互联、非对称加密传输与临时分享链接。这个功能可以先出设计稿评审；",
    "6. **动作链路插件**：规划决策模型插件并执行全量安全门与回归压测。",
  ].join("\n");
}

function makeOutgoing(
  id: string,
  text: string,
  ts: number,
  extra?: Partial<OutgoingSendLike>,
): OutgoingSendLike {
  return {
    id,
    text,
    attachedCount: 0,
    ts,
    state: "sent",
    ...extra,
  };
}

test("BUG-7-DESKTOP-01: foldConvEvents defensively strips leaked Antigravity <USER_REQUEST>/<ADDITIONAL_METADATA>/<SKILL> tails from user bubbles", () => {
  const prompt = buildLongSwarmPrompt();
  const head = prompt.slice(0, prompt.indexOf("这个功能可以先出设计稿评审") + 6);
  const leakedTail =
    "  chatter in `main` wakes every worker, exactly as if there were no channels.\n" +
    "- **A worker (or you) can run out of quota.** Switch model.\n" +
    "</SKILL>\n</ADDITIONAL_METADATA>";

  const events: ConvEvent[] = [
    {
      id: "s0",
      session: "antigravity:conv-1",
      ts: 1_797_598_340_000,
      pos: "0",
      kind: "user_message",
      text: `${head}\n<truncated 21946 bytes>\n${leakedTail}`,
    },
    {
      id: "s1",
      session: "antigravity:conv-1",
      ts: 1_797_598_345_000,
      pos: "1",
      kind: "user_message",
      text: "<USER_REQUEST>\n/swarm 第二条任务\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n<SKILL>\nsecret skill\n</SKILL>\n</ADDITIONAL_METADATA>",
    },
  ];

  const rows = foldConvEvents(events, "compact");
  const users = rows.filter((r): r is Extract<ChatRow, { kind: "user" }> => r.kind === "user");
  assert.equal(users.length, 2);
  assert.ok(users[0]!.text.startsWith(head.trim()));
  assert.ok(!users[0]!.text.includes("chatter in `main`"), "raw skill text must never render in user bubble");
  assert.ok(!users[0]!.text.includes("</SKILL>"));
  assert.ok(!users[0]!.text.includes("</ADDITIONAL_METADATA>"));
  assert.equal(users[1]!.text, "/swarm 第二条任务");
});

test("BUG-7-DESKTOP-02: long /swarm and 50KB/200KB messages never split into 2 bubbles even when persisted echo is middle-truncated or tail-clipped (zero magic time windows across ±24h/±1y skew)", () => {
  const swarmPrompt = buildLongSwarmPrompt();
  const head = swarmPrompt.slice(0, swarmPrompt.indexOf("这个功能可以先出设计稿评审") + 6);
  const leakedTail = "  chatter in `main` wakes every worker.\n</SKILL>\n</ADDITIONAL_METADATA>";

  const huge200k = `长上下文需求：${"第一段结构化说明与多行代码块验证。\n".repeat(9000)}最终收尾标记。`;
  const clippedHuge = `${huge200k.slice(0, 64_000)}\n…`;

  const skewsMs = [-365 * 86_400_000, -86_400_000, 0, 86_400_000, 365 * 86_400_000];
  for (const skew of skewsMs) {
    const hostTs = 1_797_598_340_000;
    const clientTs = hostTs + skew;

    // Case A: corrupted middle-truncated /swarm persisted row (folded defensively to `head\n…`)
    const foldedCorrupt = foldConvEvents(
      [
        {
          id: "s0",
          session: "antigravity:conv-skew",
          ts: hostTs,
          pos: "10",
          kind: "user_message",
          text: `${head}\n<truncated 21946 bytes>\n${leakedTail}`,
        },
      ],
      "compact",
    );
    const sendSwarm = makeOutgoing("out-swarm", swarmPrompt, clientTs, {
      hostTs,
      baselinePos: 5,
      baselineRowIds: [],
    });
    const recA = reconcileOutgoingSends([sendSwarm], foldedCorrupt, "working", clientTs + 2_000);
    assert.deepEqual(recA.matchedIds, ["out-swarm"], `skew=${skew}: truncated /swarm echo must reconcile without splitting into 2 bubbles`);
    assert.equal(recA.unmatched.length, 0, `skew=${skew}: zero leftover duplicate optimistic bubble`);

    const interleavedA = interleaveOptimisticSends(foldedCorrupt, recA.unmatched, recA.claimedRowIds);
    const renderedUserCountA = interleavedA.filter((it) => (it.kind === "row" && it.row.kind === "user") || it.kind === "outgoing").length;
    assert.equal(renderedUserCountA, 1, `skew=${skew}: exactly ONE user bubble on screen`);

    // Case B: raw middle-truncated persisted row (e.g. if raw text still had `<truncated N bytes>`)
    const rawTruncRow: ChatRow[] = [
      {
        kind: "user",
        id: "s-raw",
        text: `${head}\n<truncated 21946 bytes>\n${leakedTail}`,
        ts: hostTs,
        pos: "10",
        attachedLines: [],
        attachedCount: 0,
      },
    ];
    const recRaw = reconcileOutgoingSends([sendSwarm], rawTruncRow, "working", clientTs + 2_000);
    assert.deepEqual(recRaw.matchedIds, ["out-swarm"], `skew=${skew}: raw <truncated> row must still reconcile`);

    // Case C: 200KB message whose persisted echo was tail-clipped at 64k + `\n…`
    const foldedClipped = foldConvEvents(
      [
        {
          id: "s-huge",
          session: "antigravity:conv-huge",
          ts: hostTs,
          pos: "20",
          kind: "user_message",
          text: clippedHuge,
        },
      ],
      "compact",
    );
    const sendHuge = makeOutgoing("out-huge", huge200k, clientTs, {
      hostTs,
      baselinePos: 10,
      baselineRowIds: [],
    });
    const recHuge = reconcileOutgoingSends([sendHuge], foldedClipped, "working", clientTs + 2_000);
    assert.deepEqual(recHuge.matchedIds, ["out-huge"], `skew=${skew}: tail-clipped 200KB echo must reconcile cleanly`);
    assert.equal(recHuge.unmatched.length, 0);
  }
});

test("BUG-7-DESKTOP-03: truncated-echo matching preserves strict 1:1 repeat safety and rejects distinct long messages", () => {
  const promptA = `任务A：${"这是第一份完全独立的超长重构说明书，包含模块边界与验收清单。".repeat(20)}尾部A。`;
  const promptB = `任务B：${"这是第二份完全不同的线上排障方案，聚焦缓存一致性与压测。".repeat(20)}尾部B。`;
  const hostTs = 1_797_598_400_000;

  const rowA = foldConvEvents(
    [
      {
        id: "s-a1",
        session: "antigravity:conv-safe",
        ts: hostTs,
        pos: "10",
        kind: "user_message",
        text: `${promptA.slice(0, 180)}\n…`,
      },
    ],
    "compact",
  );

  // Distinct long prompt B must NOT falsely match truncated row A
  const sendB = makeOutgoing("out-b", promptB, hostTs, { hostTs, baselinePos: 5, baselineRowIds: [] });
  const recMismatch = reconcileOutgoingSends([sendB], rowA, "working", hostTs + 1000);
  assert.deepEqual(recMismatch.matchedIds, []);
  assert.equal(recMismatch.unmatched.length, 1);

  // Intentional repeat of prompt A twice: first claims s-a1, second stays unmatched waiting for s-a2
  const sendA1 = makeOutgoing("out-a1", promptA, hostTs, { hostTs, baselinePos: 5, baselineRowIds: [] });
  const sendA2 = makeOutgoing("out-a2", promptA, hostTs + 500, { hostTs: hostTs + 500, baselinePos: 5, baselineRowIds: [] });
  const recRepeat = reconcileOutgoingSends([sendA1, sendA2], rowA, "working", hostTs + 1000);
  assert.deepEqual(recRepeat.matchedIds, ["out-a1"]);
  assert.deepEqual(
    recRepeat.unmatched.map((s) => s.id),
    ["out-a2"],
    "intentional repeat of long prompt must not be swallowed by first row",
  );
});

test("BUG-7-DESKTOP-04: attachment placeholder + truncated long /swarm echo reconciles without splitting into 2 bubbles", () => {
  const longBody = `/swarm ${"请排查长消息分裂与截断泄露问题并补齐端到端回归测试与边界压测。".repeat(25)}结束标记。`;
  const hostTs = 1_797_598_500_000;

  // Case A: English `[Image #1]` placeholder in send.text, persisted row only echoes truncated body with `\n…`
  const foldedEllipsis = foldConvEvents(
    [
      {
        id: "s-att-1",
        session: "antigravity:conv-att",
        ts: hostTs,
        pos: "10",
        kind: "user_message",
        text: `${longBody.slice(0, 120)}\n…`,
      },
    ],
    "compact",
  );
  const sendImgEn = makeOutgoing("out-att-en", `[Image #1]\n${longBody}`, hostTs, {
    hostTs,
    attachedCount: 1,
    deliveredText: `/tmp/img1.png\n${longBody}`,
    baselinePos: 5,
    baselineRowIds: [],
  });
  const recEn = reconcileOutgoingSends([sendImgEn], foldedEllipsis, "working", hostTs + 1000);
  assert.deepEqual(recEn.matchedIds, ["out-att-en"], "[Image #1] + truncated echo must reconcile cleanly");
  assert.equal(recEn.unmatched.length, 0);

  // Case B: Chinese `[图片 #1]` placeholder + uploadedPaths, persisted row echoes truncated path+body or body-only
  const sendImgZh = makeOutgoing("out-att-zh", `[图片 #1]\n${longBody}`, hostTs, {
    hostTs,
    attachedCount: 1,
    uploadedPaths: ["/tmp/img1.png"],
    attachmentPlaceholders: ["[图片 #1]"],
    baselinePos: 5,
    baselineRowIds: [],
  });
  const recZhBodyOnly = reconcileOutgoingSends([sendImgZh], foldedEllipsis, "working", hostTs + 1000);
  assert.deepEqual(recZhBodyOnly.matchedIds, ["out-att-zh"], "[图片 #1] + truncated body-only echo must reconcile");
  assert.equal(recZhBodyOnly.unmatched.length, 0);

  const foldedPathTrunc = foldConvEvents(
    [
      {
        id: "s-att-2",
        session: "antigravity:conv-att",
        ts: hostTs,
        pos: "11",
        kind: "user_message",
        text: `/tmp/img1.png\n${longBody.slice(0, 120)}\n<truncated 21946 bytes>\nchatter in \`main\`\n</SKILL>\n</ADDITIONAL_METADATA>`,
      },
    ],
    "compact",
  );
  const recZhWithPath = reconcileOutgoingSends([sendImgZh], foldedPathTrunc, "working", hostTs + 1000);
  assert.deepEqual(recZhWithPath.matchedIds, ["out-att-zh"], "composed uploadedPath + truncated skill-leaked echo must reconcile");
  assert.equal(recZhWithPath.unmatched.length, 0);
});
