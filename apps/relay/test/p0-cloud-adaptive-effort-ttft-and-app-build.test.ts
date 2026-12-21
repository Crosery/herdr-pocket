import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { WebSocket } from "ws";
import type { Device, RpcMethod, RpcParams, RpcResult, ServerFrame } from "@herdr-pocket/protocol";
import { PROTOCOL_VERSION } from "@herdr-pocket/protocol";
import {
  ADAPTIVE_LIGHTWEIGHT_TARGET_EFFORT,
  LIGHTWEIGHT_QUERY_MAX_CHARS,
  classifyCloudTurnEffort,
} from "../src/assistant/adaptiveEffort.ts";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import { makeLlm, resolveEffectiveWireReasoningEffort, type LlmTarget, type ToolDef } from "../src/assistant/llm.ts";
import { EventLog } from "../src/eventlog.ts";
import { Relay } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";

const TEST_TOOLS: ToolDef[] = [
  { name: "list_agents", description: "List active agents", input_schema: { type: "object", properties: {} } },
  { name: "read_logs", description: "Read relay logs", input_schema: { type: "object", properties: {} } },
];

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeFakeApiKey(): string {
  // Constructed dynamically so repository secret scanners recognize a synthetic test fixture.
  return `${"sk"}-dummy-must-never-leak-${"0123456789abcdef0123456789abcdef"}`;
}

