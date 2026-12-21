import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { WebSocket } from "ws";
import type { Device, RpcMethod, RpcParams, RpcResult, ServerFrame } from "@herdr-pocket/protocol";
import { PROTOCOL_VERSION, resolveHttpModelThinkingLevels } from "@herdr-pocket/protocol";
import {
  ADAPTIVE_LIGHTWEIGHT_TARGET_EFFORT,
  LIGHTWEIGHT_QUERY_MAX_CHARS,
  classifyCloudTurnEffort,
} from "../src/assistant/adaptiveEffort.ts";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import {
  makeLlm,
  resolveEffectiveWireReasoningEffort,
  resolveProtocolLightweightEffort,
  type LlmTarget,
  type ToolDef,
} from "../src/assistant/llm.ts";
import { EventLog } from "../src/eventlog.ts";
import { Relay } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";

const TEST_TOOLS: ToolDef[] = [
  { name: "list_agents", description: "List active agents", input_schema: { type: "object", properties: {} } },
  { name: "read_logs", description: "Read relay logs", input_schema: { type: "object", properties: {} } },
];

function wait(ms: number): Promise<void> {
  return new Promise((resolveFn) => setTimeout(resolveFn, ms));
}

function makeFakeApiKey(): string {
  return `${"sk"}-dummy-must-never-leak-${"0123456789abcdef0123456789abcdef"}`;
}

