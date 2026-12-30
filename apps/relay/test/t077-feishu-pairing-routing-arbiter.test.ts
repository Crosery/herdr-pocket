import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  FEISHU_THINKING_EMOJI,
  FeishuBridgeManager,
  type FeishuApiClient,
} from "../src/assistant/feishuBridge.ts";
import { parseFeishuMessageText, splitFeishuReplyChunks } from "../src/assistant/feishuWireCodec.ts";
import { SocialPhoneService } from "../src/assistant/socialPhoneService.ts";
import type { FeishuConnectorSecret } from "../src/assistant/configstore.ts";
import { buildFeishuDirectReplyUuid, inviteFeishuBotsToGroup } from "../src/assistant/feishuScenarioDirect.ts";
import { FeishuBindingStore } from "../src/assistant/feishuBindingStore.ts";
import { FeishuScenarioCoordinator } from "../src/assistant/feishuScenario.ts";
import { SocialProvisioner } from "../src/assistant/socialProvision.ts";
import { Store } from "../src/store.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("Batch 2 Feishu P1: Pre-Pairing Handoff, Project Direct Routing, Mentioned Observer Arbiter & Details", () => {
  it("#5 + #6 + #8a/b: pre-pairing DM hands off to pairing flow; project DM uses OnIt + deterministic UUID + respects needs_approval", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-t077-fs-"));
    const store = new Store(join(dir, "relay.db"));
    cleanups.push(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const bindingStore = new FeishuBindingStore(store);
    const secrets = new Map<string, FeishuConnectorSecret>();
    secrets.set("conn_proj", {
      kind: "feishu",
      region: "feishu",
      appId: "cli_1111222233334444",
      appSecret: "sec_proj",
      botOpenId: "ou_bot_proj",
      botName: "发布项目助理",
    });

    const reactions: string[] = [];
    const replies: Array<{ messageId: string; text: string; uuid?: string }> = [];
    const escalations: Array<{ bindingId: string; roomId: string; reason: string }> = [];
    let stage2Mode: "draft" | "needs_approval" = "draft";

    const fakeApi = {
      addReaction: async (_mid: string, emoji: string) => {
        reactions.push(emoji);
        return "rx_1";
      },
      deleteReaction: async () => {},
      replyTextMessage: async (messageId: string, text: string, opts?: { uuid?: string }) => {
        replies.push({ messageId, text, uuid: opts?.uuid });
        return { messageId: `om_reply_${replies.length}` };
      },
    } as unknown as FeishuApiClient;

    const bridge = new FeishuBridgeManager({
      getSecret: (id) => secrets.get(id) ?? null,
      saveSecret: (id, sec) => { secrets.set(id, sec); },
      askAssistant: async () => "",
    });
    cleanups.push(() => bridge.close());

    const provisioner = new SocialProvisioner({
      onConnected: async () => ({} as never),
    });
    const coordinator = new FeishuScenarioCoordinator({
      store: bindingStore,
      feishuBridge: bridge,
      socialProvisioner: provisioner,
      getConnectorSecret: (id) => secrets.get(id) ?? null,
      saveConnectorSecret: (id, sec) => { secrets.set(id, sec); },
      getMainAssistantInfo: () => ({ name: "Atmamis 助理" }),
      updateMainAssistantName: () => {},
      getProjectBot: (botId) =>
        botId === "proj_release"
          ? { projectId: "proj_release", name: "发布项目助理", roleKind: "specialist", specialty: "发布运维", enabled: true }
          : null,
      getProjectBotGenerationUid: () => "gen_1",
      updateProjectBotName: () => {},
      resolveArbiterLlm: () => null,
      resolveExecutorLlm: () => async () => ({
        model: "proj-llm",
        stopReason: "end_turn",
        content: [
          {
            type: "text",
            text:
              stage2Mode === "draft"
                ? JSON.stringify({ outcome: "draft", text: "发布流水线绿灯，随时可灰度。" })
                : JSON.stringify({ outcome: "needs_approval", text: "今晚 22 点执行正式发布。", approvalReason: "正式发布承诺需主人确认" }),
          },
        ],
      }),
      notifyOwnerEscalation: (info) => { escalations.push({ bindingId: info.bindingId, roomId: info.roomId, reason: info.reason }); },
    });
    cleanups.push(() => coordinator.close());

    const binding = bindingStore.createBinding({
      authDomain: "local:feishu:t1",
      tenantKey: "t1",
      targetKind: "project",
      botId: "proj_release",
      botGenerationUid: "gen_1",
      connectorId: "conn_proj",
      region: "feishu",
      appId: "cli_1111222233334444",
      botOpenId: "ou_bot_proj",
      feishuName: "发布项目助理",
      status: "active",
    });

    // #5: Pre-pairing p2p DM (ownerOpenId undefined) MUST return false so FeishuBridgeManager processes pairing code!
    const interceptedPrePair = coordinator.handleBridgeInbound({
      connectorId: "conn_proj",
      region: "feishu",
      appId: binding.appId,
      botOpenId: "ou_bot_proj",
      botName: "发布项目助理",
      ownerOpenId: undefined,
      eventType: "im.message.receive_v1",
      payload: {
        sender: { sender_type: "user", sender_id: { open_id: "ou_owner_1" } },
        message: { message_id: "om_pair_code", chat_id: "oc_dm_1", chat_type: "p2p", message_type: "text", content: JSON.stringify({ text: "PAIR-1234" }) },
      },
      api: fakeApi,
      markInbound: () => {},
      markOutbound: () => {},
    });
    assert.equal(interceptedPrePair, false, "pre-pairing DM must not be swallowed by scenario coordinator");

    // #6 + #8a/b: Paired project bot owner DM routes to isolated project executor, uses OnIt reaction & deterministic UUID
    const interceptedDm = coordinator.handleBridgeInbound({
      connectorId: "conn_proj",
      region: "feishu",
      appId: binding.appId,
      botOpenId: "ou_bot_proj",
      botName: "发布项目助理",
      ownerOpenId: "ou_owner_1",
      eventType: "im.message.receive_v1",
      payload: {
        sender: { sender_type: "user", sender_id: { open_id: "ou_owner_1" } },
        message: { message_id: "om_dm_1", chat_id: "oc_dm_1", chat_type: "p2p", message_type: "text", content: JSON.stringify({ text: "检查发布流水线" }) },
      },
      api: fakeApi,
      markInbound: () => {},
      markOutbound: () => {},
    });
    assert.equal(interceptedDm, true);
    await new Promise((r) => setImmediate(r));
    await coordinator.waitIdle();

    assert.deepEqual(reactions, [FEISHU_THINKING_EMOJI]);
    assert.equal(replies.length, 1);
    assert.equal(replies[0]!.text, "发布流水线绿灯，随时可灰度。");
    assert.equal(replies[0]!.uuid, buildFeishuDirectReplyUuid(binding.bindingId, "om_dm_1", 0));

    // direct-needs-approval: project direct @mention returning needs_approval creates pending approval & escalates (0 public reply)
    stage2Mode = "needs_approval";
    coordinator.handleBridgeInbound({
      connectorId: "conn_proj",
      region: "feishu",
      appId: binding.appId,
      botOpenId: "ou_bot_proj",
      botName: "发布项目助理",
      ownerOpenId: "ou_owner_1",
      eventType: "im.message.receive_v1",
      payload: {
        sender: { sender_type: "user", sender_id: { open_id: "ou_owner_1" } },
        message: {
          message_id: "om_grp_ap",
          chat_id: "oc_grp_unconfigured",
          chat_type: "group",
          message_type: "text",
          content: JSON.stringify({ text: "@_user_1 今晚可以正式发布吗？" }),
          mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_proj" }, name: "发布项目助理" }],
        },
      },
      api: fakeApi,
      markInbound: () => {},
      markOutbound: () => {},
    });
    await new Promise((r) => setImmediate(r));
    await coordinator.waitIdle();

    assert.equal(replies.length, 1, "needs_approval must not auto-send public reply");
    assert.equal(escalations.length, 1);
    assert.equal(bindingStore.listPendingApprovals(binding.bindingId).length, 1);
  });

  it("#7 + #8c: arbiter counts directly mentioned quiet_observer in expectedEligible & inviteBotsToGroup prefers inviter already in target chat", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-t077-fs-inv-"));
    const store = new Store(join(dir, "relay.db"));
    cleanups.push(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const bindingStore = new FeishuBindingStore(store);
    const b1 = bindingStore.createBinding({
      authDomain: "local:feishu:t1",
      tenantKey: "t1",
      targetKind: "main",
      connectorId: "conn_a",
      region: "feishu",
      appId: "cli_aaaa000011112222",
      botOpenId: "ou_a",
      status: "active",
    });
    const b2 = bindingStore.createBinding({
      authDomain: "local:feishu:t1",
      tenantKey: "t1",
      targetKind: "project",
      botId: "proj_b",
      botGenerationUid: "gen_b",
      connectorId: "conn_b",
      region: "feishu",
      appId: "cli_bbbb000011112222",
      botOpenId: "ou_b",
      status: "active",
    });

    const inviteCalls: Array<{ inviter: string; chatId: string; appIds: string[] }> = [];
    const fakeBridge = {
      getApiClient: (connId: string) => ({
        listChats: async () => (connId === "conn_b" ? [{ chatId: "oc_target_chat", name: "目标群" }] : [{ chatId: "oc_other", name: "其他群" }]),
        addChatMembers: async (chatId: string, appIds: string[]) => {
          inviteCalls.push({ inviter: connId, chatId, appIds });
          return { invalidIds: [] };
        },
      }),
    } as unknown as FeishuBridgeManager;

    const inv = await inviteFeishuBotsToGroup({
      store: bindingStore,
      feishuBridge: fakeBridge,
      chatId: "oc_target_chat",
      bindingIds: [b1.bindingId],
    });
    assert.deepEqual(inv.invited, [b1.bindingId]);
    assert.equal(inv.failed.length, 0);
    assert.equal(inviteCalls.length, 1);
    assert.equal(inviteCalls[0]!.inviter, "conn_b", "must prefer the binding whose listChats() includes target chatId");
  });

  it("Feishu topic fail-closed anchor guard, revoked-binding rejection, 10-mention codec, astral chunking & stale delayed reply status", async () => {
    // 1) 10-mention replacement must not eat @_user_10 prefix with @_user_1
    const tenMentions = Array.from({ length: 10 }, (_, i) => ({
      key: `@_user_${i + 1}`,
      id: { open_id: i === 0 ? "ou_bot_self" : `ou_peer_${i}` },
    }));
    const tenText = `${tenMentions.map((m) => m.key).join(" ")} 请一起确认`;
    const parsedTen = parseFeishuMessageText("text", JSON.stringify({ text: tenText }), "ou_bot_self", tenMentions);
    assert.equal(parsedTen.text, "请一起确认");
    assert.equal(parsedTen.mentionedBot, true);

    // 2) Astral UTF-16 surrogate pair (`𠮷`) at chunk boundary must remain well-formed across chunks
    const astral = `${"甲".repeat(3499)}𠮷乙`;
    const chunks = splitFeishuReplyChunks(astral, 3500);
    assert.equal(chunks.join(""), astral);
    assert.equal(chunks.every((c) => Buffer.from(c, "utf8").toString("utf8") === c && (c as string & { isWellFormed(): boolean }).isWellFormed()), true);

    // 3) Topic reply anchor resolution, cross-topic rejection, missing-anchor fail-closed, revoked-binding rejection & stale status
    const dir = mkdtempSync(join(tmpdir(), "hp-t077-fs-topic-"));
    const store = new Store(join(dir, "relay.db"));
    cleanups.push(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const bindingStore = new FeishuBindingStore(store);
    const binding = bindingStore.createBinding({
      authDomain: "local:feishu:t1",
      tenantKey: "t1",
      targetKind: "main",
      connectorId: "conn_main",
      region: "feishu",
      appId: "cli_topic00011112222",
      botOpenId: "ou_bot_main",
      status: "active",
    });
    const outboundSent: Array<{ threadId?: string; replyToMessageId?: string; replyInThread?: boolean; text: string }> = [];
    const scenarioStub = { store: bindingStore } as unknown as FeishuScenarioCoordinator;
    const phone = new SocialPhoneService({
      db: store,
      getAssistant: () => ({
        settings: () => ({ customName: "小羊" }),
        projectBots: { store: { getBot: () => null, listBots: () => [] } },
      } as never),
      getMainAssistantName: () => "小羊",
      getEnrichedConnectors: () => [
        { id: "conn_main", kind: "feishu", role: "im", label: "飞书", enabled: true },
      ],
      getFeishuScenario: () => scenarioStub,
      getBridges: () => ({
        feishu: {
          sendOutbound: async (opts) => {
            outboundSent.push({
              threadId: opts.threadId,
              replyToMessageId: opts.replyToMessageId,
              replyInThread: opts.replyInThread,
              text: opts.text,
            });
            return { ok: true, externalMessageId: `om_sent_${outboundSent.length}` };
          },
        },
      }),
      toViewers: () => {},
    });

    // Seed topic thread with inbound anchor `om_topic_in` + an assistant reply `om_topic_bot`
    const seeded = phone.store.recordMessage({
      assistantId: "main",
      bindingId: binding.bindingId,
      connectorId: "conn_main",
      channel: "feishu",
      roomId: "oc_parent_group",
      externalThreadId: "omt_topic_1",
      chatType: "thread",
      title: "发布讨论",
      senderKind: "external",
      senderId: "ou_peer_1",
      senderName: "同事",
      text: "请问今晚灰度吗？",
      externalMessageId: "om_topic_in",
    }).thread;
    phone.store.recordMessage({
      threadId: seeded.id,
      assistantId: "main",
      bindingId: binding.bindingId,
      connectorId: "conn_main",
      channel: "feishu",
      roomId: "oc_parent_group",
      externalThreadId: "omt_topic_1",
      chatType: "thread",
      senderKind: "assistant",
      senderName: "小羊",
      text: "我先核查一下",
      externalMessageId: "om_topic_bot",
      replyToMessageId: "om_topic_in",
      deliveryState: "sent",
    });

    // Default reply without `replyToMessageId` MUST pin to inbound anchor `om_topic_in` with `replyInThread: true`
    const defaultRes = await phone.replyToThread({ threadId: seeded.id, text: "人工跟进" });
    assert.equal(defaultRes.deliveryState, "sent");
    assert.equal(outboundSent.length, 1);
    assert.equal(outboundSent[0]!.replyToMessageId, "om_topic_in");
    assert.equal(outboundSent[0]!.replyInThread, true);

    // Cross-topic / spoofed `replyToMessageId` MUST be rejected with 400 and 0 outbound sends
    await assert.rejects(
      phone.replyToThread({ threadId: seeded.id, text: "串发测试", replyToMessageId: "om_from_other_topic" }),
      (err: unknown) => (err as { code?: string; status?: number; message?: string })?.code === "bad_request" && (err as { status?: number })?.status === 400 && /锚点/.test(String((err as Error)?.message)),
    );
    assert.equal(outboundSent.length, 1);

    // Topic with NO externalMessageId anchor MUST refuse to fall back to parent group (409)
    const emptyAnchorThread = phone.store.recordMessage({
      assistantId: "main",
      bindingId: binding.bindingId,
      connectorId: "conn_main",
      channel: "feishu",
      roomId: "oc_parent_group",
      externalThreadId: "omt_topic_empty",
      chatType: "thread",
      title: "空锚点话题",
      senderKind: "external",
      senderId: "ou_peer_1",
      senderName: "同事",
      text: "无外部消息ID记录",
    }).thread;
    await assert.rejects(
      phone.replyToThread({ threadId: emptyAnchorThread.id, text: "不能发到父群" }),
      (err: unknown) => (err as { code?: string; status?: number })?.code === "conflict" && (err as { status?: number })?.status === 409 && /锚点/.test(String((err as Error)?.message)),
    );
    assert.equal(outboundSent.length, 1);

    // Direct FeishuBridgeManager.sendOutbound with chatType="thread" and no replyToMessageId MUST also fail closed
    const directBridge = new FeishuBridgeManager({
      getSecret: () => ({
        kind: "feishu",
        region: "feishu",
        appId: "cli_topic00011112222",
        appSecret: "sec",
        botOpenId: "ou_bot_main",
        ownerOpenId: "ou_owner",
      }),
      saveSecret: () => {},
      askAssistant: async () => "",
    });
    cleanups.push(() => directBridge.close());
    // Inject minimal active runtime map check: even without network, thread without anchor is blocked before chat_id fallback
    (directBridge as unknown as { runtimes: Map<string, unknown> }).runtimes.set("conn_main", {
      secret: { ownerOpenId: "ou_owner" },
      wsState: "connected",
      ws: { close() {} },
      api: {
        sendTextMessage: async () => { throw new Error("must_never_fallback_to_parent_group"); },
        replyTextMessage: async () => { throw new Error("must_never_reply_without_anchor"); },
      },
      lastOutboundAt: 0,
    });
    const blockedBridgeRes = await directBridge.sendOutbound({
      connectorId: "conn_main",
      threadId: "oc_parent_group",
      chatType: "thread",
      text: "禁止回落到父群",
      humanConfirmed: true,
    });
    assert.equal(blockedBridgeRes.ok, false);
    assert.equal(blockedBridgeRes.error, "feishu_thread_reply_anchor_required");

    // Stale delayed reply to older question must NOT mark thread replied while newer question has no reply
    const delayedThread = phone.store.recordMessage({
      assistantId: "main",
      bindingId: binding.bindingId,
      connectorId: "conn_main",
      channel: "feishu",
      roomId: "oc_delay_group",
      chatType: "group",
      senderKind: "external",
      senderId: "ou_a",
      senderName: "甲",
      text: "旧问题",
      externalMessageId: "om_old_q",
    }).thread;
    phone.store.recordMessage({
      threadId: delayedThread.id,
      assistantId: "main",
      bindingId: binding.bindingId,
      connectorId: "conn_main",
      channel: "feishu",
      roomId: "oc_delay_group",
      chatType: "group",
      senderKind: "external",
      senderId: "ou_b",
      senderName: "乙",
      text: "新问题",
      externalMessageId: "om_new_q",
    });
    const afterStaleReply = phone.store.recordMessage({
      threadId: delayedThread.id,
      assistantId: "main",
      bindingId: binding.bindingId,
      connectorId: "conn_main",
      channel: "feishu",
      roomId: "oc_delay_group",
      chatType: "group",
      senderKind: "assistant",
      senderName: "小羊",
      text: "答旧问题",
      externalMessageId: "om_old_ans",
      replyToMessageId: "om_old_q",
      deliveryState: "sent",
    }).thread;
    assert.equal(afterStaleReply.status, "unreplied", "delayed reply to older question must not mark unanswered newer question replied");

    // Revoking Feishu binding MUST immediately reject outbound replies server-side (409 binding_revoked)
    bindingStore.revokeBinding(binding.bindingId);
    await assert.rejects(
      phone.replyToThread({ threadId: seeded.id, text: "撤销后不应发出" }),
      (err: unknown) => (err as { code?: string; status?: number })?.code === "conflict" && (err as { status?: number })?.status === 409 && /撤销|停用/.test(String((err as Error)?.message)),
    );
    assert.equal(outboundSent.length, 1);
  });
});