describe("Track B: Cloud Model adaptive reasoning effort classifier (positive, negative, adversarial & PBT)", () => {
  test("converges short greetings, casual chitchat, and simple direct Q&A when configured at high/xhigh/max/ultra", () => {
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
      }
    }
  });

  test("strictly preserves configured xhigh/high/max for ALL complex, code, tool, device, calendar, search, analysis, continuation, attachment, multiline & multi-round turns", () => {
    const mustKeepHighCases: Array<{ label: string; input: Parameters<typeof classifyCloudTurnEffort>[0] }> = [
      // Greeting combined with a real task MUST NOT downgrade
      { label: "greeting+task", input: { occasion: "text", userQuery: "你好，帮我查一下 Mac 上有几个 agent", round: 0, configuredEffort: "xhigh" } },
      // Code / debugging / git / paths / URLs / backticks
      { label: "bug-fix", input: { occasion: "text", userQuery: "修一下 bug", round: 0, configuredEffort: "xhigh" } },
      { label: "file-edit", input: { occasion: "text", userQuery: "帮我改 relay.ts", round: 0, configuredEffort: "xhigh" } },
      { label: "http-502", input: { occasion: "text", userQuery: "为什么报错 502", round: 0, configuredEffort: "xhigh" } },
      { label: "git-diff", input: { occasion: "text", userQuery: "看看 git diff", round: 0, configuredEffort: "xhigh" } },
      { label: "en-code", input: { occasion: "text", userQuery: "fix crash in llm.ts", round: 0, configuredEffort: "xhigh" } },
      { label: "backtick", input: { occasion: "text", userQuery: "看一下 `assistant.ts`", round: 0, configuredEffort: "xhigh" } },
      { label: "url", input: { occasion: "text", userQuery: "https://pocket.example.com", round: 0, configuredEffort: "xhigh" } },
      { label: "path", input: { occasion: "text", userQuery: "/workspace/demo/app.ts", round: 0, configuredEffort: "xhigh" } },
      // Workspace / device / browser / remote desktop / telemetry
      { label: "logs", input: { occasion: "text", userQuery: "看看日志", round: 0, configuredEffort: "high" } },
      { label: "quotas", input: { occasion: "text", userQuery: "查一下额度", round: 0, configuredEffort: "high" } },
      { label: "cpu", input: { occasion: "text", userQuery: "电脑 CPU 多少", round: 0, configuredEffort: "xhigh" } },
      { label: "browser", input: { occasion: "text", userQuery: "打开浏览器看官网", round: 0, configuredEffort: "xhigh" } },
      { label: "desktop", input: { occasion: "text", userQuery: "帮我点一下桌面窗口", round: 0, configuredEffort: "max" } },
      // Calendar / reminders / memory / search / weather / external channels
      { label: "reminder", input: { occasion: "text", userQuery: "明天9点提醒我开会", round: 0, configuredEffort: "xhigh" } },
      { label: "memory", input: { occasion: "text", userQuery: "记住我喜欢深色模式", round: 0, configuredEffort: "xhigh" } },
      { label: "search", input: { occasion: "text", userQuery: "搜一下今天新闻", round: 0, configuredEffort: "xhigh" } },
      { label: "weather", input: { occasion: "text", userQuery: "今天北京天气怎么样", round: 0, configuredEffort: "xhigh" } },
      { label: "feishu", input: { occasion: "text", userQuery: "飞书群里谁找我了", round: 0, configuredEffort: "xhigh" } },
      { label: "wechat", input: { occasion: "text", userQuery: "微信发条消息", round: 0, configuredEffort: "xhigh" } },
      // Deep analysis / math / architecture / multi-step
      { label: "analysis", input: { occasion: "text", userQuery: "对比 Redis 和 SQLite", round: 0, configuredEffort: "xhigh" } },
      { label: "complexity", input: { occasion: "text", userQuery: "推导快排时间复杂度", round: 0, configuredEffort: "xhigh" } },
      { label: "equation", input: { occasion: "text", userQuery: "x^2 - 5x + 6 = 0", round: 0, configuredEffort: "xhigh" } },
      { label: "why-cap", input: { occasion: "text", userQuery: "为什么不能同时满足 CAP", round: 0, configuredEffort: "xhigh" } },
      { label: "plan", input: { occasion: "text", userQuery: "规划下周发布路线", round: 0, configuredEffort: "max" } },
      // Slash directives & task continuations / approvals
      { label: "slash-goal", input: { occasion: "text", userQuery: "/goal 跑通全量测试", round: 0, configuredEffort: "xhigh" } },
      { label: "slash-bg", input: { occasion: "text", userQuery: "/bg 巡检主机", round: 0, configuredEffort: "xhigh" } },
      { label: "continue-zh", input: { occasion: "text", userQuery: "继续", round: 0, configuredEffort: "xhigh" } },
      { label: "handoff-done", input: { occasion: "text", userQuery: "我登录好了", round: 0, configuredEffort: "xhigh" } },
      { label: "approve", input: { occasion: "text", userQuery: "批准", round: 0, configuredEffort: "xhigh" } },
      { label: "go-on", input: { occasion: "text", userQuery: "go on", round: 0, configuredEffort: "xhigh" } },
      // Structural guards even when the utterance itself is "你好"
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
      { label: "recent-handoff", input: { occasion: "text", userQuery: "好了", round: 0, hasRecentHandoff: true, configuredEffort: "xhigh" } },
      { label: "pending-action", input: { occasion: "text", userQuery: "好的", round: 0, hasPendingAction: true, configuredEffort: "xhigh" } },
      { label: "multiline", input: { occasion: "text", userQuery: "你好\n顺便看一下", round: 0, configuredEffort: "xhigh" } },
      {
        label: "over-max-chars",
        input: {
          occasion: "text",
          userQuery: "今".repeat(LIGHTWEIGHT_QUERY_MAX_CHARS + 1),
          round: 0,
          configuredEffort: "xhigh",
        },
      },
    ];

    for (const c of mustKeepHighCases) {
      const d = classifyCloudTurnEffort(c.input);
      assert.equal(d.converged, false, `[${c.label}] must NEVER downgrade configured effort`);
      assert.equal(d.reasoningEffortOverride, undefined, `[${c.label}] must omit reasoningEffortOverride`);
      assert.equal(d.effectiveEffort, c.input.configuredEffort, `[${c.label}] must preserve configuredEffort`);
    }
  });

  test("never upgrades low/medium/off/none/auto tiers and passes seeded PBT invariants", () => {
    for (const tier of ["off", "none", "minimal", "low", "medium"]) {
      const d = classifyCloudTurnEffort({
        occasion: "text",
        userQuery: "你好",
        round: 0,
        configuredEffort: tier,
      });
      assert.equal(d.converged, false);
      assert.equal(d.reasoningEffortOverride, undefined);
      assert.equal(d.effectiveEffort, tier);
    }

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
          "修 bug",
          "帮我查一下 agent",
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
        if (s.configuredEffort === "off" || s.configuredEffort === "low" || s.configuredEffort === "medium") {
          assert.equal(d.converged, false);
          assert.equal(d.effectiveEffort, s.configuredEffort);
        }
      },
      { name: "adaptive-cloud-effort-safety-invariants", runs: 300 },
    );
  });
});

