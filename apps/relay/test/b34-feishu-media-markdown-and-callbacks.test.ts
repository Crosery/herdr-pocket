import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  FeishuApiClient,
  FeishuBridgeManager,
  formatFeishuPlainText,
} from "../src/assistant/feishuBridge.ts";
import {
  FEISHU_MAX_INBOUND_IMAGE_BYTES,
  handleFeishuCardActionEvent,
} from "../src/assistant/feishuMediaAndFormat.ts";
import { FeishuBindingStore } from "../src/assistant/feishuBindingStore.ts";
import { FeishuScenarioCoordinator } from "../src/assistant/feishuScenario.ts";
import { draftPhoneReply } from "../src/assistant/phoneReply.ts";
import { executeChannelReply } from "../src/assistant/phoneChannelReply.ts";
import type { FeishuConnectorSecret } from "../src/assistant/configContract.ts";
import type { Llm, LlmRequest } from "../src/assistant/llmTypes.ts";

// Minimal valid 1x1 PNG binary payload (real PNG header + chunks).
const SAMPLE_PNG_BYTES = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082",
  "hex",
);

test("FeishuApiClient.downloadMessageResource validates size, MIME, and retries expired tenant token", async () => {
  let tokenFetches = 0;
  let resourceAttempts = 0;
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("/tenant_access_token/internal")) {
      tokenFetches += 1;
      return new Response(JSON.stringify({ code: 0, tenant_access_token: `tok_${tokenFetches}`, expire: 7200 }), { status: 200 });
    }
    if (url.includes("img_retry")) {
      resourceAttempts += 1;
      if (resourceAttempts === 1) {
        return new Response(JSON.stringify({ code: 99991663, msg: "token expired" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(SAMPLE_PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } });
    }
    if (url.includes("img_huge")) {
      return new Response(SAMPLE_PNG_BYTES, {
        status: 200,
        headers: { "content-type": "image/png", "content-length": String(FEISHU_MAX_INBOUND_IMAGE_BYTES + 1024) },
      });
    }
    if (url.includes("img_bad_mime")) {
      return new Response(Buffer.from("NOT_AN_IMAGE_BINARY"), {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    }
    return new Response("not found", { status: 404 });
  };

  const api = new FeishuApiClient({
    appId: "cli_1234567890abcdef",
    appSecret: "secret_placeholder_12345",
    region: "feishu",
    baseUrlOverride: "https://open.feishu.example.test",
    fetchImpl: fakeFetch,
  });

  const okRes = await api.downloadMessageResource("om_1", "img_retry", "image");
  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.equal(okRes.mimeType, "image/png");
    assert.equal(okRes.data, SAMPLE_PNG_BYTES.toString("base64"));
    assert.equal(okRes.sizeBytes, SAMPLE_PNG_BYTES.byteLength);
  }
  assert.equal(tokenFetches, 2);

  const hugeRes = await api.downloadMessageResource("om_1", "img_huge", "image");
  assert.equal(hugeRes.ok, false);
  if (!hugeRes.ok) assert.equal(hugeRes.errorCode, "resource_too_large");

  const badMimeRes = await api.downloadMessageResource("om_1", "img_bad_mime", "image");
  assert.equal(badMimeRes.ok, false);
  if (!badMimeRes.ok) assert.equal(badMimeRes.errorCode, "unsupported_mime");
});

test("Inbound Feishu image hydrates real base64 image ContentBlock into draftPhoneReply LLM", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const bindingStore = new FeishuBindingStore(db);
    const created = bindingStore.createBinding({
      authDomain: "feishu:default",
      targetKind: "main",
      botGenerationUid: "main",
      connectorId: "feishu_img_1",
      region: "feishu",
      appId: "cli_1234567890abcdef",
      botOpenId: "ou_bot_img",
      feishuName: "小助",
      groupMsgCapability: "unknown",
      requestedScopes: [],
      defaultScenario: "owner_dm",
      pureLlmReplyEnabled: false,
      botToBotThreadEnabled: false,
      maxBotChainDepth: 2,
      status: "pending",
    });
    bindingStore.activateBinding(created.bindingId, created.bindingVersion, "main");

    let capturedImages: ReadonlyArray<{ mimeType: string; data: string }> | undefined;
    let capturedPromptText = "";
    let llmReceivedImageBlock = false;
    const sentReplies: string[] = [];

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/tenant_access_token/internal")) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: "tok_img", expire: 7200 }), { status: 200 });
      }
      if (url.includes("/resources/img_key_vision")) {
        return new Response(SAMPLE_PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } });
      }
      if (url.includes("/reactions")) {
        return new Response(JSON.stringify({ code: 0, data: { reaction_id: "r_1" } }), { status: 200 });
      }
      if (url.includes("/reply")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { content?: string };
        const parsed = JSON.parse(body.content ?? "{}") as { text?: string };
        sentReplies.push(parsed.text ?? "");
        return new Response(JSON.stringify({ code: 0, data: { message_id: "om_reply_vision" } }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
    };

    const api = new FeishuApiClient({
      appId: "cli_1234567890abcdef",
      appSecret: "secret_placeholder_12345",
      region: "feishu",
      baseUrlOverride: "https://open.feishu.example.test",
      fetchImpl: fakeFetch,
    });

    const llm: Llm = async (req: LlmRequest) => {
      const userMsg = req.messages.at(-1);
      if (Array.isArray(userMsg?.content)) {
        llmReceivedImageBlock = userMsg.content.some(
          (b) => b.type === "image" && b.mimeType === "image/png" && b.data === SAMPLE_PNG_BYTES.toString("base64"),
        );
      }
      return {
        model: "vision-test",
        stopReason: "end_turn",
        content: [{ type: "text", text: "图片收到了，是一张 1x1 像素的 PNG 示例图。" }],
      };
    };

    const coordinator = new FeishuScenarioCoordinator({
      store: bindingStore,
      feishuBridge: { getApiClient: () => api } as unknown as FeishuBridgeManager,
      socialProvisioner: { cancelByTarget: () => {} } as never,
      getConnectorSecret: () => null,
      saveConnectorSecret: () => {},
      getMainAssistantInfo: () => ({ name: "小助" }),
      updateMainAssistantName: () => {},
      getProjectBot: () => null,
      getProjectBotGenerationUid: () => null,
      updateProjectBotName: () => {},
      resolveArbiterLlm: () => null,
      onAskMainOwnerDm: async (req) => {
        capturedImages = req.inboundImages;
        capturedPromptText = req.text;
        return draftPhoneReply({
          assistantName: "小助",
          llm,
          origin: {
            channel: "feishu",
            chatType: "dm",
            senderId: req.senderOpenId,
            threadId: req.chatId,
            externalMessageId: req.messageId,
            connectorId: req.connectorId,
            channelLabel: "飞书",
            direction: "inbound",
          },
          boundary: {
            partitionKey: { assistantId: "main", bindingId: "fb_img", channel: "feishu", connectorId: req.connectorId, roomOrThreadId: req.chatId, contactScope: "owner_dm" },
            currentInbound: { text: req.text, origin: { channel: "feishu", chatType: "dm", direction: "inbound" }, createdAt: Date.now() },
          },
          partitionId: "part_vision",
          signal: new AbortController().signal,
          inboundImages: req.inboundImages,
          maxTokens: 256,
        });
      },
    });

    const handled = coordinator.handleBridgeInbound({
      connectorId: "feishu_img_1",
      region: "feishu",
      appId: "cli_1234567890abcdef",
      botOpenId: "ou_bot_img",
      botName: "小助",
      ownerOpenId: "ou_owner_img",
      eventType: "im.message.receive_v1",
      payload: {
        header: { app_id: "cli_1234567890abcdef" },
        sender: { sender_type: "user", sender_id: { open_id: "ou_owner_img" } },
        message: {
          message_id: "om_img_in_1",
          chat_id: "oc_dm_img",
          chat_type: "p2p",
          message_type: "image",
          content: JSON.stringify({ image_key: "img_key_vision" }),
        },
      },
      api,
      markInbound: () => {},
      markOutbound: () => {},
    });
    assert.equal(handled, true);
    await new Promise((r) => setImmediate(r));
    await coordinator.waitIdle();
    coordinator.close();

    assert.equal(capturedImages?.length, 1);
    assert.equal(capturedImages?.[0]?.mimeType, "image/png");
    assert.match(capturedPromptText, /已附带 1 张飞书图片内容/);
    assert.equal(llmReceivedImageBlock, true);
    assert.equal(sentReplies.length, 1);
    assert.match(sentReplies[0]!, /PNG/);
  } finally {
    db.close();
  }
});

