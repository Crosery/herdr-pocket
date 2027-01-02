import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { AssistantOrigin } from "@herdr-pocket/protocol";
import { SocialPhoneStore } from "../src/assistant/socialPhoneStore.ts";
import { draftPhoneReply, type PhoneReplyTelemetry } from "../src/assistant/phoneReply.ts";
import type { ChannelPartitionThreadScope } from "../src/assistant/channelContextBoundary.ts";
import type { Llm, LlmRequest } from "../src/assistant/llmTypes.ts";
import { FeishuApiError } from "../src/assistant/feishuWireCodec.ts";
import {
  FEISHU_DEFAULT_REPLY_MODE,
  FeishuProgressCardController,
  classifyFeishuApiFailure,
} from "../src/assistant/feishuProgressCard.ts";
import { FeishuApiClient } from "../src/assistant/feishuBridge.ts";
import { resolvePhoneAcpConfig } from "../src/assistant/phoneTurnTelemetry.ts";
import { Assistant } from "../src/assistant/assistant.ts";
import { Store } from "../src/store.ts";
import { sendFeishuDirectReply } from "../src/assistant/feishuScenarioDirect.ts";
import type { FeishuBindingRecord } from "../src/assistant/feishuBindingStore.ts";

const SLOW_PROGRESS_TEST_DELAY_MS = 25;
const SLOW_PROGRESS_WAIT_MS = 65;

function makeOwnerFeishuDmScope(text: string): { origin: AssistantOrigin; boundary: ChannelPartitionThreadScope } {
  const origin: AssistantOrigin = {
    channel: "feishu",
    chatType: "dm",
    senderId: "ou_owner_b34",
    threadId: "oc_dm_b34",
    externalMessageId: "om_in_b34",
    connectorId: "feishu_b34",
    channelLabel: "飞书",
    direction: "inbound",
  };
  const boundary: ChannelPartitionThreadScope = {
    partitionKey: {
      assistantId: "main",
      bindingId: "fb_b34",
      channel: "feishu",
      connectorId: "feishu_b34",
      roomOrThreadId: "oc_dm_b34",
      contactScope: "owner_dm",
    },
    currentInbound: { text, origin, createdAt: Date.now() },
  };
  return { origin, boundary };
}

test("SocialPhoneStore.setInboundProcessingState clears status_tag to NULL when transitioning to done", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = new SocialPhoneStore(db);
    const recorded = store.recordMessage({
      assistantId: "main",
      bindingId: "fb_b34",
      connectorId: "feishu_b34",
      channel: "feishu",
      roomId: "oc_dm_1",
      chatType: "dm",
      title: "主人私聊",
      senderKind: "external",
      senderId: "ou_owner_1",
      senderName: "主人",
      text: "帮我看下今天日程",
      externalMessageId: "om_1",
      inboundPending: true,
    });

    store.setInboundProcessingState(recorded.message.id, "unverified");
    const whileUnverified = store.getThread(recorded.thread.id);
    assert.equal(whileUnverified?.messages.at(-1)?.statusTag, "发送结果待确认");

    store.setInboundProcessingState(recorded.message.id, "done");
    const afterDone = store.getThread(recorded.thread.id);
    assert.equal(afterDone?.messages.at(-1)?.statusTag, undefined);

    const row = db
      .prepare("SELECT status_tag, delivery_state FROM social_phone_messages WHERE id = ?")
      .get(recorded.message.id) as { status_tag: string | null; delivery_state: string | null };
    assert.equal(row.delivery_state, null);
    assert.equal(row.status_tag, null);

    // Also verify failed -> done clears residual failure status_tag across reopen.
    store.setInboundProcessingState(recorded.message.id, "delivery_failed", "timeout");
    assert.equal(store.getThread(recorded.thread.id)?.messages.at(-1)?.statusTag, "发送失败");
    store.setInboundProcessingState(recorded.message.id, "done");
    const reopened = new SocialPhoneStore(db);
    assert.equal(reopened.getThread(recorded.thread.id)?.messages.at(-1)?.statusTag, undefined);
  } finally {
    db.close();
  }
});