describe("Track B: Fail-closed Cloud Model adaptive reasoning effort classifier (positive, blind-negative, adversarial & PBT)", () => {
  test("converges explicitly whitelisted greetings, identity smalltalk, brief gratitude, casual chat & static trivia when configured high/xhigh/max/ultra", () => {
    const lightweightQueries = [
      "你好",
      "你好！",
      "你是老百姓吗",
      "在吗？",
      "早上好",
      "晚安~",
      "谢谢",
      "辛苦了！",
      "你是谁",
      "你叫什么名字",
      "哈哈不错",
      "hi",
      "hello there",
      "good morning!",
      "thanks!",
      "中国的首都是哪里？",
    ];
    for (const tier of ["high", "xhigh", "max", "ultra"]) {
      for (const query of lightweightQueries) {
        const d = classifyCloudTurnEffort({
          occasion: "text",
          userQuery: query,
          round: 0,
          configuredEffort: tier,
        });
        assert.equal(d.isLightweight, true, `expected lightweight for "${query}"`);
        assert.equal(d.converged, true, `expected converged=true for "${query}" at tier=${tier}`);
        assert.equal(d.reasoningEffortOverride, ADAPTIVE_LIGHTWEIGHT_TARGET_EFFORT);
        assert.equal(d.configuredEffort, tier);
        assert.equal(d.effectiveEffort, ADAPTIVE_LIGHTWEIGHT_TARGET_EFFORT);
        assert.equal(d.reason, "converged_lightweight_turn");
      }
    }
  });

  test("P0-2 FAIL-CLOSED: 100% preserves high/xhigh/max on ALL 35+ real short colloquial commands, status complaints, English ops, and arbitrary unmatched phrases", () => {
    const blindShortCommands = [
      // Real short colloquial commands previously vulnerable to blacklist gaps (QA blind set)
      "把酒馆的先划掉",
      "发条消息给杜宇",
      "删掉这个",
      "修一下",
      "清一下缓存",
      "关机",
      "查快递",
      "问问杜宇",
      "几点开会",
      "明天要干嘛",
      "弄好了吗",
      "什么情况",
      "卡住了",
      "打不开了",
      "掉线了",
      "太慢了",
      "what failed?",
      "is it done?",
      "ship it",
      // Additional arbitrary/unmatched short operational commands & domain tasks
      "把昨天的账对一下",
      "核对一下数据",
      "上线吧",
      "回滚",
      "订张机票",
      "deploy now",
      "check prod",
      "reboot",
      "帮我订个餐",
      "给客户发个报价",
      "把那个关了",
      "看看进度",
      "帮看下",
      "先停一下",
      "发版",
      "合并分支",
      "再跑一遍",
      "今天待办有哪些",
      "谁在群里叫我",
      "为什么打不开",
      "怎么又挂了",
      "还有多少余额",
      // Greeting combined with a real task MUST NOT downgrade
      "你好，帮我查一下 Mac 上有几个 agent",
      // Code / dev / device / browser / calendar / memory / analysis / slash / continuation
      "修一下 bug",
      "帮我改 relay.ts",
      "为什么报错 502",
      "看看 git diff",
      "fix crash in llm.ts",
      "看一下 `assistant.ts`",
      "https://pocket.example.com",
      "/workspace/demo/app.ts",
      "看看日志",
      "查一下额度",
      "电脑 CPU 多少",
      "打开浏览器看官网",
      "帮我点一下桌面窗口",
      "明天9点提醒我开会",
      "记住我喜欢深色模式",
      "搜一下今天新闻",
      "今天北京天气怎么样",
      "飞书群里谁找我了",
      "微信发条消息",
      "对比 Redis 和 SQLite",
      "推导快排时间复杂度",
      "x^2 - 5x + 6 = 0",
      "为什么不能同时满足 CAP",
      "规划下周发布路线",
      "/goal 跑通全量测试",
      "/bg 巡检主机",
      "继续",
      "我登录好了",
      "批准",
      "go on",
    ];

    for (const q of blindShortCommands) {
      const d = classifyCloudTurnEffort({
        occasion: "text",
        userQuery: q,
        round: 0,
        configuredEffort: "xhigh",
      });
      assert.equal(d.isLightweight, false, `[${q}] MUST fail closed (isLightweight=false)`);
      assert.equal(d.converged, false, `[${q}] MUST NEVER downgrade xhigh`);
      assert.equal(d.reasoningEffortOverride, undefined, `[${q}] must omit reasoningEffortOverride`);
      assert.equal(d.effectiveEffort, "xhigh", `[${q}] must preserve configured xhigh`);
    }

    // Structural guards even when utterance is "你好"
    const structuralCases: Array<{ label: string; input: Parameters<typeof classifyCloudTurnEffort>[0] }> = [
      { label: "round-1", input: { occasion: "text", userQuery: "你好", round: 1, configuredEffort: "xhigh" } },
      { label: "goal-mode", input: { occasion: "text", userQuery: "你好", round: 0, goalMode: true, configuredEffort: "xhigh" } },
      { label: "bg-task", input: { occasion: "text", userQuery: "你好", round: 0, isBackgroundTask: true, configuredEffort: "xhigh" } },
      { label: "call-occ", input: { occasion: "call", userQuery: "你好", round: 0, configuredEffort: "xhigh" } },
      { label: "woken-occ", input: { occasion: "woken", userQuery: "你好", round: 0, configuredEffort: "xhigh" } },
      { label: "has-attach-flag", input: { occasion: "text", userQuery: "你好", round: 0, hasAttachments: true, configuredEffort: "xhigh" } },
      {
        label: "has-image-block",
        input: {
          occasion: "text",
          userQuery: "你好",
          round: 0,
          messages: [{ role: "user", content: [{ type: "text", text: "你好" }, { type: "image", mimeType: "image/png", data: "AA==" }] }],
          configuredEffort: "xhigh",
        },
      },
      { label: "recent-handoff", input: { occasion: "text", userQuery: "谢谢", round: 0, hasRecentHandoff: true, configuredEffort: "xhigh" } },
      { label: "pending-action", input: { occasion: "text", userQuery: "谢谢", round: 0, hasPendingAction: true, configuredEffort: "xhigh" } },
      { label: "multiline", input: { occasion: "text", userQuery: "你好\n顺便看一下", round: 0, configuredEffort: "xhigh" } },
      {
        label: "over-max-chars",
        input: {
          occasion: "text",
          userQuery: "好".repeat(LIGHTWEIGHT_QUERY_MAX_CHARS + 1),
          round: 0,
          configuredEffort: "xhigh",
        },
      },
    ];
    for (const c of structuralCases) {
      const d = classifyCloudTurnEffort(c.input);
      assert.equal(d.converged, false, `[${c.label}] must NEVER downgrade configured effort`);
      assert.equal(d.reasoningEffortOverride, undefined);
      assert.equal(d.effectiveEffort, "xhigh");
    }
  });

  test("P2-2: unset/auto/non-high configuredEffort never reports converged_lightweight_turn; fail-closed PBT holds across random inputs", () => {
    // Unset configuredEffort MUST report configured_effort_unset (NEVER converged_lightweight_turn!)
    for (const unsetVal of [undefined, "", "auto", "default"]) {
      const d = classifyCloudTurnEffort({
        occasion: "text",
        userQuery: "你好",
        round: 0,
        configuredEffort: unsetVal,
      });
      assert.equal(d.isLightweight, true);
      assert.equal(d.converged, false);
      assert.equal(d.reason, "configured_effort_unset");
      assert.equal(d.reasoningEffortOverride, undefined);
      assert.equal(d.effectiveEffort, undefined);
    }

    // Non-high configured tiers never upgrade or converge
    for (const tier of ["off", "none", "minimal", "low", "medium"]) {
      const d = classifyCloudTurnEffort({
        occasion: "text",
        userQuery: "你好",
        round: 0,
        configuredEffort: tier,
      });
      assert.equal(d.converged, false);
      assert.equal(d.reason, "configured_tier_not_high");
      assert.equal(d.reasoningEffortOverride, undefined);
      assert.equal(d.effectiveEffort, tier);
    }

    // Seeded PBT: arbitrary unmatched phrases NEVER downgrade; structural guards ALWAYS win
    const gen = makeGen((rng) => ({
      value: {
        occasion: rng.pick(["text", "call", "woken"] as const),
        round: rng.pick([0, 0, 1, 2, 5]),
        goalMode: rng.bool(0.2),
        hasAttachments: rng.bool(0.2),
        hasRecentHandoff: rng.bool(0.2),
        configuredEffort: rng.pick(["xhigh", "high", "max", "medium", "low", "off", "auto", undefined]),
        query: rng.pick([
          "你好",
          "你是老百姓吗",
          "把酒馆的先划掉",
          "随机未知短指令XYZ",
          "修一下",
          "卡住了",
          "ship it",
          "x + 1 = 2",
          "继续",
          "a".repeat(60),
          "line1\nline2",
        ]),
      },
      children: () => [],
    }));
    assertProperty(
      gen,
      (s) => {
        const d = classifyCloudTurnEffort({
          occasion: s.occasion,
          userQuery: s.query,
          round: s.round,
          goalMode: s.goalMode,
          hasAttachments: s.hasAttachments,
          hasRecentHandoff: s.hasRecentHandoff,
          configuredEffort: s.configuredEffort,
        });
        if (s.occasion !== "text" || s.round > 0 || s.goalMode || s.hasAttachments || s.hasRecentHandoff) {
          assert.equal(d.converged, false);
          assert.equal(d.reasoningEffortOverride, undefined);
        }
        if (s.query === "随机未知短指令XYZ" || s.query === "把酒馆的先划掉" || s.query === "卡住了" || s.query === "ship it") {
          assert.equal(d.isLightweight, false);
          assert.equal(d.converged, false);
        }
        if (s.configuredEffort === undefined || s.configuredEffort === "auto") {
          assert.equal(d.converged, false);
          assert.notEqual(d.reason, "converged_lightweight_turn");
        }
      },
      { name: "adaptive-cloud-effort-fail-closed-pbt", runs: 300 },
    );
  });
});

