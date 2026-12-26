import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  parseTerminalModelAndThinking,
  type AgentModelOption,
} from "../src/index.ts";

describe("Issue #130: OMP quarter/three-quarter circle thinking icons (◔/◕) & dot preservation", () => {
  test("strips OMP ◔ (U+25D4) and ◕ (U+25D5) effort icons across minimal/low/high/xhigh", () => {
    const cases: ReadonlyArray<{ line: string; expectedModel: string; expectedThinking: string }> = [
      {
        line: "π > ⬢ Claude Opus 5.6 · ◔ minimal ▶──12%──┃──200K",
        expectedModel: "claude-opus-5.6",
        expectedThinking: "minimal",
      },
      {
        line: "⠋ 45s > ⬢ Claude Opus 5.6 · ◔ low ▶──24%──┃──200K",
        expectedModel: "claude-opus-5.6",
        expectedThinking: "low",
      },
      {
        line: "⠸ 2m > ⬢ Claude Opus 5.6 · ◕ high ▶──41%──┃──200K",
        expectedModel: "claude-opus-5.6",
        expectedThinking: "high",
      },
      {
        line: "⠴ 1h5m > ⬢ Claude Opus 5.6 · ◕ xhigh ▶──68%──┃──200K",
        expectedModel: "claude-opus-5.6",
        expectedThinking: "xhigh",
      },
      {
        line: "π > ⬢ Claude Opus 4.6 · ◕ xhi ▶──15%──┃──200K",
        expectedModel: "claude-opus-4.6",
        expectedThinking: "xhigh",
      },
    ];

    for (const c of cases) {
      const parsed = parseTerminalModelAndThinking("omp", c.line);
      assert.deepEqual(parsed, {
        currentModel: c.expectedModel,
        currentThinking: c.expectedThinking,
      });
    }
  });

  test("resolves catalog model with dot/hyphen version equivalence alongside ◔/◕ icons", () => {
    const catalog: AgentModelOption[] = [
      { id: "anthropic/claude-opus-5-6", label: "Claude Opus 5.6", provider: "anthropic" },
      { id: "anthropic/claude-opus-4.6", label: "Claude Opus 4.6", provider: "anthropic" },
    ];

    const parsedHigh = parseTerminalModelAndThinking(
      "omp",
      "π > ⬢ Claude Opus 5.6 · ◕ high ▶──33%──┃──200K",
      catalog,
    );
    assert.deepEqual(parsedHigh, {
      currentModel: "anthropic/claude-opus-5-6",
      currentThinking: "high",
    });

    const parsedLow = parseTerminalModelAndThinking(
      "omp",
      "π > ⬢ Claude Opus 4.6 · ◔ low ▶──10%──┃──200K",
      catalog,
    );
    assert.deepEqual(parsedLow, {
      currentModel: "anthropic/claude-opus-4.6",
      currentThinking: "low",
    });
  });
});