test("draftPhoneReply eliminates silent drop traps: multi-tool, malformed reply/undeclared tools, evidence nudge, round exhaustion, and NO_REPLY telemetry", async () => {
  const query = "帮我核对一下今天要处理的工作清单，并把结果发给我";

  // 1. Multiple tool calls in one round execute sequentially without dropping the turn.
  {
    const { origin, boundary } = makeOwnerFeishuDmScope(query);
    let round = 0;
    let execCount = 0;
    const seenToolResults: number[] = [];
    const llm: Llm = async (req: LlmRequest) => {
      round += 1;
      if (round === 1) {
        return {
          model: "test-model",
          stopReason: "tool_use",
          content: [
            { type: "tool_use", id: "tu_1", name: "list_phone_contacts", input: {} },
            { type: "tool_use", id: "tu_2", name: "list_phone_contacts", input: {} },
          ],
        };
      }
      const lastMsg = req.messages.at(-1);
      const resultBlocks = Array.isArray(lastMsg?.content)
        ? lastMsg.content.filter((b) => b.type === "tool_result")
        : [];
      seenToolResults.push(resultBlocks.length);
      return {
        model: "test-model",
        stopReason: "end_turn",
        content: [{ type: "text", text: "刚帮你查了，今天没有待跟进的联系人任务。" }],
      };
    };
    const reply = await draftPhoneReply({
      assistantName: "小助",
      llm,
      origin,
      boundary,
      partitionId: "part_multi",
      signal: new AbortController().signal,
      team: {
        tools: [{ name: "list_phone_contacts", description: "list", input_schema: { type: "object", properties: {} } }],
        execute: async () => {
          execCount += 1;
          return { out: JSON.stringify({ ok: true, contacts: [] }) };
        },
      },
      maxTokens: 512,
    });
    assert.equal(execCount, 2);
    assert.deepEqual(seenToolResults, [2]);
    assert.match(reply, /刚帮你查了/);
  }

  // 2. Undeclared tool + malformed reply_feishu_dm extra keys return structured error tool_results so the model recovers.
  {
    const { origin, boundary } = makeOwnerFeishuDmScope(query);
    let round = 0;
    const observedErrors: string[] = [];
    const llm: Llm = async (req: LlmRequest) => {
      round += 1;
      if (round === 1) {
        return {
          model: "test-model",
          stopReason: "tool_use",
          content: [{ type: "tool_use", id: "tu_bad_1", name: "read_agent", input: { id: "a1" } }],
        };
      }
      if (round === 2) {
        const prev = req.messages.at(-1);
        if (Array.isArray(prev?.content)) {
          for (const b of prev.content) {
            if (b.type === "tool_result" && b.is_error) observedErrors.push(b.content);
          }
        }
        return {
          model: "test-model",
          stopReason: "tool_use",
          content: [{ type: "tool_use", id: "tu_bad_2", name: "reply_feishu_dm", input: { text: "ok", unexpected: true } }],
        };
      }
      const prev = req.messages.at(-1);
      if (Array.isArray(prev?.content)) {
        for (const b of prev.content) {
          if (b.type === "tool_result" && b.is_error) observedErrors.push(b.content);
        }
      }
      return {
        model: "test-model",
        stopReason: "end_turn",
        content: [{ type: "text", text: "目前在飞书通道里看不了本地终端详情，建议回到电脑端查看。" }],
      };
    };
    let recoverTel: PhoneReplyTelemetry | undefined;
    const reply = await draftPhoneReply({
      assistantName: "小助",
      llm,
      origin,
      boundary,
      partitionId: "part_recover",
      signal: new AbortController().signal,
      maxTokens: 512,
      onTelemetry: (t) => { recoverTel = t; },
    });
    assert.equal(observedErrors.length, 2);
    assert.match(observedErrors[0]!, /未提供工具/);
    assert.match(observedErrors[1]!, /只接受单个非空 text 字段/);
    assert.ok(recoverTel?.recoveredErrors?.includes("undeclared_tool:read_agent"));
    assert.ok(recoverTel?.recoveredErrors?.includes("malformed_reply_input"));
    assert.match(reply, /回到电脑端查看/);
  }

  // 3. Unverified claim triggers 1x correction nudge; if model still violates on owner DM, honest fallback prevents silent drop.
  {
    const { origin, boundary } = makeOwnerFeishuDmScope(query);
    let calls = 0;
    let tel: PhoneReplyTelemetry | undefined;
    const llm: Llm = async () => {
      calls += 1;
      return {
        model: "test-model",
        stopReason: "end_turn",
        content: [{ type: "text", text: "我刚刚已经在手机里通知完同事并帮你处理好了。" }],
      };
    };
    const reply = await draftPhoneReply({
      assistantName: "小助",
      llm,
      origin,
      boundary,
      partitionId: "part_nudge",
      signal: new AbortController().signal,
      maxTokens: 512,
      onTelemetry: (t) => { tel = t; },
    });
    assert.equal(calls, 2);
    assert.ok(reply.trim().length > 0, "owner DM should get an honest fallback instead of silent drop");
    assert.equal(tel?.nudged, true);
    assert.equal(tel?.fallbackUsed, true);
    assert.equal(tel?.dropReason, "unverified_claim_fallback");
  }

  // 4. Exhausted tool rounds run final tool-free synthesis instead of silently returning "".
  {
    const { origin, boundary } = makeOwnerFeishuDmScope(query);
    let calls = 0;
    let sawToolChoiceNone = false;
    const llm: Llm = async (req: LlmRequest) => {
      calls += 1;
      if (req.toolChoice === "none") {
        sawToolChoiceNone = true;
        return {
          model: "test-model",
          stopReason: "end_turn",
          content: [{ type: "text", text: "已经核对过四轮，暂无新的变更事项。" }],
        };
      }
      return {
        model: "test-model",
        stopReason: "tool_use",
        content: [{ type: "tool_use", id: `tu_${calls}`, name: "list_phone_contacts", input: {} }],
      };
    };
    const reply = await draftPhoneReply({
      assistantName: "小助",
      llm,
      origin,
      boundary,
      partitionId: "part_rounds",
      signal: new AbortController().signal,
      team: {
        tools: [{ name: "list_phone_contacts", description: "list", input_schema: { type: "object", properties: {} } }],
        execute: async () => ({ out: JSON.stringify({ ok: true, contacts: [] }) }),
      },
      maxTokens: 512,
    });
    assert.equal(sawToolChoiceNone, true);
    assert.match(reply, /暂无新的变更事项/);
  }

  // 5. Explicit NO_REPLY reports structured dropReason="no_reply".
  {
    const { origin, boundary } = makeOwnerFeishuDmScope(query);
    let tel: PhoneReplyTelemetry | undefined;
    const llm: Llm = async () => ({
      model: "test-model",
      stopReason: "end_turn",
      content: [{ type: "text", text: "NO_REPLY" }],
    });
    const reply = await draftPhoneReply({
      assistantName: "小助",
      llm,
      origin,
      boundary,
      partitionId: "part_noreply",
      signal: new AbortController().signal,
      maxTokens: 512,
      onTelemetry: (t) => { tel = t; },
    });
    assert.equal(reply, "");
    assert.equal(tel?.dropReason, "no_reply");
  }
});

