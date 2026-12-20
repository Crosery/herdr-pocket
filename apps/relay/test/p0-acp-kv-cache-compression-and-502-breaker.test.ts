import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { Device, RpcParams, RpcResult } from "@herdr-pocket/protocol";
import {
  buildAcpSystemWithRelayToolProtocol,
  createAcpBackedLlm,
  splitAcpStableSystemAndVolatileContext,
  summarizeToolSchema,
} from "../src/assistant/acpLlmBridge.ts";
import { Assistant } from "../src/assistant/assistant.ts";
import { isTransportFailureError, makeLlm, type LlmRequest, type ToolDef } from "../src/assistant/llm.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import { Store } from "../src/store.ts";

function makeDevice(id: string, name: string): Device {
  return {
    id,
    name,
    kind: "host",
    online: true,
    createdAt: 1,
    lastSeenAt: Date.now(),
    platform: "darwin",
  };
}

describe("Track 10D: ACP KV-cache stable system split, tool bridge compression, lightweight low effort, and HTTP 502/503/504 breaker", () => {
  test("10D-1: splitAcpStableSystemAndVolatileContext keeps ACP params.system byte-identical across minutes/memory recall while delivering live context in prompt", async () => {
    const basePersona = [
      "你是小羊，温和简洁的私人助理。",
      "",
      "# 关于你我记着的事",
      "- [核心偏好] 习惯简洁直接汇报",
      "当前话题联想到的记忆：",
      "- [直连] 刚才在看部署脚本",
      "- [1跳联想] 上周提过测试环境端口",
      "使用边界：当前你明确说的话优先于旧记忆和旧推断。",
      "",
      "# 现况（00:22 的快照）",
      "现在：2026-12-21 00:22（UTC+8）",
      "电脑：MacBook（在线）",
      "agent：共 4 个，等我 0，在跑 1，跑完没看 0，空闲 3",
      "在跑的：",
      "- demo | Codex | MacBook | 跑了 10s | key=dev/hc:t1",
      "空闲的没有列出，要看用 list_agents。",
    ].join("\n");

    const nextMinuteSystem = [
      "你是小羊，温和简洁的私人助理。",
      "",
      "# 关于你我记着的事",
      "- [核心偏好] 习惯简洁直接汇报",
      "当前话题联想到的记忆：",
      "- [直连] 这次换成了全新话题联想",
      "使用边界：当前你明确说的话优先于旧记忆和旧推断。",
      "",
      "# 现况（00:23 的快照）",
      "现在：2026-12-21 00:23（UTC+8）",
      "电脑：MacBook（在线）",
      "agent：共 5 个，等我 1，在跑 0，跑完没看 1，空闲 3",
      "等我的：",
      "- build | Claude | MacBook | 等了 3s | key=dev/hc:t2",
      "空闲的没有列出，要看用 list_agents。",
    ].join("\n");

    const s1 = splitAcpStableSystemAndVolatileContext(basePersona);
    const s2 = splitAcpStableSystemAndVolatileContext(nextMinuteSystem);

    assert.equal(s1.stableSystem, s2.stableSystem, "ACP stableSystem must be byte-identical across minute ticks and dynamic memory recalls");
    assert.ok(!s1.stableSystem.includes("# 现况"), "stableSystem must strip volatile # 现况 snapshot");
    assert.ok(!s1.stableSystem.includes("当前话题联想到的记忆"), "stableSystem must strip volatile recalled memory");
    assert.ok(s1.stableSystem.includes("# 关于你我记着的事"), "stableSystem must preserve frozen core memory header");
    assert.ok(s1.stableSystem.includes("习惯简洁直接汇报"), "stableSystem must preserve frozen core memory facts");
    assert.ok(s1.stableSystem.includes("使用边界："), "stableSystem must preserve memory usage boundary");
    assert.ok(s1.volatileContext.includes("# 现况（00:22 的快照）"));
    assert.ok(s1.volatileContext.includes("刚才在看部署脚本"));
    assert.ok(s2.volatileContext.includes("# 现况（00:23 的快照）"));
    assert.ok(s2.volatileContext.includes("这次换成了全新话题联想"));

    // End-to-end via createAcpBackedLlm: verify params.system stays identical across 2 turns while prompt gets live snapshot
    const sent: Array<RpcParams<"acp.prompt">> = [];
    const dev = makeDevice("dev-kv", "MacBook");
    const sampleTools: ToolDef[] = [
      {
        name: "list_agents",
        description: "列出所有电脑上的 Agent 状态与运行情况。",
        input_schema: { type: "object", properties: { host: { type: "string" } } },
      },
    ];
    let httpFallbackReq: LlmRequest | null = null;
    const mkTurnLlm = (online: boolean) =>
      createAcpBackedLlm({
        sessionKey: "assistant:main",
        timeoutMs: 30_000,
        getAcpConfig: () => ({ harness: "omp", model: "gemini-4", effort: "auto", fallbackToModel: true }),
        resolveHostDevice: () => (online ? dev : undefined),
        callAcpPrompt: async (_deviceId, params): Promise<RpcResult<"acp.prompt">> => {
          sent.push(params);
          return { ok: true, text: "你好，我在。", usedHarness: "omp", steps: [] };
        },
        fallbackLlm: async (req) => {
          httpFallbackReq = req;
          return { model: "http-fallback", stopReason: "end_turn", content: [{ type: "text", text: "ok" }] };
        },
      });

    await mkTurnLlm(true)({ system: basePersona, messages: [{ role: "user", content: "你好" }], tools: sampleTools });
    await mkTurnLlm(true)({ system: nextMinuteSystem, messages: [{ role: "user", content: "在吗" }], tools: sampleTools });

    assert.equal(sent.length, 2);
    assert.equal(sent[0]!.system, sent[1]!.system, "ACP params.system must stay byte-identical across turns");
    assert.ok(sent[0]!.prompt.includes("# 现况（00:22 的快照）"), "Turn 1 prompt must carry 00:22 live status");
    assert.ok(sent[1]!.prompt.includes("# 现况（00:23 的快照）"), "Turn 2 prompt must carry 00:23 live status");
    assert.ok(sent[1]!.prompt.includes("这次换成了全新话题联想"), "Turn 2 prompt must carry recalled topic memory");

    // HTTP fallback path MUST preserve original req.system untouched (zero regressions to HTTP prompt tests)
    await mkTurnLlm(false)({ system: basePersona, messages: [{ role: "user", content: "你好" }], tools: sampleTools });
    assert.ok(httpFallbackReq !== null);
    assert.equal((httpFallbackReq as LlmRequest).system, basePersona);
  });

  test("10D-2: buildAcpSystemWithRelayToolProtocol shrinks a 50-tool Relay bridge by >= 45% while preserving interactive tool guidance", () => {
    const tools: ToolDef[] = [
      {
        name: "browser_act",
        description:
          "操作已授权的跨平台 Chromium 浏览器。默认使用 snapshot 读页面正文；多步连续操作优先用 op='batch' 传入 actions 数组一次执行并自动等待稳定，支持 screenshotAfter/visualDiffAfter/snapshotAfter 一步拿回结果。",
        input_schema: {
          type: "object",
          properties: {
            device: { type: "string" },
            op: { type: "string" },
            url: { type: "string" },
            target: { type: "string" },
            actions: { type: "array" },
            screenshotAfter: { type: "boolean" },
            visualDiffAfter: { type: "boolean" },
            snapshotAfter: { type: "boolean" },
          },
          required: ["op"],
        },
      },
      {
        name: "computer_act",
        description: "操控已授权的电脑或手机，支持 list_apps / get_app_state / click / drag / press_key / run_actions 批量执行。",
        input_schema: {
          type: "object",
          properties: {
            device: { type: "string" },
            tool: { type: "string" },
            args: { type: "object" },
          },
          required: ["tool"],
        },
      },
    ];
    for (let i = 0; i < 48; i += 1) {
      const props: Record<string, { type: string }> = {};
      for (let p = 0; p < 16; p += 1) {
        props[`param_${p}`] = { type: "string" };
      }
      tools.push({
        name: `workspace_tool_${i}`,
        description: `执行工作区辅助操作 #${i}。本工具会在指定配对设备上安全校验参数、检查当前上下文权限、自动过滤敏感字段、并将结构化结果和执行摘要完整返回给中枢，供后续多步决策与状态同步使用，同时避免重复轮询。`,
        input_schema: {
          type: "object",
          properties: props,
          required: ["param_0"],
        },
      });
    }

    // Baseline pre-10D length: 160-char description + 20 props + ", " separator + 430-char preamble
    const legacyBaselineChars =
      430 +
      tools.reduce((sum, t) => {
        const props = Object.keys((t.input_schema as { properties?: Record<string, unknown> }).properties ?? {});
        const maxProps = t.name === "browser_act" || t.name === "computer_act" ? 64 : 20;
        const maxDesc = t.name === "browser_act" || t.name === "computer_act" ? 420 : 160;
        const line = `- ${t.name}(${props.slice(0, maxProps).join(", ")}): ${t.description.slice(0, maxDesc)}`;
        return sum + line.length + 1;
      }, 0);

    const compressed = buildAcpSystemWithRelayToolProtocol("", tools, { disableNativeTools: false });
    const reductionRatio = 1 - compressed.length / legacyBaselineChars;
    assert.ok(
      reductionRatio >= 0.45,
      `Expected >= 45% ACP tool bridge compression, got ${(reductionRatio * 100).toFixed(1)}% (${compressed.length} vs ${legacyBaselineChars})`,
    );

    const browserLine = summarizeToolSchema(tools[0]!);
    assert.ok(browserLine.includes("batch") && browserLine.includes("screenshotAfter"));
    assert.ok(compressed.includes("run_actions"));
  });

  test("10D-3b: lightweight background ACP calls (assistant:sub / woken) downgrade effort=auto to low while foreground keeps auto", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-10d-effort-"));
    const store = new Store(join(dir, "relay.db"));
    const workspace = store.workspace(new Sealer(null));
    t.after(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const hostDev = makeDevice("dev-bg", "MacBook");
    const capturedCalls: Array<{ sessionKey: string; effort?: string }> = [];

    const asst = new Assistant({
      store,
      workspace,
      executionMode: "acp",
      acp: { harness: "omp", model: "google-ai-ultra/gemini-4-hydrogen", effort: "auto", deviceId: hostDev.id, fallbackToModel: false },
      host: {
        devices: () => [hostDev],
        agents: () => [],
        toViewers: () => {},
        log: () => {},
        call: (async (_deviceId: string, method: string, params: unknown) => {
          if (method === "acp.prompt") {
            const p = params as RpcParams<"acp.prompt">;
            capturedCalls.push({ sessionKey: p.sessionKey, effort: p.effort });
            return { ok: true, text: "收到。", usedHarness: "omp", steps: [] };
          }
          return {};
        }) as unknown as NonNullable<ConstructorParameters<typeof Assistant>[0]["host"]["call"]>,
      },
    });
    t.after(() => asst.close());

    // 1. Background sub-assistant call -> lightweight=true -> effort="low"
    const subRuntime = asst.getSubAssistantRuntime();
    assert.ok(subRuntime.llm, "expected ACP sub-assistant LLM");
    await subRuntime.llm({ system: "你是副助理", messages: [{ role: "user", content: "总结" }], tools: [] });

    // 2. Foreground user chat -> keeps effort="auto"
    asst.say("你好");
    const deadline = Date.now() + 2_000;
    while (!capturedCalls.some((c) => c.sessionKey === "assistant:main") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const subCall = capturedCalls.find((c) => c.sessionKey === "assistant:sub");
    const mainCall = capturedCalls.find((c) => c.sessionKey === "assistant:main");
    assert.equal(subCall?.effort, "low", "background lightweight ACP call must downgrade auto effort to low");
    assert.equal(mainCall?.effort, "auto", "foreground assistant:main turn must preserve configured auto effort");
  });

  test("10D-4: HTTP 502/503/504 (relay_unavailable) trips origin transport breaker so 9 sibling custom models skip in 0ms", async () => {
    // Classification checks
    assert.equal(isTransportFailureError(new Error('HTTP 502 {"error":{"code":"relay_unavailable"}}'), false), true);
    assert.equal(isTransportFailureError(new Error("HTTP 503 Service Unavailable"), false), true);
    assert.equal(isTransportFailureError(new Error("HTTP 504 Gateway Timeout"), false), true);
    assert.equal(isTransportFailureError(new Error('HTTP 502 {"error":{"code":"relay_unavailable"}}'), true), false, "caller abort must not trip");
    // Per-model HTTP status codes must NOT trip origin-wide transport breaker EVEN IF body mentions "service unavailable" or "bad gateway" (P1-2 regression)
    for (const code of [400, 401, 403, 404, 429, 500]) {
      assert.equal(
        isTransportFailureError(new Error(`HTTP ${code} upstream model error`), false),
        false,
        `HTTP ${code} must remain per-model and not trip origin transport breaker`,
      );
      assert.equal(
        isTransportFailureError(new Error(`HTTP ${code}: service unavailable — model quota exhausted`), false),
        false,
        `HTTP ${code} mentioning 'service unavailable' in body MUST NOT trip 60s origin breaker`,
      );
      assert.equal(
        isTransportFailureError(new Error(`HTTP ${code}: bad gateway / gateway timeout detail`), false),
        false,
        `HTTP ${code} mentioning 'bad gateway' in body MUST NOT trip 60s origin breaker`,
      );
    }
    // Status-less transport / gateway phrase still trips breaker
    assert.equal(isTransportFailureError(new Error("upstream service unavailable"), false), true);
    assert.equal(isTransportFailureError(new Error("relay_unavailable"), false), true);

    // Real makeLlm failover: 9 models on dead 502 origin + 1 healthy backup on distinct origin
    const originalFetch = globalThis.fetch;
    const hitUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      hitUrls.push(url);
      if (url.startsWith("https://dead-gateway.example.test")) {
        return new Response('{"error":{"code":"relay_unavailable"}}', { status: 502 });
      }
      return new Response(
        [
          `data: ${JSON.stringify({ choices: [{ delta: { content: "备用网关正常响应" }, finish_reason: "stop" }] })}`,
          "",
          "data: [DONE]",
          "",
        ].join("\n"),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }) as typeof fetch;

    try {
      const deadTargets = Array.from({ length: 9 }, (_, i) => ({
        provider: "openai" as const,
        protocol: "openai" as const,
        model: `custom-model-${i + 1}`,
        apiKey: "sk-test",
        baseUrl: "https://dead-gateway.example.test/v1",
      }));
      const llm = makeLlm({
        targets: [
          ...deadTargets,
          {
            provider: "openai",
            protocol: "openai",
            model: "backup-healthy",
            apiKey: "sk-test",
            baseUrl: "https://healthy-backup.example.test/v1",
          },
        ],
      });
      const res = await llm({ system: "sys", messages: [{ role: "user", content: "你好" }], tools: [] });
      assert.equal(res.model, "backup-healthy");
      const deadHits = hitUrls.filter((u) => u.startsWith("https://dead-gateway.example.test"));
      assert.equal(deadHits.length, 1, `Dead 502 origin must be tried at most once across 9 sibling models, got ${deadHits.length}`);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("10D-5 (P1-1 regression): splitAcpStableSystemAndVolatileContext stops at ## subheadings and [来源渠道] so multi-round stable instructions are never swallowed", () => {
    const sys = [
      "你是小羊。",
      "",
      "# 现况（01:22 的快照）",
      "当前时间：2026-12-21 01:22",
      "在线主机：mac-studio (2 agents)",
      "",
      "## 自主优先三级分流",
      "大部分日常事务直接完成。",
      "",
      "## 已启用的扩展工具包",
      "- browser_act",
      "",
      "## 持久目标模式（/goal）",
      "多步执行直至交付。",
      "",
      "[来源渠道：飞书私聊]",
    ].join("\n");

    const { stableSystem, volatileContext } = splitAcpStableSystemAndVolatileContext(sys);
    assert.ok(volatileContext.includes("# 现况（01:22 的快照）"), "clock snapshot belongs in volatileContext");
    assert.ok(stableSystem.includes("## 自主优先三级分流"), "## subheading MUST stay in stableSystem across round >= 1");
    assert.ok(stableSystem.includes("## 已启用的扩展工具包"), "## tool pack subheading MUST stay in stableSystem");
    assert.ok(stableSystem.includes("## 持久目标模式（/goal）"), "## goal mode subheading MUST stay in stableSystem");
    assert.ok(stableSystem.includes("[来源渠道：飞书私聊]"), "[来源渠道] tag MUST stay in stableSystem");
    assert.equal(volatileContext.includes("## 自主优先三级分流"), false);
    assert.equal(volatileContext.includes("[来源渠道：飞书私聊]"), false);
  });
});
