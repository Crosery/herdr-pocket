import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import {
  isNonReasoningModelName,
  resolveHttpModelThinkingLevels,
} from "@herdr-pocket/protocol";
import { ConfigStore, Sealer } from "../src/assistant/configstore.ts";
import { makeLlm, resolveWireReasoningEffort, testModel, type LlmTarget } from "../src/assistant/llm.ts";
import { Store } from "../src/store.ts";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";

let server: Server;
let base: string;
const capturedRequests: Array<{ path: string; body: Record<string, unknown> }> = [];

function sse(res: ServerResponse, chunks: unknown[]) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
  res.end("data: [DONE]\n\n");
}

function ndjson(res: ServerResponse, lines: unknown[]) {
  res.writeHead(200, { "content-type": "application/x-ndjson" });
  for (const l of lines) res.write(`${JSON.stringify(l)}\n`);
  res.end();
}

before(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const path = req.url ?? "";
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      capturedRequests.push({ path, body });

      if (path.startsWith("/anthropic/")) {
        sse(res, [
          { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "plan" } },
          { type: "content_block_start", index: 1, content_block: { type: "text", text: "ok-an" } },
          { type: "message_delta", delta: { stop_reason: "end_turn" } },
        ]);
        return;
      }
      if (path.startsWith("/responses/")) {
        sse(res, [
          { type: "response.output_text.delta", delta: "ok-resp" },
          { type: "response.completed" },
        ]);
        return;
      }
      if (path.startsWith("/gemini/")) {
        sse(res, [
          { candidates: [{ content: { parts: [{ thought: true, text: "gem-plan" }] } }] },
          { candidates: [{ content: { parts: [{ text: "ok-gem" }] }, finishReason: "STOP" }] },
        ]);
        return;
      }
      if (path.startsWith("/ollama/")) {
        ndjson(res, [
          { message: { role: "assistant", thinking: "ol-plan", content: "ok-ol" }, done: true },
        ]);
        return;
      }
      // OpenAI Chat & DeepSeek/compat
      sse(res, [
        { choices: [{ index: 0, delta: { reasoning_content: "ds-plan" } }] },
        { choices: [{ index: 0, delta: { content: "ok-oa" }, finish_reason: "stop" }] },
      ]);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

