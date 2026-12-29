/**
 * Regression test: direct `@mention` to a backfilled/active main Feishu binding in a group
 * MUST reply even when no per-room policy exists yet or when running in pure ACP mode
 * (no standalone HTTP arbiter LLM), while preserving deny-by-default for unmentioned chatter,
 * non-owners in unconfigured rooms, and explicitly disabled rooms.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { FeishuConnectorSecret } from "../src/assistant/configstore.ts";
import { FeishuBindingStore } from "../src/assistant/feishuBindingStore.ts";
import { FeishuBridgeManager, type FeishuApiClient } from "../src/assistant/feishuBridge.ts";
import { FeishuScenarioCoordinator } from "../src/assistant/feishuScenario.ts";
import { SocialProvisioner } from "../src/assistant/socialProvision.ts";

function makeFixture(opts?: { ownerOpenId?: string; withRoomPolicy?: { enabled: boolean } }) {
  const dir = mkdtempSync(join(tmpdir(), "hp-feishu-mention-"));
  const store = new FeishuBindingStore(join(dir, "feishu.db"));
  const ownerOpenId = opts?.ownerOpenId ?? "ou_owner_verified_1";
  const botOpenId = "ou_bot_main_1";
  const appId = "cli_mention_reg_01";
  const connectorId = "conn_main_feishu";

  const secrets = new Map<string, FeishuConnectorSecret>([
    [
      connectorId,
      {
        kind: "feishu",
        region: "feishu",
        appId,
        appSecret: "sec_test_1",
        botName: "测试小羊",
        botOpenId,
        ownerOpenId,
      },
    ],
  ]);

  const replies: Array<{ messageId: string; text: string; replyInThread?: boolean }> = [];
  const asked: Array<{ text: string; isGroup: boolean; mentionedBot?: boolean; chatId: string }> = [];
  const loggedEvents: Array<{ level: string; msg: string }> = [];

  const bridge = new FeishuBridgeManager({
    getSecret: (id) => secrets.get(id) ?? null,
    saveSecret: (id, secret) => { secrets.set(id, secret); },
    askAssistant: async () => "legacy-unused",
  });
  const provisioner = new SocialProvisioner({
    onConnected: async (p) => ({ id: "conn_saved", kind: p.kind, role: "im", label: p.label, enabled: true }),
  });

  const coordinator = new FeishuScenarioCoordinator({
    store,
    feishuBridge: bridge,
    socialProvisioner: provisioner,
    getConnectorSecret: (id) => secrets.get(id) ?? null,
    saveConnectorSecret: () => {},
    listConfiguredFeishuConnectors: () => [
      { id: connectorId, label: "测试小羊", botName: "测试小羊", region: "feishu", enabled: true },
    ],
    getMainAssistantInfo: () => ({ name: "测试小羊" }),
    updateMainAssistantName: () => {},
    getProjectBot: () => null,
    getProjectBotGenerationUid: () => null,
    updateProjectBotName: () => {},
    resolveArbiterLlm: () => null,
    onAskMainGroupMention: async (req) => {
      asked.push({ text: req.text, isGroup: req.isGroup, mentionedBot: req.mentionedBot, chatId: req.chatId });
      return `收到群里艾特：${req.text}`;
    },
    onEvent: (level, msg) => { loggedEvents.push({ level, msg }); },
  });

  const { bindings } = coordinator.listBindingsAndPolicies();
  assert.equal(bindings.length, 1);
  if (opts?.withRoomPolicy) {
    coordinator.upsertRoomPolicy("oc_group_1", {
      bindingId: bindings[0]!.bindingId,
      scenario: "work_group_oncall",
      pureLlmEnabled: true,
      allowBotToBotInThread: false,
      enabled: opts.withRoomPolicy.enabled,
    });
  }

  const fakeApi = {
    addReaction: async () => "rx_1",
    deleteReaction: async () => {},
    replyTextMessage: async (messageId: string, text: string, extra?: { replyInThread?: boolean }) => {
      replies.push({ messageId, text, ...(extra?.replyInThread ? { replyInThread: true } : {}) });
      return { messageId: `om_reply_${replies.length}` };
    },
  } as unknown as FeishuApiClient;

  const sendGroupEvent = (input: { messageId: string; senderOpenId: string; text: string; mentionBot: boolean; threadId?: string }) => {
    const mentions = input.mentionBot
      ? [{ key: "@_user_1", id: { open_id: botOpenId }, name: "测试小羊" }]
      : [];
    const contentText = input.mentionBot ? `@_user_1 ${input.text}` : input.text;
    const intercepted = coordinator.handleBridgeInbound({
      connectorId,
      region: "feishu",
      appId,
      botOpenId,
      botName: "测试小羊",
      ownerOpenId,
      eventType: "im.message.receive_v1",
      payload: {
        header: { app_id: appId },
        sender: { sender_type: "user", sender_id: { open_id: input.senderOpenId } },
        message: {
          message_id: input.messageId,
          chat_id: "oc_group_1",
          ...(input.threadId ? { thread_id: input.threadId } : {}),
          chat_type: "group",
          message_type: "text",
          content: JSON.stringify({ text: contentText }),
          mentions,
        },
      },
      api: fakeApi,
      markInbound: () => {},
      markOutbound: () => {},
    });
    assert.equal(intercepted, true);
  };

  return {
    coordinator,
    ownerOpenId,
    replies,
    asked,
    loggedEvents,
    sendGroupEvent,
    flush: async () => {
      await new Promise<void>((r) => setImmediate(r));
      await coordinator.waitIdle();
    },
    cleanup: async () => {
      await new Promise<void>((r) => setImmediate(r));
      await coordinator.waitIdle();
      coordinator.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("T-072 Feishu main-bot group @mention regression", () => {
  test("replies when verified owner @mentions backfilled main bot in unconfigured group", async () => {
    const fx = makeFixture();
    try {
      fx.sendGroupEvent({ messageId: "om_1", senderOpenId: fx.ownerOpenId, text: "在吗帮我看下状态", mentionBot: true });
      await fx.flush();

      assert.equal(fx.asked.length, 1);
      assert.equal(fx.asked[0]!.text, "在吗帮我看下状态");
      assert.equal(fx.asked[0]!.isGroup, true);
      assert.equal(fx.replies.length, 1);
      assert.equal(fx.replies[0]!.text, "收到群里艾特：在吗帮我看下状态");
    } finally {
      await fx.cleanup();
    }
  });

  test("stays silent for unmentioned chatter and non-owner mentions in unconfigured group", async () => {
    const fx = makeFixture();
    try {
      fx.sendGroupEvent({ messageId: "om_2", senderOpenId: fx.ownerOpenId, text: "普通群聊没艾特", mentionBot: false });
      fx.sendGroupEvent({ messageId: "om_3", senderOpenId: "ou_stranger_99", text: "陌生人艾特", mentionBot: true });
      await fx.flush();

      assert.equal(fx.asked.length, 0);
      assert.equal(fx.replies.length, 0);
      assert.ok(fx.loggedEvents.some((e) => e.msg.includes("room policy not configured")));
    } finally {
      await fx.cleanup();
    }
  });

  test("honors explicit room policy disable even on owner @mention, and supports pure-ACP enabled room", async () => {
    const disabledFx = makeFixture({ withRoomPolicy: { enabled: false } });
    try {
      disabledFx.sendGroupEvent({ messageId: "om_4", senderOpenId: disabledFx.ownerOpenId, text: "被禁用的群", mentionBot: true });
      await disabledFx.flush();
      assert.equal(disabledFx.replies.length, 0);
      assert.ok(disabledFx.loggedEvents.some((e) => e.msg.includes("room policy disabled")));
    } finally {
      await disabledFx.cleanup();
    }

    const enabledAcpFx = makeFixture({ withRoomPolicy: { enabled: true } });
    try {
      enabledAcpFx.sendGroupEvent({ messageId: "om_5", senderOpenId: enabledAcpFx.ownerOpenId, text: "纯 ACP 群艾特", mentionBot: true, threadId: "omt_thread_1" });
      await enabledAcpFx.flush();
      assert.equal(enabledAcpFx.replies.length, 1);
      assert.equal(enabledAcpFx.replies[0]!.replyInThread, true);
      assert.equal(enabledAcpFx.replies[0]!.text, "收到群里艾特：纯 ACP 群艾特");
    } finally {
      await enabledAcpFx.cleanup();
    }
  });
});
