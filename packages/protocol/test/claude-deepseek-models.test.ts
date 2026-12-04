import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyTerminalModelFallback,
  inferModelThinkingLevels,
  parseTerminalModelAndThinking,
  resolveThinkingLevelsForModel,
  type AgentModelsResult,
} from "../src/index.ts";

test("BUG-5: Claude Code + DeepSeek thinking levels do not inherit Claude xhigh/max/auto defaults", () => {
  for (const model of [
    "deepseek-chat",
    "deepseek-reasoner",
    "deepseek-flash",
    "deepseek-r1",
    "deepseek-v3.2",
    "deepseek-v4-pro",
    "deepseek-v4.1-flash",
    "auto/deepseek-v4.1-flash",
    "deepseek/deepseek-reasoner",
    "gateway/deepseek-deepseek-v4.1-flash",
  ]) {
    assert.deepEqual(
      inferModelThinkingLevels("claude-code", model),
      ["low", "medium", "high"],
      `expected 3-level thinking for claude-code + ${model}`,
    );
    assert.deepEqual(
      resolveThinkingLevelsForModel({ harness: "claude-code", models: [], currentModel: model }, model),
      ["low", "medium", "high"],
      `resolveThinkingLevelsForModel should stay 3-level for claude-code + ${model}`,
    );
  }

  // Native Claude 5.x still keeps full 5-level ladder.
  assert.deepEqual(
    inferModelThinkingLevels("claude-code", "claude-opus-5-5"),
    ["low", "medium", "high", "xhigh", "max"],
  );
});

test("BUG-5: parseTerminalModelAndThinking parses DeepSeek models on Claude Code HUD & ctx status bars", () => {
  assert.deepEqual(
    parseTerminalModelAndThinking("claude-code", "deepseek-chat · ctx 18% · main · 2m"),
    { currentModel: "deepseek-chat" },
  );
  assert.deepEqual(
    parseTerminalModelAndThinking("claude-code", "deepseek-reasoner · ctx 42% · main · high"),
    { currentModel: "deepseek-reasoner", currentThinking: "high" },
  );
  assert.deepEqual(
    parseTerminalModelAndThinking("claude-code", "deepseek/deepseek-reasoner · ctx 64% · main"),
    { currentModel: "deepseek/deepseek-reasoner" },
  );
  assert.deepEqual(
    parseTerminalModelAndThinking("claude-code", "auto/deepseek-v4.1-flash[1m] · ctx 12% · dev"),
    { currentModel: "auto/deepseek-v4.1-flash" },
  );
  assert.deepEqual(
    parseTerminalModelAndThinking("claude-code", "gateway/deepseek/deepseek-v4.1-flash-fast · ctx 24% · main"),
    { currentModel: "gateway/deepseek/deepseek-v4.1-flash-fast" },
  );
  assert.deepEqual(
    parseTerminalModelAndThinking("claude-code", "  [deepseek-chat] │ demo-repo git:(main) │ 12m"),
    { currentModel: "deepseek-chat" },
  );
  assert.deepEqual(
    parseTerminalModelAndThinking("claude-code", "  [deepseek-reasoner | high] │ demo-repo git:(main)"),
    { currentModel: "deepseek-reasoner", currentThinking: "high" },
  );
  assert.deepEqual(
    parseTerminalModelAndThinking("claude-code", "  [DeepSeek Reasoner] │ demo-repo git:(main)"),
    { currentModel: "deepseek-reasoner" },
  );
  assert.deepEqual(
    parseTerminalModelAndThinking("claude-code", "  [DeepSeek V4.1 Flash (1M)] │ demo-repo git:(main)"),
    { currentModel: "deepseek-v4.1-flash" },
  );
});

test("BUG-5: parseTerminalModelAndThinking rejects repo names and status noise as Claude models", () => {
  assert.deepEqual(
    parseTerminalModelAndThinking("claude-code", "herdr-pocket · main · ctx 24%"),
    {},
  );
  assert.deepEqual(
    parseTerminalModelAndThinking("claude-code", "herdr-pocket · deepseek-demo"),
    {},
  );
  assert.deepEqual(
    parseTerminalModelAndThinking("claude-code", "  [缓存/过期 · claude-1 · 读取 未知]"),
    {},
  );
  assert.deepEqual(
    parseTerminalModelAndThinking("claude-code", "✓ Bash ×5 | ✓ Read ×3"),
    {},
  );
});

test("BUG-5: applyTerminalModelFallback resolves deepseek-reasoner on Claude Code with 3-level thinking", () => {
  const base: AgentModelsResult = {
    harness: "claude-code",
    canSwitch: true,
    models: [],
  };
  const next = applyTerminalModelFallback(
    base,
    "claude-code",
    "❯ \n────────────────────────────────────\n  deepseek-reasoner · ctx 35% · main\n  high · /effort",
  );
  assert.equal(next.currentModel, "deepseek-reasoner");
  assert.equal(next.currentThinking, "high");
  assert.deepEqual(next.thinkingLevels, ["low", "medium", "high"]);
  assert.equal(next.canSwitchThinking, true);
});
