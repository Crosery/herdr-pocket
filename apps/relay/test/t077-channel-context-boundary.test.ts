import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { Agent, AssistantItem, AssistantOrigin, SocialPhoneChannel } from "@herdr-pocket/protocol";
import {
  ChannelContextBoundarySeam,
  buildBoundedExternalChannelContext,
  buildChannelContextPartitionId,
  buildSideJudgePayload,
  evaluateFastReplyBoundary,
  filterMessagesForChannelPartition,
  filterPersonalMemoriesForPartition,
  filterToolsForChannelPartition,
  isToolAllowedForChannelPartition,
  normalizeChannelPartitionKey,
} from "../src/assistant/channelContextBoundary.ts";
import { HANDOFF_MESSAGE_PREFIX, type PersistedHandoffCheckpoint } from "../src/assistant/contextHandoff.ts";
import {
  COMPACTION_MAX_CONSECUTIVE_FAILURES,
  CrossTurnRollingCompactor,
  buildMessagesFromThread,
} from "../src/assistant/historyCompactor.ts";
import type { Llm, Msg } from "../src/assistant/llm.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import { SideAssistant } from "../src/assistant/sideAssistant.ts";
import { SocialPhoneStore } from "../src/assistant/socialPhoneStore.ts";
import { Store } from "../src/store.ts";

const THREE_CHANNELS: readonly SocialPhoneChannel[] = ["wechat", "qq", "feishu"];

function makeTempStores() {
  const dir = mkdtempSync(join(tmpdir(), "hp-t077-ccb-"));
  const dbPath = join(dir, "relay.db");
  const store = new Store(dbPath);
  const socialStore = new SocialPhoneStore(store.database());
  const memoryMesh = store.memoryMesh(new Sealer(null));
  const cleanup = () => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, store, socialStore, memoryMesh, cleanup };
}

function flattenMessagesText(messages: readonly Msg[]): string {
  return messages
    .map((m) =>
      typeof m.content === "string"
        ? m.content
        : m.content.map((b) => (b.type === "text" ? b.text : b.type === "tool_result" ? b.content : "")).join(" "),
    )
    .join("\n");
}

