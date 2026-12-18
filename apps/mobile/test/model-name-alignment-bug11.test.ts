import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { AgentModelsResult } from "../../../packages/protocol/src/index.ts";

const moduleName = "node:module";
const { registerHooks } = await import(moduleName);
type Context = { parentURL?: string };

const protocol = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;

test("BUG-11 Mobile: mergeFetchedModelDataWithGuard rejects polluted worktree/branch currentModel and preserves clean model", async () => {
  const hooks = registerHooks({
    resolve(id: string, ctx: Context, next: (id: string, ctx: Context) => { url: string }) {
      return next(id === "@herdr-pocket/protocol" ? protocol : id, ctx);
    },
  });
  try {
    const { mergeFetchedModelDataWithGuard } = await import("../src/lib/mobileModelSelection.ts");

    const cleanCur: AgentModelsResult = {
      harness: "antigravity",
      currentModel: "gemini-4-neon-xhigh",
      currentThinking: "xhigh",
      canSwitch: true,
      models: [
        { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)", source: "current" },
        { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)", source: "catalog" },
      ],
    };

    const pollutedIncoming: AgentModelsResult = {
      harness: "antigravity",
      currentModel: "t55x-ad5ea70b-tri-h5-1to1-parity-fd6adda1-61216b49-cursor-107-task-919",
      currentThinking: "xhigh",
      canSwitch: true,
      models: [
        {
          id: "t55x-ad5ea70b-tri-h5-1to1-parity-fd6adda1-61216b49-cursor-107-task-919",
          label: "t55x-ad5ea70b-tri-h5-1to1-parity",
          source: "current",
        },
        { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)", source: "catalog" },
      ],
    };

    const merged = mergeFetchedModelDataWithGuard(cleanCur, pollutedIncoming, null, "antigravity", true);
    assert.equal(merged.currentModel, "gemini-4-neon-xhigh");
    assert.ok(!merged.models.some((m) => m.id.includes("t55x")));

    // Codex path also drops polluted incoming model
    const cleanCodex: AgentModelsResult = {
      harness: "codex",
      currentModel: "demo/gpt-6.3-astra",
      currentThinking: "high",
      canSwitch: true,
      models: [{ id: "demo/gpt-6.3-astra", label: "GPT-6.3 Astra", source: "current" }],
    };
    const pollutedCodex: AgentModelsResult = {
      harness: "codex",
      currentModel: "dev/alice/tri-h5-1to1-parity",
      currentThinking: "high",
      canSwitch: true,
      models: [
        { id: "dev/alice/tri-h5-1to1-parity", label: "dev/alice/tri-h5-1to1-parity", source: "current" },
        { id: "demo/gpt-6.3-astra", label: "GPT-6.3 Astra", source: "catalog" },
      ],
    };
    const mergedCodex = mergeFetchedModelDataWithGuard(cleanCodex, pollutedCodex, null, "codex", true);
    assert.equal(mergedCodex.currentModel, "demo/gpt-6.3-astra");
    assert.ok(!mergedCodex.models.some((m) => m.id.includes("tri-h5")));
  } finally {
    hooks.deregister();
  }
});

test("BUG-11 Mobile UI contract: detail.tsx reconciles polluted models via resolveEffectiveModelId and passes provider={agent.harness} to ModelBrandIcon", () => {
  const detailSrc = readFileSync(new URL("../src/components/detail.tsx", import.meta.url), "utf8");
  assert.ok(
    detailSrc.includes("resolveEffectiveModelId"),
    "mobile detail.tsx must reconcile polluted models with resolveEffectiveModelId",
  );
  assert.ok(
    detailSrc.includes("<ModelBrandIcon model={effectiveCurrentModel} provider={agent.harness}"),
    "mobile detail.tsx composer pill ModelBrandIcon should pass provider={agent.harness}",
  );
});
