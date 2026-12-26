import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, test } from "node:test";
import ts from "typescript";
import type { Agent, AgentModelsResult } from "@herdr-pocket/protocol";

const VIRTUAL_REACT_DOM_URL = new URL("./__virtual_issue130_react_dom.mjs", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "react-dom" && context.parentURL?.includes("/src/")) {
      return { url: VIRTUAL_REACT_DOM_URL, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === VIRTUAL_REACT_DOM_URL) {
      return {
        format: "module",
        source:
          'import * as RD from "react-dom"; export * from "react-dom"; export const createPortal = (node) => node; export default { ...RD, createPortal };',
        shortCircuit: true,
      };
    }
    if (/\.(?:css|png|jpg|jpeg|webp|svg|woff2?)$/i.test(url)) {
      return { format: "module", source: "export default '';", shortCircuit: true };
    }
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: {
        jsx: ts.JsxEmit.ReactJSX,
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
      fileName: url,
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

import {
  buildLoadedModelMetaPatch,
  mergeModelMetaOverride,
  resolveAssistantCurrentThinking,
  resolveDropdownCurrentThinking,
  resolveEffortSliderPresentation,
  shouldSuppressEffortClick,
  UNSET_EFFORT_TITLE,
} from "../src/lib/modelThinkingState.ts";
import {
  areEquivalentModelIds,
  rememberModelEffort,
  resetRememberedModelEffortsForTest,
} from "../src/lib/modelSwitchStatus.ts";
import {
  computeAutoAgentModelMeta,
  fetchAgentModelsWithFallback,
  invalidateModelCatalogCache,
  seedModelCatalogCacheForTest,
} from "../src/lib/modelCatalogClient.ts";
import {
  cancelPendingModelSwitch,
  chatQueueStore,
  resetChatQueueForTest,
  schedulePendingModelSwitch,
} from "../src/lib/chatQueue.ts";

const { EffortSliderControl, ModelSwitchDropdown } = await import("../src/components/ModelSwitchDropdown.tsx");

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    key: "dev-1/hc:issue130",
    deviceId: "dev-1",
    source: "hc",
    localId: "issue130",
    harness: "omp",
    title: "OMP Session",
    status: "idle",
    model: "anthropic/claude-opus-5-6",
    isShell: false,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe("Issue #130: Desktop thinking effort honesty, slider unset state, dropdown priority & cross-model guards", () => {
  test("EffortSliderControl renders unset state honestly without fake active stop, fill bar, or thumb, and never suppresses clicks when unset or allowReselect=true", () => {
    const levels = ["low", "medium", "high", "xhigh"];
    const pres = resolveEffortSliderPresentation({ levels, currentLevel: "", draggingIdx: null });
    assert.equal(pres.isUnset, true);
    assert.equal(pres.displayIdx, -1);
    assert.equal(pres.showFill, false);
    assert.equal(pres.showThumb, false);
    assert.equal(pres.titleText, UNSET_EFFORT_TITLE);
    assert.equal(pres.ariaValuenow, undefined);

    // Every stop (including middle) is clickable when unset, and allowReselect re-syncs even on active level
    for (const lvl of levels) {
      assert.equal(shouldSuppressEffortClick(lvl, "", false), false);
      assert.equal(shouldSuppressEffortClick(lvl, lvl, true), false);
    }
    assert.equal(shouldSuppressEffortClick("high", "high", false), true);

    const unsetHtml = renderToStaticMarkup(
      createElement(EffortSliderControl, {
        levels,
        currentLevel: "",
        modelLabel: "anthropic/claude-opus-5-6",
        stopTestIdPrefix: "test-effort",
        onSelect: () => {},
      }),
    );
    assert.ok(unsetHtml.includes(UNSET_EFFORT_TITLE), "unset slider must display honest unset/default title");
    assert.equal(unsetHtml.includes("effort-slider-fill"), false, "unset slider must NOT render fake fill bar");
    assert.equal(unsetHtml.includes("effort-slider-thumb"), false, "unset slider must NOT render fake thumb");
    assert.equal(unsetHtml.includes("effort-slider-stop is-active"), false, "unset slider must NOT mark any stop as active");
    assert.equal(unsetHtml.includes("is-passed"), false, "unset slider must NOT mark any dot as passed");
    assert.equal(unsetHtml.includes("is-current"), false, "unset slider must NOT mark any dot as current");
  });

  test("ModelSwitchDropdown prioritizes freshly fetched data.currentThinking over stale hint and NEVER injects remembered effort as live state", () => {
    resetRememberedModelEffortsForTest();
    invalidateModelCatalogCache();
    rememberModelEffort("anthropic/claude-opus-5-6", "xhigh");

    const levels = ["low", "medium", "high", "xhigh"];
    const fetchedData: AgentModelsResult = {
      harness: "omp",
      canSwitch: true,
      currentModel: "claude-opus-5.6",
      currentThinking: "low",
      thinkingLevels: levels,
      models: [{ id: "anthropic/claude-opus-5-6", label: "Claude Opus 5.6", reasoning: true }],
    };

    // Fresh live fetch beats stale currentThinkingHint (even across provider/dot-hyphen difference on non-Codex)
    assert.equal(
      resolveDropdownCurrentThinking({
        dataLoaded: true,
        data: fetchedData,
        currentModel: "anthropic/claude-opus-5-6",
        currentThinkingHint: "high",
        thinkingLevels: levels,
        isCodex: false,
      }),
      "low",
    );

    // Before live fetch completes, hint still wins over synthetic seed
    assert.equal(
      resolveDropdownCurrentThinking({
        dataLoaded: false,
        data: fetchedData,
        currentModel: "anthropic/claude-opus-5-6",
        currentThinkingHint: "high",
        thinkingLevels: levels,
        isCodex: false,
      }),
      "high",
    );

    // Remembered effort ("xhigh") must NEVER be injected as fake live currentThinking
    const agent = makeAgent({ model: "anthropic/claude-opus-5-6", thinkingLevel: undefined });
    seedModelCatalogCacheForTest(agent, {
      harness: "omp",
      canSwitch: true,
      currentModel: "anthropic/claude-opus-5-6",
      thinkingLevels: levels,
      models: [{ id: "anthropic/claude-opus-5-6", label: "Claude Opus 5.6", reasoning: true }],
    });
    const prevDoc = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = { body: {} };
    let rendered = "";
    try {
      rendered = renderToStaticMarkup(
        createElement(ModelSwitchDropdown, {
          open: true,
          mode: "thinking",
          onOpenChange: () => {},
          agent,
          anchorRef: { current: null },
          currentModelHint: "anthropic/claude-opus-5-6",
          onSelectModel: () => {},
          onSelectThinking: () => {},
        }),
      );
    } finally {
      if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = prevDoc;
    }
    assert.ok(rendered.includes(UNSET_EFFORT_TITLE), "dropdown must show unset rather than injecting remembered effort");
    assert.equal(rendered.includes("effort-slider-stop is-active"), false);
  });

  test("non-destructive override helpers forward loaded currentModel/currentThinking/modelRoles and preserve confirmed effort on same-model refresh", () => {
    const patch = buildLoadedModelMetaPatch({
      harness: "omp",
      canSwitch: true,
      currentModel: "anthropic/claude-opus-5-6",
      currentThinking: "xhigh",
      modelRoles: { default: "anthropic/claude-opus-5-6", smol: "anthropic/claude-haiku" },
      models: [],
    });
    assert.deepEqual(patch, {
      currentModel: "anthropic/claude-opus-5-6",
      currentThinking: "xhigh",
      modelRoles: { default: "anthropic/claude-opus-5-6", smol: "anthropic/claude-haiku" },
    });

    const ctx = {
      binding: "k1",
      harness: "omp",
      baseModel: "anthropic/claude-opus-5-6",
      baseThinking: "low",
      expiresAt: 10_000,
    };
    const confirmed = mergeModelMetaOverride(null, { currentModel: "anthropic/claude-opus-5-6", currentThinking: "xhigh" }, ctx);
    assert.equal(confirmed.currentThinking, "xhigh");

    // Same-model refresh without currentThinking preserves confirmed effort
    const afterSameModel = mergeModelMetaOverride(confirmed, { currentModel: "claude-opus-5.6" }, ctx);
    assert.equal(afterSameModel.currentThinking, "xhigh");

    // Different-model patch clears old effort into fallback candidate
    const afterDiffModel = mergeModelMetaOverride(confirmed, { currentModel: "openai/gpt-6.2-astra" }, ctx);
    assert.equal(afterDiffModel.currentThinking, undefined);
    assert.equal(afterDiffModel.fallbackThinkingCandidate, "xhigh");

    // AutoAgentModelMeta exposes distinct refreshBackground callback
    let bgCalls = 0;
    const meta = computeAutoAgentModelMeta(makeAgent(), {
      override: confirmed,
      now: 5_000,
      refreshBackground: () => {
        bgCalls += 1;
      },
    });
    assert.equal(meta.currentThinking, "xhigh");
    meta.refreshBackground();
    assert.equal(bgCalls, 1);
  });

  test("modelCatalogClient equates provider/leaf + dot/hyphen on non-Codex while staying strict on Codex", async () => {
    assert.equal(areEquivalentModelIds("anthropic/claude-opus-5-6", "claude-opus-5.6"), true);

    // Non-Codex override (`anthropic/claude-opus-5-6`) still reads thinking from bare dotted fetched model (`claude-opus-5.6`)
    const ompAgent = makeAgent({ harness: "omp", model: "anthropic/claude-opus-5-6", thinkingLevel: undefined });
    const meta = computeAutoAgentModelMeta(ompAgent, {
      override: { currentModel: "anthropic/claude-opus-5-6", expiresAt: 10_000 },
      now: 5_000,
      fetched: {
        harness: "omp",
        canSwitch: true,
        currentModel: "claude-opus-5.6",
        currentThinking: "xhigh",
        thinkingLevels: ["low", "medium", "high", "xhigh"],
        models: [{ id: "anthropic/claude-opus-5-6", label: "Claude Opus 5.6", reasoning: true }],
      },
    });
    assert.equal(meta.currentModel, "anthropic/claude-opus-5-6");
    assert.equal(meta.currentThinking, "xhigh");

    // Secondary fallback merge also matches equivalent model IDs on non-Codex when RPC returns empty models
    invalidateModelCatalogCache();
    const merged = await fetchAgentModelsWithFallback(ompAgent, [], {
      deps: {
        rpcCall: async () => ({
          harness: "omp",
          canSwitch: true,
          currentModel: "anthropic/claude-opus-5-6",
          thinkingLevels: ["low", "medium", "high", "xhigh"],
          models: [],
        }),
        isTauri: () => true,
        getLocalHostId: async () => "dev-1",
        invokeLocalAgentModels: async () => ({
          harness: "omp",
          canSwitch: true,
          currentModel: "claude-opus-5.6",
          currentThinking: "high",
          models: [{ id: "anthropic/claude-opus-5-6", label: "Claude Opus 5.6", reasoning: true }],
        }),
      },
    });
    assert.equal(merged.currentThinking, "high");

    // Codex keeps strict sameModelId (bare fetched model does NOT supply thinking for provider-qualified override)
    const codexAgent = makeAgent({ harness: "codex", model: "provider/gpt-5.4", thinkingLevel: undefined });
    const codexMeta = computeAutoAgentModelMeta(codexAgent, {
      override: { currentModel: "provider/gpt-5.4", expiresAt: 10_000 },
      now: 5_000,
      fetched: {
        harness: "codex",
        canSwitch: true,
        currentModel: "gpt-5.4",
        currentThinking: "high",
        thinkingLevels: ["low", "medium", "high"],
        models: [{ id: "provider/gpt-5.4", label: "GPT-5.4", reasoning: true }],
      },
    });
    assert.equal(codexMeta.currentModel, "provider/gpt-5.4");
    assert.equal(codexMeta.currentThinking, undefined);
  });

  test("chatQueue schedulePendingModelSwitch guards agent.thinkingLevel fallback across model changes", () => {
    resetChatQueueForTest();
    const agent = makeAgent({
      key: "dev-1/hc:queue-guard",
      harness: "omp",
      model: "anthropic/claude-opus-5-6",
      thinkingLevel: "high",
    });

    // When catalog reports a DIFFERENT currentModel without thinking, stale agent.thinkingLevel ("high") must NOT suppress scheduling "high"
    const scheduled = schedulePendingModelSwitch(
      agent,
      { thinkingLevel: "high" },
      { harness: "omp", currentModel: "openai/gpt-6.2-astra", models: [] },
    );
    assert.ok(scheduled, "cross-model thinking switch must not be swallowed by stale agent.thinkingLevel");
    assert.equal(scheduled.thinkingLevel, "high");
    cancelPendingModelSwitch(agent.key);

    // When catalog matches agent.model (or is omitted), selecting the same thinkingLevel remains a no-op
    const sameModelNoop = schedulePendingModelSwitch(
      agent,
      { thinkingLevel: "high" },
      { harness: "omp", currentModel: "anthropic/claude-opus-5-6", models: [] },
    );
    assert.equal(sameModelNoop, null);
  });

  test("AssistantView effort resolution returns '' when unset instead of fabricating 'medium' for both HTTP and ACP", () => {
    const levels = ["low", "medium", "high", "xhigh"];
    assert.equal(
      resolveAssistantCurrentThinking({
        targetKind: "http",
        thinkingLevels: levels,
        httpEffort: undefined,
      }),
      "",
    );
    assert.equal(
      resolveAssistantCurrentThinking({
        targetKind: "acp",
        thinkingLevels: levels,
        acpEffort: undefined,
        acpHarnessId: "omp",
        acpModelId: "anthropic/claude-opus-5-6",
      }),
      "",
    );
    assert.equal(
      resolveAssistantCurrentThinking({
        targetKind: "http",
        thinkingLevels: levels,
        httpEffort: "high",
      }),
      "high",
    );
    assert.equal(
      resolveAssistantCurrentThinking({
        targetKind: "acp",
        thinkingLevels: levels,
        acpEffort: "xhigh",
        acpHarnessId: "omp",
        acpModelId: "anthropic/claude-opus-5-6",
      }),
      "xhigh",
    );
    assert.equal(
      resolveAssistantCurrentThinking({
        targetKind: "acp",
        thinkingLevels: levels,
        acpEffort: undefined,
        acpHarnessId: "omp",
        acpModelId: "anthropic/claude-opus-5-6:high",
      }),
      "high",
    );
  });
});
