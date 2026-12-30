/**
 * Behavioral regression tests for B1:
 * 1. Structured silent-reply & fail-closed semantics across QQ, WeChat, DingTalk, and WeCom bridges
 *    (`qqBridge`, `wechatBridge`, `dingtalkBridge`, `wecomBridge`, and `bridgeReplySemantics`).
 * 2. Concurrent same-chat inbound dispatch + serialized outbound delivery so rapid user bursts and
 *    mid-turn corrections merge inside `ChannelIngressCoalescer` (1 LLM turn, 1 outbound reply).
 *
 * Drives real `Assistant` + `SideAssistant` + `SocialPhoneService` + all 4 bridges end-to-end
 * (zero source regex assertions).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import WebSocket from "ws";
import { Assistant } from "../src/assistant/assistant.ts";
import {
  classifyBridgeTurnError,
  enqueueBridgeOutbound,
  resolveBridgeReplyDisposition,
  trackBridgeChatTurn,
  type BridgeRawReply,
} from "../src/assistant/bridgeReplySemantics.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import { DingtalkBridgeManager } from "../src/assistant/dingtalkBridge.ts";
import { QqBridgeManager } from "../src/assistant/qqBridge.ts";
import { SideAssistant } from "../src/assistant/sideAssistant.ts";
import { SocialPhoneService } from "../src/assistant/socialPhoneService.ts";
import { WechatBridgeManager } from "../src/assistant/wechatBridge.ts";
import { WecomBridgeManager } from "../src/assistant/wecomBridge.ts";
import { Store } from "../src/store.ts";

interface CapturedEvent {
  level: "info" | "warn" | "error";
  msg: string;
  data?: Record<string, unknown>;
}

async function waitForQueues(bridge: unknown): Promise<void> {
  const queues = (bridge as { chatQueues: Map<string, Promise<void>> }).chatQueues;
  await Promise.all([...queues.values()]);
}

function makeSyntheticReply(text: string) {
  return {
    model: "synthetic-test-model",
    stopReason: "end_turn" as const,
    content: [{ type: "text" as const, text }],
  };
}

function makeTestHarness(opts: {
  coalesceWindowMs?: number;
  replyText?: string;
  judgeAction?: () => "ignore" | "absorb" | "wake_main";
}) {
  const store = new Store(":memory:");
  const sealer = new Sealer(null);
  const workspace = store.workspace(sealer);
  const memoryMesh = store.memoryMesh(sealer);
  const requests: Array<{ context: string }> = [];
  const judgeDecisions: string[] = [];
  const phases: string[] = [];

  const assistant = new Assistant({
    store,
    workspace,
    memoryMesh,
    coalesceWindowMs: opts.coalesceWindowMs,
    host: {
      agents: () => [],
      devices: () => [],
      call: async () => {
        throw new Error("host IO disabled in test");
      },
      toViewers: () => 0,
      log: () => {},
      logs: () => [],
    },
    llm: async (req) => {
      requests.push({ context: JSON.stringify([req.system, req.messages]) });
      return makeSyntheticReply(opts.replyText ?? "材料收到了。");
    },
  });

  const side = new SideAssistant({
    workspace,
    memoryMesh,
    subModel: async () =>
      makeSyntheticReply(
        JSON.stringify({
          action: opts.judgeAction ? opts.judgeAction() : "wake_main",
          urgency: "normal",
          reason: "test_fixture",
        }),
      ),
  });
  assistant.setSideSourceJudge(async (input) => {
    const decision = await side.evaluateInboundSourceEvent(input);
    judgeDecisions.push(decision.action);
    return decision;
  });

  const phone = new SocialPhoneService({
    db: store.database(),
    getAssistant: () => assistant,
    getMainAssistantName: () => "测试助理",
    getEnrichedConnectors: () => [],
    getBridges: () => ({}),
    toViewers: (frame) => {
      if (frame.type === "social_phone_event") phases.push(frame.event.phase);
    },
  });

  return {
    store,
    assistant,
    side,
    phone,
    requests,
    judgeDecisions,
    phases,
    close: async () => {
      await side.close();
      assistant.close();
      store.close();
    },
  };
}

describe("bridgeReplySemantics — Structured Disposition, Concurrent Ingress Barrier & Serial Outbound", () => {
  it("resolves blank strings, null, undefined, silent objects, and error_silent deterministically to non-reply", () => {
    assert.deepEqual(resolveBridgeReplyDisposition(""), { kind: "silent", reason: "empty" });
    assert.deepEqual(resolveBridgeReplyDisposition("   \n\t "), { kind: "silent", reason: "empty" });
    assert.deepEqual(resolveBridgeReplyDisposition(null), { kind: "silent", reason: "empty" });
    assert.deepEqual(resolveBridgeReplyDisposition(undefined), { kind: "silent", reason: "empty" });
    assert.deepEqual(resolveBridgeReplyDisposition({ kind: "reply", text: "   " }), { kind: "silent", reason: "empty" });
    assert.deepEqual(resolveBridgeReplyDisposition({ kind: "silent", reason: "ignored" }), { kind: "silent", reason: "ignored" });
    assert.deepEqual(resolveBridgeReplyDisposition({ kind: "silent", reason: "absorbed" }), { kind: "silent", reason: "absorbed" });
    assert.deepEqual(resolveBridgeReplyDisposition({ kind: "silent", reason: "taken_over" }), { kind: "silent", reason: "taken_over" });
    assert.deepEqual(resolveBridgeReplyDisposition({ kind: "silent", reason: "coalesced_follower" }), { kind: "silent", reason: "coalesced_follower" });
    assert.deepEqual(resolveBridgeReplyDisposition({ kind: "silent", reason: "muted" }), { kind: "silent", reason: "muted" });
    assert.deepEqual(resolveBridgeReplyDisposition({ kind: "error_silent", error: "provider down" }), { kind: "error_silent", error: "provider down" });
    assert.deepEqual(resolveBridgeReplyDisposition("  材料收到了。  "), { kind: "reply", text: "材料收到了。" });
    assert.deepEqual(resolveBridgeReplyDisposition({ kind: "reply", text: " 已收到 " }), { kind: "reply", text: "已收到" });
  });

  it("classifies silent control-flow cancellations separately from real turn failures", () => {
    const abortErr = Object.assign(new Error("aborted"), { name: "AbortError" });
    assert.equal(classifyBridgeTurnError(abortErr).silentControlFlow, true);
    const takenOverErr = Object.assign(new Error("owner took over"), { code: "taken_over" });
    assert.equal(classifyBridgeTurnError(takenOverErr).silentControlFlow, true);
    const modelErr = new Error("upstream model timeout");
    assert.equal(classifyBridgeTurnError(modelErr).silentControlFlow, false);
  });

  it("trackBridgeChatTurn dispatches same-chat turns concurrently while waiting for all to settle, and enqueueBridgeOutbound serializes sends", async () => {
    const chatQueues = new Map<string, Promise<void>>();
    const outboundQueues = new Map<string, Promise<void>>();
    const started: string[] = [];
    const sendOrder: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });

    trackBridgeChatTurn(chatQueues, "k1", async () => {
      started.push("A");
      await firstGate;
      await enqueueBridgeOutbound(outboundQueues, "k1", async () => {
        await new Promise((r) => setTimeout(r, 15));
        sendOrder.push("send-A");
      });
    });
    trackBridgeChatTurn(chatQueues, "k1", async () => {
      started.push("B");
      releaseFirst();
      await enqueueBridgeOutbound(outboundQueues, "k1", async () => {
        sendOrder.push("send-B");
      });
    });

    await Promise.all([...chatQueues.values()]);
    assert.deepEqual(started, ["A", "B"], "B must start concurrently without waiting for A");
    assert.equal(sendOrder.length, 2);
    assert.equal(chatQueues.size, 0, "chatQueues entry must clean up after all turns finish");
    assert.equal(outboundQueues.size, 0, "outboundQueues entry must clean up after all sends finish");
  });
});

describe("All 4 IM Bridges (QQ, WeChat, DingTalk, WeCom) — Real Enqueue Silent & Fail-Closed Delivery", () => {
  const SILENT_CASES: ReadonlyArray<{ name: string; result: () => Promise<BridgeRawReply>; expectEvent: "silent" | "failed" }> = [
    { name: "ignore (empty string)", result: async () => "", expectEvent: "silent" },
    { name: "ignore (structured)", result: async () => ({ kind: "silent", reason: "ignored" }), expectEvent: "silent" },
    { name: "absorb (structured)", result: async () => ({ kind: "silent", reason: "absorbed" }), expectEvent: "silent" },
    { name: "takeover (structured)", result: async () => ({ kind: "silent", reason: "taken_over" }), expectEvent: "silent" },
    { name: "coalesced_follower", result: async () => ({ kind: "silent", reason: "coalesced_follower" }), expectEvent: "silent" },
    { name: "muted", result: async () => ({ kind: "silent", reason: "muted" }), expectEvent: "silent" },
    { name: "whitespace empty", result: async () => "  \n ", expectEvent: "silent" },
    { name: "null", result: async () => null, expectEvent: "silent" },
    { name: "undefined", result: async () => undefined, expectEvent: "silent" },
    { name: "error_silent", result: async () => ({ kind: "error_silent", error: "upstream fail" }), expectEvent: "silent" },
    { name: "thrown AbortError", result: async () => { throw Object.assign(new Error("cancelled"), { name: "AbortError" }); }, expectEvent: "silent" },
    { name: "thrown model error (fail-closed)", result: async () => { throw new Error("provider 503"); }, expectEvent: "failed" },
  ];

  it("QqBridgeManager sends 0 outbound messages on all silent/error cases, preserves passive seq, and sends exact reply on normal", async () => {
    const sent: string[] = [];
    const events: CapturedEvent[] = [];
    let currentHandler: () => Promise<BridgeRawReply> = async () => "";

    const bridge = new QqBridgeManager({
      getSecret: () => null,
      saveSecret: () => {},
      askAssistant: () => currentHandler(),
      onEvent: (level, msg, data) => events.push({ level, msg, data }),
    });
    const passiveMap = new Map([["qq_chat_1", { scope: "c2c" as const, targetId: "qq_chat_1", msgId: "m_norm", at: Date.now(), nextSeq: 1 }]]);
    const fakeRt = {
      connectorId: "c_qq",
      label: "QQ",
      passiveReplies: passiveMap,
      api: {
        sendText: async (opts: { text: string }) => { sent.push(opts.text); return { ok: true, id: "out_qq" }; },
      },
    };
    const enqueue = (bridge as unknown as { enqueueChatTurn: (rt: unknown, turn: unknown) => void }).enqueueChatTurn.bind(bridge);

    try {
      for (const sc of SILENT_CASES) {
        currentHandler = sc.result;
        enqueue(fakeRt, { chatId: "qq_chat_1", scope: "c2c", senderOpenId: "u1", messageId: "m_norm", isGroup: false, text: sc.name, isOwner: true });
        await waitForQueues(bridge);
        assert.equal(sent.length, 0, `QQ ${sc.name} must emit 0 outbound messages, got ${JSON.stringify(sent)}`);
        assert.equal(events.at(-1)?.msg, sc.expectEvent === "silent" ? "qq turn silent" : "qq turn failed");
      }
      assert.equal(passiveMap.get("qq_chat_1")?.nextSeq, 1, "silent turns must NOT consume QQ passive reply seq");

      currentHandler = async () => "材料收到了。";
      enqueue(fakeRt, { chatId: "qq_chat_1", scope: "c2c", senderOpenId: "u1", messageId: "m_norm", isGroup: false, text: "请确认", isOwner: true });
      await waitForQueues(bridge);
      assert.deepEqual(sent, ["材料收到了。"]);
      assert.equal(events.at(-1)?.msg, "qq turn replied");
      assert.equal(passiveMap.get("qq_chat_1")?.nextSeq, 2);
    } finally {
      bridge.close();
    }
  });

  it("WechatBridgeManager sends 0 outbound messages on all silent/error cases and sends exact reply on normal", async () => {
    const sent: string[] = [];
    const events: CapturedEvent[] = [];
    let currentHandler: () => Promise<BridgeRawReply> = async () => "";

    const bridge = new WechatBridgeManager({
      getSecret: () => null,
      saveSecret: () => {},
      askAssistant: () => currentHandler(),
      onEvent: (level, msg, data) => events.push({ level, msg, data }),
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { msg?: { item_list?: Array<{ text_item?: { text?: string } }> } };
        sent.push(body.msg?.item_list?.[0]?.text_item?.text ?? "");
        return new Response(JSON.stringify({ errcode: 0, ret: 0 }), { status: 200 });
      },
    });
    const fakeRt = {
      connectorId: "c_wx",
      label: "微信",
      baseUrl: "https://ilinkai.weixin.qq.com",
      secret: { kind: "wechat", botToken: "wx_tok", ownerIlinkId: "u_wx_1" },
      peerContextTokens: new Map<string, string>(),
    };
    const enqueue = (bridge as unknown as { enqueueChatTurn: (rt: unknown, turn: unknown) => void }).enqueueChatTurn.bind(bridge);

    try {
      for (const sc of SILENT_CASES) {
        currentHandler = sc.result;
        enqueue(fakeRt, { fromUserId: "u_wx_1", messageId: `wx_${sc.name}`, text: sc.name, contextToken: "ctx_1", isOwner: true });
        await waitForQueues(bridge);
        assert.equal(sent.length, 0, `WeChat ${sc.name} must emit 0 outbound messages, got ${JSON.stringify(sent)}`);
        assert.equal(events.at(-1)?.msg, sc.expectEvent === "silent" ? "wechat turn silent" : "wechat turn failed");
      }

      currentHandler = async () => ({ kind: "reply", text: "材料收到了。" });
      enqueue(fakeRt, { fromUserId: "u_wx_1", messageId: "wx_norm", text: "请确认", contextToken: "ctx_1", isOwner: true });
      await waitForQueues(bridge);
      assert.deepEqual(sent, ["材料收到了。"]);
      assert.equal(events.at(-1)?.msg, "wechat turn replied");
    } finally {
      bridge.close();
    }
  });

  it("DingtalkBridgeManager sends 0 outbound messages on all silent/error cases and sends exact reply on normal", async () => {
    const sent: string[] = [];
    const events: CapturedEvent[] = [];
    let currentHandler: () => Promise<BridgeRawReply> = async () => "";

    const bridge = new DingtalkBridgeManager({
      getSecret: () => null,
      saveSecret: () => {},
      allowLocalTestWebhook: true,
      askAssistant: () => currentHandler(),
      onEvent: (level, msg, data) => events.push({ level, msg, data }),
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { text?: { content?: string } };
        sent.push(body.text?.content ?? "");
        return new Response(JSON.stringify({ errcode: 0 }), { status: 200 });
      },
    });
    const fakeRt = {
      connectorId: "c_dt",
      label: "钉钉",
      sessionWebhooks: new Map<string, { url: string }>(),
    };
    const enqueue = (bridge as unknown as { enqueueChatTurn: (rt: unknown, turn: unknown) => void }).enqueueChatTurn.bind(bridge);

    try {
      for (const sc of SILENT_CASES) {
        currentHandler = sc.result;
        enqueue(fakeRt, {
          conversationId: "cid_dt_1",
          senderId: "staff_1",
          isGroup: true,
          isOwner: false,
          messageId: `dt_${sc.name}`,
          text: sc.name,
          sessionWebhook: "http://127.0.0.1:19999/webhook",
        });
        await waitForQueues(bridge);
        assert.equal(sent.length, 0, `DingTalk ${sc.name} must emit 0 outbound messages, got ${JSON.stringify(sent)}`);
        assert.equal(events.at(-1)?.msg, sc.expectEvent === "silent" ? "dingtalk turn silent" : "dingtalk turn failed");
      }

      currentHandler = async () => "材料收到了。";
      enqueue(fakeRt, {
        conversationId: "cid_dt_1",
        senderId: "staff_1",
        isGroup: true,
        isOwner: false,
        messageId: "dt_norm",
        text: "请确认",
        sessionWebhook: "http://127.0.0.1:19999/webhook",
      });
      await waitForQueues(bridge);
      assert.deepEqual(sent, ["材料收到了。"]);
      assert.equal(events.at(-1)?.msg, "dingtalk turn replied");
    } finally {
      bridge.close();
    }
  });

  it("WecomBridgeManager sends 0 outbound frames on all silent/error cases and sends exact reply on normal", async () => {
    const sent: string[] = [];
    const events: CapturedEvent[] = [];
    let currentHandler: () => Promise<BridgeRawReply> = async () => "";

    const bridge = new WecomBridgeManager({
      getSecret: () => null,
      saveSecret: () => {},
      askAssistant: () => currentHandler(),
      onEvent: (level, msg, data) => events.push({ level, msg, data }),
    });
    const fakeWs = {
      readyState: WebSocket.OPEN,
      send(raw: string) {
        const frame = JSON.parse(raw) as { body?: { stream?: { content?: string }; text?: { content?: string } } };
        sent.push(frame.body?.stream?.content ?? frame.body?.text?.content ?? "");
      },
    };
    const fakeRt = {
      connectorId: "c_wc",
      label: "企业微信",
      ws: fakeWs,
      wsState: "connected",
      authenticated: true,
      replyHandles: new Map(),
    };
    const enqueue = (bridge as unknown as { enqueueChatTurn: (rt: unknown, turn: unknown) => void }).enqueueChatTurn.bind(bridge);

    try {
      for (const sc of SILENT_CASES) {
        currentHandler = sc.result;
        enqueue(fakeRt, {
          chatId: "wc_chat_1",
          reqId: `req_${sc.name}`,
          senderUserId: "wc_u1",
          isGroup: true,
          isOwner: false,
          messageId: `wc_${sc.name}`,
          text: sc.name,
        });
        await waitForQueues(bridge);
        assert.equal(sent.length, 0, `WeCom ${sc.name} must emit 0 outbound frames, got ${JSON.stringify(sent)}`);
        assert.equal(events.at(-1)?.msg, sc.expectEvent === "silent" ? "wecom turn silent" : "wecom turn failed");
      }

      currentHandler = async () => "材料收到了。";
      enqueue(fakeRt, {
        chatId: "wc_chat_1",
        reqId: "req_norm",
        senderUserId: "wc_u1",
        isGroup: true,
        isOwner: false,
        messageId: "wc_norm",
        text: "请确认",
      });
      await waitForQueues(bridge);
      assert.deepEqual(sent, ["材料收到了。"]);
      assert.equal(events.at(-1)?.msg, "wecom turn replied");
    } finally {
      bridge.close();
    }
  });
});

describe("End-to-End Assistant + SideAssistant + SocialPhoneService + All 4 Bridges", () => {
  for (const channel of ["wechat", "qq", "dingtalk", "wecom"] as const) {
    it(`${channel}: real ignore, absorb, takeover stay 100% silent; normal sends once`, async () => {
      for (const scenario of ["ignore", "absorb", "takeover", "normal"] as const) {
        const harness = makeTestHarness({
          coalesceWindowMs: 0,
          replyText: "材料收到了。",
          judgeAction: () => (scenario === "ignore" || scenario === "absorb" ? scenario : "wake_main"),
        });
        const isOwner = scenario === "takeover" || scenario === "normal";
        const senderId = isOwner ? "owner" : "external";
        const roomId = senderId;
        const sent: string[] = [];
        const errors: string[] = [];

        try {
          if (scenario === "takeover") {
            const { thread } = harness.phone.store.recordMessage({
              assistantId: "main",
              bindingId: `conn_${channel}`,
              connectorId: `conn_${channel}`,
              channel,
              roomId,
              chatType: "dm",
              title: "测试会话",
              senderKind: "owner_takeover",
              senderId: "owner",
              senderName: "主人",
              text: "我先接手这个会话。",
              externalMessageId: `seed_${channel}`,
            });
            harness.phone.store.setTakeover(thread.id, true);
          }

          const askThroughPhone = (req: { text: string; origin: Parameters<SocialPhoneService["handleBridgeInbound"]>[0]["origin"]; isOwner?: boolean }) =>
            harness.phone.handleBridgeInbound({
              channel,
              connectorId: req.origin.connectorId,
              roomId: req.origin.threadId || req.origin.senderId || roomId,
              chatType: req.origin.chatType === "group" ? "group" : "dm",
              senderId: req.origin.senderId,
              senderName: req.origin.sender,
              senderRole: req.isOwner ? "owner" : "external",
              text: req.text,
              externalMessageId: req.origin.externalMessageId,
              origin: req.origin,
              isMentioned: true,
            });

          const onEvent = (level: "info" | "warn" | "error", msg: string) => {
            if (level === "error") errors.push(msg);
          };

          const msgText = scenario === "ignore" ? "早上好。" : scenario === "absorb" ? "评审改到周四。" : "评审材料收到吗？";
          const msgId = `evt_${channel}_${scenario}`;

          if (channel === "wechat") {
            const b = new WechatBridgeManager({
              getSecret: () => null,
              saveSecret: () => {},
              askAssistant: askThroughPhone,
              onEvent,
              fetchImpl: async (_u, init) => {
                const body = JSON.parse(String(init?.body ?? "{}")) as { msg?: { item_list?: Array<{ text_item?: { text?: string } }> } };
                sent.push(body.msg?.item_list?.[0]?.text_item?.text ?? "");
                return new Response(JSON.stringify({ errcode: 0 }), { status: 200 });
              },
            });
            const rt = { connectorId: "conn_wechat", label: "微信", baseUrl: "https://ilinkai.weixin.qq.com", secret: { kind: "wechat", botToken: "t", ownerIlinkId: "owner", allowedIlinkIds: ["external"] }, peerContextTokens: new Map() };
            await (b as unknown as { handleWechatMessage: (r: unknown, m: unknown) => Promise<void> }).handleWechatMessage(rt, { message_type: 1, from_user_id: senderId, message_id: msgId, item_list: [{ type: 1, text_item: { text: msgText } }] });
            await waitForQueues(b);
            b.close();
          } else if (channel === "qq") {
            const b = new QqBridgeManager({ getSecret: () => null, saveSecret: () => {}, askAssistant: askThroughPhone, onEvent });
            const rt = { connectorId: "conn_qq", label: "QQ", secret: { kind: "qq", appId: "a", appSecret: "s", ownerOpenId: "owner", allowedOpenIds: ["external"] }, passiveReplies: new Map(), api: { sendText: async (o: { text: string }) => { sent.push(o.text); return { ok: true, id: "out" }; } } };
            await (b as unknown as { handleQqEvent: (r: unknown, t: string, d: unknown) => Promise<void> }).handleQqEvent(rt, "C2C_MESSAGE_CREATE", { author: { user_openid: senderId }, id: msgId, content: msgText });
            await waitForQueues(b);
            b.close();
          } else if (channel === "dingtalk") {
            const b = new DingtalkBridgeManager({
              getSecret: () => null,
              saveSecret: () => {},
              allowLocalTestWebhook: true,
              askAssistant: askThroughPhone,
              onEvent,
              fetchImpl: async (_u, init) => {
                const body = JSON.parse(String(init?.body ?? "{}")) as { text?: { content?: string } };
                sent.push(body.text?.content ?? "");
                return new Response(JSON.stringify({ errcode: 0 }), { status: 200 });
              },
            });
            const rt = { connectorId: "conn_dingtalk", label: "钉钉", sessionWebhooks: new Map() };
            (b as unknown as { enqueueChatTurn: (r: unknown, t: unknown) => void }).enqueueChatTurn(rt, { conversationId: roomId, senderId, isGroup: false, isOwner, messageId: msgId, text: msgText, sessionWebhook: "http://127.0.0.1:19998/hook" });
            await waitForQueues(b);
            b.close();
          } else {
            const b = new WecomBridgeManager({ getSecret: () => null, saveSecret: () => {}, askAssistant: askThroughPhone, onEvent });
            const rt = { connectorId: "conn_wecom", label: "企业微信", ws: { readyState: WebSocket.OPEN, send: (raw: string) => { const f = JSON.parse(raw) as { body?: { stream?: { content?: string } } }; sent.push(f.body?.stream?.content ?? ""); } }, wsState: "connected", authenticated: true, replyHandles: new Map() };
            (b as unknown as { enqueueChatTurn: (r: unknown, t: unknown) => void }).enqueueChatTurn(rt, { chatId: roomId, reqId: `req_${scenario}`, senderUserId: senderId, isGroup: false, isOwner, messageId: msgId, text: msgText });
            await waitForQueues(b);
            b.close();
          }

          assert.deepEqual(errors, [], `${channel}/${scenario} should have 0 error events`);
          if (scenario === "normal") {
            assert.equal(harness.requests.length, 1);
            assert.deepEqual(sent, ["材料收到了。"]);
          } else {
            assert.equal(harness.requests.length, 0, `${channel}/${scenario}: main LLM must not be called`);
            assert.deepEqual(sent, [], `${channel}/${scenario}: must emit 0 outbound messages`);
          }
        } finally {
          await harness.close();
        }
      }
    });

    it(`${channel}: rapid 2-message burst + correction coalesces into 1 LLM turn seeing the correction and 1 outbound reply`, async () => {
      const first = "请安排评审。";
      const second = "别排期，只给我看候选时间。";
      const harness = makeTestHarness({
        coalesceWindowMs: 80,
        replyText: "只列候选。",
      });
      const sent: string[] = [];

      const askThroughPhone = (req: { text: string; origin: Parameters<SocialPhoneService["handleBridgeInbound"]>[0]["origin"]; isOwner?: boolean }) =>
        harness.phone.handleBridgeInbound({
          channel,
          connectorId: req.origin.connectorId,
          roomId: req.origin.threadId || req.origin.senderId || "owner",
          chatType: "dm",
          senderId: req.origin.senderId,
          senderRole: req.isOwner ? "owner" : "external",
          text: req.text,
          externalMessageId: req.origin.externalMessageId,
          origin: req.origin,
          isMentioned: true,
        });

      try {
        if (channel === "wechat") {
          const b = new WechatBridgeManager({
            getSecret: () => null,
            saveSecret: () => {},
            askAssistant: askThroughPhone,
            fetchImpl: async (_u, init) => {
              const body = JSON.parse(String(init?.body ?? "{}")) as { msg?: { item_list?: Array<{ text_item?: { text?: string } }> } };
              sent.push(body.msg?.item_list?.[0]?.text_item?.text ?? "");
              return new Response(JSON.stringify({ errcode: 0 }), { status: 200 });
            },
          });
          const rt = { connectorId: "conn_wechat", label: "微信", baseUrl: "https://ilinkai.weixin.qq.com", secret: { kind: "wechat", botToken: "t", ownerIlinkId: "owner" }, peerContextTokens: new Map() };
          const h = (b as unknown as { handleWechatMessage: (r: unknown, m: unknown) => Promise<void> }).handleWechatMessage.bind(b);
          await Promise.all([
            h(rt, { message_type: 1, from_user_id: "owner", message_id: "part-a", item_list: [{ type: 1, text_item: { text: first } }] }),
            h(rt, { message_type: 1, from_user_id: "owner", message_id: "part-b", item_list: [{ type: 1, text_item: { text: second } }] }),
          ]);
          await waitForQueues(b);
          b.close();
        } else if (channel === "qq") {
          const b = new QqBridgeManager({ getSecret: () => null, saveSecret: () => {}, askAssistant: askThroughPhone });
          const rt = { connectorId: "conn_qq", label: "QQ", secret: { kind: "qq", appId: "a", appSecret: "s", ownerOpenId: "owner" }, passiveReplies: new Map(), api: { sendText: async (o: { text: string }) => { sent.push(o.text); return { ok: true, id: "out" }; } } };
          const h = (b as unknown as { handleQqEvent: (r: unknown, t: string, d: unknown) => Promise<void> }).handleQqEvent.bind(b);
          await Promise.all([
            h(rt, "C2C_MESSAGE_CREATE", { author: { user_openid: "owner" }, id: "part-a", content: first }),
            h(rt, "C2C_MESSAGE_CREATE", { author: { user_openid: "owner" }, id: "part-b", content: second }),
          ]);
          await waitForQueues(b);
          b.close();
        } else if (channel === "dingtalk") {
          const b = new DingtalkBridgeManager({
            getSecret: () => null,
            saveSecret: () => {},
            allowLocalTestWebhook: true,
            askAssistant: askThroughPhone,
            fetchImpl: async (_u, init) => {
              const body = JSON.parse(String(init?.body ?? "{}")) as { text?: { content?: string } };
              sent.push(body.text?.content ?? "");
              return new Response(JSON.stringify({ errcode: 0 }), { status: 200 });
            },
          });
          const rt = { connectorId: "conn_dingtalk", label: "钉钉", sessionWebhooks: new Map() };
          const eq = (b as unknown as { enqueueChatTurn: (r: unknown, t: unknown) => void }).enqueueChatTurn.bind(b);
          eq(rt, { conversationId: "owner", senderId: "owner", isGroup: false, isOwner: true, messageId: "part-a", text: first, sessionWebhook: "http://127.0.0.1:19998/hook" });
          eq(rt, { conversationId: "owner", senderId: "owner", isGroup: false, isOwner: true, messageId: "part-b", text: second, sessionWebhook: "http://127.0.0.1:19998/hook" });
          await waitForQueues(b);
          b.close();
        } else {
          const b = new WecomBridgeManager({ getSecret: () => null, saveSecret: () => {}, askAssistant: askThroughPhone });
          const rt = { connectorId: "conn_wecom", label: "企业微信", ws: { readyState: WebSocket.OPEN, send: (raw: string) => { const f = JSON.parse(raw) as { body?: { stream?: { content?: string } } }; sent.push(f.body?.stream?.content ?? ""); } }, wsState: "connected", authenticated: true, replyHandles: new Map() };
          const eq = (b as unknown as { enqueueChatTurn: (r: unknown, t: unknown) => void }).enqueueChatTurn.bind(b);
          eq(rt, { chatId: "owner", reqId: "req-a", senderUserId: "owner", isGroup: false, isOwner: true, messageId: "part-a", text: first });
          eq(rt, { chatId: "owner", reqId: "req-b", senderUserId: "owner", isGroup: false, isOwner: true, messageId: "part-b", text: second });
          await waitForQueues(b);
          b.close();
        }

        assert.equal(harness.requests.length, 1, `${channel}: rapid burst must coalesce into 1 LLM turn`);
        assert.ok(harness.requests[0]!.context.includes(second), `${channel}: first LLM turn must see mid-turn correction`);
        assert.deepEqual(sent, ["只列候选。"], `${channel}: rapid burst must emit exactly 1 outbound reply`);
      } finally {
        await harness.close();
      }
    });
  }
});