describe("Track B: Multi-protocol wire convergence, KV cache invariance, 0ms TTFT streaming & assistant.turn observability", () => {
  let server: Server;
  let baseUrl: string;
  const captured: Array<{ path: string; body: Record<string, unknown> }> = [];
  let streamTailDelayMs = 0;
  let forceHttp500 = false;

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
        // OpenAI Chat & custom gateway: send first token immediately, hold stream open before second token
        writeDelayedSse(
          [
            {
              choices: [
                {
                  index: 0,
                  delta: {
                    reasoning_content: "quick",
                    content: "你好",
                  },
                },
              ],
            },
          ],
          [
            { choices: [{ index: 0, delta: { content: "，有什么可以帮你？" }, finish_reason: "stop" }] },
          ],
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test("delivers converged wire effort across OpenAI Chat, Responses, Anthropic, Gemini & Ollama without altering KV Prompt Cache prefix", async () => {
    streamTailDelayMs = 0;
    forceHttp500 = false;

    const sendWith = async (target: LlmTarget, override?: string) => {
      const idx = captured.length;
      const res = await makeLlm({ targets: [target] })({
        system: "FIXED_SYSTEM_PROMPT_FOR_KV_CACHE",
        messages: [{ role: "user", content: "你好" }],
        tools: TEST_TOOLS,
        maxTokens: 1000,
        ...(override ? { reasoningEffortOverride: override } : {}),
      });
      return { res, body: captured[idx]!.body };
    };

    // 1. custom:gpt-6.1-terra (OpenAI Chat): xhigh -> minimal, preserving system + tools prefix identically!
    const terraTarget: LlmTarget = {
      provider: "custom",
      protocol: "openai",
      baseUrl: `${baseUrl}/openai/v1`,
      apiKey: makeFakeApiKey(),
      model: "gpt-6.1-terra",
      reasoningEffort: "xhigh",
    };
    const terraHigh = await sendWith(terraTarget);
    const terraConverged = await sendWith(terraTarget, "minimal");
    assert.equal(terraHigh.body.reasoning_effort, "xhigh");
    assert.equal(terraConverged.body.reasoning_effort, "minimal");
    assert.equal(terraConverged.res.configuredEffort, "xhigh");
    assert.equal(terraConverged.res.effectiveEffort, "minimal");
    // KV Prompt Cache invariance: system prompt, messages, and tools remain byte-for-byte identical!
    assert.deepEqual(terraConverged.body.messages, terraHigh.body.messages);
    assert.deepEqual(terraConverged.body.tools, terraHigh.body.tools);

    // 2. OpenAI o3 maps "minimal" -> "low" (o-series rejects "minimal")
    const o3Converged = await sendWith(
      {
        provider: "openai",
        protocol: "openai",
        baseUrl: `${baseUrl}/openai/v1`,
        apiKey: makeFakeApiKey(),
        model: "o3",
        reasoningEffort: "high",
      },
      "minimal",
    );
    assert.equal(o3Converged.body.reasoning_effort, "low");
    assert.equal(o3Converged.res.effectiveEffort, "low");

    // 3. OpenAI Responses API (gpt-5.4): xhigh -> reasoning.effort = "minimal"
    const respConverged = await sendWith(
      {
        provider: "custom-resp",
        protocol: "openai-responses",
        baseUrl: `${baseUrl}/responses/v1`,
        apiKey: makeFakeApiKey(),
        model: "gpt-5.4",
        reasoningEffort: "xhigh",
      },
      "minimal",
    );
    assert.deepEqual(respConverged.body.reasoning, { effort: "minimal" });
    assert.equal(respConverged.res.effectiveEffort, "minimal");

    // 4. Anthropic Claude 5.5 (adaptive): xhigh -> output_config.effort = "low", thinking.type = "adaptive"
    const an55 = await sendWith(
      {
        provider: "anthropic",
        protocol: "anthropic",
        baseUrl: `${baseUrl}/anthropic`,
        apiKey: makeFakeApiKey(),
        model: "claude-opus-5-5",
        reasoningEffort: "xhigh",
      },
      "minimal",
    );
    assert.deepEqual(an55.body.output_config, { effort: "low" });
    assert.deepEqual(an55.body.thinking, { type: "adaptive" });
    assert.equal(an55.res.effectiveEffort, "low");

    // 5. Anthropic Claude 4.6 (budget + output_config): xhigh -> budget_tokens: 1024 + output_config.effort: "low"
    const an46 = await sendWith(
      {
        provider: "anthropic",
        protocol: "anthropic",
        baseUrl: `${baseUrl}/anthropic`,
        apiKey: makeFakeApiKey(),
        model: "claude-sonnet-4-6",
        reasoningEffort: "xhigh",
      },
      "minimal",
    );
    assert.deepEqual(an46.body.output_config, { effort: "low" });
    assert.deepEqual(an46.body.thinking, { type: "enabled", budget_tokens: 1024 });

    // 6. Gemini 3 Flash vs Gemini 3 Pro vs Gemini 2.5
    const gem3Flash = await sendWith(
      {
        provider: "google",
        protocol: "gemini",
        baseUrl: `${baseUrl}/gemini`,
        apiKey: makeFakeApiKey(),
        model: "gemini-3-flash",
        reasoningEffort: "high",
      },
      "minimal",
    );
    assert.deepEqual((gem3Flash.body.generationConfig as Record<string, unknown>).thinkingConfig, {
      includeThoughts: true,
      thinkingLevel: "MINIMAL",
    });

    const gem3Pro = await sendWith(
      {
        provider: "google",
        protocol: "gemini",
        baseUrl: `${baseUrl}/gemini`,
        apiKey: makeFakeApiKey(),
        model: "gemini-3-pro-preview",
        reasoningEffort: "high",
      },
      "minimal",
    );
    assert.deepEqual((gem3Pro.body.generationConfig as Record<string, unknown>).thinkingConfig, {
      includeThoughts: true,
      thinkingLevel: "LOW",
    });

    // 7. Ollama & non-upgrade / non-reasoning guards
    const ol = await sendWith(
      {
        provider: "ollama",
        protocol: "ollama",
        baseUrl: `${baseUrl}/ollama`,
        model: "qwen3:8b",
        reasoningEffort: "high",
      },
      "minimal",
    );
    assert.equal(ol.body.think, "low");

    assert.deepEqual(
      resolveEffectiveWireReasoningEffort(
        { model: "gpt-4o-mini", protocol: "openai", reasoningEffort: "xhigh" },
        "minimal",
      ),
      {},
    );
    assert.deepEqual(
      resolveEffectiveWireReasoningEffort(
        { model: "gpt-6.1-terra", protocol: "openai", reasoningEffort: "off" },
        "minimal",
      ),
      { configuredEffort: "off", effectiveEffort: "none" },
    );
  });

  test("streams first visible text delta at 0ms (zero whole-packet buffering) across OpenAI Chat, Responses & Anthropic and logs ttftMs/totalMs/effectiveEffort in assistant.turn", async () => {
    streamTailDelayMs = 240;
    forceHttp500 = false;
    const fakeKey = makeFakeApiKey();

    // 1. Direct protocol streaming check across OpenAI Chat, Responses, and Anthropic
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
        reasoningEffortOverride: "minimal",
        onReasoning: () => eventOrder.push("reasoning"),
        onText: () => {
          eventOrder.push("text");
          if (firstTokenAt === null) firstTokenAt = Date.now() - started;
        },
      });
      const total = Date.now() - started;
      assert.ok(firstTokenAt !== null, `${target.protocol}: expected streamed onText`);
      assert.ok(
        firstTokenAt < 120,
        `${target.protocol}: first token took ${firstTokenAt}ms (stream tail delay=${streamTailDelayMs}ms) — must stream immediately without whole-packet buffering`,
      );
      assert.ok(total >= 200, `${target.protocol}: expected full stream to finish after tail delay (got ${total}ms)`);
      if (target.protocol === "openai") {
        // Same-chunk reasoning + content MUST invoke onReasoning before onText.
        assert.equal(eventOrder[0], "reasoning");
        assert.equal(eventOrder[1], "text");
      }
    }

    // 2. End-to-end Assistant + EventLog verification: 0ms draft push, adaptive effort, and structured assistant.turn logs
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

      // Turn 1: lightweight chitchat ("你是老百姓吗") -> converges to minimal & emits first draft well before 240ms tail!
      const capBeforeChitchat = captured.length;
      turnStartedAt = Date.now();
      asst.say("你是老百姓吗", { id: "v1", name: "Phone" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;

      assert.equal(captured[capBeforeChitchat]!.body.reasoning_effort, "minimal");
      const firstStreamDraft = draftTimestamps.find((d) => d.streaming === true && d.text.includes("你好"));
      assert.ok(firstStreamDraft, "expected live streaming draft with first token before stream completed");
      assert.ok(
        firstStreamDraft.elapsedMs < 140,
        `expected 0ms immediate emitLiveDraft on first text delta (got ${firstStreamDraft.elapsedMs}ms vs 240ms tail)`,
      );

      const turnLogs1 = eventLog.query({ kind: "assistant.turn", limit: 10 });
      const chitchatLog = turnLogs1.at(-1)!;
      assert.ok(chitchatLog, "expected assistant.turn log entry");
      assert.equal(typeof chitchatLog.data?.ttftMs, "number");
      assert.equal(typeof chitchatLog.data?.totalMs, "number");
      assert.ok(
        Number(chitchatLog.data?.ttftMs) <= Number(chitchatLog.data?.totalMs),
        `ttftMs (${String(chitchatLog.data?.ttftMs)}) must be <= totalMs (${String(chitchatLog.data?.totalMs)})`,
      );
      assert.ok(
        Number(chitchatLog.data?.ttftMs) < 150,
        `expected sub-tail ttftMs in assistant.turn log, got ${String(chitchatLog.data?.ttftMs)}ms`,
      );
      assert.equal(chitchatLog.data?.configuredEffort, "xhigh");
      assert.equal(chitchatLog.data?.effectiveEffort, "minimal");
      assert.ok(!JSON.stringify(chitchatLog).includes(fakeKey), "assistant.turn log must never leak API keys");

      // Turn 2: complex technical request -> MUST keep xhigh untouched!
      streamTailDelayMs = 0;
      const capBeforeComplex = captured.length;
      asst.say("帮我排查一下 Mac 上 relay.ts 的 502 报错原因", { id: "v1", name: "Phone" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;

      assert.equal(captured[capBeforeComplex]!.body.reasoning_effort, "xhigh");
      const complexLog = eventLog.query({ kind: "assistant.turn", limit: 10 }).at(-1)!;
      assert.equal(complexLog.data?.configuredEffort, "xhigh");
      assert.equal(complexLog.data?.effectiveEffort, "xhigh");

      // Turn 3: error before any text -> ttftMs must be strictly null!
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

  test("0ms first-token draft push (<60ms throttle) + trailing delta flush + round>=1 tool follow-up preserves xhigh", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-track-b-multi-"));
    const store = new Store(join(dir, "relay.db"));
    const sealer = new Sealer(null);
    const workspace = store.workspace(sealer);
    let asst: Assistant | undefined;

    try {
      const seenOverrides: Array<string | undefined> = [];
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
          seenOverrides.push(req.reasoningEffortOverride);
          callNum += 1;
          if (callNum === 1) {
            // Round 0: emit first token at 0ms, second token at 10ms, hold 160ms before ending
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
            // Round 0 of multi-round tool turn (even with short query) returns a tool_use
            return {
              content: [{ type: "tool_use", id: "tc_1", name: "list_devices", input: {} }],
              stopReason: "tool_use",
              model: "gpt-6.1-terra",
              configuredEffort: "xhigh",
              effectiveEffort: req.reasoningEffortOverride ?? "xhigh",
            };
          }
          // Round 1 (follow-up after tool_use) MUST NOT carry reasoningEffortOverride!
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

      // 1. Verify 0ms first-token emit (< 40ms, strictly below 60ms throttle) AND trailing delta flush before 160ms gap ends
      t0 = Date.now();
      asst.say("你好", { id: "v1", name: "Phone" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;

      assert.equal(seenOverrides[0], "minimal");
      const firstDraft = draftEvents.find((e) => e.streaming === true && e.text === "第");
      assert.ok(firstDraft, "expected immediate draft with first visible token");
      assert.ok(firstDraft.atMs < 45, `first text delta must emit at 0ms (<45ms), got ${firstDraft.atMs}ms`);
      const trailingDraft = draftEvents.find((e) => e.streaming === true && e.text === "第一");
      assert.ok(trailingDraft, "second delta inside 60ms window must flush via trailing timer before 160ms pause ends");
      assert.ok(trailingDraft.atMs < 150, `trailing delta should flush around ~60ms (got ${trailingDraft.atMs}ms)`);

      // 2. Verify round >= 1 follow-up after tool_use NEVER receives reasoningEffortOverride
      asst.say("你好", { id: "v1", name: "Phone" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;
      assert.equal(seenOverrides[1], "minimal", "round 0 of lightweight query carries override");
      assert.equal(seenOverrides[2], undefined, "round >= 1 post-tool synthesis MUST preserve full xhigh (override=undefined)");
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
        await new Promise<void>((resolve, reject) => {
          ws.once("open", () => resolve());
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

      // Wait briefly for relay hello broadcasts to settle
      await wait(100);

      // 1. REST /v1/devices exposes distinct appBuild for v1 & v2 and omits it cleanly for legacy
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

      // 2. WebSocket device broadcast carries appBuild for v2
      const v2DeviceFrames = c1.frames.filter(
        (f): f is Extract<ServerFrame, { type: "device" }> =>
          f.type === "device" && f.device.id === v2.device.id && f.device.appBuild === "304602",
      );
      assert.ok(v2DeviceFrames.length >= 1, "expected device broadcast carrying appBuild=304602");

      // 3. Relay device event logs distinguish 0.3.46 (304601) vs 0.3.46 (304602)
      const inspectStore = new Store(dbPath);
      try {
        const logs = inspectStore.queryEvents({ kind: "device", limit: 20 });
        const v1Hello = logs.find((r) => r.device === v1.device.id && r.msg.includes("hello"));
        const v2Hello = logs.find((r) => r.device === v2.device.id && r.msg.includes("hello"));
        const legacyHello = logs.find((r) => r.device === legacy.device.id && r.msg.includes("hello"));
        assert.ok(v1Hello?.msg.includes("0.3.46 (304601)"), `expected build in log msg, got: ${v1Hello?.msg}`);
        assert.ok(v2Hello?.msg.includes("0.3.46 (304602)"), `expected build in log msg, got: ${v2Hello?.msg}`);
        assert.equal(JSON.parse(v1Hello!.data!).appBuild, "304601");
        assert.equal(JSON.parse(v2Hello!.data!).appBuild, "304602");
        assert.ok(legacyHello?.msg.includes("0.3.45"), `expected legacy hello log, got: ${legacyHello?.msg}`);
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