describe("Track B: P0-1 SSOT wire effort alignment, HTTP 400/422 auto-fallback retry, P1-3 Anthropic consistency, KV cache & 0ms TTFT", () => {
  let server: Server;
  let baseUrl: string;
  const captured: Array<{ path: string; body: Record<string, unknown> }> = [];
  let streamTailDelayMs = 0;
  let forceHttp500 = false;
  let rejectEffortValues = new Set<string>();
  let rejectHttpStatus = 400;

  before(async () => {
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        const path = req.url ?? "";
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        captured.push({ path, body });

        if (forceHttp500) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "simulated upstream failure" } }));
          return;
        }

        const wireEffort =
          typeof body.reasoning_effort === "string"
            ? body.reasoning_effort
            : typeof (body.reasoning as { effort?: unknown } | undefined)?.effort === "string"
              ? String((body.reasoning as { effort: string }).effort)
              : "";
        if (wireEffort && rejectEffortValues.has(wireEffort)) {
          res.writeHead(rejectHttpStatus, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                code: "unsupported_value",
                message: `Unsupported value for reasoning_effort: '${wireEffort}' is not supported by this model`,
              },
            }),
          );
          return;
        }

        const writeDelayedSse = (firstChunks: unknown[], tailChunks: unknown[], done = true) => {
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
            connection: "keep-alive",
          });
          res.flushHeaders();
          for (const c of firstChunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
          const finish = () => {
            for (const c of tailChunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
            res.end(done ? "data: [DONE]\n\n" : "");
          };
          if (streamTailDelayMs > 0) {
            setTimeout(finish, streamTailDelayMs);
          } else {
            finish();
          }
        };

        if (path.startsWith("/anthropic/")) {
          writeDelayedSse(
            [
              { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
              { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "你好" } },
            ],
            [
              { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "，在的！" } },
              { type: "message_delta", delta: { stop_reason: "end_turn" } },
            ],
          );
          return;
        }
        if (path.startsWith("/responses/")) {
          writeDelayedSse(
            [{ type: "response.output_text.delta", delta: "当然" }],
            [
              { type: "response.output_text.delta", delta: "在啦。" },
              { type: "response.completed" },
            ],
          );
          return;
        }
        if (path.startsWith("/gemini/")) {
          writeDelayedSse(
            [{ candidates: [{ content: { parts: [{ text: "收到" }] } }] }],
            [{ candidates: [{ content: { parts: [{ text: "！" }] }, finishReason: "STOP" }] }],
            false,
          );
          return;
        }
        if (path.startsWith("/ollama/")) {
          res.writeHead(200, { "content-type": "application/x-ndjson" });
          res.write(`${JSON.stringify({ message: { role: "assistant", content: "在的" }, done: false })}\n`);
          res.end(`${JSON.stringify({ message: { role: "assistant", content: "。" }, done: true })}\n`);
          return;
        }
        writeDelayedSse(
          [{ choices: [{ index: 0, delta: { reasoning_content: "quick", content: "你好" } }] }],
          [{ choices: [{ index: 0, delta: { content: "，有什么可以帮你？" }, finish_reason: "stop" }] }],
        );
      });
    });
    await new Promise<void>((resolveFn) => server.listen(0, "127.0.0.1", () => resolveFn()));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolveFn) => server.close(() => resolveFn()));
  });

  test("P0-1 SSOT: all modelsMeta.ts families emit valid lowest supported wire effort (low for custom:gpt-6.1-terra/5.4/o3/etc., minimal only for explicitly minimal-capable models) & preserve KV cache", async () => {
    streamTailDelayMs = 0;
    forceHttp500 = false;
    rejectEffortValues = new Set();

    // 1. Exhaustive SSOT table across modelsMeta.ts model families
    const lowFloorOpenAiModels = [
      "gpt-6.1-terra",
      "gpt-5.4",
      "gpt-5.2",
      "gpt-5.1",
      "gpt-5.3-codex",
      "o1",
      "o3",
      "o4-mini",
      "deepseek-r1",
      "deepseek-v3.2",
      "deepseek-v4",
      "qwen3-coder-plus",
      "qwq-32b",
      "glm-5.4",
      "kimi-k2.5",
      "kimi-k3.1",
      "mimo-v2.6",
      "minimax-m4",
      "grok-4",
      "acme-gateway/custom-reasoner",
    ];
    for (const model of lowFloorOpenAiModels) {
      const ssot = resolveHttpModelThinkingLevels({ modelId: model, protocol: "openai" });
      assert.equal(ssot.includes("minimal"), false, `${model} SSOT does not declare minimal`);
      assert.equal(resolveProtocolLightweightEffort("openai", model), "low", `${model} MUST converge to low, never minimal`);
      assert.equal(resolveProtocolLightweightEffort("openai-responses", model), "low");
      const eff = resolveEffectiveWireReasoningEffort(
        { model, protocol: "openai", reasoningEffort: "xhigh" },
        "minimal",
        true,
      );
      assert.equal(eff.effectiveEffort, "low", `${model} wire effort must clamp minimal -> low`);
    }

    // Explicitly minimal-capable models
    for (const [protocol, model] of [
      ["openai", "gpt-5"],
      ["openai", "gpt-5-mini"],
      ["openai-responses", "gpt-5"],
      ["gemini", "gemini-2.5-pro"],
      ["gemini", "gemini-3-flash"],
    ] as const) {
      assert.equal(
        resolveProtocolLightweightEffort(protocol, model),
        "minimal",
        `${protocol}:${model} explicitly supports minimal`,
      );
    }

    const sendWith = async (target: LlmTarget, opts?: { override?: string; adaptiveLightweight?: boolean }) => {
      const idx = captured.length;
      const res = await makeLlm({ targets: [target] })({
        system: "FIXED_SYSTEM_PROMPT_FOR_KV_CACHE",
        messages: [{ role: "user", content: "你好" }],
        tools: TEST_TOOLS,
        maxTokens: 1000,
        ...(opts?.override ? { reasoningEffortOverride: opts.override } : {}),
        ...(opts?.adaptiveLightweight ? { adaptiveLightweightEffort: true } : {}),
      });
      return { res, body: captured[idx]!.body };
    };

    // 2. Production custom:gpt-6.1-terra (OpenAI Chat): xhigh -> low (ZERO HTTP 400 risk!) & KV cache byte-for-byte identical
    const terraTarget: LlmTarget = {
      provider: "custom",
      protocol: "openai",
      baseUrl: `${baseUrl}/openai/v1`,
      apiKey: makeFakeApiKey(),
      model: "gpt-6.1-terra",
      reasoningEffort: "xhigh",
    };
    const terraHigh = await sendWith(terraTarget);
    const terraConverged = await sendWith(terraTarget, { adaptiveLightweight: true });
    assert.equal(terraHigh.body.reasoning_effort, "xhigh");
    assert.equal(terraConverged.body.reasoning_effort, "low");
    assert.equal(terraConverged.res.configuredEffort, "xhigh");
    assert.equal(terraConverged.res.effectiveEffort, "low");
    assert.deepEqual(terraConverged.body.messages, terraHigh.body.messages);
    assert.deepEqual(terraConverged.body.tools, terraHigh.body.tools);

    // 3. OpenAI Responses (gpt-5.4 -> low; exact gpt-5 -> minimal)
    const resp54 = await sendWith(
      { provider: "custom-resp", protocol: "openai-responses", baseUrl: `${baseUrl}/responses/v1`, apiKey: makeFakeApiKey(), model: "gpt-5.4", reasoningEffort: "xhigh" },
      { adaptiveLightweight: true },
    );
    assert.deepEqual(resp54.body.reasoning, { effort: "low" });
    assert.equal(resp54.res.effectiveEffort, "low");

    const resp5 = await sendWith(
      { provider: "custom-resp", protocol: "openai-responses", baseUrl: `${baseUrl}/responses/v1`, apiKey: makeFakeApiKey(), model: "gpt-5", reasoningEffort: "high" },
      { adaptiveLightweight: true },
    );
    assert.deepEqual(resp5.body.reasoning, { effort: "minimal" });
    assert.equal(resp5.res.effectiveEffort, "minimal");

    // 4. P1-3 Anthropic wire & effectiveEffort 1:1 consistency across adaptive (5.5), 4.6, and 3.7/compat
    const an55 = await sendWith(
      { provider: "anthropic", protocol: "anthropic", baseUrl: `${baseUrl}/anthropic`, apiKey: makeFakeApiKey(), model: "claude-opus-5-5", reasoningEffort: "xhigh" },
      { adaptiveLightweight: true },
    );
    assert.deepEqual(an55.body.output_config, { effort: "low" });
    assert.deepEqual(an55.body.thinking, { type: "adaptive" });
    assert.equal(an55.res.effectiveEffort, "low");

    const an46 = await sendWith(
      { provider: "anthropic", protocol: "anthropic", baseUrl: `${baseUrl}/anthropic`, apiKey: makeFakeApiKey(), model: "claude-sonnet-4-6", reasoningEffort: "xhigh" },
      { adaptiveLightweight: true },
    );
    assert.deepEqual(an46.body.output_config, { effort: "low" });
    assert.deepEqual(an46.body.thinking, { type: "enabled", budget_tokens: 2048 });
    assert.equal(an46.res.effectiveEffort, "low", "Anthropic 4.6 effectiveEffort must match wire 'low'");

    const an37 = await sendWith(
      { provider: "anthropic", protocol: "anthropic", baseUrl: `${baseUrl}/anthropic`, apiKey: makeFakeApiKey(), model: "claude-3-7-sonnet", reasoningEffort: "high" },
      { adaptiveLightweight: true },
    );
    assert.deepEqual(an37.body.thinking, { type: "enabled", budget_tokens: 2048 });
    assert.equal(an37.res.effectiveEffort, "low", "Anthropic 3.7 effectiveEffort must match wire 'low'");

    // 5. Gemini 3 Flash (MINIMAL) vs Gemini 3 Pro (LOW) vs Ollama (low)
    const gem3Flash = await sendWith(
      { provider: "google", protocol: "gemini", baseUrl: `${baseUrl}/gemini`, apiKey: makeFakeApiKey(), model: "gemini-3-flash", reasoningEffort: "high" },
      { adaptiveLightweight: true },
    );
    assert.deepEqual((gem3Flash.body.generationConfig as Record<string, unknown>).thinkingConfig, {
      includeThoughts: true,
      thinkingLevel: "MINIMAL",
    });
    assert.equal(gem3Flash.res.effectiveEffort, "minimal");

    const gem3Pro = await sendWith(
      { provider: "google", protocol: "gemini", baseUrl: `${baseUrl}/gemini`, apiKey: makeFakeApiKey(), model: "gemini-3-pro-preview", reasoningEffort: "high" },
      { adaptiveLightweight: true },
    );
    assert.deepEqual((gem3Pro.body.generationConfig as Record<string, unknown>).thinkingConfig, {
      includeThoughts: true,
      thinkingLevel: "LOW",
    });
    assert.equal(gem3Pro.res.effectiveEffort, "low");

    const ol = await sendWith(
      { provider: "ollama", protocol: "ollama", baseUrl: `${baseUrl}/ollama`, model: "qwen3:8b", reasoningEffort: "high" },
      { adaptiveLightweight: true },
    );
    assert.equal(ol.body.think, "low");
    assert.equal(ol.res.effectiveEffort, "low");

    // 6. Non-reasoning model & off tier safety
    assert.deepEqual(
      resolveEffectiveWireReasoningEffort({ model: "gpt-4o-mini", protocol: "openai", reasoningEffort: "xhigh" }, "low", true),
      {},
    );
    assert.deepEqual(
      resolveEffectiveWireReasoningEffort({ model: "gpt-6.1-terra", protocol: "openai", reasoningEffort: "off" }, "low", true),
      { configuredEffort: "off", effectiveEffort: "none" },
    );
  });

  test("P0-1 HTTP 400/422 auto-fallback retry: unsupported minimal -> low, unsupported low -> configured effort (zero turn failure)", async () => {
    streamTailDelayMs = 0;
    forceHttp500 = false;

    try {
      // Case A: gateway rejects minimal (HTTP 400 unsupported_value) on gpt-5 -> automatically retries with low and succeeds!
      rejectHttpStatus = 400;
      rejectEffortValues = new Set(["minimal"]);
      const beforeA = captured.length;
      const resA = await makeLlm({
        targets: [
          {
            provider: "strict-gw",
            protocol: "openai",
            baseUrl: `${baseUrl}/openai/v1`,
            apiKey: makeFakeApiKey(),
            model: "gpt-5",
            reasoningEffort: "high",
          },
        ],
      })({
        system: "sys",
        messages: [{ role: "user", content: "你好" }],
        tools: [],
        adaptiveLightweightEffort: true,
      });
      assert.equal(captured.length - beforeA, 2, "must perform exactly 1 fallback retry minimal -> low");
      assert.equal(captured[beforeA]!.body.reasoning_effort, "minimal");
      assert.equal(captured[beforeA + 1]!.body.reasoning_effort, "low");
      assert.equal(resA.effectiveEffort, "low", "returned effectiveEffort must reflect the succeeding retry tier");
      assert.equal(resA.configuredEffort, "high");

      // Case B: esoteric custom proxy rejects BOTH minimal and low (HTTP 422) -> automatically falls back to configured xhigh!
      rejectHttpStatus = 422;
      rejectEffortValues = new Set(["minimal", "low"]);
      const beforeB = captured.length;
      const resB = await makeLlm({
        targets: [
          {
            provider: "strict-custom",
            protocol: "openai",
            baseUrl: `${baseUrl}/openai/v1`,
            apiKey: makeFakeApiKey(),
            model: "gpt-6.1-terra",
            reasoningEffort: "xhigh",
          },
        ],
      })({
        system: "sys",
        messages: [{ role: "user", content: "你好" }],
        tools: [],
        adaptiveLightweightEffort: true,
      });
      assert.equal(captured.length - beforeB, 2, "must fall back low -> configured xhigh on HTTP 422");
      assert.equal(captured[beforeB]!.body.reasoning_effort, "low");
      assert.equal(captured[beforeB + 1]!.body.reasoning_effort, "xhigh");
      assert.equal(resB.effectiveEffort, "xhigh", "returned effectiveEffort must match final succeeding xhigh");
    } finally {
      rejectEffortValues = new Set();
      rejectHttpStatus = 400;
    }
  });

  test("streams first visible text delta at 0ms (zero whole-packet buffering) across OpenAI Chat, Responses & Anthropic and logs ttftMs/totalMs/effectiveEffort in assistant.turn", async () => {
    streamTailDelayMs = 240;
    forceHttp500 = false;
    rejectEffortValues = new Set();
    const fakeKey = makeFakeApiKey();

    const targets: LlmTarget[] = [
      { provider: "custom", protocol: "openai", baseUrl: `${baseUrl}/openai/v1`, apiKey: fakeKey, model: "gpt-6.1-terra", reasoningEffort: "xhigh" },
      { provider: "custom-resp", protocol: "openai-responses", baseUrl: `${baseUrl}/responses/v1`, apiKey: fakeKey, model: "gpt-5.4", reasoningEffort: "xhigh" },
      { provider: "custom-an", protocol: "anthropic", baseUrl: `${baseUrl}/anthropic`, apiKey: fakeKey, model: "claude-opus-5-5", reasoningEffort: "xhigh" },
    ];
    for (const target of targets) {
      let firstTokenAt: number | null = null;
      const eventOrder: string[] = [];
      const started = Date.now();
      await makeLlm({ targets: [target] })({
        system: "sys",
        messages: [{ role: "user", content: "你好" }],
        tools: [],
        adaptiveLightweightEffort: true,
        onReasoning: () => eventOrder.push("reasoning"),
        onText: () => {
          eventOrder.push("text");
          if (firstTokenAt === null) firstTokenAt = Date.now() - started;
        },
      });
      const total = Date.now() - started;
      assert.ok(firstTokenAt !== null, `${target.protocol}: expected streamed onText`);
      assert.ok(firstTokenAt < 120, `${target.protocol}: first token took ${firstTokenAt}ms (tail=${streamTailDelayMs}ms)`);
      assert.ok(total >= 200);
      if (target.protocol === "openai") {
        assert.equal(eventOrder[0], "reasoning");
        assert.equal(eventOrder[1], "text");
      }
    }

    const dir = mkdtempSync(join(tmpdir(), "hp-track-b-ttft-"));
    const store = new Store(join(dir, "relay.db"));
    const eventLog = new EventLog(store);
    const sealer = new Sealer(null);
    const workspace = store.workspace(sealer);
    let asst: Assistant | undefined;

    try {
      const draftTimestamps: Array<{ text: string; elapsedMs: number; streaming?: boolean }> = [];
      let turnStartedAt = 0;

      const host: AssistantHost = {
        devices: () => [],
        agents: () => [],
        call: async <M extends RpcMethod>(): Promise<RpcResult<M>> => ({ ok: true } as unknown as RpcResult<M>),
        toViewers: (frame: ServerFrame) => {
          if (frame.type === "assistant_item" && frame.item.role === "assistant" && frame.item.text.trim()) {
            draftTimestamps.push({
              text: frame.item.text,
              elapsedMs: Date.now() - turnStartedAt,
              streaming: frame.item.streaming,
            });
          }
        },
        log: () => {},
        event: (e) => eventLog.record(e),
        logs: (q) => eventLog.query(q),
      };

      const llm = makeLlm({
        targets: [
          {
            provider: "custom",
            protocol: "openai",
            baseUrl: `${baseUrl}/openai/v1`,
            apiKey: fakeKey,
            model: "gpt-6.1-terra",
            reasoningEffort: "xhigh",
          },
        ],
      });

      asst = new Assistant({
        store,
        workspace,
        host,
        llm,
        model: "gpt-6.1-terra",
        configuredEffort: "xhigh",
        promptEpoch: 0,
        reminderTickMs: 600_000,
      });

      // Turn 1: lightweight chitchat ("你是老百姓吗") -> converges to low on custom:gpt-6.1-terra & emits first draft well before 240ms tail!
      const capBeforeChitchat = captured.length;
      turnStartedAt = Date.now();
      asst.say("你是老百姓吗", { id: "v1", name: "Phone" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;

      assert.equal(captured[capBeforeChitchat]!.body.reasoning_effort, "low");
      const firstStreamDraft = draftTimestamps.find((d) => d.streaming === true && d.text.includes("你好"));
      assert.ok(firstStreamDraft, "expected live streaming draft with first token before stream completed");
      assert.ok(firstStreamDraft.elapsedMs < 140, `expected 0ms emitLiveDraft on first text delta, got ${firstStreamDraft.elapsedMs}ms`);

      const chitchatLog = eventLog.query({ kind: "assistant.turn", limit: 10 }).at(-1)!;
      assert.equal(typeof chitchatLog.data?.ttftMs, "number");
      assert.equal(typeof chitchatLog.data?.totalMs, "number");
      assert.ok(Number(chitchatLog.data?.ttftMs) <= Number(chitchatLog.data?.totalMs));
      assert.ok(Number(chitchatLog.data?.ttftMs) < 150);
      assert.equal(chitchatLog.data?.configuredEffort, "xhigh");
      assert.equal(chitchatLog.data?.effectiveEffort, "low");
      assert.ok(!JSON.stringify(chitchatLog).includes(fakeKey), "assistant.turn log must never leak API keys");

      // Turn 2: short colloquial operational command ("把酒馆的先划掉") -> MUST fail closed and keep xhigh!
      streamTailDelayMs = 0;
      const capBeforeColloquial = captured.length;
      asst.say("把酒馆的先划掉", { id: "v1", name: "Phone" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;

      assert.equal(captured[capBeforeColloquial]!.body.reasoning_effort, "xhigh");
      const colloquialLog = eventLog.query({ kind: "assistant.turn", limit: 10 }).at(-1)!;
      assert.equal(colloquialLog.data?.configuredEffort, "xhigh");
      assert.equal(colloquialLog.data?.effectiveEffort, "xhigh");

      // Turn 3: error before any text -> ttftMs strictly null!
      forceHttp500 = true;
      asst.say("你好", { id: "v1", name: "Phone" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;

      const errLog = eventLog.query({ kind: "assistant.turn", limit: 10 }).at(-1)!;
      assert.equal(errLog.level, "error");
      assert.equal(errLog.data?.ttftMs, null, "failed turn with no prose must log ttftMs: null");
      assert.equal(typeof errLog.data?.totalMs, "number");
      assert.ok(!JSON.stringify(errLog).includes(fakeKey), "error log must never leak API keys");
    } finally {
      forceHttp500 = false;
      streamTailDelayMs = 0;
      asst?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("0ms first-token draft push (<45ms) + trailing delta flush + round>=1 tool follow-up preserves xhigh + server.ts primaryConfiguredEffort", async () => {
    const serverSrc = readFileSync(resolve(import.meta.dirname, "../src/server.ts"), "utf8");
    assert.match(serverSrc, /private primaryConfiguredEffort\(\)/);
    assert.match(serverSrc, /const primary = this\.eff\.targets\[0\] \?\? this\.eff\.fallbackTargets\?\.\[0\];/);

    const dir = mkdtempSync(join(tmpdir(), "hp-track-b-multi-"));
    const store = new Store(join(dir, "relay.db"));
    const sealer = new Sealer(null);
    const workspace = store.workspace(sealer);
    let asst: Assistant | undefined;

    try {
      const seenOverrides: Array<{ override?: string; adaptive?: boolean }> = [];
      const draftEvents: Array<{ text: string; atMs: number; streaming?: boolean }> = [];
      let t0 = 0;

      const host: AssistantHost = {
        devices: () => [],
        agents: () => [],
        call: async <M extends RpcMethod>(): Promise<RpcResult<M>> => ({ ok: true } as unknown as RpcResult<M>),
        toViewers: (frame: ServerFrame) => {
          if (frame.type === "assistant_item" && frame.item.role === "assistant" && frame.item.text.trim()) {
            draftEvents.push({
              text: frame.item.text,
              atMs: Date.now() - t0,
              streaming: frame.item.streaming,
            });
          }
        },
        log: () => {},
      };

      let callNum = 0;
      asst = new Assistant({
        store,
        workspace,
        host,
        configuredEffort: "xhigh",
        promptEpoch: 0,
        reminderTickMs: 600_000,
        llm: async (req) => {
          seenOverrides.push({ override: req.reasoningEffortOverride, adaptive: req.adaptiveLightweightEffort });
          callNum += 1;
          if (callNum === 1) {
            req.onText?.("第");
            await wait(10);
            req.onText?.("一");
            await wait(160);
            req.onText?.("句");
            return {
              content: [{ type: "text", text: "第一句" }],
              stopReason: "end_turn",
              model: "gpt-6.1-terra",
              configuredEffort: "xhigh",
              effectiveEffort: req.reasoningEffortOverride ?? "xhigh",
            };
          }
          if (callNum === 2) {
            return {
              content: [{ type: "tool_use", id: "tc_1", name: "list_devices", input: {} }],
              stopReason: "tool_use",
              model: "gpt-6.1-terra",
              configuredEffort: "xhigh",
              effectiveEffort: req.reasoningEffortOverride ?? "xhigh",
            };
          }
          req.onText?.("设备列表正常。");
          return {
            content: [{ type: "text", text: "设备列表正常。" }],
            stopReason: "end_turn",
            model: "gpt-6.1-terra",
            configuredEffort: "xhigh",
            effectiveEffort: req.reasoningEffortOverride ?? "xhigh",
          };
        },
      });

      t0 = Date.now();
      asst.say("你好", { id: "v1", name: "Phone" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;

      assert.equal(seenOverrides[0]?.override, "low");
      assert.equal(seenOverrides[0]?.adaptive, true);
      const firstDraft = draftEvents.find((e) => e.streaming === true && e.text === "第");
      assert.ok(firstDraft, "expected immediate draft with first visible token");
      assert.ok(firstDraft.atMs < 45, `first text delta must emit at 0ms (<45ms), got ${firstDraft.atMs}ms`);
      const trailingDraft = draftEvents.find((e) => e.streaming === true && e.text === "第一");
      assert.ok(trailingDraft, "second delta inside 60ms window must flush via trailing timer before 160ms pause ends");
      assert.ok(trailingDraft.atMs < 150);

      asst.say("你好", { id: "v1", name: "Phone" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;
      assert.equal(seenOverrides[1]?.override, "low");
      assert.equal(seenOverrides[2]?.override, undefined, "round >= 1 post-tool synthesis MUST preserve full xhigh");
      assert.equal(seenOverrides[2]?.adaptive, undefined);
    } finally {
      asst?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Track B: Relay hello.appBuild protocol round-trip & legacy client backwards compatibility", () => {
  test("distinguishes same-version builds (304601 vs 304602) in device broadcasts, REST /v1/devices, and logs while keeping legacy clients compatible", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-track-b-appbuild-"));
    const adminToken = "admin-track-b-test-token-0123456789";
    const dbPath = join(dir, "relay.db");
    const relay = new Relay({ dbPath, adminToken, log: () => {} });
    const sockets: WebSocket[] = [];

    try {
      const port = await relay.listen(0, "127.0.0.1");
      const httpBase = `http://127.0.0.1:${port}`;
      const wsUrl = `ws://127.0.0.1:${port}/v1/ws`;

      const pairViewer = async (name: string) => {
        const codeRes = await fetch(`${httpBase}/v1/pair/codes`, {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${adminToken}` },
          body: JSON.stringify({ kind: "viewer" }),
        });
        assert.equal(codeRes.status, 200);
        const codeJson = (await codeRes.json()) as { code: string };
        const res = await fetch(`${httpBase}/v1/pair`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: codeJson.code, name, kind: "viewer", platform: "ios" }),
        });
        assert.equal(res.status, 200);
        return (await res.json()) as { device: Device; token: string };
      };

      const v1 = await pairViewer("iPhone TF-1");
      const v2 = await pairViewer("iPhone TF-2");
      const legacy = await pairViewer("iPhone Legacy");

      const connectAndHello = async (
        token: string,
        helloFrame: { appVersion?: string; appBuild?: string },
      ): Promise<{ ws: WebSocket; frames: ServerFrame[] }> => {
        const frames: ServerFrame[] = [];
        const ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${token}` } });
        sockets.push(ws);
        await new Promise<void>((resolveFn, reject) => {
          ws.once("open", () => resolveFn());
          ws.once("error", reject);
        });
        ws.on("message", (raw) => {
          try {
            frames.push(JSON.parse(String(raw)) as ServerFrame);
          } catch {
            // ignore
          }
        });
        ws.send(
          JSON.stringify({
            type: "hello",
            version: PROTOCOL_VERSION,
            platform: "mobile",
            ...helloFrame,
          }),
        );
        return { ws, frames };
      };

      const c1 = await connectAndHello(v1.token, { appVersion: "0.3.46", appBuild: "304601" });
      await connectAndHello(v2.token, { appVersion: "0.3.46", appBuild: "304602" });
      await connectAndHello(legacy.token, { appVersion: "0.3.45" });

      await wait(100);

      const devRes = await fetch(`${httpBase}/v1/devices`, {
        headers: { Authorization: `Bearer ${v1.token}` },
      });
      assert.equal(devRes.status, 200);
      const devJson = (await devRes.json()) as { devices: Device[] };
      const byId = new Map(devJson.devices.map((d) => [d.id, d]));

      assert.equal(byId.get(v1.device.id)?.version, "0.3.46");
      assert.equal(byId.get(v1.device.id)?.appBuild, "304601");
      assert.equal(byId.get(v2.device.id)?.version, "0.3.46");
      assert.equal(byId.get(v2.device.id)?.appBuild, "304602");
      assert.equal(byId.get(legacy.device.id)?.version, "0.3.45");
      assert.equal(byId.get(legacy.device.id)?.appBuild, undefined);

      const v2DeviceFrames = c1.frames.filter(
        (f): f is Extract<ServerFrame, { type: "device" }> =>
          f.type === "device" && f.device.id === v2.device.id && f.device.appBuild === "304602",
      );
      assert.ok(v2DeviceFrames.length >= 1, "expected device broadcast carrying appBuild=304602");

      const inspectStore = new Store(dbPath);
      try {
        const logs = inspectStore.queryEvents({ kind: "device", limit: 20 });
        const v1Hello = logs.find((r) => r.device === v1.device.id && r.msg.includes("hello"));
        const v2Hello = logs.find((r) => r.device === v2.device.id && r.msg.includes("hello"));
        const legacyHello = logs.find((r) => r.device === legacy.device.id && r.msg.includes("hello"));
        assert.ok(v1Hello?.msg.includes("0.3.46 (304601)"));
        assert.ok(v2Hello?.msg.includes("0.3.46 (304602)"));
        assert.equal(JSON.parse(v1Hello!.data!).appBuild, "304601");
        assert.equal(JSON.parse(v2Hello!.data!).appBuild, "304602");
        assert.ok(legacyHello?.msg.includes("0.3.45"));
        assert.equal(JSON.parse(legacyHello!.data!).appBuild, undefined);
      } finally {
        inspectStore.close();
      }
    } finally {
      for (const ws of sockets) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
