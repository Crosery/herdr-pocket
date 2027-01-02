/**
 * Deterministic regression tests for Feishu Bot Initialization Policies,
 * Complete One-Shot Feishu Bot Permissions, Isolated Non-Owner Peer DM Replies,
 * and Non-Locking Social Phone Manual Replies:
 *
 * 1. `beginProvision` defaults to `work_group_oncall` + `includeBotEvents: true`, granting
 *    every scope in `FEISHU_ALL_BOT_TENANT_SCOPES` plus `card.action.trigger` callback in one QR scan.
 * 2. Provisioning a Feishu bot with upfront `scenario: "work_group_oncall"` + `allowPeerDm: true`
 *    persists both flags atomically across SQLite reopen and allows colleagues to both
 *    `@mention` in groups AND DM the bot strictly with `isOwner: false` (zero owner privileges).
 * 3. When `allowPeerDm: false`, non-owner P2P DMs are cleanly rejected with structured
 *    observability (`feishu peer dm ignored: allowPeerDm disabled`).
 * 4. `SocialPhoneService.replyToThread({ takeOver: false })` sends the owner's one-off manual reply
 *    WITHOUT muting future assistant auto-replies (`takenOver` stays `false`, status -> `"replied"`),
 *    while `takeOver: true` preserves backward-compatible takeover lock.
 * 5. When a thread IS taken over, BOTH configured-room `@mention` AND unconfigured (`owner_dm`)
 *    owner `@mention` record inbound in `social_phone_messages` and emit an observable suppression
 *    event (`feishu group mention suppressed: thread taken over by owner`) instead of a silent drop.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import {
  FEISHU_ALL_BOT_TENANT_SCOPES,
  FEISHU_BOT_REQUIRED_CALLBACKS,
} from "@herdr-pocket/protocol";
import { FeishuBindingStore, buildFeishuAuthDomain } from "../src/assistant/feishuBindingStore.ts";
import { FeishuScenarioCoordinator } from "../src/assistant/feishuScenario.ts";
import { SocialPhoneService } from "../src/assistant/socialPhoneService.ts";
import { FEISHU_QR_ADDONS, buildFeishuQrAddons } from "../src/assistant/socialProvisionHelpers.ts";
import type { FeishuBridgeInboundRequest, FeishuBridgeInterceptContext, FeishuBridgeManager } from "../src/assistant/feishuBridge.ts";
import type { SocialProvisioner, SocialProvisionTargetOptions } from "../src/assistant/socialProvision.ts";

const drainImmediate = () => new Promise<void>((resolve) => setImmediate(resolve));

function makeTempDb(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "atmamis-feishu-init-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "relay.db");
}

function makeFakeApi() {
  const sent: Array<{ messageId: string; text: string }> = [];
  const api = {
    async replyTextMessage(messageId: string, text: string) {
      sent.push({ messageId, text });
      return { messageId: `om_reply_${sent.length}` };
    },
    async addReaction() { return "rx_1"; },
    async deleteReaction() {},
    async listChats() { return []; },
    async getBotInfo() { return { openId: "ou_bot_main", appName: "小羊" }; },
  };
  return { api, sent };
}

describe("B34 Feishu bot init policies, full scopes, isolated peer DM & non-locking manual reply", () => {
  test("default provision grants all Feishu bot scopes + card.action.trigger and persists work_group_oncall + allowPeerDm with strict isOwner=false isolation", async (t) => {
    const dbPath = makeTempDb(t);
    const store = new FeishuBindingStore(dbPath);
    t.after(() => store.close());

    const capturedProvisionTargets: SocialProvisionTargetOptions[] = [];
    const asked: FeishuBridgeInboundRequest[] = [];
    const events: Array<{ level: string; msg: string; data?: Record<string, unknown> }> = [];
    const { api, sent } = makeFakeApi();

    const coordinator = new FeishuScenarioCoordinator({
      store,
      feishuBridge: {
        getApiClient: () => api,
        disconnectConnector: () => {},
        onBotIdentityResolved: () => () => {},
      } as unknown as FeishuBridgeManager,
      socialProvisioner: {
        beginReady: async (_p: unknown, _actor?: string, _hint?: number, target?: SocialProvisionTargetOptions) => {
          capturedProvisionTargets.push(target ?? { targetKind: "main" });
          return {
            id: "sp_test_1", platform: "feishu", status: "pending",
            instruction: "scan", createdAt: 1, expiresAt: 60_000,
          };
        },
        cancelByTarget: () => {},
      } as unknown as SocialProvisioner,
      getConnectorSecret: () => null,
      saveConnectorSecret: () => {},
      getMainAssistantInfo: () => ({ name: "小羊" }),
      updateMainAssistantName: () => {},
      getProjectBot: () => null,
      getProjectBotGenerationUid: () => null,
      updateProjectBotName: () => {},
      resolveArbiterLlm: () => null,
      onAskMainOwnerDm: async (req) => {
        asked.push(req);
        return req.isOwner ? "主人好，已查到你的私密行程" : "你好，这是安全隔离模式下的公开回答";
      },
      onAskMainGroupMention: async (req) => {
        asked.push(req);
        return req.isOwner ? "群内主人回复" : "群内同事安全隔离回复";
      },
      onEvent: (level, msg, data) => { events.push({ level, msg, data }); },
    });
    t.after(() => coordinator.close());

    // 1. Default beginProvision (omitting scenario) defaults to work_group_oncall + includeBotEvents=true
    await coordinator.beginProvision({ targetKind: "main", region: "feishu", actor: "owner" });
    assert.equal(capturedProvisionTargets.length, 1);
    assert.equal(capturedProvisionTargets[0]!.scenario, "work_group_oncall");
    assert.equal(capturedProvisionTargets[0]!.includeBotEvents, true);

    // Verify generated QR addons from default beginProvision grant EVERY required Feishu scope & callback in one shot
    const fullAddons = buildFeishuQrAddons({
      scenario: capturedProvisionTargets[0]!.scenario,
      includeBotEvents: capturedProvisionTargets[0]!.includeBotEvents,
    });
    for (const scope of FEISHU_ALL_BOT_TENANT_SCOPES) {
      assert.ok(fullAddons.scopes.tenant.includes(scope), `missing scope in beginProvision QR addons: ${scope}`);
      assert.ok(FEISHU_QR_ADDONS.scopes.tenant.includes(scope), `missing scope in FEISHU_QR_ADDONS: ${scope}`);
    }
    for (const cb of FEISHU_BOT_REQUIRED_CALLBACKS) {
      assert.ok(fullAddons.callbacks.items.includes(cb), `missing callback in QR addons: ${cb}`);
      assert.ok(FEISHU_QR_ADDONS.callbacks.items.includes(cb), `missing callback in FEISHU_QR_ADDONS: ${cb}`);
    }

    // 2. Explicit upfront provision with work_group_oncall + allowPeerDm=true
    await coordinator.beginProvision({
      targetKind: "main",
      region: "feishu",
      scenario: "work_group_oncall",
      allowPeerDm: true,
      actor: "owner",
    });
    assert.equal(capturedProvisionTargets[1]!.allowPeerDm, true);
    assert.equal(capturedProvisionTargets[1]!.includeBotEvents, true);

    const active = coordinator.completeProvisionedBinding("conn_feishu_init", {
      kind: "feishu",
      label: "小羊",
      note: "qr",
      region: "feishu",
      target: {
        targetKind: "main",
        region: "feishu",
        scenario: "work_group_oncall",
        allowPeerDm: true,
      },
      credentials: {
        kind: "feishu",
        region: "feishu",
        appId: "cli_init_peer_01",
        appSecret: "sec_init_peer_01",
        botOpenId: "ou_bot_main",
        botName: "小羊",
        ownerOpenId: "ou_owner_real",
      },
    });
    assert.ok(active);
    assert.equal(active.defaultScenario, "work_group_oncall");
    assert.equal(active.allowPeerDm, true);

    // Reopen SQLite store to verify column persistence
    const reopened = new FeishuBindingStore(dbPath);
    t.after(() => reopened.close());
    assert.equal(reopened.getBinding(active.bindingId)?.allowPeerDm, true);
    assert.equal(reopened.getBinding(active.bindingId)?.defaultScenario, "work_group_oncall");

    const ctxBase = {
      connectorId: "conn_feishu_init",
      region: "feishu" as const,
      appId: "cli_init_peer_01",
      botOpenId: "ou_bot_main",
      botName: "小羊",
      ownerOpenId: "ou_owner_real",
      api: api as unknown as FeishuBridgeInterceptContext["api"],
      markInbound: () => {},
      markOutbound: () => {},
    };

    // 3. Non-owner colleague sends P2P DM -> MUST reply with strictly `isOwner: false`!
    const peerDmRes = coordinator.handleBridgeInbound({
      ...ctxBase,
      eventType: "im.message.receive_v1",
      payload: {
        header: { app_id: "cli_init_peer_01" },
        sender: { sender_type: "user", sender_id: { open_id: "ou_colleague_1" } },
        message: { message_id: "om_peer_dm_1", chat_id: "oc_peer_dm_1", chat_type: "p2p", message_type: "text", content: JSON.stringify({ text: "你好，帮我看下会议议程" }) },
      },
    });
    assert.equal(peerDmRes, true);
    await drainImmediate();
    await coordinator.waitIdle();
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.isOwner, false, "peer DM MUST NEVER escalate to owner authority");
    assert.equal(asked[0]!.senderOpenId, "ou_colleague_1");
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.text, "你好，这是安全隔离模式下的公开回答");

    // 4. Non-owner colleague `@mention`s in a group without any explicit room policy -> works immediately via upfront `work_group_oncall`!
    coordinator.handleBridgeInbound({
      ...ctxBase,
      eventType: "im.message.receive_v1",
      payload: {
        header: { app_id: "cli_init_peer_01" },
        sender: { sender_type: "user", sender_id: { open_id: "ou_colleague_2" } },
        message: {
          message_id: "om_grp_1", chat_id: "oc_team_room_1", chat_type: "group", message_type: "text",
          content: JSON.stringify({ text: "@_user_1 请帮忙总结下今天进展" }),
          mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_main" }, name: "小羊" }],
        },
      },
    });
    await drainImmediate();
    await coordinator.waitIdle();
    assert.equal(asked.length, 2);
    assert.equal(asked[1]!.isOwner, false, "group mention from colleague must stay strictly non-owner");
    assert.equal(asked[1]!.isGroup, true);
    assert.equal(sent.length, 2);
    assert.equal(sent[1]!.text, "群内同事安全隔离回复");

    // 5. Patch allowPeerDm=false -> next colleague DM is rejected with observable log event
    const patched = coordinator.patchBinding(active.bindingId, { allowPeerDm: false });
    assert.equal(patched.allowPeerDm, false);
    coordinator.handleBridgeInbound({
      ...ctxBase,
      eventType: "im.message.receive_v1",
      payload: {
        header: { app_id: "cli_init_peer_01" },
        sender: { sender_type: "user", sender_id: { open_id: "ou_colleague_1" } },
        message: { message_id: "om_peer_dm_2", chat_id: "oc_peer_dm_1", chat_type: "p2p", message_type: "text", content: JSON.stringify({ text: "再来一条私聊" }) },
      },
    });
    await drainImmediate();
    await coordinator.waitIdle();
    assert.equal(asked.length, 2, "disabled allowPeerDm must block colleague DM");
    assert.ok(events.some((e) => e.msg === "feishu peer dm ignored: allowPeerDm disabled"));
  });

  test("SocialPhone replyToThread(takeOver: false) sends manual reply without muting auto-replies, while takenOver group @mention records inbound and logs observable suppression", async (t) => {
    const dbPath = makeTempDb(t);
    const db = new DatabaseSync(dbPath);
    t.after(() => db.close());
    const bindingStore = new FeishuBindingStore(db);

    const binding = bindingStore.createBinding({
      authDomain: buildFeishuAuthDomain("feishu"),
      targetKind: "main",
      connectorId: "conn_sp_1",
      region: "feishu",
      appId: "cli_sp_01",
      botOpenId: "ou_bot_sp",
      defaultScenario: "work_group_oncall",
      status: "active",
    });

    const sentOutbound: string[] = [];
    const socialPhone = new SocialPhoneService({
      db,
      getAssistant: () => ({
        settings: () => ({ customName: "小羊" }),
        projectBots: { store: { listBots: () => [] } },
        ingestChannelMessage: async () => ({ reply: "自动回复" }),
      }) as never,
      getMainAssistantName: () => "小羊",
      getEnrichedConnectors: () => [{ id: "conn_sp_1", kind: "feishu", label: "小羊", enabled: true, liveState: "connected" } as never],
      getBridges: () => ({
        feishu: {
          sendOutbound: async (opts: { text: string }) => {
            sentOutbound.push(opts.text);
            return { ok: true, externalMessageId: `om_out_${sentOutbound.length}` };
          },
        },
      }),
      toViewers: () => {},
    });

    const recorded = socialPhone.store.recordMessage({
      assistantId: "main",
      bindingId: binding.bindingId,
      connectorId: "conn_sp_1",
      channel: "feishu",
      roomId: "oc_group_nonlock",
      chatType: "group",
      title: "产品群",
      senderKind: "external",
      senderId: "ou_peer_1",
      senderName: "同事甲",
      text: "大家看下发布进度",
      externalMessageId: "om_in_1",
    });

    // 1. One-off manual reply with `takeOver: false` sends message AND leaves `takenOver === false`
    const oneOff = await socialPhone.replyToThread({
      threadId: recorded.thread.id,
      text: "我先手动补一句，助理继续正常回复。",
      takeOver: false,
      actor: "你",
    });
    assert.equal(oneOff.ok, true);
    assert.equal(oneOff.deliveryState, "sent");
    assert.equal(oneOff.thread?.takenOver, false, "takeOver: false MUST NOT silently lock thread into taken_over");
    assert.equal(oneOff.thread?.status, "replied");
    assert.equal(socialPhone.store.isThreadTakenOver({ threadId: recorded.thread.id }), false);

    // 2. Explicit `takeOver: true` locks the thread
    const locked = await socialPhone.replyToThread({
      threadId: recorded.thread.id,
      text: "这段我来接管。",
      takeOver: true,
      actor: "你",
    });
    assert.equal(locked.ok, true);
    assert.equal(locked.thread?.takenOver, true);
    assert.equal(locked.thread?.status, "taken_over");

    // 3. When takenOver is true, group `@mention` (in BOTH work_group_oncall AND owner_dm unconfigured room)
    //    MUST record inbound into social_phone_messages AND emit an observable suppression log!
    const events: Array<{ level: string; msg: string; data?: Record<string, unknown> }> = [];
    const { api } = makeFakeApi();
    const coordinator = new FeishuScenarioCoordinator({
      store: bindingStore,
      feishuBridge: { getApiClient: () => api, disconnectConnector: () => {}, onBotIdentityResolved: () => () => {} } as unknown as FeishuBridgeManager,
      socialProvisioner: { beginReady: async () => { throw new Error("unused"); }, cancelByTarget: () => {} } as unknown as SocialProvisioner,
      getConnectorSecret: () => null,
      saveConnectorSecret: () => {},
      getMainAssistantInfo: () => ({ name: "小羊" }),
      updateMainAssistantName: () => {},
      getProjectBot: () => null,
      getProjectBotGenerationUid: () => null,
      updateProjectBotName: () => {},
      resolveArbiterLlm: () => null,
      isSocialThreadTakenOver: (scope) => socialPhone.store.isThreadTakenOver({ ...scope, channel: "feishu" }),
      recordSocialInbound: (rec) => {
        socialPhone.store.recordMessage({
          assistantId: rec.assistantId,
          bindingId: rec.bindingId,
          connectorId: rec.connectorId,
          channel: "feishu",
          roomId: rec.roomId,
          ...(rec.externalThreadId ? { externalThreadId: rec.externalThreadId } : {}),
          chatType: rec.chatType,
          senderKind: "external",
          senderId: rec.senderId,
          senderName: rec.senderName,
          text: rec.text,
          externalMessageId: rec.externalMessageId,
        });
      },
      onEvent: (level, msg, data) => { events.push({ level, msg, data }); },
    });
    t.after(() => coordinator.close());

    // 3a. Configured/work_group_oncall path
    coordinator.handleBridgeInbound({
      connectorId: "conn_sp_1", region: "feishu", appId: "cli_sp_01",
      botOpenId: "ou_bot_sp", botName: "小羊", ownerOpenId: "ou_owner_real",
      api: api as unknown as FeishuBridgeInterceptContext["api"], markInbound: () => {}, markOutbound: () => {},
      eventType: "im.message.receive_v1",
      payload: {
        header: { app_id: "cli_sp_01" },
        sender: { sender_type: "user", sender_id: { open_id: "ou_peer_1" } },
        message: {
          message_id: "om_in_2", chat_id: "oc_group_nonlock", chat_type: "group", message_type: "text",
          content: JSON.stringify({ text: "@_user_1 现在能回吗" }),
          mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_sp" }, name: "小羊" }],
        },
      },
    });
    await drainImmediate();
    await coordinator.waitIdle();
    assert.ok(events.some((e) => e.msg === "feishu group mention suppressed: thread taken over by owner"));

    // 3b. Unconfigured `owner_dm` room with owner `@mention` while takenOver=true -> must ALSO log & record inbound!
    bindingStore.updateBinding(binding.bindingId, { defaultScenario: "owner_dm", bumpVersion: false });
    events.length = 0;
    coordinator.handleBridgeInbound({
      connectorId: "conn_sp_1", region: "feishu", appId: "cli_sp_01",
      botOpenId: "ou_bot_sp", botName: "小羊", ownerOpenId: "ou_owner_real",
      api: api as unknown as FeishuBridgeInterceptContext["api"], markInbound: () => {}, markOutbound: () => {},
      eventType: "im.message.receive_v1",
      payload: {
        header: { app_id: "cli_sp_01" },
        sender: { sender_type: "user", sender_id: { open_id: "ou_owner_real" } },
        message: {
          message_id: "om_in_owner_suppressed", chat_id: "oc_group_nonlock", chat_type: "group", message_type: "text",
          content: JSON.stringify({ text: "@_user_1 主人测试接管抑制可观测性" }),
          mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_sp" }, name: "小羊" }],
        },
      },
    });
    await drainImmediate();
    await coordinator.waitIdle();
    assert.ok(events.some((e) => e.msg === "feishu group mention suppressed: thread taken over by owner" && e.data?.isOwner === true));
    const storedOwnerMsg = Boolean(socialPhone.store.getThread(recorded.thread.id)?.messages.some((m) => m.externalMessageId === "om_in_owner_suppressed"));
    assert.equal(storedOwnerMsg, true, "suppressed owner @mention must still appear in social_phone_messages");
  });
});