test("Outbound Feishu image upload/send works end-to-end and phoneChannelReply keeps non-Feishu/non-image fail-closed", async () => {
  const uploadedForms: string[] = [];
  const sentMessages: Array<{ msg_type: string; content: Record<string, unknown> }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("/tenant_access_token/internal")) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: "tok_out", expire: 7200 }), { status: 200 });
    }
    if (url.includes("/open-apis/im/v1/images")) {
      uploadedForms.push(init?.body instanceof FormData ? String(init.body.get("image_type") ?? "") : "not-form");
      return new Response(JSON.stringify({ code: 0, data: { image_key: "img_v3_uploaded_1" } }), { status: 200 });
    }
    if (url.includes("/open-apis/im/v1/messages")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { msg_type: string; content: string };
      sentMessages.push({ msg_type: body.msg_type, content: JSON.parse(body.content) as Record<string, unknown> });
      return new Response(JSON.stringify({ code: 0, data: { message_id: `om_out_${sentMessages.length}` } }), { status: 200 });
    }
    return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
  };

  const secret: FeishuConnectorSecret = {
    kind: "feishu",
    region: "feishu",
    appId: "cli_1234567890abcdef",
    appSecret: "secret_placeholder_12345",
    ownerOpenId: "ou_owner_1",
  };
  const bridge = new FeishuBridgeManager({
    getSecret: () => secret,
    saveSecret: () => {},
    askAssistant: async () => "",
    baseUrlOverride: "https://open.feishu.example.test",
    fetchImpl: fakeFetch,
    webSocketFactory: () => ({ once() {}, off() {}, on() {}, removeAllListeners() {}, terminate() {} } as never),
  });
  bridge.sync([{ id: "feishu_1", kind: "feishu", label: "飞书", endpoint: "feishu://cli_1234567890abcdef", enabled: true }]);

  const outRes = await bridge.sendOutbound({
    connectorId: "feishu_1",
    threadId: "oc_group_1",
    chatType: "group",
    humanConfirmed: true,
    text: "### 报表摘要\n**完成率**：100%",
    media: [{ kind: "image", mimeType: "image/png", bytes: SAMPLE_PNG_BYTES, label: "report.png" }],
  });
  bridge.close();

  assert.equal(outRes.ok, true);
  assert.equal(outRes.sentChunks, 2);
  assert.equal(outRes.totalChunks, 2);
  assert.deepEqual(uploadedForms, ["message"]);
  assert.equal(sentMessages.length, 2);
  assert.equal(sentMessages[0]?.msg_type, "text");
  assert.equal(sentMessages[0]?.content.text, "【报表摘要】\n完成率：100%");
  assert.equal(sentMessages[1]?.msg_type, "image");
  assert.equal(sentMessages[1]?.content.image_key, "img_v3_uploaded_1");

  // Verify phoneChannelReply allows Feishu managed-phone image delivery while rejecting non-image and other channels.
  const recordedPhoneMessages: unknown[] = [];
  const sampleAssetId = "med_0123456789abcdef01234567";
  const makeRuntime = (kind: "image" | "audio") => ({
    mediaStore: {
      readForDownload: () => ({
        bytes: SAMPLE_PNG_BYTES,
        record: {
          assetId: sampleAssetId,
          url: `/v1/assistant/media/${sampleAssetId}`,
          kind,
          mimeType: kind === "image" ? "image/png" : "audio/mpeg",
          bytes: SAMPLE_PNG_BYTES.byteLength,
          label: kind === "image" ? "chart.png" : "voice.mp3",
          tags: [],
        },
      }),
    },
  });
  const makeAppPhone = (channel: "feishu" | "wechat") => ({
    managesChannel: (ch: string) => ch === channel,
    route: () => ({
      threadId: "th_1",
      bindingId: "fb_1",
      connectorId: `${channel}_1`,
      roomId: "ou_owner_dm_1",
      targetRoomId: "ou_owner_dm_1",
      chatType: "dm" as const,
      title: "主人",
      confirmed: true,
      replyInThread: false,
      replyToMessageId: undefined,
      externalThreadId: undefined,
    }),
    context: { phone: { store: { recordMessage: (m: unknown) => { recordedPhoneMessages.push(m); } } } },
  });
  const gateway = {
    sendChannelReply: async () => ({
      status: "sent",
      mirroredItem: { text: "图发过去了", origin: { externalMessageId: "om_img_sent" } },
    }),
  };

  const feishuOk = await executeChannelReply(
    "reply_feishu_dm",
    { text: "图发过去了", mediaAssetId: sampleAssetId },
    { appPhone: makeAppPhone("feishu") as never, senderRole: "owner" },
    gateway as never,
    undefined,
    makeRuntime("image") as never,
  );
  assert.match(feishuOk.out, /已回复飞书私聊/);
  assert.equal(recordedPhoneMessages.length, 1);

  await assert.rejects(
    () => executeChannelReply(
      "reply_feishu_dm",
      { text: "语音", mediaAssetId: sampleAssetId },
      { appPhone: makeAppPhone("feishu") as never, senderRole: "owner" },
      gateway as never,
      undefined,
      makeRuntime("audio") as never,
    ),
    /暂不能核实媒体投递/,
  );

  await assert.rejects(
    () => executeChannelReply(
      "reply_wechat",
      { text: "图", mediaAssetId: sampleAssetId },
      { appPhone: makeAppPhone("wechat") as never, senderRole: "owner" },
      gateway as never,
      undefined,
      makeRuntime("image") as never,
    ),
    /暂不能核实媒体投递/,
  );
});

