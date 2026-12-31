/**
 * B32 Permanent Regression Suite:
 * 1. Default Feishu reply mode is natural plain-text chat (`msg_type: "text"`):
 *    NEVER posts placeholder `正在处理 / 请稍候片刻...` interactive cards even on slow turns.
 * 2. Failure recovery: default text mode replies with concise public-safe Chinese text on
 *    generation timeout/failure (zero raw diagnostics/secrets, fenced by takeover/recall);
 *    round-0 transient timeout in `draftPhoneReply` retries once cleanly.
 * 3. End-to-end Feishu avatar & group title resolution + HMAC-keyed safe avatar proxy
 *    (`/v1/assistant/social-phone/avatar/:key`) + SSRF protection + legacy DB migration.
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { setImmediate as drain } from "node:timers/promises";
import { Store } from "../src/store.ts";
import { Relay } from "../src/server.ts";
import { FeishuApiClient, FeishuBridgeManager } from "../src/assistant/feishuBridge.ts";
import {
  FEISHU_DEFAULT_REPLY_MODE,
  FeishuProgressCardController,
  formatPublicSafeFeishuFailureText,
} from "../src/assistant/feishuProgressCard.ts";
import { createRelayFeishuScenario } from "../src/assistant/feishuScenarioRoutes.ts";
import { SocialPhoneService } from "../src/assistant/socialPhoneService.ts";
import { SocialPhoneStore } from "../src/assistant/socialPhoneStore.ts";
import { SocialPhoneAvatarProxy, isAllowlistedFeishuAvatarUrl } from "../src/assistant/feishuAvatarProfile.ts";
import { normalizeChannelPartitionKey } from "../src/assistant/channelPartitionIsolation.ts";
import { draftPhoneReply } from "../src/assistant/phoneReply.ts";
import type { Llm } from "../src/assistant/llm.ts";

// Minimal valid 1x1 transparent PNG bytes.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
// Minimal valid JPEG SOI+EOI bytes for synthetic image payload checks.
const TINY_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

describe("B32 Feishu natural text chat mode, timeout resilience, and real avatar proxy", () => {
  test("default Feishu reply mode is natural plain-text chat (zero placeholder progress cards even on slow turns)", async () => {
    assert.equal(FEISHU_DEFAULT_REPLY_MODE, "text");

    const db = new Store(":memory:");
    const textReplies: Array<{ target: string; text: string }> = [];
    const cardCreates: unknown[] = [];
    const cardPatches: unknown[] = [];
    const reactions: string[] = [];
    const deletedReactions: string[] = [];
    const connectorId = "conn_b32_text_mode";
    const appId = "cli_b320000000000001";
    const botOpenId = "ou_bot_b32_text";
    const ownerOpenId = "ou_owner_b32_text";

    const api = {
      addReaction: async (_mid: string, emoji: string) => { reactions.push(emoji); return "rx_b32"; },
      deleteReaction: async (_mid: string, rxId: string) => { deletedReactions.push(rxId); },
      replyInteractiveCard: async (_mid: string, card: unknown) => {
        cardCreates.push(card);
        return { messageId: "om_unexpected_card" };
      },
      patchInteractiveCard: async (_mid: string, card: unknown) => {
        cardPatches.push(card);
        return { ok: true };
      },
      replyTextMessage: async (target: string, text: string) => {
        textReplies.push({ target, text });
        return { messageId: `om_txt_${textReplies.length}` };
      },
    } as unknown as FeishuApiClient;

    let phone: SocialPhoneService | null = null;
    const assistant = {
      settings: () => ({ customName: "小羊" }),
      projectBots: { store: { getBot: () => null, collaboration: { generation: () => null } }, resolveBotLlm: () => null },
      ingestChannelMessage: async () => {
        // Simulate a slow model turn exceeding the legacy 1.8s card timer if it were armed.
        await new Promise((r) => setTimeout(r, 40));
        return { reply: "收到，测试一切正常。" };
      },
    } as unknown as Parameters<typeof createRelayFeishuScenario>[0]["assistant"];

    const bridge = new FeishuBridgeManager({
      getSecret: () => ({ kind: "feishu", region: "feishu", appId, appSecret: "sec_12345678", botOpenId, ownerOpenId }),
      saveSecret: () => {},
      askAssistant: async () => "unused",
    });
    const scenario = createRelayFeishuScenario({
      store: db,
      config: { effective: () => ({ view: { connectors: [] } }), getConnectorSecret: () => null } as never,
      assistant,
      feishuBridge: bridge,
      socialProvisioner: {} as never,
      getSocialPhone: () => phone,
      resolveArbiterLlm: () => null,
    });
    phone = new SocialPhoneService({
      db,
      requireDelivery: true,
      getAssistant: () => assistant,
      getMainAssistantName: () => "小羊",
      getEnrichedConnectors: () => [],
      getFeishuScenario: () => scenario,
      getBridges: () => ({}),
      toViewers: () => {},
    });

    try {
      scenario.completeProvisionedBinding(connectorId, {
        kind: "feishu",
        label: "测试助理",
        note: "synthetic",
        target: { targetKind: "main", scenario: "owner_dm" },
        credentials: { kind: "feishu", region: "feishu", appId, appSecret: "sec_12345678", botOpenId, ownerOpenId },
      });

      // Also verify directly on controller that default armSlowProgress() never schedules a card.
      const defaultCtrl = new FeishuProgressCardController({
        api,
        bindingId: "fb_default",
        messageId: "om_direct_probe",
        pinThread: false,
        assistantName: "小羊",
        isAllowed: () => true,
      });
      defaultCtrl.armSlowProgress();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(cardCreates.length, 0, "default mode armSlowProgress MUST NOT create any interactive card");
      defaultCtrl.cancel();

      scenario.handleBridgeInbound({
        connectorId,
        region: "feishu",
        appId,
        botOpenId,
        botName: "测试助理",
        ownerOpenId,
        eventType: "im.message.receive_v1",
        payload: {
          header: { app_id: appId },
          sender: { sender_type: "user", sender_id: { open_id: ownerOpenId } },
          message: {
            message_id: "om_group_test_1",
            chat_id: "oc_group_test_1",
            chat_type: "group",
            message_type: "text",
            content: JSON.stringify({ text: "@_user_1 测试" }),
            mentions: [{ key: "@_user_1", id: { open_id: botOpenId }, name: "测试助理" }],
          },
        },
        api,
        markInbound: () => {},
        markOutbound: () => {},
      });
      await drain();
      await scenario.waitIdle();

      assert.equal(cardCreates.length, 0, "Feishu group reply MUST NOT send interactive placeholder cards by default");
      assert.equal(cardPatches.length, 0);
      assert.deepEqual(reactions, ["OnIt"]);
      assert.deepEqual(deletedReactions, ["rx_b32"]);
      assert.equal(textReplies.length, 1);
      assert.equal(textReplies[0]!.target, "om_group_test_1");
      assert.equal(textReplies[0]!.text, "收到，测试一切正常。");
    } finally {
      scenario.close();
      bridge.close();
      db.close();
    }
  });

  test("generation failure in default text mode sends public-safe plain text (never hangs on card, fences takeover) and round-0 timeout retries once", async () => {
    const sentTexts: string[] = [];
    let allowed = true;
    const api = {
      replyInteractiveCard: async () => { throw new Error("should_not_create_card"); },
      patchInteractiveCard: async () => ({ ok: false }),
      replyTextMessage: async (_mid: string, text: string) => {
        sentTexts.push(text);
        return { messageId: `om_fail_${sentTexts.length}` };
      },
    } as unknown as FeishuApiClient;

    // 1) Timeout failure sends clean natural Chinese text with zero internal leaks.
    const failCtrl = new FeishuProgressCardController({
      api,
      bindingId: "fb_fail",
      messageId: "om_q_timeout",
      pinThread: false,
      assistantName: "小羊",
      isAllowed: () => allowed,
    });
    const sent = await failCtrl.finalizeFailure({ rawError: "timeout: internal_secret_stack_trace", sendTextFallback: true });
    assert.equal(sent, true);
    assert.equal(sentTexts.length, 1);
    assert.equal(sentTexts[0], formatPublicSafeFeishuFailureText("timeout"));
    assert.doesNotMatch(sentTexts[0]!, /secret|stack|exception|token|timeout/i);

    // 2) Taken-over thread suppresses failure text cleanly.
    allowed = false;
    const blockedCtrl = new FeishuProgressCardController({
      api,
      bindingId: "fb_fail",
      messageId: "om_q_taken",
      pinThread: false,
      assistantName: "小羊",
      isAllowed: () => allowed,
    });
    assert.equal(await blockedCtrl.finalizeFailure({ rawError: "timeout", sendTextFallback: true }), false);
    assert.equal(sentTexts.length, 1);

    // 3) draftPhoneReply retries a transient round-0 timeout once and succeeds.
    let calls = 0;
    const flakyLlm: Llm = async () => {
      calls += 1;
      if (calls === 1) throw new Error("timeout");
      return {
        model: "synthetic",
        stopReason: "end_turn",
        content: [{ type: "text", text: "重试后顺利答复了。" }],
      };
    };
    const reply = await draftPhoneReply({
      assistantName: "小羊",
      llm: flakyLlm,
      origin: { channel: "feishu", chatType: "group", senderId: "ou_u1", threadId: "oc_r1", direction: "inbound" },
      boundary: {
        partitionKey: normalizeChannelPartitionKey({
          assistantId: "main",
          bindingId: "fb_1",
          channel: "feishu",
          roomId: "oc_r1",
          chatType: "group",
          senderRole: "owner",
        }),
        currentInbound: { text: "测试", createdAt: Date.now() },
      },
      partitionId: "part_b32_retry",
      signal: new AbortController().signal,
      maxTokens: 256,
    });
    assert.equal(calls, 2);
    assert.equal(reply, "重试后顺利答复了。");
  });

  test("end-to-end Feishu group name, group/bot/sender avatar backfill, HMAC-keyed proxy route, SSRF block, and legacy DB migration", async (t) => {
    // 1) Legacy DB migration without avatar columns upgrades cleanly.
    const legacyDb = new DatabaseSync(":memory:");
    legacyDb.exec(`
      CREATE TABLE social_phone_threads (
        thread_id TEXT PRIMARY KEY, assistant_id TEXT NOT NULL, binding_id TEXT NOT NULL,
        connector_id TEXT NOT NULL DEFAULT '', channel TEXT NOT NULL, room_id TEXT NOT NULL,
        external_thread_id TEXT NOT NULL DEFAULT '', chat_type TEXT NOT NULL DEFAULT 'dm',
        title TEXT NOT NULL, sender_summary TEXT NOT NULL DEFAULT '', snippet TEXT NOT NULL DEFAULT '',
        unread_count INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'unreplied',
        taken_over INTEGER NOT NULL DEFAULT 0, taken_over_at INTEGER, taken_over_by TEXT,
        last_message_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE social_phone_messages (
        id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, assistant_id TEXT NOT NULL,
        binding_id TEXT NOT NULL, channel TEXT NOT NULL, room_id TEXT NOT NULL,
        sender_kind TEXT NOT NULL, sender_id TEXT, sender_name TEXT NOT NULL,
        text TEXT NOT NULL DEFAULT '', attachments_json TEXT NOT NULL DEFAULT '[]',
        external_message_id TEXT, reply_to_message_id TEXT, quote TEXT,
        delivery_state TEXT, delivery_error TEXT, status_tag TEXT, created_at INTEGER NOT NULL
      );
    `);
    const migratedStore = new SocialPhoneStore(legacyDb);
    const migRec = migratedStore.recordMessage({
      channel: "feishu",
      roomId: "oc_mig_1",
      chatType: "group",
      title: "飞书群聊",
      avatarUrl: "https://s3-imfile.feishucdn.com/static-resource/mig-group.jpg",
      senderKind: "external",
      senderId: "ou_mig_sender",
      senderName: "主人",
      senderAvatarUrl: "https://s3-imfile.feishucdn.com/static-resource/mig-owner.png",
      text: "迁移验证",
    });
    assert.equal(migRec.thread.groupAvatarUrl, "https://s3-imfile.feishucdn.com/static-resource/mig-group.jpg");
    assert.equal(migRec.message.senderAvatarUrl, "https://s3-imfile.feishucdn.com/static-resource/mig-owner.png");
    legacyDb.close();

    // 2) SSRF & scheme allowlist checks on SocialPhoneAvatarProxy.
    assert.equal(isAllowlistedFeishuAvatarUrl("https://s3-imfile.feishucdn.com/static-resource/a.png"), true);
    assert.equal(isAllowlistedFeishuAvatarUrl("http://127.0.0.1/secret.png"), false);
    assert.equal(isAllowlistedFeishuAvatarUrl("https://evil.example.com/feishucdn.com/a.png"), false);
    const unitProxy = new SocialPhoneAvatarProxy();
    assert.equal(unitProxy.toClientUrl("javascript:alert(1)"), undefined);
    assert.equal(unitProxy.toClientUrl("https://pocket.example.com/custom.png"), "https://pocket.example.com/custom.png");

    // 3) Full Relay HTTP end-to-end: backfill bot avatar + group title/avatar + sender avatar -> serve via public HMAC route.
    const botAvatarCdn = "https://s3-imfile.feishucdn.com/static-resource/bot-avatar.png";
    const groupAvatarCdn = "https://s3-imfile.feishucdn.com/static-resource/group-avatar.jpg";
    const senderAvatarCdn = "https://s3-imfile.feishucdn.com/static-resource/sender-avatar.png";
    const feishuFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: "tok_synth", expire: 7200 }), { status: 200 });
      }
      if (url.endsWith("/open-apis/bot/v3/info")) {
        return new Response(JSON.stringify({
          code: 0,
          bot: { open_id: "ou_bot_av", app_name: "协作测试机器人", activate_status: 2, avatar_url: botAvatarCdn },
        }), { status: 200 });
      }
      if (url.includes("/open-apis/im/v1/chats/oc_collab_room") && !url.includes("/members")) {
        return new Response(JSON.stringify({
          code: 0,
          data: { chat_id: "oc_collab_room", name: "示例协作群", avatar: groupAvatarCdn, chat_mode: "group" },
        }), { status: 200 });
      }
      if (url.includes("/open-apis/contact/v3/users/ou_member_a")) {
        return new Response(JSON.stringify({
          code: 0,
          data: { user: { name: "成员甲", avatar: { avatar_240: senderAvatarCdn } } },
        }), { status: 200 });
      }
      if (url === botAvatarCdn || url === senderAvatarCdn) {
        return new Response(TINY_PNG, { status: 200, headers: { "content-type": "image/png" } });
      }
      if (url === groupAvatarCdn) {
        return new Response(TINY_JPEG, { status: 200, headers: { "content-type": "image/jpeg" } });
      }
      return new Response(JSON.stringify({ code: 404, msg: "not_found" }), { status: 404 });
    };

    const relay = new Relay({
      dbPath: ":memory:",
      adminToken: "adm_b32_test",
      feishuBridgeFetch: feishuFetch,
      feishuBridgeBaseUrl: "https://open.feishu.cn",
    });
    const port = await relay.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    t.after(async () => { await relay.close(); });

    const connectorId = "conn_b32_av";
    const appId = "cli_b320000000000009";
    relay.config.setConnectorSecret(connectorId, {
      kind: "feishu",
      region: "feishu",
      appId,
      appSecret: "sec_12345678",
      botOpenId: "ou_bot_av",
      ownerOpenId: "ou_owner_av",
    }, "test");
    const binding = relay.feishuScenario.store.createBinding({
      authDomain: "local:feishu:default",
      targetKind: "main",
      connectorId,
      region: "feishu",
      appId,
      botOpenId: "ou_bot_av",
      feishuName: "协作测试机器人",
      status: "active",
    });
    relay.socialPhone.store.recordMessage({
      assistantId: "main",
      bindingId: binding.bindingId,
      connectorId,
      channel: "feishu",
      roomId: "oc_collab_room",
      chatType: "group",
      title: "飞书群聊",
      senderKind: "external",
      senderId: "ou_member_a",
      senderName: "群成员(ou_member_a)",
      text: "测试头像与群名补齐",
      externalMessageId: "om_av_1",
    });

    const fetchState = async () => {
      const res = await fetch(`${base}/v1/assistant/social-phone/state`, {
        headers: { authorization: "Bearer adm_b32_test" },
      });
      assert.equal(res.status, 200);
      return await res.json() as {
        accounts: Array<{ id: string; avatarUrl?: string }>;
        threads: Array<{
          id: string;
          title: string;
          groupAvatarUrl?: string;
          accountAvatarUrl?: string;
          messages: Array<{ senderName: string; senderAvatarUrl?: string }>;
        }>;
      };
    };

    // First state read triggers async backfill; poll deterministically until populated.
    await fetchState();
    let state = await fetchState();
    for (let i = 0; i < 20; i += 1) {
      const th = state.threads[0];
      if (th?.title === "示例协作群" && th.groupAvatarUrl && th.accountAvatarUrl && th.messages[0]?.senderAvatarUrl) break;
      await new Promise((r) => setTimeout(r, 20));
      state = await fetchState();
    }

    const thread = state.threads[0]!;
    assert.equal(thread.title, "示例协作群");
    assert.match(thread.groupAvatarUrl ?? "", /^\/v1\/assistant\/social-phone\/avatar\/[0-9a-f]{32}$/);
    assert.match(thread.accountAvatarUrl ?? "", /^\/v1\/assistant\/social-phone\/avatar\/[0-9a-f]{32}$/);
    assert.equal(thread.messages[0]!.senderName, "成员甲");
    assert.match(thread.messages[0]!.senderAvatarUrl ?? "", /^\/v1\/assistant\/social-phone\/avatar\/[0-9a-f]{32}$/);

    // Public <img> fetch without Bearer token succeeds for registered proxy keys.
    const groupImgRes = await fetch(`${base}${thread.groupAvatarUrl}`);
    assert.equal(groupImgRes.status, 200);
    assert.equal(groupImgRes.headers.get("content-type"), "image/jpeg");
    assert.equal(groupImgRes.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await groupImgRes.arrayBuffer()), TINY_JPEG);

    const senderImgRes = await fetch(`${base}${thread.messages[0]!.senderAvatarUrl}`);
    assert.equal(senderImgRes.status, 200);
    assert.equal(senderImgRes.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await senderImgRes.arrayBuffer()), TINY_PNG);

    // Forged / unregistered avatar keys return 404 (zero open-proxy SSRF).
    const badKeyRes = await fetch(`${base}/v1/assistant/social-phone/avatar/${"f".repeat(32)}`);
    assert.equal(badKeyRes.status, 404);

    // 4) Single-thread mutations (`setTakeover`, `markThreadRead`, `resolveApproval`, `promoteThreadToMainChat`, `replyToThread`)
    // MUST NEVER leak raw CDN URLs and MUST ALWAYS preserve proxied `accountAvatarUrl`.
    const assertProxiedThread = (th: { groupAvatarUrl?: string; accountAvatarUrl?: string; messages: Array<{ senderAvatarUrl?: string }> }, label: string) => {
      assert.match(th.groupAvatarUrl ?? "", /^\/v1\/assistant\/social-phone\/avatar\/[0-9a-f]{32}$/, `${label}: groupAvatarUrl must stay proxied`);
      assert.match(th.accountAvatarUrl ?? "", /^\/v1\/assistant\/social-phone\/avatar\/[0-9a-f]{32}$/, `${label}: accountAvatarUrl must stay proxied`);
      for (const m of th.messages) {
        if (m.senderAvatarUrl) {
          assert.match(m.senderAvatarUrl, /^\/v1\/assistant\/social-phone\/avatar\/[0-9a-f]{32}$/, `${label}: senderAvatarUrl must stay proxied`);
          assert.doesNotMatch(m.senderAvatarUrl, /feishucdn\.com/, `${label}: must never leak raw CDN URL`);
        }
      }
    };
    assertProxiedThread(relay.socialPhone.markThreadRead(thread.id, []), "markThreadRead");
    assertProxiedThread(relay.socialPhone.setTakeover(thread.id, true, "owner"), "setTakeover(true)");
    assertProxiedThread(relay.socialPhone.setTakeover(thread.id, false, "owner"), "setTakeover(false)");

    const secondMsg = relay.socialPhone.store.recordMessage({
      threadId: thread.id,
      assistantId: "main",
      bindingId: binding.bindingId,
      connectorId,
      channel: "feishu",
      roomId: "oc_collab_room",
      chatType: "group",
      senderKind: "external",
      senderId: "ou_member_a",
      senderName: "成员甲",
      senderAvatarUrl: senderAvatarCdn,
      text: "第二条消息用于分页检验",
      externalMessageId: "om_av_2",
    });
    assertProxiedThread(
      relay.socialPhone.earlierMessages(thread.id, secondMsg.message.id, "main"),
      "earlierMessages",
    );

    const feishuBridge = (relay as unknown as { feishuBridge: FeishuBridgeManager }).feishuBridge;
    const origSend = feishuBridge.sendOutbound.bind(feishuBridge);
    feishuBridge.sendOutbound = async () => ({ ok: false, sentChunks: 0, totalChunks: 1, error: "synthetic_reject" });
    const failReply = await relay.socialPhone.replyToThread({ threadId: thread.id, text: "失败回执测试" });
    assert.equal(failReply.deliveryState, "failed");
    assertProxiedThread(failReply.thread!, "replyToThread(failed)");
    feishuBridge.sendOutbound = async () => ({ ok: true, externalMessageId: "om_out_av_1", sentChunks: 1, totalChunks: 1 });
    const okReply = await relay.socialPhone.replyToThread({ threadId: thread.id, text: "成功回执测试" });
    assert.equal(okReply.deliveryState, "sent");
    assertProxiedThread(okReply.thread!, "replyToThread(sent)");
    feishuBridge.sendOutbound = origSend;

    const promoted = relay.socialPhone.promoteThreadToMainChat({ threadId: thread.id, confirmed: true, excerpt: "摘录测试" });
    assertProxiedThread(promoted.thread, "promoteThreadToMainChat");

    const appr = relay.socialPhone.store.createApproval({
      threadId: thread.id,
      assistantId: "main",
      bindingId: binding.bindingId,
      connectorId,
      channel: "feishu",
      roomId: "oc_collab_room",
      actionKind: "group_reply_commitment",
      draftText: "待确认草稿",
      reason: "test",
    });
    const rejRes = await relay.socialPhone.resolveApproval({ approvalId: appr.approvalId, action: "reject", expectedVersion: appr.version });
    assertProxiedThread(rejRes.thread, "resolveApproval(reject)");
    const idemRes = await relay.socialPhone.resolveApproval({ approvalId: appr.approvalId, action: "reject" });
    assertProxiedThread(idemRes.thread, "resolveApproval(idempotent)");

    // 5) Adversarial avatar proxy security gates: 3xx redirect, >512KiB chunked stream abort, SVG/HTML MIME rejection.
    let streamChunksRead = 0;
    let streamCancelled = false;
    const secProxy = new SocialPhoneAvatarProxy({
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.endsWith("/redirect.png")) {
          return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/internal.png" } });
        }
        if (u.endsWith("/huge.png")) {
          const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
              streamChunksRead += 1;
              if (streamChunksRead > 20) {
                controller.close();
                return;
              }
              controller.enqueue(new Uint8Array(64 * 1024));
            },
            cancel() {
              streamCancelled = true;
            },
          });
          return new Response(stream, { status: 200, headers: { "content-type": "image/png" } });
        }
        if (u.endsWith("/xss.svg")) {
          return new Response("<svg onload=alert(1)></svg>", { status: 200, headers: { "content-type": "image/svg+xml" } });
        }
        if (u.endsWith("/page.html")) {
          return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
        }
        return new Response(null, { status: 404 });
      },
    });
    const keyOf = (url: string) => secProxy.toClientUrl(url)!.split("/").pop()!;
    assert.equal(await secProxy.readByKey(keyOf("https://s3-imfile.feishucdn.com/redirect.png")), null, "3xx redirect MUST be rejected");
    assert.equal(await secProxy.readByKey(keyOf("https://s3-imfile.feishucdn.com/xss.svg")), null, "image/svg+xml MUST be rejected");
    assert.equal(await secProxy.readByKey(keyOf("https://s3-imfile.feishucdn.com/page.html")), null, "text/html MUST be rejected");
    assert.equal(await secProxy.readByKey(keyOf("https://s3-imfile.feishucdn.com/huge.png")), null, "chunked >512KiB stream MUST be rejected");
    assert.equal(streamCancelled, true, "chunked oversized stream MUST cancel reader immediately");
    assert.ok(streamChunksRead <= 10, `must stop reading right after exceeding 512KiB (read ${streamChunksRead} chunks)`);
  });
});
