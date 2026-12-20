import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  clampAcpModelEffort,
  formatEffortLabel,
  formatUserModelDisplayName,
  isNonReasoningModelName,
  mergeAcpHarnessModelChoices,
  normalizeSwitchHarness,
  resolveAcpModelThinkingLevels,
  type AcpModelOptionView,
} from "../src/index.ts";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";

describe("ACP model thinking levels single-source accuracy across all harnesses", () => {
  test("mergeAcpHarnessModelChoices preserves explicit empty thinkingLevels: [] instead of dropping to undefined or seed levels", () => {
    const liveWorkbuddy: AcpModelOptionView[] = [
      { id: "deepseek-v4.1-flash", label: "DeepSeek-V4.1-Flash", description: "x0.11 credits", thinkingLevels: ["low", "high", "max"] },
      { id: "hy4std", label: "Hy4", description: "x0.29 credits", thinkingLevels: ["high"] },
      { id: "minimax-m4", label: "MiniMax-M4", description: "x0.35 credits", thinkingLevels: ["low", "medium", "high", "xhigh", "max"] },
      { id: "custom-local:mox/codex-auto-review", label: "codex-auto-review", thinkingLevels: [] },
      { id: "custom-local:token/glm-5", label: "GLM-5", thinkingLevels: [] },
    ];
    const merged = mergeAcpHarnessModelChoices("workbuddy", liveWorkbuddy, "deepseek-v4.1-flash");
    const byId = new Map(merged.map((m) => [m.id, m]));

    assert.deepEqual(byId.get("deepseek-v4.1-flash")?.thinkingLevels, ["low", "high", "max"]);
    assert.deepEqual(byId.get("hy4std")?.thinkingLevels, ["high"]);
    assert.deepEqual(byId.get("minimax-m4")?.thinkingLevels, ["low", "medium", "high", "xhigh", "max"]);
    assert.deepEqual(byId.get("custom-local:mox/codex-auto-review")?.thinkingLevels, []);
    assert.deepEqual(byId.get("custom-local:token/glm-5")?.thinkingLevels, []);
  });

  test("resolveAcpModelThinkingLevels respects live truth over blind fallback across WorkBuddy, Antigravity, Kimi, Gemini, Claude, Codex, Prime, OMP", () => {
    const wbModels = mergeAcpHarnessModelChoices("workbuddy", [
      { id: "deepseek-v4.1-flash", label: "DeepSeek-V4.1-Flash", thinkingLevels: ["low", "high", "max"] },
      { id: "hy4std", label: "Hy4", thinkingLevels: ["high"] },
      { id: "minimax-m4", label: "MiniMax-M4", thinkingLevels: ["low", "medium", "high", "xhigh", "max"] },
      { id: "custom-local:token/glm-5", label: "GLM-5", thinkingLevels: [] },
    ]);

    assert.deepEqual(
      resolveAcpModelThinkingLevels({ harnessId: "workbuddy", modelId: "deepseek-v4.1-flash", models: wbModels }),
      ["low", "high", "max"],
    );
    assert.deepEqual(
      resolveAcpModelThinkingLevels({ harnessId: "workbuddy", modelId: "hy4std", models: wbModels }),
      ["high"],
    );
    assert.deepEqual(
      resolveAcpModelThinkingLevels({ harnessId: "workbuddy", modelId: "minimax-m4", models: wbModels }),
      ["low", "medium", "high", "xhigh", "max"],
    );
    assert.deepEqual(
      resolveAcpModelThinkingLevels({ harnessId: "workbuddy", modelId: "custom-local:token/glm-5", models: wbModels }),
      [],
      "explicit empty thinkingLevels must stay [] and never fabricate low/medium/high",
    );

    // Antigravity: orchestrators have [], Claude Opus 5.5 on agy has 3 levels, Gemini 4 Neon has 4 levels
    const agyModels = mergeAcpHarnessModelChoices("antigravity", [
      { id: "gemini-4-neon", label: "Gemini 4 Neon", isDefault: true, thinkingLevels: ["low", "medium", "high", "xhigh"] },
      { id: "claude-opus-5-5", label: "Claude Opus 5.5", thinkingLevels: ["low", "medium", "high"] },
      { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)", thinkingLevels: [] },
      { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", thinkingLevels: [] },
    ]);
    assert.deepEqual(
      resolveAcpModelThinkingLevels({ harnessId: "antigravity", modelId: "gemini-pro-orchestrator", models: agyModels }),
      [],
    );
    assert.deepEqual(
      resolveAcpModelThinkingLevels({ harnessId: "antigravity", modelId: "gemini-pro-orchestrator-neon", models: agyModels }),
      [],
    );
    assert.deepEqual(
      resolveAcpModelThinkingLevels({ harnessId: "antigravity", modelId: "claude-opus-5-5", models: agyModels }),
      ["low", "medium", "high"],
    );
    assert.deepEqual(
      resolveAcpModelThinkingLevels({ harnessId: "antigravity", modelId: "", models: agyModels }),
      ["low", "medium", "high", "xhigh"],
      "empty modelId follows isDefault model's exact levels",
    );

    // Harnesses whose ACP exposes no effort option return [] unless live model explicitly advertises levels
    for (const noEffortHarness of ["kimi", "gemini", "qwen", "goose", "kiro", "auggie", "iflow"]) {
      assert.deepEqual(
        resolveAcpModelThinkingLevels({ harnessId: noEffortHarness, modelId: "any-model", models: [] }),
        [],
        `${noEffortHarness} must return [] when no live thinkingLevels are advertised`,
      );
    }

    // Prime JSON tuple IDs unwrap cleanly for both reasoning and non-reasoning models
    assert.deepEqual(
      resolveAcpModelThinkingLevels({ harnessId: "prime", modelId: '["openai","gpt-4o"]', models: [] }),
      [],
    );
    assert.deepEqual(
      resolveAcpModelThinkingLevels({ harnessId: "prime", modelId: '["google","gemini-2.5-flash"]', models: [] }),
      ["minimal", "low", "medium", "high"],
    );

    // Non-reasoning model name detection handles custom-local: prefix, orchestrators, TTS, embedding, translate, whisper, stt
    for (const nonReasoning of [
      "custom-local:gpt-4.1",
      "custom-local:gpt-4o",
      "custom-local:mox/codex-auto-review",
      "gemini-pro-orchestrator",
      "gemini-pro-orchestrator-neon",
      "google/gemini-2.5-flash-preview-tts",
      "google/gemini-2.5-pro-preview-tts",
      "text-embedding-3-large",
      "openai/whisper-large-v3",
      "google/translate-v2",
      "deepgram/nova-3-stt",
    ]) {
      assert.equal(isNonReasoningModelName(nonReasoning), true, `expected non-reasoning: ${nonReasoning}`);
    }

    // Effort labels, Prime harness normalization, and MiMo slash-effort display names
    assert.equal(normalizeSwitchHarness("prime"), "prime");
    assert.equal(formatEffortLabel("disabled", true), "关闭");
    assert.equal(formatEffortLabel("enabled", true), "默认");
    assert.equal(
      formatUserModelDisplayName("google/gemini-pro-latest/low", { harnessId: "mimocode" }),
      "Gemini Pro Latest (low)",
    );
    assert.equal(
      formatUserModelDisplayName("google/gemini-pro-latest/high", { harnessId: "mimocode" }),
      "Gemini Pro Latest (high)",
    );

    // Explicit supportsEffort: false from live harness probe blocks fabrication even for unknown models
    assert.deepEqual(
      resolveAcpModelThinkingLevels({
        harnessId: "workbuddy",
        modelId: "unknown-new-model",
        models: [],
        supportsEffort: false,
      }),
      [],
    );

    // WorkBuddy & CodeBuddy static seed models reflect exact real effort buckets even before live probe completes
    const wbSeed = mergeAcpHarnessModelChoices("workbuddy", []);
    assert.deepEqual(
      resolveAcpModelThinkingLevels({ harnessId: "workbuddy", modelId: "deepseek-v4.1-flash", models: wbSeed }),
      ["low", "high", "max"],
    );
    assert.deepEqual(
      resolveAcpModelThinkingLevels({ harnessId: "workbuddy", modelId: "hy4std", models: wbSeed }),
      ["high"],
    );
    assert.deepEqual(
      resolveAcpModelThinkingLevels({ harnessId: "workbuddy", modelId: "minimax-m4", models: wbSeed }),
      ["low", "medium", "high", "xhigh", "max"],
    );
  });

  test("14+ harness full contract matrix: every harness resolves accurate real capabilities without blind fabrication", () => {
    const matrix: Array<{
      harnessId: string;
      modelId: string;
      models?: AcpModelOptionView[];
      supportsEffort?: boolean;
      expected: string[];
    }> = [
      { harnessId: "workbuddy", modelId: "deepseek-v4.1-flash", models: [{ id: "deepseek-v4.1-flash", label: "DeepSeek-V4.1-Flash", thinkingLevels: ["low", "high", "max"] }], expected: ["low", "high", "max"] },
      { harnessId: "workbuddy", modelId: "hy4std", models: [{ id: "hy4std", label: "Hy4", thinkingLevels: ["high"] }], expected: ["high"] },
      { harnessId: "workbuddy", modelId: "custom-local:token/glm-5", models: [{ id: "custom-local:token/glm-5", label: "GLM-5", thinkingLevels: [], reasoning: false }], expected: [] },
      { harnessId: "codebuddy", modelId: "glm-5.4", models: [{ id: "glm-5.4", label: "GLM-5.4", thinkingLevels: ["low", "high", "max"] }], expected: ["low", "high", "max"] },
      { harnessId: "antigravity", modelId: "gemini-4-neon", models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon", thinkingLevels: ["low", "medium", "high", "xhigh"] }], expected: ["low", "medium", "high", "xhigh"] },
      { harnessId: "antigravity", modelId: "claude-opus-5-5", models: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5", thinkingLevels: ["low", "medium", "high"] }], expected: ["low", "medium", "high"] },
      { harnessId: "antigravity", modelId: "gemini-pro-orchestrator", models: [{ id: "gemini-pro-orchestrator", label: "Orchestrator", thinkingLevels: [] }], expected: [] },
      { harnessId: "claude", modelId: "claude-opus-5-5", models: [{ id: "claude-opus-5-5", label: "Opus 5.5", thinkingLevels: ["low", "medium", "high", "xhigh", "max"] }], expected: ["low", "medium", "high", "xhigh", "max"] },
      { harnessId: "codex", modelId: "gpt-5.4", models: [{ id: "gpt-5.4", label: "GPT-5.4", thinkingLevels: ["low", "medium", "high", "xhigh"] }], expected: ["low", "medium", "high", "xhigh"] },
      { harnessId: "omp", modelId: "google-ai-ultra/gemini-3.5-flash-lite", models: [{ id: "google-ai-ultra/gemini-3.5-flash-lite", label: "Flash Lite", thinkingLevels: ["off", "auto", "minimal", "low", "medium", "high"] }], expected: ["off", "auto", "minimal", "low", "medium", "high"] },
      { harnessId: "opencode", modelId: "google/gemini-2.5-flash-preview-tts", models: [{ id: "google/gemini-2.5-flash-preview-tts", label: "TTS", thinkingLevels: [], reasoning: false }], expected: [] },
      { harnessId: "pi", modelId: "openai/gpt-4o", models: [{ id: "openai/gpt-4o", label: "GPT-4o", thinkingLevels: [], reasoning: false }], expected: [] },
      { harnessId: "dsh", modelId: "deepseek-official/deepseek-v4-flash", models: [{ id: "deepseek-official/deepseek-v4-flash", label: "DSH Flash", thinkingLevels: ["low", "high"] }], expected: ["low", "high"] },
      { harnessId: "kimi", modelId: "kimi-k2.5", supportsEffort: false, expected: [] },
      { harnessId: "gemini", modelId: "gemini-2.5-pro", supportsEffort: false, expected: [] },
      { harnessId: "mimocode", modelId: "google/gemini-pro-latest", models: [{ id: "google/gemini-pro-latest", label: "Gemini Pro Latest", thinkingLevels: ["low", "high"] }], expected: ["low", "high"] },
      { harnessId: "mimocode", modelId: "mimo-v2.5-asr", models: [{ id: "mimo-v2.5-asr", label: "MiMo ASR", thinkingLevels: [], reasoning: false }], expected: [] },
      { harnessId: "prime", modelId: '["google","gemini-2.5-flash"]', expected: ["minimal", "low", "medium", "high"] },
      { harnessId: "prime", modelId: '["openai","gpt-4o"]', expected: [] },
      { harnessId: "cursor", modelId: "gpt-5.4", expected: ["low", "medium", "high", "xhigh"] },
      { harnessId: "droid", modelId: "claude-opus-4-6", expected: ["low", "medium", "high", "max"] },
    ];
    for (const row of matrix) {
      const merged = mergeAcpHarnessModelChoices(row.harnessId, row.models ?? []);
      assert.deepEqual(
        resolveAcpModelThinkingLevels({
          harnessId: row.harnessId,
          modelId: row.modelId,
          models: merged,
          supportsEffort: row.supportsEffort,
        }),
        row.expected,
        `mismatch for ${row.harnessId}/${row.modelId}`,
      );
    }
  });

  test("clampAcpModelEffort clears ghost effort when switching to unsupported models and clamps across narrower sets", () => {
    assert.equal(clampAcpModelEffort([], "high"), undefined);
    assert.equal(clampAcpModelEffort([], "xhigh"), undefined);
    assert.equal(clampAcpModelEffort(["low", "high", "max"], "medium"), "high");
    assert.equal(clampAcpModelEffort(["low", "high", "max"], "max"), "max");
    assert.equal(clampAcpModelEffort(["low", "medium", "high"], "xhigh"), "high");
    assert.equal(clampAcpModelEffort(["low", "medium", "high"], ""), undefined);
    assert.equal(clampAcpModelEffort(["low", "medium", "high"], undefined), undefined);
  });

  test("PBT: resolveAcpModelThinkingLevels never fabricates levels over explicit [] and clampAcpModelEffort always stays in bounds", () => {
    const gen = makeGen((rng) => {
      const harnessId = rng.pick(["workbuddy", "codebuddy", "antigravity", "claude", "codex", "omp", "opencode", "pi", "dsh", "kimi", "gemini", "prime"]);
      const declared = rng.pick([
        undefined,
        [] as string[],
        ["high"],
        ["low", "high"],
        ["low", "high", "max"],
        ["low", "medium", "high"],
        ["low", "medium", "high", "xhigh"],
        ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
      ]);
      const modelId = rng.pick(["deepseek-v4.1-flash", "hy4std", "claude-opus-5-5", "gpt-4o", "gemini-pro-orchestrator", "custom-model"]);
      const effort = rng.pick([undefined, "", "off", "minimal", "low", "medium", "high", "xhigh", "max", "persistent"]);
      return { value: { harnessId, declared, modelId, effort }, children: () => [] };
    });

    assertProperty(
      gen,
      ({ harnessId, declared, modelId, effort }) => {
        const models = mergeAcpHarnessModelChoices(harnessId, [
          {
            id: modelId,
            label: modelId,
            ...(declared !== undefined ? { thinkingLevels: declared } : {}),
          },
        ]);
        const resolved = resolveAcpModelThinkingLevels({ harnessId, modelId, models });
        if (declared !== undefined) {
          assert.deepEqual(resolved, declared, "explicit declared levels (including []) must be preserved verbatim");
        }
        const clamped = clampAcpModelEffort(resolved, effort);
        if (resolved.length === 0 || !effort) {
          assert.equal(clamped, undefined);
        } else if (clamped !== undefined) {
          assert.ok(resolved.includes(clamped), `clamped "${clamped}" must belong to [${resolved.join(",")}]`);
        }
      },
      { name: "acp-thinking-levels-single-truth-pbt", runs: 250 },
    );
  });
});