test("FeishuApiError HTTP 429 and code 99991400 are retryable and never poison interactivePatchUnsupported", async () => {
  const err429 = new FeishuApiError("too many requests", 429);
  assert.equal(err429.isRateLimited, true);
  assert.equal(err429.isRejection, false);
  assert.equal(classifyFeishuApiFailure(err429).rejected, false);

  const errCode = new FeishuApiError("frequency limit", 200, 99991400);
  assert.equal(errCode.isRateLimited, true);
  assert.equal(errCode.isRejection, false);
  assert.equal(classifyFeishuApiFailure(errCode).rejected, false);

  let patchAttempt = 0;
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("/tenant_access_token/internal")) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: "t_b34", expire: 7200 }), { status: 200 });
    }
    patchAttempt += 1;
    if (patchAttempt === 1) {
      return new Response(JSON.stringify({ code: 99991400, msg: "rate limited" }), { status: 429 });
    }
    return new Response(JSON.stringify({ code: 230001, msg: "unsupported message type" }), { status: 400 });
  };
  const api = new FeishuApiClient({
    appId: "cli_1234567890abcdef",
    appSecret: "secret_placeholder_12345",
    region: "feishu",
    baseUrlOverride: "https://open.feishu.example.test",
    fetchImpl: fakeFetch,
  });

  const rateLimited = await api.patchInteractiveCard("om_card_1", { elements: [] });
  assert.equal(rateLimited.ok, false);
  assert.equal(rateLimited.rejected, undefined);
  assert.equal(api.supportsInteractiveCardPatch(), true, "HTTP 429 must NOT permanently disable card patching");

  const realRejection = await api.patchInteractiveCard("om_card_1", { elements: [] });
  assert.equal(realRejection.ok, false);
  assert.equal(realRejection.rejected, true);
  assert.equal(api.supportsInteractiveCardPatch(), false, "Real 400 rejection disables card patching");
});

