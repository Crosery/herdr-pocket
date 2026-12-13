import assert from "node:assert/strict";
import test from "node:test";
import { applyTerminalModelFallback, parseTerminalModelAndThinking } from "../src/modelsMeta.ts";

const scoped = "demo/gpt-6.3-astra";
const models = ["gpt-6.3-astra", scoped, `${scoped}-fast`, `other/gpt-6.3-astra`].map((id) => ({
  id,
  label: "GPT-6.3 Astra",
  source: "catalog" as const,
}));
const footer = "GPT-6.3 Astra · demo persistent · ~/work/example · title";

test("split Codex footer preserves the provider, full variant and explicit level with or without the catalog", () => {
  for (const catalog of [undefined, models, models.toReversed()]) {
    for (const [display, slug] of [
      ["GPT-6.3 Astra", "gpt-6.3-astra"],
      ["GPT-6.3 Astra Fast", "gpt-6.3-astra-fast"],
      ["GPT-6.2 Sol", "gpt-6.2-sol"],
      ["GPT-6.3 Astra (Fast)", "gpt-6.3-astra-fast"],
      ["GPT-6.2 Sol (Fast)", "gpt-6.2-sol-fast"],
    ] as const) {
      for (const [raw, level] of [
        ["high", "high"],
        ["extra high", "xhigh"],
        ["max", "max"],
        ["ultra", "ultra"],
        ["persistent", "persistent"],
      ]) {
        for (const provider of ["demo", "team/demo", "other"]) {
          const text = `\x1b[1m${display}\x1b[0m · ${provider} ${raw} · ~/work · title`;
          assert.deepEqual(parseTerminalModelAndThinking("codex", text, catalog), {
            currentModel: `${provider}/${slug}`,
            currentThinking: level,
          });
        }
      }
    }
  }
});

test("a missing or ambiguous provider never selects a sibling from the catalog or borrows effort", () => {
  assert.deepEqual(parseTerminalModelAndThinking("codex", "GPT-6.3 Astra · ~/work · demo persistent", models), {
    currentModel: "gpt-6.3-astra",
  });
  assert.deepEqual(parseTerminalModelAndThinking("codex", `› ${footer}`, models), {});
  assert.deepEqual(parseTerminalModelAndThinking("codex", "GPT-6.3 Astra · demo alt persistent · ~/work", models), {
    currentModel: "gpt-6.3-astra",
  });
  const fast = `${scoped}-fast`;
  const result = applyTerminalModelFallback(
    { harness: "codex", currentModel: fast, canSwitch: true, models },
    "codex",
    footer,
  );
  assert.equal(result.currentModel, fast);
  assert.equal(result.currentThinking, undefined);
});

test("a qualified status line can repair the old family-only snapshot without inventing a default", () => {
  const result = applyTerminalModelFallback(
    { harness: "codex", currentModel: "gpt-6.3", canSwitch: true, models },
    "codex",
    footer,
  );
  assert.equal(result.currentModel, scoped);
  assert.equal(result.currentThinking, "persistent");
  assert.equal(
    applyTerminalModelFallback(
      { harness: "codex", currentModel: "gpt-6.3", canSwitch: true, models },
      "codex",
      "unrelated",
    ).currentThinking,
    undefined,
  );
});