test("formatFeishuPlainText cleans Markdown syntax cleanly without altering ordinary plain text", () => {
  const plain = "今天下午三点在 B302 开评审会，记得带测试报告。";
  assert.equal(formatFeishuPlainText(plain), plain);

  const md = [
    "### 本周进度",
    "- **构建**：已通过 `pnpm verify:fast`",
    "- ~~旧方案~~ 已替换为 [文档](https://pocket.example.com/docs)",
    "",
    "| 模块 | 状态 |",
    "| --- | --- |",
    "| Relay | 正常 |",
    "| Hostd | 待升级 |",
    "",
    "```ts",
    "const ok = true;",
    "```",
  ].join("\n");
  const formatted = formatFeishuPlainText(md);
  assert.ok(!formatted.includes("**"));
  assert.ok(!formatted.includes("```"));
  assert.ok(!formatted.includes("###"));
  assert.ok(!formatted.includes("~~"));
  assert.match(formatted, /【本周进度】/);
  assert.match(formatted, /• 构建：已通过 pnpm verify:fast/);
  assert.match(formatted, /文档 \(https:\/\/pocket\.example\.com\/docs\)/);
  assert.match(formatted, /• 模块：Relay \| 状态：正常/);
  assert.match(formatted, /const ok = true;/);
});