test("resolvePhoneAcpConfig caps effort and enables safe cloud fallback without weakening permissionMode", () => {
  const shortCfg = resolvePhoneAcpConfig(
    { harness: "codex", effort: "xhigh", permissionMode: "full", fallbacks: [{ harness: "claude" }] },
    { hasFallbackLlm: true, queryText: "现在几点了？" },
  );
  assert.equal(shortCfg.effort, "low");
  assert.equal(shortCfg.permissionMode, "ask");
  assert.deepEqual(shortCfg.fallbacks, []);
  assert.equal(shortCfg.fallbackToModel, true);

  const longQuery = "请帮我详细对比这周三个需求文档的交付风险、阻塞项、依赖排期以及下周迭代计划，按优先级分别列出核心结论、待确认清单和建议动作，顺便把需要我今天拍板的决策点单独标出来。";
  const longCfg = resolvePhoneAcpConfig(
    { harness: "codex", effort: "high", permissionMode: "ask" },
    { hasFallbackLlm: false, queryText: longQuery },
  );
  assert.equal(longCfg.effort, "medium");
  assert.equal(longCfg.fallbackToModel, false);
});

test("Phone ACP session never switches to backup local ACP harnesses when autoFailover=true, falling back straight to cloud fallbackLlm", async (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const calledHarnesses: string[] = [];
  let cloudFallbackCalls = 0;
  const hostDevice = {
    id: "dev_host_phone_acp",
    kind: "host" as const,
    name: "Studio Mac",
    online: true,
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
  };
  const assistant = new Assistant({
    store,
    executionMode: "acp",
    autoFailover: true,
    acp: { deviceId: hostDevice.id, harness: "codex", effort: "xhigh", permissionMode: "full" },
    llm: async () => {
      cloudFallbackCalls += 1;
      return { model: "cloud-fallback", stopReason: "end_turn", content: [{ type: "text", text: "已通过云端备用模型完成回复。" }] };
    },
    model: "cloud-fallback",
    name: "小助",
    confirm: "never",
    host: {
      devices: () => [hostDevice],
      agents: () => [],
      acpHarnesses: () => [
        { id: "codex", label: "Codex", available: true, command: "codex", args: [], supportsModelSelect: true, supportsSessionResume: true, models: [] },
        { id: "claude", label: "Claude", available: true, command: "claude", args: [], supportsModelSelect: true, supportsSessionResume: true, models: [] },
      ],
      resolveAcpHarnesses: async () => [
        { id: "codex", label: "Codex", available: true, command: "codex", args: [], supportsModelSelect: true, supportsSessionResume: true, models: [] },
        { id: "claude", label: "Claude", available: true, command: "claude", args: [], supportsModelSelect: true, supportsSessionResume: true, models: [] },
      ],
      call: async (_deviceId, method, params) => {
        if (method === "acp.prompt") {
          const p = params as {
            harness?: string;
            effort?: string;
            fallbacks?: unknown[];
            fallbackToRelayModel?: boolean;
            disableNativeTools?: boolean;
            forceNewSession?: boolean;
          };
          calledHarnesses.push(String(p.harness ?? ""));
          assert.equal(p.effort, "low");
          assert.equal(p.fallbacks, undefined, "phone ACP must not pass local backup harnesses in fallbacks");
          assert.equal(p.fallbackToRelayModel, true);
          assert.equal(p.disableNativeTools, true);
          assert.equal(p.forceNewSession, true);
          return { ok: false, text: "", error: "rate_limit_exceeded", fallbackToModelMode: true } as never;
        }
        return {} as never;
      },
      toViewers: () => {},
      log: () => {},
    },
  });
  t.after(() => assistant.close());

  const phoneLlm = (
    assistant as unknown as {
      createAcpLlmForSession: (sk: string, opts?: Record<string, unknown>) => Llm | undefined;
    }
  ).createAcpLlmForSession("assistant:phone:part_iso", {
    permissionModeOverride: "ask",
    phoneQueryText: "你好",
  });
  assert.ok(phoneLlm);
  const res = await phoneLlm!({
    system: "test",
    messages: [{ role: "user", content: "你好" }],
    tools: [],
    maxTokens: 128,
  });
  assert.deepEqual(calledHarnesses, ["codex"], "phone ACP must never switch to backup local harness claude");
  assert.equal(cloudFallbackCalls, 1, "phone ACP must fail over directly to cloud fallbackLlm");
  assert.equal(res.model, "cloud-fallback");
});