describe("t077: Channel Context Boundary Isolation & Same-Partition Continuity", () => {
  test("WeChat / QQ / Feishu: absorb-stored prior turn is visible to both judge and main while isolating other-channel owner chats", async (t) => {
    const env = makeTempStores();
    t.after(env.cleanup);

    // Seed owner personal private memory that must NEVER leak to external contacts.
    const secretMemoryFact = "主人私有备忘：家庭门禁口令 741852";
    env.memoryMesh.create({
      fact: secretMemoryFact,
      topicKey: "owner-private-code",
      authority: "owner",
      temporalKind: "stable_preference",
    });

    const otherOwnerSecret = "主人异渠道私聊绝密：季度收购报价九百万";
    const ownerAppSecret = "主人应用内私聊：明早去银行办U盾";
    const ownerNoticeSecret = "后端发布集群 token 已轮换完成";
    const ownerHandoffSecret = "主人全局摘要：内部财报尚未公开";
    const foreignContactSecret = "另一个外部联系人发来的私人报价单";

    const ownerCheckpoint: PersistedHandoffCheckpoint = {
      anchorItemId: "u_owner_app",
      anchorTs: 1_000,
      usagePct: 84,
      emergency: false,
      summary: ownerHandoffSecret,
      updatedAt: 1_050,
    };

    const dummyAgents: Agent[] = [
      {
        key: "dev-1:a1",
        deviceId: "dev-1",
        source: "herdr",
        localId: "a1",
        title: "发布服务",
        harness: "claude",
        status: "working",
        isShell: false,
        cwd: "/workspace/demo",
        updatedAt: 1_000,
      },
    ];

    const seam = new ChannelContextBoundarySeam({ threadReader: env.socialStore });

    for (const channel of THREE_CHANNELS) {
      const bindingId = `bind_${channel}_main`;
      const roomId = `${channel}_ext_room_01`;
      const otherRoomId = `${channel}_ext_room_other`;
      const priorText = `${channel} 订单编号 ORD-${channel.toUpperCase()}-42 收货地址改为浦东张江路 88 号，先同步给你。`;
      const followUpText = "刚才那笔改了地址的订单，帮我看下进度。";
      const otherChannel: SocialPhoneChannel = channel === "wechat" ? "feishu" : "wechat";

      // 1. Store foreign external contact message in a DIFFERENT room on the same channel.
      env.socialStore.recordMessage({
        assistantId: "main",
        bindingId,
        channel,
        roomId: otherRoomId,
        chatType: "dm",
        senderKind: "external",
        senderId: "ext_other",
        senderName: "陌生人乙",
        text: foreignContactSecret,
        externalMessageId: `ext_foreign_${channel}`,
        createdAt: 1_900,
      });

      // 2. Store Turn 1 (to be absorbed) in SocialPhoneStore (`priorStored: true`).
      const turn1Rec = env.socialStore.recordMessage({
        assistantId: "main",
        bindingId,
        channel,
        roomId,
        chatType: "dm",
        senderKind: "external",
        senderId: `ext_uid_${channel}`,
        senderName: "客户林女士",
        text: priorText,
        externalMessageId: `ext_m1_${channel}`,
        createdAt: 2_000,
      });

      const judgePayloads: string[] = [];
      let judgeCallIdx = 0;
      const stubJudgeLlm: Llm = async (req) => {
        const body = typeof req.messages[0]?.content === "string" ? req.messages[0].content : "";
        judgePayloads.push(body);
        judgeCallIdx += 1;
        if (judgeCallIdx === 1) {
          return {
            model: "sub-test",
            stopReason: "end_turn",
            content: [{ type: "text", text: JSON.stringify({ action: "absorb", urgency: "normal", reason: "fyi_address_update", absorbFact: priorText }) }],
          };
        }
        return {
          model: "sub-test",
          stopReason: "end_turn",
          content: [{ type: "text", text: JSON.stringify({ action: "wake_main", urgency: "normal", reason: "needs_order_check", wakePrompt: "请核查订单进度" }) }],
        };
      };

      const side = new SideAssistant({
        subModel: stubJudgeLlm,
        memoryMesh: env.memoryMesh,
      });
      t.after(() => side.close());

      const origin1: AssistantOrigin = {
        channel,
        chatType: "dm",
        sender: "客户林女士",
        senderId: `ext_uid_${channel}`,
        threadId: roomId,
        connectorId: bindingId,
        externalMessageId: `ext_m1_${channel}`,
        direction: "inbound",
      };

      const ctx1 = seam.prepareInboundContext({
        assistantId: "main",
        bindingId,
        channel,
        roomId,
        chatType: "dm",
        senderRole: "external",
        senderId: `ext_uid_${channel}`,
        senderName: "客户林女士",
        socialPhoneThreadId: turn1Rec.thread.id,
        excludeMessageId: turn1Rec.message.id,
        excludeExternalMessageId: `ext_m1_${channel}`,
      });
      assert.equal(ctx1.priorEntries.length, 0, `${channel}: turn 1 should have no prior turns`);

      const dec1 = await side.evaluateInboundSourceEvent({
        text: priorText,
        origin: origin1,
        senderRole: "external",
        partitionKey: ctx1.partitionKey,
        priorPartitionContext: ctx1,
      });
      assert.equal(dec1.action, "absorb");

      // 3. Follow-up Turn 2 arrives from the SAME external contact after absorb.
      const turn2Rec = env.socialStore.recordMessage({
        assistantId: "main",
        bindingId,
        channel,
        roomId,
        chatType: "dm",
        senderKind: "external",
        senderId: `ext_uid_${channel}`,
        senderName: "客户林女士",
        text: followUpText,
        externalMessageId: `ext_m2_${channel}`,
        createdAt: 3_000,
      });

      const ctx2 = seam.prepareInboundContext({
        assistantId: "main",
        bindingId,
        channel,
        roomId,
        chatType: "dm",
        senderRole: "external",
        senderId: `ext_uid_${channel}`,
        senderName: "客户林女士",
        socialPhoneThreadId: turn2Rec.thread.id,
        excludeMessageId: turn2Rec.message.id,
        excludeExternalMessageId: `ext_m2_${channel}`,
      });
      assert.equal(ctx2.priorEntries.length, 1, `${channel}: prior absorbed message must be loaded`);
      assert.equal(ctx2.priorEntries[0]!.absorbed, true);
      assert.ok(ctx2.priorEntries[0]!.text.includes(`ORD-${channel.toUpperCase()}-42`));

      const origin2: AssistantOrigin = {
        ...origin1,
        externalMessageId: `ext_m2_${channel}`,
      };
      const dec2 = await side.evaluateInboundSourceEvent({
        text: followUpText,
        origin: origin2,
        senderRole: "external",
        partitionKey: ctx2.partitionKey,
        priorPartitionContext: ctx2,
      });
      assert.equal(dec2.action, "wake_main");

      // Verify Layer 1 judge saw the exact prior absorbed message and ZERO owner/foreign data.
      const judgePayload2 = judgePayloads[1]!;
      assert.ok(judgePayload2.includes(`ORD-${channel.toUpperCase()}-42`), `${channel}: judgeSawPrior must be true`);
      assert.equal(judgePayload2.includes(otherOwnerSecret), false, `${channel}: judgeSawOtherOwner must be false`);
      assert.equal(judgePayload2.includes(secretMemoryFact), false, `${channel}: judge must never see owner memories`);
      assert.equal(judgePayload2.includes(foreignContactSecret), false, `${channel}: judge must never see other contact`);

      // Verify Layer 2 main history built via historyCompactor sees prior absorbed turn & ZERO owner/other-channel data.
      const contaminatedGlobalItems: AssistantItem[] = [
        { id: "u_owner_app", ts: 1_000, role: "user", text: ownerAppSecret },
        {
          id: "u_owner_other_ch",
          ts: 1_100,
          role: "user",
          text: otherOwnerSecret,
          origin: { channel: otherChannel, chatType: "dm", threadId: "owner_dm_other", direction: "inbound" },
        },
        {
          id: "a_owner_other_ch",
          ts: 1_110,
          role: "assistant",
          text: `收到主人，${otherOwnerSecret}已记录。`,
          origin: { channel: otherChannel, chatType: "dm", threadId: "owner_dm_other", direction: "outbound_reply" },
        },
        {
          id: "u_owner_same_ch",
          ts: 1_200,
          role: "user",
          text: "主人同渠道私聊秘密：今晚不回家",
          origin: { channel, chatType: "dm", threadId: `${channel}_owner_dm`, direction: "inbound" },
        },
        {
          id: "n_owner_notice",
          ts: 1_300,
          role: "notice",
          text: ownerNoticeSecret,
          notice: { id: "n1", ts: 1_300, kind: "done", agent: "dev-1:a1", title: "发布服务", body: ownerNoticeSecret },
        },
        {
          id: "u_foreign_contact",
          ts: 1_900,
          role: "user",
          text: foreignContactSecret,
          origin: { channel, chatType: "dm", sender: "陌生人乙", senderId: "ext_other", threadId: otherRoomId, connectorId: bindingId, direction: "inbound" },
        },
        {
          id: `u_cur_${channel}`,
          ts: 3_000,
          role: "user",
          text: followUpText,
          origin: origin2,
        },
      ];

      const mainMsgs = buildMessagesFromThread({
        freshItems: contaminatedGlobalItems,
        handoffCheckpoint: ownerCheckpoint,
        agents: dummyAgents,
        handleOf: (a) => a.title ?? a.key,
        partitionBoundary: seam.toThreadScope(ctx2),
      });
      const mainText = flattenMessagesText(mainMsgs);
      assert.ok(mainText.includes(`ORD-${channel.toUpperCase()}-42`), `${channel}: mainSawPrior must be true after absorb`);
      assert.ok(mainText.includes(followUpText), `${channel}: main must see current follow-up`);
      assert.equal(mainText.includes(otherOwnerSecret), false, `${channel}: mainSawOtherOwner must be false`);
      assert.equal(mainText.includes(ownerAppSecret), false, `${channel}: main must never see owner app chat`);
      assert.equal(mainText.includes("主人同渠道私聊秘密"), false, `${channel}: main must never see same-channel owner DM`);
      assert.equal(mainText.includes(ownerNoticeSecret), false, `${channel}: main must never see owner notices`);
      assert.equal(mainText.includes(ownerHandoffSecret), false, `${channel}: main must never see owner global handoff`);
      assert.equal(mainText.includes(foreignContactSecret), false, `${channel}: main must never see other external contacts`);
    }
  });

  test("Four-Layer Isolation: cross-contact, cross-binding, cross-assistant, nested thread, owner memories, and tool downgrade", (t) => {
    const env = makeTempStores();
    t.after(env.cleanup);

    // Record messages across colliding roomId under different assistantId, bindingId, and externalThreadId.
    env.socialStore.recordMessage({
      assistantId: "main", bindingId: "bind_a", channel: "feishu", roomId: "oc_shared",
      externalThreadId: "thr_1", chatType: "group", senderKind: "external", senderName: "甲",
      text: "目标分区消息A1", externalMessageId: "m_a1", createdAt: 100,
    });
    env.socialStore.recordMessage({
      assistantId: "main", bindingId: "bind_a", channel: "feishu", roomId: "oc_shared",
      externalThreadId: "thr_1", chatType: "group", senderKind: "assistant", senderName: "助理",
      text: "目标分区回复A1", createdAt: 120,
    });
    const wrongThread = env.socialStore.recordMessage({
      assistantId: "main", bindingId: "bind_a", channel: "feishu", roomId: "oc_shared",
      externalThreadId: "thr_2", chatType: "group", senderKind: "external", senderName: "乙",
      text: "同群不同话题秘密", externalMessageId: "m_thr2", createdAt: 130,
    });
    const wrongBinding = env.socialStore.recordMessage({
      assistantId: "main", bindingId: "bind_b", channel: "feishu", roomId: "oc_shared",
      externalThreadId: "thr_1", chatType: "group", senderKind: "external", senderName: "丙",
      text: "不同绑定账号秘密", externalMessageId: "m_bindb", createdAt: 140,
    });
    const wrongAssistant = env.socialStore.recordMessage({
      assistantId: "bot-ops", bindingId: "bind_a", channel: "feishu", roomId: "oc_shared",
      externalThreadId: "thr_1", chatType: "group", senderKind: "external", senderName: "丁",
      text: "不同助理身份秘密", externalMessageId: "m_botops", createdAt: 150,
    });

    const targetKey = normalizeChannelPartitionKey({
      assistantId: "main", bindingId: "bind_a", channel: "feishu",
      roomId: "oc_shared", externalThreadId: "thr_1", chatType: "group", senderRole: "external",
    });
    const targetThread = env.socialStore.getThread(
      env.socialStore.listThreads({ assistantId: "main", channel: "feishu" }).find((th) => th.externalThreadId === "thr_1" && th.bindingId === "bind_a")!.id,
    )!;

    // Feed intentionally mixed messages from all partitions into builder — must drop all 3 foreign messages!
    const ctx = buildBoundedExternalChannelContext({
      partitionKey: targetKey,
      messages: [...targetThread.messages, wrongThread.message, wrongBinding.message, wrongAssistant.message],
    });
    assert.equal(ctx.priorEntries.length, 2);
    assert.equal(ctx.droppedCrossPartitionCount, 3);
    assert.ok(ctx.priorEntries.every((e) => !e.text.includes("秘密")));

    // Partition IDs must be strictly distinct across all 5 dimensions.
    const idA = buildChannelContextPartitionId(targetKey);
    const idB = buildChannelContextPartitionId(normalizeChannelPartitionKey({
      assistantId: "main", bindingId: "bind_b", channel: "feishu",
      roomId: "oc_shared", externalThreadId: "thr_1", chatType: "group", senderRole: "external",
    }));
    const idOwner = buildChannelContextPartitionId(normalizeChannelPartitionKey({
      assistantId: "main", bindingId: "bind_a", channel: "feishu",
      roomId: "oc_shared", chatType: "dm", senderRole: "owner",
    }));
    assert.notEqual(idA, idB);
    assert.notEqual(idA, idOwner);

    // Layer C: Personal memories strictly stripped on external scopes, retained on owner_dm.
    const ownerMemories = [{ id: "m1", fact: "主人私有偏好" }, { id: "m2", fact: "家庭地址" }];
    assert.deepEqual(filterPersonalMemoriesForPartition(ownerMemories, targetKey), []);
    assert.deepEqual(filterPersonalMemoriesForPartition(ownerMemories, "external_dm"), []);
    assert.deepEqual(filterPersonalMemoriesForPartition(ownerMemories, "tea_peer"), []);
    assert.equal(filterPersonalMemoriesForPartition(ownerMemories, "owner_dm").length, 2);

    // Layer D: Tool permissions strictly downgraded for external contacts and peer sessions.
    const allTools = [
      { name: "notify_owner" },
      { name: "list_social_channels" },
      { name: "search_tools" },
      { name: "set_reminder" },
      { name: "create_calendar_task" },
      { name: "recall_memories" },
      { name: "remember_about_user" },
      { name: "read_file" },
      { name: "read_agent" },
      { name: "send_to_agent" },
      { name: "list_calendar_tasks" },
      { name: "reply_wechat" },
      { name: "reply_feishu_group" },
      { name: "computer_act" },
      { name: "browser_act" },
    ];
    const extDmTools = filterToolsForChannelPartition(allTools, "external_dm").map((x) => x.name);
    assert.deepEqual(extDmTools, ["notify_owner", "list_social_channels", "search_tools", "set_reminder", "create_calendar_task"]);
    assert.equal(isToolAllowedForChannelPartition("recall_memories", "external_dm"), false);
    assert.equal(isToolAllowedForChannelPartition("read_file", "external_dm"), false);
    assert.equal(isToolAllowedForChannelPartition("list_calendar_tasks", "external_dm"), false);
    assert.equal(isToolAllowedForChannelPartition("reply_wechat", "external_dm"), false);

    const teaTools = filterToolsForChannelPartition(allTools, "tea_peer").map((x) => x.name);
    assert.deepEqual(teaTools, ["notify_owner", "list_social_channels", "search_tools"]);
    assert.equal(filterToolsForChannelPartition(allTools, "owner_dm").length, allTools.length);

    // Bounded retention respects both maxMessages and maxChars in chronological order.
    const keyBudget = normalizeChannelPartitionKey({
      channel: "wechat", roomId: "wx_budget", chatType: "dm", senderRole: "external",
    });
    const manyEntries = Array.from({ length: 10 }, (_, idx) => ({
      id: `e_${idx}`,
      partitionId: buildChannelContextPartitionId(keyBudget),
      assistantId: "main",
      bindingId: "default",
      channel: "wechat" as const,
      roomOrThreadId: "wx_budget",
      contactScope: "external_dm" as const,
      role: "contact" as const,
      text: `第${idx}条历史内容_${"A".repeat(40)}`,
      createdAt: 1_000 + idx * 10,
    }));
    const capped = buildBoundedExternalChannelContext({
      partitionKey: keyBudget,
      entries: manyEntries,
      maxMessages: 3,
      maxChars: 130,
    });
    assert.equal(capped.truncated, true);
    assert.ok(capped.priorEntries.length <= 3 && capped.priorEntries.length >= 1);
    assert.ok(capped.priorEntries.at(-1)!.text.startsWith("第9条"));
  });

  test("fast_reply hard evidence & promise gate blocks fabricated claims and unbacked promises across WeChat / QQ / Feishu", async (t) => {
    const env = makeTempStores();
    t.after(env.cleanup);

    const blockedCases = [
      { inbound: "那个单子没问题吧？", reply: "已核对，明天会跟进。", expectClaim: true, expectPromise: true },
      { inbound: "周三有空吗？", reply: "已查看日历，周三上午空着。", expectClaim: true, expectPromise: false },
      { inbound: "评审别忘了呀", reply: "明天跟进评审", expectClaim: false, expectPromise: true },
      { inbound: "这事怎么安排？", reply: "回头我跟进一下，稍后告诉你。", expectClaim: false, expectPromise: true },
      { inbound: "上次的问题处理好了吗？", reply: "已确认并安排处理好了。", expectClaim: true, expectPromise: false },
      { inbound: "Status?", reply: "Already verified, I will follow up tomorrow.", expectClaim: true, expectPromise: true },
      { inbound: "你查过了吗？", reply: "我目前还没核对，但我明天会跟进。", expectClaim: false, expectPromise: true },
    ];

    for (const channel of THREE_CHANNELS) {
      for (const tc of blockedCases) {
        const side = new SideAssistant({
          memoryMesh: env.memoryMesh,
          subModel: async () => ({
            model: "hallucinating-sub",
            stopReason: "end_turn",
            content: [{ type: "text", text: JSON.stringify({ action: "fast_reply", urgency: "normal", reason: "quick_ack", replyText: tc.reply }) }],
          }),
        });
        t.after(() => side.close());

        const decision = await side.evaluateInboundSourceEvent({
          text: tc.inbound,
          origin: { channel, chatType: "dm", sender: "外部联系人", senderId: `ext_${channel}`, threadId: `thr_${channel}` },
          senderRole: "external",
        });

        assert.equal(decision.action, "wake_main", `${channel} "${tc.reply}" must NEVER ship as fast_reply`);
        assert.equal(decision.replyText, undefined, `${channel} upgraded wake_main must not carry blocked replyText`);
        assert.ok(decision.wakePrompt && decision.wakePrompt.includes("快路回复已拦截"));
        if (tc.expectClaim) {
          assert.match(decision.reason, /unverified_fact_claim/);
        }
        if (tc.expectPromise) {
          assert.match(decision.reason, /unbacked_future_promise/);
        }
      }
    }

    // Non-evidence tools (list_social_channels, notify_owner) MUST NOT bypass the evidence gate.
    const nonEvidenceCheck = evaluateFastReplyBoundary({
      inboundText: "单子核对了吗？",
      replyText: "已核对，明天会跟进。",
      origin: { channel: "wechat", chatType: "dm", sender: "客户", threadId: "wx_1" },
      senderRole: "external",
      verifiedToolReceipts: [{ toolName: "list_social_channels", ok: true }, { toolName: "notify_owner", ok: true }],
      persistedCommitmentIds: [],
    });
    assert.equal(nonEvidenceCheck.allowed, false);
    assert.ok(nonEvidenceCheck.reasons.includes("unverified_fact_claim"));
    assert.ok(nonEvidenceCheck.reasons.includes("unbacked_future_promise"));

    // Honest unverified disclaimer with NO future promise is NOT blocked as a false claim.
    const honestCheck = evaluateFastReplyBoundary({
      inboundText: "单子怎么样了？",
      replyText: "这边目前还没查系统，暂时无法确认具体状态。",
      origin: { channel: "wechat", chatType: "dm", sender: "客户", threadId: "wx_1" },
      senderRole: "external",
    });
    assert.equal(honestCheck.allowed, true);
  });

  test("Pure greeting and known same-partition context short reply remain safely allowed in fast_reply", async (t) => {
    const env = makeTempStores();
    t.after(env.cleanup);

    const allowedCases = [
      { channel: "wechat" as const, inbound: "你好呀，在吗？", reply: "你好呀，我在呢，有什么需要尽管说。" },
      { channel: "qq" as const, inbound: "谢谢！", reply: "不客气，祝今天顺利。" },
      { channel: "feishu" as const, inbound: "刚才说巡检是几点来着？", reply: "刚才同步的是凌晨两点。" },
    ];

    for (const tc of allowedCases) {
      const side = new SideAssistant({
        memoryMesh: env.memoryMesh,
        subModel: async () => ({
          model: "sub-safe",
          stopReason: "end_turn",
          content: [{ type: "text", text: JSON.stringify({ action: "fast_reply", urgency: "normal", reason: "simple_reply", replyText: tc.reply }) }],
        }),
      });
      t.after(() => side.close());

      const decision = await side.evaluateInboundSourceEvent({
        text: tc.inbound,
        origin: { channel: tc.channel, chatType: "dm", sender: "联系人", threadId: `thr_ok_${tc.channel}` },
        senderRole: "external",
      });
      assert.equal(decision.action, "fast_reply", `${tc.channel} benign reply must stay fast_reply`);
      assert.equal(decision.replyText, tc.reply);
    }
  });

  test("historyCompactor (buildMessagesFromThread + CrossTurnRollingCompactor) enforces zero cross-partition aliasing", () => {
    const qqKey = normalizeChannelPartitionKey({
      assistantId: "main",
      bindingId: "bind_qq_1",
      channel: "qq",
      roomId: "qq_ext_99",
      chatType: "dm",
      senderRole: "external",
      senderName: "客户陈总",
    });
    const wxKey = normalizeChannelPartitionKey({
      assistantId: "main",
      bindingId: "bind_wx_1",
      channel: "wechat",
      roomId: "wx_ext_77",
      chatType: "dm",
      senderRole: "external",
      senderName: "客户王总",
    });

    const foreignOwnerMsg = "[微信] 主人私密安排：银行卡密码改了，别外泄";
    const foreignContactMsg = "[QQ · 陌生人丙] 另一个人的绝密报价单";
    const foreignHandoff = `${HANDOFF_MESSAGE_PREFIX} · 已用 88%]\n- 用户：主人在飞书提到了机密人事调整`;
    const ownerProactiveNotice = "（我主动告诉过你，关于 后端 API，key=dev-1:a1）生产密钥已更新";

    const mixedMessages: Msg[] = [
      { role: "user", content: foreignHandoff },
      { role: "assistant", content: "好的，我已掌握此前上下文，继续处理当前请求。" },
      { role: "user", content: foreignOwnerMsg },
      { role: "assistant", content: "好的主人，收到银行卡密码变更。" },
      { role: "assistant", content: ownerProactiveNotice },
      { role: "user", content: foreignContactMsg },
      { role: "assistant", content: "收到陌生人丙的报价。" },
      ...Array.from({ length: 6 }, (_, i) => [
        { role: "user" as const, content: `[QQ · 客户陈总] 第${i + 1}条同分区讨论：关于物流包装规格 ${"细节说明".repeat(90)}` },
        { role: "assistant" as const, content: `了解，第${i + 1}条物流包装规格说明已记入当前话题。${"确认内容".repeat(70)}` },
      ]).flat(),
    ];

    // 1. Direct wire filter strips all foreign/owner messages & paired replies.
    const filtered = filterMessagesForChannelPartition(mixedMessages, qqKey);
    const filteredText = flattenMessagesText(filtered);
    assert.equal(filteredText.includes("银行卡密码"), false);
    assert.equal(filteredText.includes("机密人事调整"), false);
    assert.equal(filteredText.includes("生产密钥已更新"), false);
    assert.equal(filteredText.includes("陌生人丙"), false);
    assert.ok(filteredText.includes("物流包装规格"));

    // 2. Compactor below threshold STILL strips foreign messages (never leaks input.messages).
    const compactor = new CrossTurnRollingCompactor();
    const belowRes = compactor.compact({
      messages: mixedMessages,
      contextWindowTokens: 100_000,
      partitionKey: qqKey,
    });
    assert.equal(belowRes.compacted, false);
    assert.equal(belowRes.reason, "below_threshold");
    const belowText = flattenMessagesText(belowRes.messages);
    assert.equal(belowText.includes("银行卡密码"), false);
    assert.equal(belowText.includes("机密人事调整"), false);
    assert.equal(belowText.includes("生产密钥已更新"), false);
    assert.equal(belowText.includes("陌生人丙"), false);

    // 3. Compactor triggering 80% compaction summarizes ONLY same-partition turns and stamps partition tag.
    const compactedRes = compactor.compact({
      messages: mixedMessages,
      contextWindowTokens: 1_200,
      minRetainedUnits: 2,
      partitionKey: qqKey,
    });
    assert.equal(compactedRes.compacted, true);
    const compactedText = flattenMessagesText(compactedRes.messages);
    assert.ok(compactedText.includes(buildChannelContextPartitionId(qqKey)));
    assert.equal(compactedText.includes("银行卡密码"), false);
    assert.equal(compactedText.includes("机密人事调整"), false);
    assert.equal(compactedText.includes("生产密钥已更新"), false);
    assert.equal(compactedText.includes("陌生人丙"), false);
    assert.equal(compactedRes.replyLanguageAnchor.includes("银行卡密码"), false);

    // Feeding QQ's compacted summary into WeChat partition MUST strip QQ's partition summary!
    const crossCompacted = filterMessagesForChannelPartition(compactedRes.messages, wxKey);
    assert.equal(flattenMessagesText(crossCompacted).includes("物流包装规格"), false);

    // 4. Per-partition circuit breaker isolation: tripping Partition A does NOT block Partition B.
    const breakerCompactor = new CrossTurnRollingCompactor();
    for (let i = 0; i < COMPACTION_MAX_CONSECUTIVE_FAILURES; i += 1) {
      const r = breakerCompactor.compact({
        messages: filtered,
        contextWindowTokens: 1_200,
        minRetainedUnits: 2,
        partitionKey: qqKey,
        customSummarizer: () => "超长摘要".repeat(2_000),
      });
      assert.equal(r.compacted, false);
      assert.equal(r.reason, "non_shrinking");
    }
    const qqBlocked = breakerCompactor.compact({
      messages: filtered,
      contextWindowTokens: 1_200,
      minRetainedUnits: 2,
      partitionKey: qqKey,
    });
    assert.equal(qqBlocked.reason, "circuit_open");

    const wxMsgs: Msg[] = Array.from({ length: 6 }, (_, i) => [
      { role: "user" as const, content: `[微信 · 客户王总] 第${i + 1}条微信话题 ${"货期说明".repeat(90)}` },
      { role: "assistant" as const, content: `明白，第${i + 1}条货期说明。${"回复内容".repeat(70)}` },
    ]).flat();
    const wxCompacted = breakerCompactor.compact({
      messages: wxMsgs,
      contextWindowTokens: 1_200,
      minRetainedUnits: 2,
      partitionKey: wxKey,
    });
    assert.equal(wxCompacted.compacted, true, "circuit breaker on QQ partition must not block WeChat partition");
  });

  test("Side judge payload builder drops foreign injected entries and stays valid JSON within budget", () => {
    const targetKey = normalizeChannelPartitionKey({
      assistantId: "main",
      bindingId: "bind_wx",
      channel: "wechat",
      roomId: "wx_contact_1",
      chatType: "dm",
      senderRole: "external",
      senderName: "小周",
    });
    const otherOwnerKey = normalizeChannelPartitionKey({
      assistantId: "main",
      bindingId: "bind_fs",
      channel: "feishu",
      roomId: "fs_owner_dm",
      chatType: "dm",
      senderRole: "owner",
    });

    const built = buildSideJudgePayload({
      text: "刚才那件事怎么样了？",
      origin: { channel: "wechat", chatType: "dm", sender: "小周", threadId: "wx_contact_1", connectorId: "bind_wx" },
      senderRole: "external",
      partitionKey: targetKey,
      priorPartitionContext: [
        {
          partitionId: buildChannelContextPartitionId(otherOwnerKey),
          assistantId: "main",
          bindingId: "bind_fs",
          channel: "feishu",
          roomOrThreadId: "fs_owner_dm",
          contactScope: "owner_dm",
          role: "contact",
          text: "主人飞书私密消息绝不能泄露",
          createdAt: 100,
        },
        {
          partitionId: buildChannelContextPartitionId(targetKey),
          assistantId: "main",
          bindingId: "bind_wx",
          channel: "wechat",
          roomOrThreadId: "wx_contact_1",
          contactScope: "external_dm",
          role: "contact",
          senderName: "小周",
          text: "合同版本 V3 已经发你邮箱",
          createdAt: 200,
          absorbed: true,
        },
      ],
      ownerMemories: ["主人私密记忆"],
      maxPayloadChars: 800,
    });

    assert.ok(built.payload.length <= 800);
    assert.equal(built.priorCount, 1);
    assert.equal(built.droppedCrossPartitionCount, 1);
    const parsed = JSON.parse(built.payload) as Record<string, unknown>;
    assert.equal(parsed.memories, undefined);
    assert.equal(built.payload.includes("主人飞书私密消息"), false);
    assert.equal(built.payload.includes("主人私密记忆"), false);
    assert.ok(built.payload.includes("合同版本 V3"));
  });

  test("ChannelContextBoundarySeam fallback ring preserves absorbed turns per partition with zero cross-bleed", () => {
    const seam = new ChannelContextBoundarySeam();
    const keyA = normalizeChannelPartitionKey({
      channel: "wechat", roomId: "wx_a", chatType: "dm", senderRole: "external", senderName: "甲方",
    });
    const keyB = normalizeChannelPartitionKey({
      channel: "wechat", roomId: "wx_b", chatType: "dm", senderRole: "external", senderName: "乙方",
    });

    seam.recordTurn({
      partitionKey: keyA,
      role: "contact",
      text: "甲方专属报价 12 万",
      senderName: "甲方",
      externalMessageId: "ring_a1",
      createdAt: 1_000,
      absorbed: true,
    });

    const ctxA = seam.prepareInboundContext({
      channel: "wechat", roomId: "wx_a", chatType: "dm", senderRole: "external", senderName: "甲方",
    });
    const ctxB = seam.prepareInboundContext({
      channel: "wechat", roomId: "wx_b", chatType: "dm", senderRole: "external", senderName: "乙方",
    });
    assert.equal(ctxA.priorEntries.length, 1);
    assert.ok(ctxA.priorEntries[0]!.text.includes("甲方专属报价"));
    assert.equal(ctxB.priorEntries.length, 0);
  });
});