test("card.action.trigger is explicitly logged, routed, and returns valid Feishu toast ACK even with scenario interceptor", async () => {
  const events: Array<{ level: string; msg: string; data?: Record<string, unknown> }> = [];
  const routedActions: Array<{ connectorId: string; actionKind?: unknown }> = [];

  const directResp = await handleFeishuCardActionEvent({
    connectorId: "feishu_1",
    payload: {
      operator: { open_id: "ou_owner_1" },
      context: { open_message_id: "om_card_1", open_chat_id: "oc_group_1" },
      action: { tag: "button", value: { action: "approve_reply", approvalId: "ap_1" } },
    },
    onEvent: (level, msg, data) => events.push({ level, msg, data }),
    onRouteAction: (summary) => {
      routedActions.push({ connectorId: "feishu_1", actionKind: summary.actionValue?.action });
      return { toast: { type: "success", content: "已确认执行" } };
    },
  });
  assert.deepEqual(directResp, { toast: { type: "success", content: "已确认执行" } });
  assert.equal(routedActions.length, 1);
  assert.ok(events.some((e) => e.msg.includes("card.action.trigger")));

  // Verify FeishuBridgeManager + FeishuScenarioCoordinator do NOT swallow card.action.trigger.
  const db = new DatabaseSync(":memory:");
  try {
    const bindingStore = new FeishuBindingStore(db);
    const created = bindingStore.createBinding({
      authDomain: "feishu:default",
      targetKind: "main",
      botGenerationUid: "main",
      connectorId: "feishu_card_1",
      region: "feishu",
      appId: "cli_1234567890abcdef",
      botOpenId: "ou_bot",
      feishuName: "小助",
      groupMsgCapability: "unknown",
      requestedScopes: [],
      defaultScenario: "owner_dm",
      pureLlmReplyEnabled: false,
      botToBotThreadEnabled: false,
      maxBotChainDepth: 2,
      status: "pending",
    });
    bindingStore.activateBinding(created.bindingId, created.bindingVersion, "main");

    const secret: FeishuConnectorSecret = {
      kind: "feishu",
      region: "feishu",
      appId: "cli_1234567890abcdef",
      appSecret: "secret_placeholder_12345",
      ownerOpenId: "ou_owner_1",
    };
    const bridgeEvents: string[] = [];
    let coordinator!: FeishuScenarioCoordinator;
    const bridge = new FeishuBridgeManager({
      getSecret: () => secret,
      saveSecret: () => {},
      interceptInboundEvent: (ctx) => coordinator.handleBridgeInbound(ctx),
      askAssistant: async () => "",
      onEvent: (_l, msg) => bridgeEvents.push(msg),
      webSocketFactory: () => ({ once() {}, off() {}, on() {}, removeAllListeners() {}, terminate() {} } as never),
    });
    coordinator = new FeishuScenarioCoordinator({
      store: bindingStore,
      feishuBridge: bridge,
      socialProvisioner: { cancelByTarget: () => {} } as never,
      getConnectorSecret: () => secret,
      saveConnectorSecret: () => {},
      getMainAssistantInfo: () => ({ name: "小助" }),
      updateMainAssistantName: () => {},
      getProjectBot: () => null,
      getProjectBotGenerationUid: () => null,
      updateProjectBotName: () => {},
      resolveArbiterLlm: () => null,
      onEvent: (_l, msg) => bridgeEvents.push(msg),
    });
    bridge.sync([{ id: "feishu_card_1", kind: "feishu", label: "飞书", endpoint: "feishu://cli_1234567890abcdef", enabled: true }]);

    const ack = await bridge.handleFeishuEvent("feishu_card_1", "card.action.trigger", {
      header: { app_id: "cli_1234567890abcdef" },
      operator: { open_id: "ou_owner_1" },
      context: { open_message_id: "om_card_2", open_chat_id: "oc_1" },
      action: { tag: "button", value: { action: "dismiss" } },
    });
    bridge.close();
    coordinator.close();

    assert.equal(ack?.toast.type, "info");
    assert.ok(ack?.toast.content.includes("已收到"));
    assert.ok(bridgeEvents.some((m) => m.includes("card.action.trigger")));
  } finally {
    db.close();
  }
});

