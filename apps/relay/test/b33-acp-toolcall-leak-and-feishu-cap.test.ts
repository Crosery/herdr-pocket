/**
 * B33 P0 regression suite:
 *  1. Cross-turn short confirmation ("是的") inherits previously mentioned/unlocked
 *     `reply_feishu_group` and executes cleanly via ACP without leaking raw `{"tool_calls":[...]}`.
 *  2. `acpLlmBridge` dynamically accepts legitimate registered tools on eligible owner turns
 *     (still routed through SafetyBoundary & SingleOutboundGateway) and unconditionally strips
 *     unknown/disallowed `{"tool_calls":[...]}` JSON so raw JSON never reaches users.
 *  3. Paired desktop/mobile owner sending with `clientMessageId` + `sourceDevice` + `origin.sender`
 *     passes `resolveAssistantTurnAuthority`, receives all 4 `feishu` actions from
 *     `app_capabilities_list({ domain: "feishu" })`, and executes `feishu.list_contacts_chats`
 *     with 0 false permission blocks while keeping non-owner/system/external paths strictly blocked.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Device } from "@herdr-pocket/protocol";
import {
  createAcpBackedLlm,
  parseAcpStructuredToolCalls,
} from "../src/assistant/acpLlmBridge.ts";
import {
  DISALLOWED_TOOL_CALL_FALLBACK_TEXT,
  inheritCrossTurnTools,
  sanitizeAssistantFinalReply,
} from "../src/assistant/acpToolCallGuard.ts";
import {
  APP_CAPABILITIES_INVOKE_TOOL,
  APP_CAPABILITIES_LIST_TOOL,
  resolveAssistantTurnAuthority,
} from "../src/assistant/capabilities/index.ts";
import { CHANNEL_REPLY_TOOL_MAP } from "../src/assistant/channelTools.ts";
import type { Llm, LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import { isShortContinuationQuery } from "../src/assistant/promptCompiler.ts";
import { Relay } from "../src/server.ts";

function textResult(text: string): LlmResult {
  return { model: "fixture", stopReason: "end_turn", content: [{ type: "text", text }] };
}

function toolResult(name: string, input: Record<string, unknown>, id = `call_${randomUUID().slice(0, 8)}`): LlmResult {
  return { model: "fixture", stopReason: "tool_use", content: [{ type: "tool_use", id, name, input }] };
}

function extractLastToolResult(req: LlmRequest): string | null {
  for (let i = req.messages.length - 1; i >= 0; i -= 1) {
    const content = req.messages[i]?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block.type === "tool_result") return block.content;
    }
  }
  return null;
}

async function createRelayFixture(
  t: TestContext,
  opts: { llm?: Llm; acpPromptHandler?: (params: Record<string, unknown>) => Promise<{ ok: boolean; text: string; usedHarness?: string; usedModel?: string }> } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "b33-toolcall-cap-"));
  const requests: LlmRequest[] = [];
  const acpCalls: Array<Record<string, unknown>> = [];
  const feishuSent: Array<{ text: string; threadId?: string; chatType?: string; humanConfirmed?: boolean }> = [];

  const relay = new Relay({
    dbPath: join(dir, "relay.db"),
    adminToken: randomUUID(),
    releasePollIntervalMs: 0,
    autoSyncUiBundles: false,
    pluginModelSyncIntervalMs: 0,
    assistantTiming: { coalesceWindowMs: 0, noticeGapMs: 0 },
    log: () => {},
    ...(opts.llm
      ? {
          llm: async (req) => {
            requests.push(req);
            return opts.llm!(req);
          },
        }
      : {}),
  });
  t.after(async () => {
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const port = await relay.listen(0, "localhost");
  const baseUrl = `http://localhost:${port}`;
  const viewer = relay.store.createDevice({ name: "CroseryDemoMac", kind: "viewer" });
  const hostDev: Device = {
    id: "dev_host_b33",
    name: "DemoMac",
    kind: "host",
    online: true,
    createdAt: 1000,
    lastSeenAt: 2000,
  };

  const hostRef = (relay.assistant as unknown as { host: Record<string, unknown> }).host;
  hostRef.devices = () => [hostDev, viewer.device];
  hostRef.agents = () => [];
  hostRef.acpHarnesses = () => [{ id: "claude", name: "Claude Code", installed: true, available: true }];
  hostRef.call = async (_deviceId: string, method: string, params: Record<string, unknown>) => {
    if (method === "acp.prompt" && opts.acpPromptHandler) {
      acpCalls.push(params);
      return opts.acpPromptHandler(params);
    }
    return { ok: true, method, params };
  };

  const feishuBridge = (relay as unknown as { feishuBridge: Record<string, unknown> }).feishuBridge;
  feishuBridge.sendOutbound = async (sendOpts: { text: string; threadId?: string; chatType?: string; humanConfirmed?: boolean }) => {
    feishuSent.push(sendOpts);
    return { ok: true, externalMessageId: "om_b33_sent_001", sentChunks: 1, totalChunks: 1 };
  };
  relay.assistant.registerOutboundAdapter("feishu", async (msg) => {
    feishuSent.push({
      text: msg.text,
      threadId: msg.threadId,
      chatType: msg.chatType,
      humanConfirmed: msg.phoneTarget?.humanConfirmed,
    });
    return { ok: true, externalMessageId: "om_b33_gw_001" };
  });

  async function askDesktopWithClientId(text: string): Promise<string> {
    const res = await fetch(`${baseUrl}/v1/assistant/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${viewer.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        text,
        clientMessageId: `cmsg_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
        sourceDevice: {
          viewerDeviceId: viewer.device.id,
          viewerDeviceName: viewer.device.name,
          viewerPlatform: "desktop",
        },
      }),
    });
    assert.equal(res.status, 200);
    await (relay.assistant as unknown as { chain: Promise<void> }).chain;
    return relay.assistant.state().items.filter((i) => i.role === "assistant").at(-1)?.text ?? "";
  }

  return { relay, viewer, hostDev, requests, acpCalls, feishuSent, askDesktopWithClientId };
}

test("1. P0 #1: short confirmation '是的' inherits reply_feishu_group, executes cleanly via ACP, and never leaks raw tool_calls JSON", async (t) => {
  assert.equal(isShortContinuationQuery("是的"), true);
  assert.equal(isShortContinuationQuery("确认"), true);
  assert.equal(isShortContinuationQuery("发吧"), true);

  const inherited = inheritCrossTurnTools({
    userQuery: "是的",
    recentTurnTools: ["list_social_channels"],
    recentUnlockedChannelTools: [],
    lastAssistantText: "你是说去「bot to bot 协作」那个群吗？这是中枢里连着的群，确认一下我就用 Herdr Pocket 助理 去打个招呼。",
    boundChannels: ["feishu"],
    isExternalPartition: false,
  });
  assert.ok(inherited.inheritedChannelTools.has(CHANNEL_REPLY_TOOL_MAP.feishu_group));
  assert.ok(inherited.stickyTools.has(CHANNEL_REPLY_TOOL_MAP.feishu_group));

  let acpCallIndex = 0;
  const f = await createRelayFixture(t, {
    acpPromptHandler: async (params) => {
      acpCallIndex += 1;
      const prompt = String(params.prompt ?? "");
      const system = String(params.system ?? "");
      if (acpCallIndex === 1) {
        // Turn 1: user asks to greet in group; assistant asks to confirm the group name.
        return {
          ok: true,
          usedHarness: "claude",
          usedModel: "demo-acp-model",
          text: "你是说去「bot to bot 协作」那个群吗？这是中枢里连着的群，确认一下我就用 Herdr Pocket 助理 去打个招呼。",
        };
      }
      if (acpCallIndex === 2) {
        // Turn 2 ("是的") round 0: verify reply_feishu_group IS exposed in ACP tool protocol,
        // and model emits the exact structured tool_calls JSON from image-18.png.
        assert.ok(
          system.includes("reply_feishu_group"),
          "reply_feishu_group must remain in ACP allowed tools on short confirmation turn '是的'",
        );
        return {
          ok: true,
          usedHarness: "claude",
          usedModel: "demo-acp-model",
          text: JSON.stringify({
            tool_calls: [
              {
                name: "reply_feishu_group",
                input: {
                  chatId: "oc_demo_bot_collab_01",
                  confirmed: true,
                  text: "大家好，我是小羊，2027 新年快乐。",
                },
              },
            ],
          }),
        };
      }
      // Turn 2 round 1: after tool execution, assistant returns natural Chinese confirmation.
      assert.ok(prompt.includes("工具结果") || prompt.includes("reply_feishu_group") || prompt.includes("已"));
      return {
        ok: true,
        usedHarness: "claude",
        usedModel: "demo-acp-model",
        text: "已经在「bot to bot 协作」群里打过招呼啦。",
      };
    },
  });

  f.relay.assistant.useModels({
    name: "小羊",
    voice: false,
    executionMode: "acp",
    acp: { harness: "claude", deviceId: f.hostDev.id, model: "demo-acp-model", fallbackToModel: false },
  });

  const turn1Reply = await f.askDesktopWithClientId("你去群里面打个招呼吧");
  assert.match(turn1Reply, /bot to bot 协作/);

  const turn2Reply = await f.askDesktopWithClientId("是的");
  assert.equal(f.feishuSent.length, 1, "reply_feishu_group must actually execute and send to Feishu group");
  assert.equal(f.feishuSent[0]?.threadId, "oc_demo_bot_collab_01");
  assert.equal(f.feishuSent[0]?.chatType, "group");
  assert.match(f.feishuSent[0]!.text, /大家好，我是小羊/);
  assert.ok(!turn2Reply.includes('"tool_calls"'), `raw tool_calls JSON must never leak to assistant bubble: ${turn2Reply}`);
  assert.match(turn2Reply, /打过招呼/);
});

test("2. P0 #1 Layer 2: acpLlmBridge dynamically permits registered tools when pruned, and strips unknown tool_calls JSON without leaking", async (t) => {
  // (A) Registered tool pruned from allowedToolNames is still parsed as tool_use when in registeredToolNames.
  const prunedRaw = JSON.stringify({
    tool_calls: [{ name: "reply_feishu_group", input: { chatId: "oc_group_2", confirmed: true, text: "hi" } }],
  });
  const dynamicAllowed = parseAcpStructuredToolCalls(
    prunedRaw,
    new Set(["list_agents", "search_tools"]),
    "r0",
    new Set(["list_agents", "search_tools", "reply_feishu_group"]),
  );
  assert.equal(dynamicAllowed.calls.length, 1);
  assert.equal(dynamicAllowed.calls[0]?.name, "reply_feishu_group");
  assert.equal(dynamicAllowed.cleanText, "");

  // (B) Unknown tool in {"tool_calls":[...]} NEVER leaks into cleanText (raw, fenced, inline, or truncated).
  const unknownCases = [
    JSON.stringify({ tool_calls: [{ name: "unknown_magic_tool", input: { target: "x" } }] }),
    `先帮你查一下\n\`\`\`json\n{"tool_calls":[{"name":"unknown_magic_tool","input":{}}]}\n\`\`\``,
    `我来试试 {"tool_calls":[{"name":"nonexistent_tool","input":{"a":1}}]} 好了`,
    `{"tool_calls":[{"name":"truncated_tool","input":{"partial":true`,
  ];
  for (const raw of unknownCases) {
    const parsed = parseAcpStructuredToolCalls(raw, new Set(["list_agents"]), "u0", new Set(["list_agents"]));
    assert.equal(parsed.calls.length, 0);
    assert.equal(parsed.strippedToolCall, true);
    assert.ok(!parsed.cleanText.includes("tool_calls"), `must strip raw tool_calls JSON from: ${raw}`);
  }

  // (C) Direct createAcpBackedLlm with unknown tool emits zero raw tool_calls to onText or returned content.
  const streamedChunks: string[] = [];
  const acpLlm = createAcpBackedLlm({
    sessionKey: "assistant:test_unknown",
    timeoutMs: 5000,
    getAcpConfig: () => ({ harness: "claude", deviceId: "dev_1", fallbackToModel: false }),
    resolveHostDevice: () => ({ id: "dev_1", name: "Mac", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 }),
    resolveRegisteredToolNames: () => new Set(["list_agents"]),
    callAcpPrompt: async () => ({
      ok: true,
      usedHarness: "claude",
      usedModel: "demo",
      text: JSON.stringify({ tool_calls: [{ name: "definitely_unregistered_tool", input: {} }] }),
    }),
  });
  const llmOut = await acpLlm({
    system: "test",
    messages: [{ role: "user", content: "试试" }],
    tools: [{ name: "list_agents", description: "list", input_schema: { type: "object", properties: {} } }],
    onText: (d) => streamedChunks.push(d),
  });
  const joined = [
    ...streamedChunks,
    ...llmOut.content.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text),
  ].join("");
  assert.ok(!joined.includes("tool_calls"), `ACP LLM bridge must never emit raw tool_calls JSON: ${joined}`);

  // (D) Full end-to-end ACP turn where model persistently emits unknown tool_calls JSON falls back cleanly without raw JSON.
  let roundCalls = 0;
  const f = await createRelayFixture(t, {
    acpPromptHandler: async () => {
      roundCalls += 1;
      if (roundCalls === 1) {
        return {
          ok: true,
          usedHarness: "claude",
          usedModel: "demo",
          text: JSON.stringify({ tool_calls: [{ name: "hallucinated_tool_xyz", input: { id: 1 } }] }),
        };
      }
      return {
        ok: true,
        usedHarness: "claude",
        usedModel: "demo",
        text: "刚刚那个工具当前不可用，我直接用中文给你回复结果。",
      };
    },
  });
  f.relay.assistant.useModels({
    name: "小羊",
    voice: false,
    executionMode: "acp",
    acp: { harness: "claude", deviceId: f.hostDev.id, model: "demo", fallbackToModel: false },
  });
  const reply = await f.askDesktopWithClientId("帮我做个测试");
  assert.ok(!reply.includes("tool_calls"), `final bubble must never leak raw tool_calls: ${reply}`);
  assert.match(reply, /中文给你回复|不可用/);
  assert.equal(roundCalls, 2, "disallowed tool_calls should trigger single rewrite nudge");

  // (E) Final relay reply sanitizer fallback check.
  const onlyJson = sanitizeAssistantFinalReply(`{"tool_calls":[{"name":"x","input":{}}]}`);
  assert.equal(onlyJson.strippedToolCall, true);
  assert.equal(onlyJson.text, DISALLOWED_TOOL_CALL_FALLBACK_TEXT);
});

test("3. P0 #2: paired desktop owner with clientMessageId & origin.sender lists all 4 feishu actions and invokes list_contacts_chats with 0 permission blocks", async (t) => {
  const toolOutputs: Record<string, Record<string, unknown>> = {};
  let step = 0;
  const f = await createRelayFixture(t, {
    llm: async (req) => {
      const lastTool = extractLastToolResult(req);
      if (lastTool) {
        const parsed = JSON.parse(lastTool) as Record<string, unknown>;
        if (step === 1) {
          toolOutputs.list = parsed;
          step = 2;
          return toolResult(APP_CAPABILITIES_INVOKE_TOOL, {
            domain: "feishu",
            action: "list_contacts_chats",
            args: { action: "list_chats" },
          });
        }
        if (step === 2) {
          toolOutputs.invoke = parsed;
          return textResult("已查到飞书能力目录和群列表。");
        }
      }
      step = 1;
      return toolResult(APP_CAPABILITIES_LIST_TOOL, { domain: "feishu" });
    },
  });

  // Seed a synced Feishu group thread in SocialPhoneService so list_contacts_chats returns real data.
  f.relay.socialPhone.store.ensureThread({
    assistantId: "main",
    bindingId: "fb_b33_feishu",
    connectorId: "conn_feishu_b33",
    channel: "feishu",
    roomId: "oc_bot_collab_demo",
    chatType: "group",
    title: "bot to bot 协作",
  });

  const finalReply = await f.askDesktopWithClientId("查一下中枢里的飞书能力域和群列表");
  assert.match(finalReply, /已查到飞书能力目录和群列表/);

  const listData = toolOutputs.list as {
    domains?: Array<{ domain: string; actions: Array<{ name: string }> }>;
    totalActions?: number;
  };
  assert.ok(listData, "app_capabilities_list output must be captured");
  const feishuDomain = listData.domains?.find((d) => d.domain === "feishu");
  assert.ok(feishuDomain, "feishu domain must exist");
  const actionNames = feishuDomain.actions.map((a) => a.name).sort();
  assert.deepEqual(actionNames, ["check_config", "list_contacts_chats", "send_text", "status"]);
  assert.equal(listData.totalActions, 4);

  const invokeData = toolOutputs.invoke as {
    ok?: boolean;
    errorCode?: string;
    data?: { items?: Array<{ roomId?: string; title?: string }> };
  };
  assert.ok(invokeData, "app_capabilities_invoke output must be captured");
  assert.equal(invokeData.ok, true, `feishu.list_contacts_chats must not be blocked: ${JSON.stringify(invokeData)}`);
  assert.equal(invokeData.errorCode, undefined);
  assert.ok(
    invokeData.data?.items?.some((item) => item.roomId === "oc_bot_collab_demo" && item.title === "bot to bot 协作"),
    "feishu.list_contacts_chats must return synced Feishu group thread",
  );

  // Security contract: system, external, external partition, and background wakes MUST stay denied!
  assert.equal(
    resolveAssistantTurnAuthority({
      occasion: "text",
      senderRole: "system",
      askFirst: false,
      items: [],
    }).verifiedOwner,
    false,
  );
  assert.equal(
    resolveAssistantTurnAuthority({
      occasion: "text",
      senderRole: "external",
      origin: { channel: "app", chatType: "dm", sender: "External", direction: "inbound" },
      askFirst: false,
      items: [],
    }).verifiedOwner,
    false,
  );
  assert.equal(
    resolveAssistantTurnAuthority({
      occasion: "woken",
      isBackgroundTask: true,
      origin: { channel: "app", chatType: "dm", sender: "Mac", direction: "inbound" },
      askFirst: false,
      items: [],
    }).verifiedOwner,
    false,
  );
  assert.equal(
    resolveAssistantTurnAuthority({
      occasion: "text",
      senderRole: "owner",
      isExternalPartition: true,
      origin: { channel: "app", chatType: "dm", sender: "Mac", direction: "inbound" },
      askFirst: false,
      items: [],
    }).verifiedOwner,
    false,
  );
});