describe("Cloud HTTP API thinking effort: capability resolver, 5-protocol wire passthrough, and ConfigStore round-trip", () => {
  test("resolveHttpModelThinkingLevels supports all major reasoning model families & custom models while hiding explicit non-reasoning models", () => {
    // Major reasoning families across OpenAI, Anthropic, Gemini, DeepSeek, Qwen, GLM, Kimi, MiniMax, Grok, custom
    const reasoningCases: Array<{ modelId: string; minLevels: number; mustInclude?: string[] }> = [
      { modelId: "gpt-6.1-terra", minLevels: 4, mustInclude: ["low", "medium", "high", "xhigh"] },
      { modelId: "gpt-5.4", minLevels: 4, mustInclude: ["low", "medium", "high", "xhigh"] },
      { modelId: "o3", minLevels: 3, mustInclude: ["low", "medium", "high"] },
      { modelId: "o4-mini", minLevels: 3, mustInclude: ["low", "medium", "high"] },
      { modelId: "claude-sonnet-4-6", minLevels: 4, mustInclude: ["low", "medium", "high", "max"] },
      { modelId: "claude-opus-5-5", minLevels: 5, mustInclude: ["low", "medium", "high", "xhigh", "max"] },
      { modelId: "claude-3-7-sonnet", minLevels: 3, mustInclude: ["low", "medium", "high"] },
      { modelId: "gemini-2.5-pro", minLevels: 4, mustInclude: ["minimal", "low", "medium", "high"] },
      { modelId: "gemini-3-pro-preview", minLevels: 2, mustInclude: ["low", "high"] },
      { modelId: "gemini-4-neon", minLevels: 4, mustInclude: ["low", "medium", "high", "xhigh"] },
      { modelId: "deepseek-r1", minLevels: 3, mustInclude: ["low", "medium", "high"] },
      { modelId: "deepseek-v3.2", minLevels: 3, mustInclude: ["low", "medium", "high"] },
      { modelId: "deepseek-v4", minLevels: 3, mustInclude: ["low", "medium", "high"] },
      { modelId: "qwen3-coder-plus", minLevels: 3, mustInclude: ["low", "medium", "high"] },
      { modelId: "qwq-32b", minLevels: 3, mustInclude: ["low", "medium", "high"] },
      { modelId: "glm-4.5", minLevels: 3, mustInclude: ["low", "medium", "high"] },
      { modelId: "glm-5.4", minLevels: 3, mustInclude: ["low", "high", "max"] },
      { modelId: "kimi-k2.5", minLevels: 3, mustInclude: ["low", "medium", "high"] },
      { modelId: "kimi-k3.1-pro", minLevels: 3, mustInclude: ["low", "high", "max"] },
      { modelId: "minimax-m2.5", minLevels: 3, mustInclude: ["low", "medium", "high"] },
      { modelId: "minimax-m4", minLevels: 5, mustInclude: ["low", "medium", "high", "xhigh", "max"] },
      { modelId: "grok-3", minLevels: 3, mustInclude: ["low", "medium", "high"] },
      { modelId: "grok-4", minLevels: 3, mustInclude: ["low", "medium", "high"] },
      // Anti-overfitting: novel/custom gateway reasoning models must NOT be dropped by a brittle whitelist
      { modelId: "acme-gateway/custom-reasoner-2027", minLevels: 3, mustInclude: ["low", "medium", "high"] },
    ];

    for (const c of reasoningCases) {
      const levels = resolveHttpModelThinkingLevels({ modelId: c.modelId });
      assert.ok(
        levels.length >= c.minLevels,
        `expected >= ${c.minLevels} levels for ${c.modelId}, got [${levels.join(",")}]`,
      );
      for (const lvl of c.mustInclude ?? []) {
        assert.ok(levels.includes(lvl), `expected ${c.modelId} to include "${lvl}", got [${levels.join(",")}]`);
      }
    }

    // Explicit non-reasoning models MUST return []
    const nonReasoningCases = [
      "gpt-4o-mini",
      "gpt-4o",
      "gpt-4.1",
      "gpt-3.5-turbo",
      "claude-3-haiku",
      "claude-3-haiku-20240307",
      "claude-3-5-sonnet-20241022",
      "gemini-2.0-flash",
      "gemini-1.5-pro",
      "text-embedding-3-large",
      "openai/whisper-large-v3",
      "google/gemini-2.5-flash-preview-tts",
    ];
    for (const id of nonReasoningCases) {
      assert.equal(isNonReasoningModelName(id), true, `expected non-reasoning: ${id}`);
      assert.deepEqual(resolveHttpModelThinkingLevels({ modelId: id }), [], `${id} must hide thinking levels`);
    }

    // Explicit reasoning: false override hides thinking even for a reasoning model name
    assert.deepEqual(resolveHttpModelThinkingLevels({ modelId: "gpt-6.1-terra", reasoning: false }), []);
    assert.deepEqual(resolveHttpModelThinkingLevels({ modelId: "gpt-6.1-terra", thinkingLevels: [] }), []);
  });

  test("all 5 HTTP LLM protocols (+ Ollama) send exact reasoning effort wire fields when set and omit cleanly when unset or non-reasoning", async () => {
    const runOne = async (target: LlmTarget): Promise<Record<string, unknown>> => {
      const beforeCount = capturedRequests.length;
      await makeLlm({ targets: [target] })({
        system: "sys",
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        maxTokens: 1000,
      });
      assert.equal(capturedRequests.length, beforeCount + 1);
      return capturedRequests[capturedRequests.length - 1]!.body;
    };

    // 1. openai-chat (`openai` protocol) -> reasoning_effort
    const oaHigh = await runOne({
      provider: "openai",
      protocol: "openai",
      baseUrl: `${base}/openai/v1`,
      apiKey: "k",
      model: "gpt-6.1-terra",
      reasoningEffort: "xhigh",
    });
    assert.equal(oaHigh.reasoning_effort, "xhigh");

    const oaOff = await runOne({
      provider: "openai",
      protocol: "openai",
      baseUrl: `${base}/openai/v1`,
      apiKey: "k",
      model: "gpt-6.1-terra",
      reasoningEffort: "off",
    });
    assert.equal(oaOff.reasoning_effort, "none");

    const oaAuto = await runOne({
      provider: "openai",
      protocol: "openai",
      baseUrl: `${base}/openai/v1`,
      apiKey: "k",
      model: "gpt-6.1-terra",
      reasoningEffort: "auto",
    });
    assert.equal("reasoning_effort" in oaAuto, false, "auto effort must be omitted cleanly");

    const oaNonReasoning = await runOne({
      provider: "openai",
      protocol: "openai",
      baseUrl: `${base}/openai/v1`,
      apiKey: "k",
      model: "gpt-4o-mini",
      reasoningEffort: "high",
    });
    assert.equal("reasoning_effort" in oaNonReasoning, false, "non-reasoning gpt-4o-mini must never send reasoning_effort");

    // 2. openai-responses -> reasoning: { effort }
    const respHigh = await runOne({
      provider: "codex-api",
      protocol: "openai-responses",
      baseUrl: `${base}/responses/v1`,
      apiKey: "k",
      model: "gpt-5.4",
      reasoningEffort: "xhigh",
    });
    assert.deepEqual(respHigh.reasoning, { effort: "xhigh" });

    const respUnset = await runOne({
      provider: "codex-api",
      protocol: "openai-responses",
      baseUrl: `${base}/responses/v1`,
      apiKey: "k",
      model: "gpt-5.4",
    });
    assert.equal("reasoning" in respUnset, false, "unset effort must omit reasoning in responses API");

    // 3a. anthropic Claude 4.7+/5.x native -> adaptive thinking + output_config.effort (NO budget_tokens!)
    const anAdaptive = await runOne({
      provider: "anthropic",
      protocol: "anthropic",
      baseUrl: `${base}/anthropic`,
      apiKey: "k",
      model: "claude-opus-5-5",
      reasoningEffort: "high",
    });
    assert.deepEqual(anAdaptive.output_config, { effort: "high" });
    assert.deepEqual(anAdaptive.thinking, { type: "adaptive" });

    // 3b. anthropic Claude 4.5/4.6 native -> output_config.effort + thinking.budget_tokens (max_tokens > budget_tokens)
    const an46 = await runOne({
      provider: "anthropic",
      protocol: "anthropic",
      baseUrl: `${base}/anthropic`,
      apiKey: "k",
      model: "claude-sonnet-4-6",
      reasoningEffort: "high",
    });
    assert.deepEqual(an46.output_config, { effort: "high" });
    assert.equal((an46.thinking as Record<string, unknown>)?.type, "enabled");
    const anBudget = Number((an46.thinking as Record<string, unknown>)?.budget_tokens);
    assert.ok(anBudget >= 1024, "Anthropic thinking budget_tokens must be >= 1024");
    assert.ok(
      Number(an46.max_tokens) > anBudget,
      `Anthropic max_tokens (${String(an46.max_tokens)}) must exceed budget_tokens (${anBudget})`,
    );

    // 3c. Claude 3.7/4.0 and third-party Anthropic-compatible proxies (DeepSeek/GLM/MiniMax) MUST omit output_config
    for (const compatModel of ["claude-3-7-sonnet", "deepseek-v4-pro", "glm-5.4", "minimax-m4"]) {
      const anCompat = await runOne({
        provider: "compat-anthropic",
        protocol: "anthropic",
        baseUrl: `${base}/anthropic`,
        apiKey: "k",
        model: compatModel,
        reasoningEffort: "high",
      });
      assert.equal("output_config" in anCompat, false, `${compatModel} must not leak unknown output_config`);
      assert.equal((anCompat.thinking as Record<string, unknown>)?.type, "enabled");
      assert.ok(Number(anCompat.max_tokens) > Number((anCompat.thinking as Record<string, unknown>)?.budget_tokens));
    }

    // 3d. extraBody { thinking: { type: "disabled" } } strips synthesized output_config;
    //     extraBody { max_tokens: 4096 } clamps budget_tokens so max_tokens > budget_tokens always holds
    const anExtraDisabled = await runOne({
      provider: "anthropic",
      protocol: "anthropic",
      baseUrl: `${base}/anthropic`,
      apiKey: "k",
      model: "claude-sonnet-4-6",
      reasoningEffort: "high",
      extraBody: { thinking: { type: "disabled" } },
    });
    assert.deepEqual(anExtraDisabled.thinking, { type: "disabled" });
    assert.equal("output_config" in anExtraDisabled, false, "extraBody thinking=disabled must strip output_config");

    const anExtraCap = await runOne({
      provider: "anthropic",
      protocol: "anthropic",
      baseUrl: `${base}/anthropic`,
      apiKey: "k",
      model: "claude-sonnet-4-6",
      reasoningEffort: "high",
      extraBody: { max_tokens: 4096 },
    });
    assert.equal(anExtraCap.max_tokens, 4096);
    const cappedBudget = Number((anExtraCap.thinking as Record<string, unknown>)?.budget_tokens);
    assert.ok(cappedBudget >= 1024 && cappedBudget < 4096, `budget_tokens (${cappedBudget}) must stay < extraBody.max_tokens (4096)`);

    // 3e. testModel connectivity probe omits reasoningEffort so 256-token probe never fails on high/xhigh
    const beforeProbe = capturedRequests.length;
    const probeRes = await testModel({
      provider: "openai",
      protocol: "openai",
      baseUrl: `${base}/openai/v1`,
      apiKey: "k",
      model: "gpt-6.1-terra",
      reasoningEffort: "xhigh",
    });
    assert.equal(probeRes.ok, true);
    assert.equal("reasoning_effort" in capturedRequests[beforeProbe]!.body, false, "testModel must omit reasoning_effort");

    const anOff = await runOne({
      provider: "anthropic",
      protocol: "anthropic",
      baseUrl: `${base}/anthropic`,
      apiKey: "k",
      model: "claude-sonnet-4-6",
      reasoningEffort: "off",
    });
    assert.deepEqual(anOff.thinking, { type: "disabled" });
    assert.equal("output_config" in anOff, false);

    const anNonReasoning = await runOne({
      provider: "anthropic",
      protocol: "anthropic",
      baseUrl: `${base}/anthropic`,
      apiKey: "k",
      model: "claude-3-haiku",
      reasoningEffort: "high",
    });
    assert.equal("thinking" in anNonReasoning, false);
    assert.equal("output_config" in anNonReasoning, false);

    // 4. gemini -> generationConfig.thinkingConfig (thinkingLevel for Gemini 3/4, thinkingBudget for Gemini 2.5)
    const gem4High = await runOne({
      provider: "google",
      protocol: "gemini",
      baseUrl: `${base}/gemini`,
      apiKey: "k",
      model: "gemini-4-neon",
      reasoningEffort: "high",
    });
    assert.deepEqual(
      (gem4High.generationConfig as Record<string, unknown>)?.thinkingConfig,
      { includeThoughts: true, thinkingLevel: "HIGH" },
    );

    const gem25Med = await runOne({
      provider: "google",
      protocol: "gemini",
      baseUrl: `${base}/gemini`,
      apiKey: "k",
      model: "gemini-2.5-pro",
      reasoningEffort: "medium",
    });
    const gem25Thinking = (gem25Med.generationConfig as Record<string, unknown>)?.thinkingConfig as Record<string, unknown>;
    assert.equal(gem25Thinking?.includeThoughts, true);
    assert.ok(typeof gem25Thinking?.thinkingBudget === "number" && gem25Thinking.thinkingBudget > 0);

    const gemNonReasoning = await runOne({
      provider: "google",
      protocol: "gemini",
      baseUrl: `${base}/gemini`,
      apiKey: "k",
      model: "gemini-2.0-flash",
      reasoningEffort: "high",
    });
    assert.equal(
      "thinkingConfig" in ((gemNonReasoning.generationConfig as Record<string, unknown>) ?? {}),
      false,
      "gemini-2.0-flash must omit thinkingConfig",
    );

    // 5. DeepSeek / OpenAI-compatible reasoning models -> reasoning_effort
    const dsMax = await runOne({
      provider: "deepseek",
      protocol: "openai",
      baseUrl: `${base}/deepseek/v1`,
      apiKey: "k",
      model: "deepseek-reasoner",
      reasoningEffort: "max",
    });
    assert.equal(dsMax.reasoning_effort, "max");

    const glmHigh = await runOne({
      provider: "zhipu",
      protocol: "openai",
      baseUrl: `${base}/zhipu/v1`,
      apiKey: "k",
      model: "glm-5.4",
      reasoningEffort: "high",
    });
    assert.equal(glmHigh.reasoning_effort, "high");

    // MiMo explicit effort must NOT be overwritten by autoExtra thinking: disabled
    const mimoHigh = await runOne({
      provider: "mimo",
      protocol: "openai",
      baseUrl: `${base}/mimo/v1`,
      apiKey: "k",
      model: "mimo-v2.6-pro",
      reasoningEffort: "high",
    });
    assert.equal(mimoHigh.reasoning_effort, "high");
    assert.equal("thinking" in mimoHigh, false);

    // 6. Ollama -> think parameter
    const olHigh = await runOne({
      provider: "ollama",
      protocol: "ollama",
      baseUrl: `${base}/ollama`,
      model: "qwen3:8b",
      reasoningEffort: "high",
    });
    assert.equal(olHigh.think, "high");

    const olUnset = await runOne({
      provider: "ollama",
      protocol: "ollama",
      baseUrl: `${base}/ollama`,
      model: "qwen3:8b",
    });
    assert.equal("think" in olUnset, false);
  });

  test("ConfigStore persists HTTP API model effort round-trip, wires into LlmTarget.reasoningEffort, and strips effort on non-reasoning models", () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-http-effort-cfg-"));
    const dbPath = join(dir, "relay.sqlite");
    const keyPath = join(dir, "relay.key");
    const store1 = new Store(dbPath);
    try {
      const cfg1 = new ConfigStore(store1, new Sealer(keyPath), { targets: [] });
      cfg1.apply(
        {
          rev: cfg1.rev(),
          providers: [
            { id: "custom", label: "Gateway", protocol: "openai", baseUrl: "https://llm.example.com/v1", apiKey: "sk-test-1234567890" },
          ],
          models: [
            { provider: "custom", model: "gpt-6.1-terra", effort: "xhigh" },
            { provider: "custom", model: "gpt-4o-mini", effort: "high" },
            { provider: "custom", model: "claude-opus-5-5", effort: "auto" },
          ],
          executionMode: "model",
          subAssistant: {
            enabled: true,
            model: { provider: "custom", model: "gpt-6.1-terra", effort: "low" },
          },
        },
        "desktop-test",
      );

      const eff1 = cfg1.effective();
      assert.equal(eff1.view.models[0]?.effort, "xhigh");
      assert.equal(eff1.targets[0]?.reasoningEffort, "xhigh");
      assert.equal(eff1.view.models[1]?.effort, undefined, "gpt-4o-mini must strip effort");
      assert.equal(eff1.targets[1]?.reasoningEffort, undefined);
      assert.equal(eff1.view.models[2]?.effort, undefined, "auto effort must clear cleanly");
      assert.equal(eff1.subTargets?.[0]?.reasoningEffort, "low");

      store1.close();

      // Reload from disk to verify persistence round-trip
      const store2 = new Store(dbPath);
      try {
        const cfg2 = new ConfigStore(store2, new Sealer(keyPath), { targets: [] });
        const eff2 = cfg2.effective();
        assert.equal(eff2.view.models[0]?.model, "gpt-6.1-terra");
        assert.equal(eff2.view.models[0]?.effort, "xhigh");
        assert.equal(eff2.targets[0]?.reasoningEffort, "xhigh");
        assert.equal(eff2.subTargets?.[0]?.reasoningEffort, "low");

        // Clearing effort works cleanly
        cfg2.apply(
          {
            rev: cfg2.rev(),
            models: [{ provider: "custom", model: "gpt-6.1-terra" }],
          },
          "desktop-test",
        );
        const eff3 = cfg2.effective();
        assert.equal(eff3.view.models[0]?.effort, undefined);
        assert.equal(eff3.targets[0]?.reasoningEffort, undefined);
      } finally {
        store2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("PBT: resolveWireReasoningEffort never leaks effort onto non-reasoning models or auto/empty values", () => {
    const gen = makeGen((rng) => ({
      value: {
        model: rng.pick([
          "gpt-6.1-terra",
          "claude-opus-5-5",
          "gemini-4-neon",
          "deepseek-r1",
          "gpt-4o-mini",
          "claude-3-haiku",
          "gemini-2.0-flash",
          "text-embedding-3-large",
        ]),
        effort: rng.pick([undefined, "", "auto", "default", "off", "low", "medium", "high", "xhigh", "max", "invalid-junk"]),
      },
      children: () => [],
    }));
    assertProperty(
      gen,
      ({ model, effort }) => {
        const resolved = resolveWireReasoningEffort({ model, reasoningEffort: effort });
        if (isNonReasoningModelName(model) || !effort || effort === "auto" || effort === "default" || effort === "invalid-junk") {
          assert.equal(resolved, undefined);
        } else {
          assert.equal(resolved, effort);
        }
      },
      { name: "wire-reasoning-effort-invariants", runs: 250 },
    );
  });
});
