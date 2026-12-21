/**
 * Permanent regression suite for Track 1 (v0.3.46-beta.4):
 * - Protocol origin hygiene (`isOpaqueProtocolSender`, `stripRedundantChannelPrefix`, `sanitizeAssistantOrigin`)
 * - All 5 IM bridges (WeChat, Feishu, QQ, WeCom, DingTalk) zero opaque ID / `m.wechat` leak on owner DMs
 * - `Assistant.askFromChannel` / `ingestChannelMessage` clean stored text (0 baked `[微信]` prefix, 0 opaque sender)
 * - `WechatBridgeManager` immediate `connecting -> connected` transitions on HTTP response headers,
 *   inbound message delivery, and long-poll keepalive timeout with `onStateChanged()` emission.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  QR_COMPLETE_AUTO_RETURN_MS,
  isOpaqueProtocolSender,
  isSocialProvisionCompleteStatus,
  sanitizeAssistantOrigin,
  stripRedundantChannelPrefix,
  type AssistantConnectorConfig,
  type AssistantOrigin,
} from "@herdr-pocket/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import { ConfigStore, Sealer } from "../src/assistant/configstore.ts";
import { DingtalkBridgeManager } from "../src/assistant/dingtalkBridge.ts";
import { FeishuBridgeManager } from "../src/assistant/feishuBridge.ts";
import { QqBridgeManager } from "../src/assistant/qqBridge.ts";
import { WechatBridgeManager } from "../src/assistant/wechatBridge.ts";
import { WecomBridgeManager } from "../src/assistant/wecomBridge.ts";
import { Store } from "../src/store.ts";

const WAIT_CONDITION_TIMEOUT_MS = 5_000;
const WAIT_POLL_STEP_MS = 15;
const RECONNECT_FAST_MS = 25;
const BACKOFF_SAMPLE_COUNT = 4;
const LONG_POLL_KEEPALIVE_TEST_MS = 120;
const PROBE_FAST_TIMEOUT_MS = 300;
const EXPECTED_QR_AUTO_RETURN_MS = 1_200;

async function waitFor(pred: () => boolean, timeoutMs = WAIT_CONDITION_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, WAIT_POLL_STEP_MS));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function createTempRelayEnv(prefix: string) {
  const dir = mkdtempSync(join(os.tmpdir(), prefix));
  const dbPath = join(dir, "relay.db");
  const store = new Store(dbPath);
  const sealer = new Sealer(`${dbPath}.key`);
  const config = new ConfigStore(store, sealer, { targets: [] });
  return {
    dir,
    store,
    config,
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("Track 1 Protocol: isOpaqueProtocolSender, stripRedundantChannelPrefix & QR constants", () => {
  it("blocks opaque protocol suffixes, raw IDs, and 8-char hex tails while preserving human display nicknames", () => {
    const opaqueSamples = [
      "m.wechat",
      "im.wechat",
      "@im.wechat",
      "wxid_abc123456@im.wechat",
      "558899@chatroom",
      "user_ext@openim",
      "$:LWCP_v1:$token12345",
      "wxid_owner_8899",
      "wx_bar_mgr",
      "ou_9a8b7c6d5e4f",
      "oc_778899aabbcc",
      "on_12345678",
      "om_abcdef12",
      "gid:7766",
      "group:9988",
      "room_01",
      "cid-abc123",
      "uid_8899",
      "staff_01",
      "corp_acme",
      "ext:42",
      "oAbCdEfGhIjKlMnOpQrStUvWxYzA",
      "a1b2c3d4",
      "9f884a33",
      "deadbeefcafebabe",
      "102998877",
      "feishu-dm:ou_123456",
      "wechat:wx_9911",
      "_8899abcd",
      "550e8400-e29b-41d4-a716-446655440000",
      "qq_owner_openid_88",
      "user987654",
      "x9k2m7p4",
    ];
    for (const sample of opaqueSamples) {
      assert.equal(
        isOpaqueProtocolSender(sample),
        true,
        `expected opaque protocol sender to be blocked: ${sample}`,
      );
    }

    const humanSamples = [
      "酒馆店长",
      "张三",
      "李四",
      "同事A",
      "值班飞书",
      "Alice",
      "Alice123",
      "David2024",
      "Zhang888",
      "DeadBeef",
      "cafebabe",
      "@alice",
      "Bob Chen",
      "Dr. Lee",
      "小羊",
    ];
    for (const name of humanSamples) {
      assert.equal(
        isOpaqueProtocolSender(name),
        false,
        `expected real human display nickname to pass: ${name}`,
      );
    }

    assert.equal(isOpaqueProtocolSender(undefined), false);
    assert.equal(isOpaqueProtocolSender(""), false);

    // sanitizeAssistantOrigin strips opaque sender while keeping senderId and human sender
    const sanitizedOpaque = sanitizeAssistantOrigin({
      channel: "wechat",
      chatType: "dm",
      sender: "m.wechat",
      senderId: "wxid_owner@im.wechat",
    });
    assert.equal(sanitizedOpaque?.sender, undefined);
    assert.equal(sanitizedOpaque?.senderId, "wxid_owner@im.wechat");

    const sanitizedHuman = sanitizeAssistantOrigin({
      channel: "wechat",
      chatType: "group",
      sender: "张三",
      senderId: "wxid_zhangsan@im.wechat",
    });
    assert.equal(sanitizedHuman?.sender, "张三");
    assert.equal(sanitizedHuman?.senderId, "wxid_zhangsan@im.wechat");
  });

  it("strips historical and new channel prefixes cleanly without mutating default App messages", () => {
    assert.equal(
      stripRedundantChannelPrefix("[微信] 你好", { channel: "wechat" }),
      "你好",
    );
    assert.equal(
      stripRedundantChannelPrefix("[微信]\n你好", { channel: "wechat" }),
      "你好",
    );
    assert.equal(
      stripRedundantChannelPrefix("[微信]\r\n你好", { channel: "wechat" }),
      "你好",
    );
    assert.equal(
      stripRedundantChannelPrefix("[微信]\n第一行\n第二行", { channel: "wechat" }),
      "第一行\n第二行",
    );
    assert.equal(
      stripRedundantChannelPrefix("[微信] 第一行\n第二行", { channel: "wechat" }),
      "第一行\n第二行",
    );
    assert.equal(
      stripRedundantChannelPrefix("【微信】早安", { channel: "wechat" }),
      "早安",
    );
    assert.equal(
      stripRedundantChannelPrefix("[微信主号] 在吗", { channel: "wechat", channelLabel: "微信主号" }),
      "在吗",
    );
    assert.equal(
      stripRedundantChannelPrefix("[QQ] 帮我查进度", { channel: "qq" }),
      "帮我查进度",
    );
    assert.equal(
      stripRedundantChannelPrefix("[飞书] 查日历", { channel: "feishu" }),
      "查日历",
    );
    assert.equal(
      stripRedundantChannelPrefix("[Lark] sync status", { channel: "feishu", channelLabel: "Lark" }),
      "sync status",
    );
    assert.equal(
      stripRedundantChannelPrefix("[企业微信] 审批完成", { channel: "wecom" }),
      "审批完成",
    );
    assert.equal(
      stripRedundantChannelPrefix("[企微] 收到", { channel: "wecom" }),
      "收到",
    );
    assert.equal(
      stripRedundantChannelPrefix("[钉钉] 已处理", { channel: "dingtalk" }),
      "已处理",
    );

    // App messages and bracket-only messages are preserved verbatim
    assert.equal(
      stripRedundantChannelPrefix("[微信] 帮我写段文案", { channel: "app" }),
      "[微信] 帮我写段文案",
    );
    assert.equal(
      stripRedundantChannelPrefix("[微信] 帮我写段文案", undefined),
      "[微信] 帮我写段文案",
    );
    assert.equal(
      stripRedundantChannelPrefix("[微信]", { channel: "wechat" }),
      "[微信]",
    );

    assert.equal(QR_COMPLETE_AUTO_RETURN_MS, EXPECTED_QR_AUTO_RETURN_MS);
    assert.equal(isSocialProvisionCompleteStatus("connected"), true);
    assert.equal(isSocialProvisionCompleteStatus("completed"), true);
    assert.equal(isSocialProvisionCompleteStatus("pending"), false);
  });
});

describe("Track 1 Relay: 5-bridge zero raw ID leak, clean askFromChannel text, and WeChat liveState transitions", () => {
  it("WeChat, Feishu, QQ, WeCom, and DingTalk bridges NEVER put m.wechat or raw ID slices into origin.sender", async () => {
    const env = createTempRelayEnv("hp-t1-bridges-");
    try {
      const captured: {
        wechat: AssistantOrigin[];
        feishu: AssistantOrigin[];
        qq: AssistantOrigin[];
        wecom: AssistantOrigin[];
        dingtalk: AssistantOrigin[];
      } = {
        wechat: [],
        feishu: [],
        qq: [],
        wecom: [],
        dingtalk: [],
      };

      // 1. WeChat owner DM (`wxid_owner@im.wechat` -> MUST NOT leak `m.wechat`)
      const wxBridge = new WechatBridgeManager({
        getSecret: (id) => env.config.getConnectorSecret(id),
        saveSecret: (id, sec, actor) => env.config.setConnectorSecret(id, sec, actor),
        fetchImpl: async () => new Response(JSON.stringify({ errcode: 0, ret: 0 }), { status: 200 }),
        askAssistant: async (req) => {
          captured.wechat.push(req.origin);
          return "收到";
        },
      });
      const wxConn: AssistantConnectorConfig = {
        id: "c_wx",
        kind: "wechat",
        role: "im",
        label: "微信",
        enabled: true,
        endpoint: "https://ilinkai.weixin.qq.com",
      };
      env.config.setConnectorSecret(
        wxConn.id,
        {
          kind: "wechat",
          botToken: "tok_wx_test",
          baseUrl: "https://ilinkai.weixin.qq.com",
          ownerIlinkId: "wxid_owner_8899@im.wechat",
          lastContextToken: "ctx_wx_1",
        },
        "test",
      );
      wxBridge.sync([wxConn]);
      await wxBridge.handleWechatMessage(wxConn.id, {
        message_id: "wx_msg_1",
        message_type: 1,
        from_user_id: "wxid_owner_8899@im.wechat",
        context_token: "ctx_wx_1",
        item_list: [{ type: 1, text_item: { text: "你好" } }],
      });
      await waitFor(() => captured.wechat.length === 1);
      assert.equal(captured.wechat[0]!.sender, undefined, "WeChat owner DM must never set origin.sender (0 m.wechat leak)");
      assert.equal(captured.wechat[0]!.senderId, "wxid_owner_8899@im.wechat");
      wxBridge.close();

      // 2. Feishu owner DM (`ou_a1b2c3d4e5f6` -> MUST NOT leak 8-char slice)
      const fsBridge = new FeishuBridgeManager({
        getSecret: (id) => {
          const s = env.config.getConnectorSecret(id);
          return s?.kind === "feishu" ? s : null;
        },
        saveSecret: (id, sec, actor) => env.config.setConnectorSecret(id, sec, actor),
        askAssistant: async (req) => {
          if (req.origin) captured.feishu.push(req.origin);
          return "飞书收到";
        },
      });
      const fsConn: AssistantConnectorConfig = {
        id: "c_fs",
        kind: "feishu",
        role: "im",
        label: "飞书",
        enabled: true,
      };
      env.config.setConnectorSecret(
        fsConn.id,
        {
          kind: "feishu",
          region: "feishu",
          appId: "cli_test_app",
          appSecret: "sec_test_app",
          ownerOpenId: "ou_a1b2c3d4e5f6",
        },
        "test",
      );
      const fakeFsRuntime = {
        connectorId: fsConn.id,
        secret: {
          kind: "feishu" as const,
          region: "feishu" as const,
          appId: "cli_test_app",
          appSecret: "sec_test_app",
          ownerOpenId: "ou_a1b2c3d4e5f6",
        },
        api: {
          addReaction: async () => "r1",
          deleteReaction: async () => {},
          replyTextMessage: async () => {},
          sendTextMessage: async () => {},
        },
      };
      (fsBridge as unknown as { enqueueChatTurn: (rt: unknown, turn: unknown) => void }).enqueueChatTurn(
        fakeFsRuntime,
        {
          messageId: "om_fs_1",
          chatId: "oc_fs_dm_1",
          senderOpenId: "ou_a1b2c3d4e5f6",
          isGroup: false,
          text: "你好",
        },
      );
      await waitFor(() => captured.feishu.length === 1);
      assert.equal(captured.feishu[0]!.sender, undefined, "Feishu owner DM must never leak openId slice");
      assert.equal(captured.feishu[0]!.senderId, "ou_a1b2c3d4e5f6");
      fsBridge.close();

      // 3. QQ owner DM (`qq_open_a1b2c3d4` -> MUST NOT leak 8-char slice)
      const qqBridge = new QqBridgeManager({
        getSecret: (id) => env.config.getConnectorSecret(id),
        saveSecret: (id, sec, actor) => env.config.setConnectorSecret(id, sec, actor),
        fetchImpl: async () => new Response(JSON.stringify({ id: "qq_out_1" }), { status: 200 }),
        askAssistant: async (req) => {
          captured.qq.push(req.origin);
          return "QQ收到";
        },
      });
      const fakeQqRuntime = {
        connectorId: "c_qq",
        label: "QQ",
        passiveReplies: new Map(),
        api: {
          sendC2cText: async () => ({ id: "qq_out_1" }),
          sendGroupText: async () => ({ id: "qq_out_1" }),
        },
      };
      (qqBridge as unknown as { enqueueChatTurn: (rt: unknown, turn: unknown) => void }).enqueueChatTurn(
        fakeQqRuntime,
        {
          scope: "c2c",
          chatId: "qq_open_a1b2c3d4",
          senderOpenId: "qq_open_a1b2c3d4",
          messageId: "qq_m_1",
          isGroup: false,
          text: "你好",
          isOwner: true,
        },
      );
      await waitFor(() => captured.qq.length === 1);
      assert.equal(captured.qq[0]!.sender, undefined, "QQ owner DM must never leak senderOpenId slice");
      assert.equal(captured.qq[0]!.senderId, "qq_open_a1b2c3d4");
      qqBridge.close();

      // 4. WeCom: owner DM omits sender; group with human name preserves human name; group without name omits slice
      const wcBridge = new WecomBridgeManager({
        getSecret: (id) => env.config.getConnectorSecret(id),
        saveSecret: (id, sec, actor) => env.config.setConnectorSecret(id, sec, actor),
        askAssistant: async (req) => {
          captured.wecom.push(req.origin);
          return "企微收到";
        },
      });
      const fakeWcRuntime = {
        connectorId: "c_wc",
        label: "企业微信",
        ws: null,
        lastOutboundAt: undefined,
      };
      const wcEnqueue = (wcBridge as unknown as { enqueueChatTurn: (rt: unknown, turn: unknown) => void }).enqueueChatTurn.bind(wcBridge);
      wcEnqueue(fakeWcRuntime, {
        chatId: "wc_dm_1",
        reqId: "",
        senderUserId: "wc_owner_a1b2c3d4",
        senderName: "我自己",
        isGroup: false,
        isOwner: true,
        messageId: "wc_m_1",
        text: "主人私聊",
      });
      wcEnqueue(fakeWcRuntime, {
        chatId: "wc_grp_1",
        reqId: "",
        senderUserId: "wc_member_deadbeef",
        senderName: "张三",
        isGroup: true,
        isOwner: false,
        messageId: "wc_m_2",
        text: "群里你好",
      });
      wcEnqueue(fakeWcRuntime, {
        chatId: "wc_grp_2",
        reqId: "",
        senderUserId: "wc_member_99887766",
        isGroup: true,
        isOwner: false,
        messageId: "wc_m_3",
        text: "无昵称群消息",
      });
      await waitFor(() => captured.wecom.length === 3);
      assert.equal(captured.wecom[0]!.sender, undefined, "WeCom owner DM omits sender");
      assert.equal(captured.wecom[1]!.sender, "张三", "WeCom group preserves human senderName");
      assert.equal(captured.wecom[2]!.sender, undefined, "WeCom group without name never falls back to userId.slice(-8)");
      wcBridge.close();

      // 5. DingTalk: owner DM omits sender; group preserves real human name; opaque name omitted
      const dtBridge = new DingtalkBridgeManager({
        getSecret: (id) => env.config.getConnectorSecret(id),
        saveSecret: (id, sec, actor) => env.config.setConnectorSecret(id, sec, actor),
        askAssistant: async (req) => {
          captured.dingtalk.push(req.origin);
          return "钉钉收到";
        },
      });
      const fakeDtRuntime = {
        connectorId: "c_dt",
        label: "钉钉",
      };
      const dtEnqueue = (dtBridge as unknown as { enqueueChatTurn: (rt: unknown, turn: unknown) => void }).enqueueChatTurn.bind(dtBridge);
      dtEnqueue(fakeDtRuntime, {
        conversationId: "dt_dm_1",
        senderId: "dt_owner_a1b2c3d4",
        senderName: "老板",
        isGroup: false,
        isOwner: true,
        messageId: "dt_m_1",
        text: "钉钉私聊",
      });
      dtEnqueue(fakeDtRuntime, {
        conversationId: "dt_grp_1",
        senderId: "dt_member_11223344",
        senderName: "李四",
        isGroup: true,
        isOwner: false,
        messageId: "dt_m_2",
        text: "群消息",
      });
      dtEnqueue(fakeDtRuntime, {
        conversationId: "dt_grp_2",
        senderId: "dt_member_a1b2c3d4",
        senderName: "a1b2c3d4",
        isGroup: true,
        isOwner: false,
        messageId: "dt_m_3",
        text: "不透明昵称群消息",
      });
      await waitFor(() => captured.dingtalk.length === 3);
      assert.equal(captured.dingtalk[0]!.sender, undefined, "DingTalk owner DM omits sender");
      assert.equal(captured.dingtalk[1]!.sender, "李四", "DingTalk group preserves human name");
      assert.equal(captured.dingtalk[2]!.sender, undefined, "DingTalk rejects opaque hex senderName");
      dtBridge.close();
    } finally {
      env.cleanup();
    }
  });

  it("Assistant.askFromChannel & ingestChannelMessage store clean prose while messagesFromThread preserves multi-channel context for LLM replay", async () => {
    const env = createTempRelayEnv("hp-t1-assistant-");
    const observedHistories: Array<Array<{ role: string; content: string }>> = [];
    const asst = new Assistant({
      store: env.store,
      host: {
        devices: () => [],
        agents: () => [],
        toViewers: () => {},
        log: () => {},
        logs: () => [],
        call: (async () => ({})) as never,
      },
      llm: async (req) => {
        observedHistories.push(
          req.messages.map((m) => ({
            role: m.role,
            content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
          })),
        );
        return {
          model: "test-model",
          content: [{ type: "text" as const, text: "你好，我在呢。" }],
          stopReason: "end_turn",
        };
      },
    });

    try {
      await asst.ingestChannelMessage({
        text: "你好",
        origin: {
          channel: "wechat",
          chatType: "dm",
          sender: "m.wechat",
          senderId: "wxid_owner_8899@im.wechat",
          threadId: "wxid_owner_8899@im.wechat",
          channelLabel: "微信",
          direction: "inbound",
        },
        senderRole: "owner",
        flushImmediately: true,
      });

      const itemsAfterOwner = asst.state().items;
      const userOwnerItem = itemsAfterOwner.find((it) => it.role === "user");
      const asstOwnerItem = itemsAfterOwner.find((it) => it.role === "assistant");
      assert.ok(userOwnerItem, "expected stored user item");
      assert.ok(asstOwnerItem, "expected stored assistant reply item");
      assert.equal(userOwnerItem.text, "你好", "askFromChannel must store clean prose with ZERO [微信] prefix");
      assert.equal(userOwnerItem.origin?.sender, undefined, "owner DM stored origin must have ZERO m.wechat / senderId leak");
      assert.equal(userOwnerItem.origin?.channel, "wechat");
      assert.equal(asstOwnerItem.origin?.direction, "outbound_reply");
      assert.equal(asstOwnerItem.origin?.sender, undefined);
      assert.deepEqual(asstOwnerItem.origin?.deliveredChannels, ["wechat"]);

      // Turn 2: Group message with real human sender and redundant bracket + newline prefix
      await asst.askFromChannel({
        channel: "飞书",
        text: "[飞书]\n今晚七点核对菜单",
        origin: {
          channel: "feishu",
          chatType: "group",
          sender: "张三",
          senderId: "ou_zs_123456",
          threadId: "oc_group_01",
        },
        senderRole: "external",
      });
      const groupUserItem = asst.state().items.filter((it) => it.role === "user").at(-1);
      assert.ok(groupUserItem);
      assert.equal(groupUserItem.text, "今晚七点核对菜单");
      assert.equal(groupUserItem.origin?.sender, "张三");
      assert.equal(groupUserItem.origin?.chatType, "group");

      // Turn 3: App follow-up verifies LLM history preserves prior cross-channel & external sender attribution cleanly
      asst.say("刚才是谁说要核对菜单？");
      await (asst as unknown as { chain: Promise<unknown> }).chain;

      const latestHistory = observedHistories.at(-1);
      assert.ok(latestHistory, "expected LLM turn history");
      const userLines = latestHistory.filter((m) => m.role === "user").map((m) => m.content);
      assert.ok(
        userLines.some((line) => line.startsWith("[微信] 你好") && !line.includes("[微信] [微信]")),
        `LLM replay must include WeChat attribution without double prefix, got=${JSON.stringify(userLines)}`,
      );
      assert.ok(
        userLines.some((line) => line.startsWith("[飞书群 · 张三] 今晚七点核对菜单") && !line.includes("[飞书] [飞书]")),
        `LLM replay must include Feishu group + human sender attribution, got=${JSON.stringify(userLines)}`,
      );
      assert.ok(
        userLines.some((line) => line.includes("刚才是谁说要核对菜单？") && !line.startsWith("[Herdr Pocket]")),
        `Default App turn must stay unprefixed in LLM history, got=${JSON.stringify(userLines)}`,
      );
    } finally {
      asst.close();
      env.cleanup();
    }
  });

  it("WechatBridgeManager verifies errcode/ret before marking connected: 0 false connected on HTTP 200 {-14} or {500} + real exponential backoff + inbound/keepalive transitions", async () => {
    const env = createTempRelayEnv("hp-t1-wx-live-");
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/ilink/bot/getupdates") {
        res.end(JSON.stringify({ errcode: 0, ret: 0, get_updates_buf: "buf_ok_1", msgs: [] }));
        return;
      }
      res.end(JSON.stringify({ errcode: 0, ret: 0 }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const conn: AssistantConnectorConfig = {
      id: "conn_wx_live_check",
      kind: "wechat",
      role: "im",
      label: "微信主号",
      enabled: true,
      endpoint: "https://ilinkai.weixin.qq.com",
    };
    env.config.setConnectorSecret(
      conn.id,
      {
        kind: "wechat",
        botToken: "tok_live_1",
        baseUrl: "https://ilinkai.weixin.qq.com",
        ownerIlinkId: "wxid_owner@im.wechat",
        lastContextToken: "ctx_live_1",
      },
      "test",
    );

    // Case A: Verified HTTP 200 {errcode:0, ret:0} transitions connecting -> connected
    let okStateChangedCount = 0;
    const okBridge = new WechatBridgeManager({
      getSecret: (id) => env.config.getConnectorSecret(id),
      saveSecret: (id, sec, actor) => env.config.setConnectorSecret(id, sec, actor),
      baseUrlOverride: baseUrl,
      reconnectBaseMs: RECONNECT_FAST_MS,
      probeTimeoutMs: PROBE_FAST_TIMEOUT_MS,
      onStateChanged: () => {
        okStateChangedCount += 1;
      },
      askAssistant: async () => "ok",
    });

    // Case B (P0-1): HTTP 200 {errcode: -14} MUST emit 0 connected states and go straight to expired
    const expiredObservedStates: string[] = [];
    const expiredBridge = new WechatBridgeManager({
      getSecret: (id) => env.config.getConnectorSecret(id),
      saveSecret: (id, sec, actor) => env.config.setConnectorSecret(id, sec, actor),
      reconnectBaseMs: RECONNECT_FAST_MS,
      expiredRetryDelayMs: 60_000,
      fetchImpl: async () =>
        new Response(JSON.stringify({ errcode: -14, errmsg: "session expired" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      onStateChanged: () => {
        expiredObservedStates.push(expiredBridge.enrichConnector(conn).liveState ?? "unknown");
      },
      askAssistant: async () => "ok",
    });

    // Case C (P0-1): Continuous HTTP 200 {errcode: 500} MUST emit 0 connected states and apply exponential backoff (no flat-delay storm!)
    const err500ObservedStates: string[] = [];
    const err500CallTimestamps: number[] = [];
    const err500Bridge = new WechatBridgeManager({
      getSecret: (id) => env.config.getConnectorSecret(id),
      saveSecret: (id, sec, actor) => env.config.setConnectorSecret(id, sec, actor),
      reconnectBaseMs: RECONNECT_FAST_MS,
      fetchImpl: async () => {
        err500CallTimestamps.push(Date.now());
        return new Response(JSON.stringify({ errcode: 500, errmsg: "upstream busy" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      onStateChanged: () => {
        err500ObservedStates.push(err500Bridge.enrichConnector(conn).liveState ?? "unknown");
      },
      askAssistant: async () => "ok",
    });

    // Case D: fetch hangs indefinitely (stays connecting) -> first inbound message immediately flips to connected
    let inboundStateChangedCount = 0;
    const hangingBridge = new WechatBridgeManager({
      getSecret: (id) => env.config.getConnectorSecret(id),
      saveSecret: (id, sec, actor) => env.config.setConnectorSecret(id, sec, actor),
      fetchImpl: (input, init) => {
        if (String(input).includes("sendmessage")) {
          return Promise.resolve(new Response(JSON.stringify({ errcode: 0, ret: 0 }), { status: 200 }));
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
      onStateChanged: () => {
        inboundStateChangedCount += 1;
      },
      askAssistant: async () => "收到",
    });

    // Case E: long-poll keepalive timeout flips connecting -> connected
    let keepaliveStateChangedCount = 0;
    const keepaliveBridge = new WechatBridgeManager({
      getSecret: (id) => env.config.getConnectorSecret(id),
      saveSecret: (id, sec, actor) => env.config.setConnectorSecret(id, sec, actor),
      longPollTimeoutMs: LONG_POLL_KEEPALIVE_TEST_MS,
      reconnectBaseMs: RECONNECT_FAST_MS,
      fetchImpl: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("TimeoutError")), {
            once: true,
          });
        }),
      onStateChanged: () => {
        keepaliveStateChangedCount += 1;
      },
      askAssistant: async () => "ok",
    });

    try {
      // A: Verified 200 {errcode:0} -> connected
      okBridge.sync([conn]);
      await waitFor(() => okBridge.enrichConnector(conn).liveState === "connected");
      assert.ok(okStateChangedCount >= 1);

      // B: HTTP 200 {-14} -> 0 false connected broadcasts, goes straight to expired
      expiredBridge.sync([conn]);
      await waitFor(() => expiredBridge.enrichConnector(conn).liveState === "expired");
      assert.equal(
        expiredObservedStates.includes("connected"),
        false,
        `HTTP 200 {errcode:-14} must NEVER broadcast false connected, observed=${JSON.stringify(expiredObservedStates)}`,
      );
      assert.deepEqual(expiredObservedStates, ["expired"]);

      // C: Continuous HTTP 200 {errcode:500} -> 0 connected oscillation & exponential backoff grows past base delay
      err500Bridge.sync([conn]);
      await waitFor(() => err500CallTimestamps.length >= BACKOFF_SAMPLE_COUNT);
      err500Bridge.close();
      assert.equal(
        err500ObservedStates.includes("connected"),
        false,
        `HTTP 200 {errcode:500} must NEVER oscillate into connected, observed=${JSON.stringify(err500ObservedStates)}`,
      );
      const thirdGapMs = err500CallTimestamps[3]! - err500CallTimestamps[2]!;
      const firstGapMs = err500CallTimestamps[1]! - err500CallTimestamps[0]!;
      assert.ok(
        thirdGapMs >= RECONNECT_FAST_MS * 3 && thirdGapMs > firstGapMs,
        `exponential backoff must grow strictly instead of resetting to flat base delay (gaps: first=${firstGapMs}ms, third=${thirdGapMs}ms)`,
      );

      // D: First inbound message while still connecting immediately flips out of connecting
      hangingBridge.sync([conn]);
      assert.equal(hangingBridge.enrichConnector(conn).liveState, "connecting");
      await hangingBridge.handleWechatMessage(conn.id, {
        message_id: "wx_inbound_wake_1",
        message_type: 1,
        from_user_id: "wxid_owner@im.wechat",
        context_token: "ctx_inbound_1",
        item_list: [{ type: 1, text_item: { text: "在吗" } }],
      });
      assert.equal(hangingBridge.enrichConnector(conn).liveState, "connected", "handleWechatMessage must force pollState out of connecting");
      assert.ok(inboundStateChangedCount >= 1);

      // E: Long-poll timeout keepalive flips connecting -> connected
      keepaliveBridge.sync([conn]);
      await waitFor(() => keepaliveBridge.enrichConnector(conn).liveState === "connected");
      assert.ok(keepaliveStateChangedCount >= 1);
    } finally {
      okBridge.close();
      expiredBridge.close();
      err500Bridge.close();
      hangingBridge.close();
      keepaliveBridge.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      env.cleanup();
    }
  });
});