test("connector_feishu_user_query falls back to bot listChats for chats and returns actionable authGuidance without OAuth", async () => {
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("/tenant_access_token/internal")) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: "tok_bot", expire: 7200 }), { status: 200 });
    }
    if (url.includes("/open-apis/im/v1/chats")) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: { items: [{ chat_id: "oc_group_alpha", name: "产品评审群", member_count: 12 }] },
        }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
  };
  const secret: FeishuConnectorSecret = {
    kind: "feishu",
    region: "feishu",
    appId: "cli_1234567890abcdef",
    appSecret: "secret_placeholder_12345",
    ownerOpenId: "ou_owner_1",
  };
  const bridge = new FeishuBridgeManager({
    getSecret: () => secret,
    saveSecret: () => {},
    getUserAccessToken: async () => null,
    getUserOAuthUrl: () => "https://pocket.example.com/feishu/oauth/start",
    askAssistant: async () => "",
    baseUrlOverride: "https://open.feishu.example.test",
    fetchImpl: fakeFetch,
    webSocketFactory: () => ({ once() {}, off() {}, on() {}, removeAllListeners() {}, terminate() {} } as never),
  });
  bridge.sync([{ id: "feishu_oauth_1", kind: "feishu", label: "飞书", endpoint: "feishu://cli_1234567890abcdef", enabled: true }]);

  const chatsRes = await bridge.queryUserReadOnly({ connectorId: "feishu_oauth_1", resource: "chats" });
  assert.equal(chatsRes.ok, true);
  assert.equal(chatsRes.source, "bot_fallback");
  assert.equal(chatsRes.items?.length, 1);
  assert.match(chatsRes.authGuidance ?? "", /https:\/\/pocket\.example\.com\/feishu\/oauth\/start/);

  const messagesRes = await bridge.queryUserReadOnly({ connectorId: "feishu_oauth_1", resource: "messages", chatId: "oc_group_alpha" });
  assert.equal(messagesRes.ok, false);
  assert.equal(messagesRes.errorCode, "user_oauth_required");
  assert.equal(messagesRes.authUrl, "https://pocket.example.com/feishu/oauth/start");
  assert.match(messagesRes.authGuidance ?? "", /授权链接/);

  bridge.close();
});
