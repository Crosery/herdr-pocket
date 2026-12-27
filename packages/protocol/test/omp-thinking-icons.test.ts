import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseTerminalModelAndThinking } from "../src/index.ts";

describe("OMP partial-circle thinking icons (\\u25D4 / \\u25D5) in parseTerminalModelAndThinking (#130)", () => {
  test("parses OMP status lines with \\u25D4 (◔) and \\u25D5 (◕) icons across minimal, low, high, and xhigh", () => {
    const cases: Array<{ line: string; expectedModel: string; expectedThinking: string }> = [
      {
        line: "π > ⬢ Claude Opus 5.6 · anthropic · \u25D4 minimal ▶──8%──┃──1M",
        expectedModel: "anthropic/claude-opus-5.6",
        expectedThinking: "minimal",
      },
      {
        line: "π > ⬢ Claude Opus 5.6 · anthropic · \u25D4 low ▶──12%──┃──1M",
        expectedModel: "anthropic/claude-opus-5.6",
        expectedThinking: "low",
      },
      {
        line: "π > ⬢ Claude Opus 5.6 · anthropic · \u25D5 high ▶──24%──┃──1M",
        expectedModel: "anthropic/claude-opus-5.6",
        expectedThinking: "high",
      },
      {
        line: "π > ⬢ Claude Opus 5.6 · anthropic · \u25D5 xhigh ▶──31%──┃──1M",
        expectedModel: "anthropic/claude-opus-5.6",
        expectedThinking: "xhigh",
      },
      {
        line: "GPT-6.2 Sol · crosery · \u25D5 xhigh · 14k/1M (1%)",
        expectedModel: "crosery/gpt-6.2-sol",
        expectedThinking: "xhigh",
      },
    ];

    for (const c of cases) {
      const parsed = parseTerminalModelAndThinking("omp", c.line);
      assert.equal(parsed.currentModel, c.expectedModel, `model mismatch for line: ${c.line}`);
      assert.equal(parsed.currentThinking, c.expectedThinking, `thinking mismatch for line: ${c.line}`);
    }
  });

  test("resolves catalog option alongside \\u25D5 xhigh and \\u25D4 minimal in OMP status lines", () => {
    const catalog = [
      {
        id: "anthropic/claude-opus-5-6",
        label: "Claude Opus 5.6",
        provider: "anthropic",
        reasoning: true,
        thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh"],
      },
    ];

    const xhigh = parseTerminalModelAndThinking(
      "oh-my-pi",
      "⬢ Claude Opus 5.6 · anthropic · \u25D5 xhigh ▶──45%──┃──1M",
      catalog,
    );
    assert.deepEqual(xhigh, {
      currentModel: "anthropic/claude-opus-5-6",
      currentThinking: "xhigh",
    });

    const minimal = parseTerminalModelAndThinking(
      "oh-my-pi",
      "⬢ Claude Opus 5.6 · anthropic · \u25D4 minimal ▶──5%──┃──1M",
      catalog,
    );
    assert.deepEqual(minimal, {
      currentModel: "anthropic/claude-opus-5-6",
      currentThinking: "minimal",
    });
  });
});