test("Feishu default text mode posts at most one fenced slow-turn plain-text notice with zero cards and logs empty direct replies", async () => {
  assert.equal(FEISHU_DEFAULT_REPLY_MODE, "text");

  const cardReplies: unknown[] = [];
  const textReplies: string[] = [];
  const fakeApi = {
    replyInteractiveCard: async () => {
      cardReplies.push(true);
      return { messageId: "om_card_unexpected" };
    },
    patchInteractiveCard: async () => ({ ok: true }),
    supportsInteractiveCardPatch: () => true,
    replyTextMessage: async (_mid: string, text: string) => {
      textReplies.push(text);
      return { messageId: `om_txt_${textReplies.length}` };
    },
  } as unknown as FeishuApiClient;

  // 1. Slow turn triggers exactly one concise plain-text notice and zero cards.
  const ctrl = new FeishuProgressCardController({
    api: fakeApi,
    bindingId: "fb_slow",
    messageId: "om_trigger_1",
    pinThread: false,
    assistantName: "小助",
    isAllowed: () => true,
    slowTextNoticeDelayMs: SLOW_PROGRESS_TEST_DELAY_MS,
  });
  ctrl.armSlowProgress();
  await new Promise((r) => setTimeout(r, SLOW_PROGRESS_WAIT_MS));
  assert.equal(cardReplies.length, 0);
  assert.equal(textReplies.length, 1);
  assert.equal(ctrl.sentSlowTextNotice, true);
  ctrl.cancel();

  // 2. Takeover/recall fence blocks the slow-turn plain-text notice cleanly.
  let allowed = true;
  const fencedCountBefore = textReplies.length;
  const fencedCtrl = new FeishuProgressCardController({
    api: fakeApi,
    bindingId: "fb_slow",
    messageId: "om_trigger_2",
    pinThread: false,
    assistantName: "小助",
    isAllowed: () => allowed,
    slowTextNoticeDelayMs: SLOW_PROGRESS_TEST_DELAY_MS,
  });
  fencedCtrl.armSlowProgress();
  allowed = false;
  await new Promise((r) => setTimeout(r, SLOW_PROGRESS_WAIT_MS));
  assert.equal(textReplies.length, fencedCountBefore);
  assert.equal(fencedCtrl.sentSlowTextNotice, false);
  fencedCtrl.cancel();

  // 3. sendFeishuDirectReply emits structured warn + traceId when ask() returns "".
  const events: Array<{ level: string; msg: string; data?: Record<string, unknown> }> = [];
  const binding = {
    bindingId: "fb_b34",
    connectorId: "feishu_b34",
    region: "feishu",
    feishuName: "小助",
  } as unknown as FeishuBindingRecord;
  await sendFeishuDirectReply({
    ask: async () => "",
    binding,
    ctx: {
      connectorId: "feishu_b34",
      region: "feishu",
      appId: "cli_1234567890abcdef",
      botOpenId: "ou_bot",
      botName: "小助",
      eventType: "im.message.receive_v1",
      payload: {},
      api: fakeApi,
      markInbound: () => {},
      markOutbound: () => {},
    },
    senderOpenId: "ou_owner",
    isOwner: true,
    chatId: "oc_dm_1",
    messageId: "om_empty_1",
    isGroup: false,
    mentionedBot: false,
    text: "你好",
    traceId: "tr_fs_empty_test",
    onEvent: (level, msg, data) => { events.push({ level, msg, data }); },
  });
  const emptyWarn = events.find((e) => e.level === "warn" && e.msg.includes("empty reply"));
  assert.ok(emptyWarn, "empty direct reply must emit a warn event instead of silent drop");
  assert.equal(emptyWarn?.data?.traceId, "tr_fs_empty_test");
});
