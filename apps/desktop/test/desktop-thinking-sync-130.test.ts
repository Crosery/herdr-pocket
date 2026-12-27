import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, test } from "node:test";
import ts from "typescript";
import type { Agent, AgentModelsResult } from "@herdr-pocket/protocol";

const VIRTUAL_REACT_DOM_URL = new URL("./__virtual_130_react_dom.mjs", import.meta.url).href;
const VIRTUAL_RADIX_DIALOG_URL = new URL("./__virtual_130_radix_dialog.mjs", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@xterm/")) {
      return { url: `virtual-130-xterm:${specifier}`, shortCircuit: true };
    }
    if (specifier === "monaco-editor" || specifier.startsWith("monaco-editor/")) {
      return { url: `virtual-130-monaco:${specifier}`, shortCircuit: true };
    }
    if (specifier === "react-dom" && context.parentURL?.includes("/src/")) {
      return { url: VIRTUAL_REACT_DOM_URL, shortCircuit: true };
    }
    if (specifier === "@radix-ui/react-dialog") {
      return { url: VIRTUAL_RADIX_DIALOG_URL, shortCircuit: true };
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
    if (url === VIRTUAL_RADIX_DIALOG_URL) {
      return {
        format: "module",
        source: `
          import React from "react";
          const Ctx = React.createContext(false);
          export const Root = ({ open, children }) => React.createElement(Ctx.Provider, { value: Boolean(open) }, children);
          export const Portal = ({ children }) => React.useContext(Ctx) ? React.createElement(React.Fragment, null, children) : null;
          export const Overlay = ({ children, ...p }) => React.createElement("div", { "data-radix-overlay": "true", ...p }, children);
          export const Content = ({ children, onOpenAutoFocus, onPointerDownOutside, onInteractOutside, onFocusOutside, ...p }) => React.createElement("div", { role: "dialog", ...p }, children);
          export const Title = ({ children, ...p }) => React.createElement("h2", p, children);
          export const Description = ({ children, ...p }) => React.createElement("p", p, children);
          export const Close = ({ children, asChild, ...p }) => asChild ? children : React.createElement("button", { type: "button", ...p }, children);
          export const Trigger = ({ children, asChild, ...p }) => asChild ? children : React.createElement("button", { type: "button", ...p }, children);
        `,
        shortCircuit: true,
      };
    }
    if (url.startsWith("virtual-130-xterm:")) {
      return {
        format: "module",
        source:
          "export class Terminal {} export class FitAddon {} export class SearchAddon {} export class Unicode11Addon {} export class WebLinksAddon {} export class WebglAddon {} export class CanvasAddon {} export class ImageAddon {} export default {};",
        shortCircuit: true,
      };
    }
    if (url.startsWith("virtual-130-monaco:")) {
      return { format: "module", source: "export default {}; export const editor = {};", shortCircuit: true };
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
  areEquivalentModelIds,
  getRememberedModelEffort,
  rememberModelEffort,
  resetRememberedModelEffortsForTest,
} from "../src/lib/modelSwitchStatus.ts";
import { doesObservedModelMatchTarget } from "../src/lib/postSwitchModelRefresh.ts";
import {
  computeAutoAgentModelMeta,
  fetchAgentModelsWithFallback,
  invalidateModelCatalogCache,
  seedModelCatalogCacheForTest,
} from "../src/lib/modelCatalogClient.ts";
import { assistantConfigStore, assistantStore } from "../src/lib/assistant.ts";
import { settingsStore } from "../src/lib/store.ts";

const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { EffortSliderControl, ModelSwitchDropdown } = await import("../src/components/ModelSwitchDropdown.tsx");
const { AssistantView } = await import("../src/views/AssistantView.tsx");
const { AgentDetailPanel } = await import("../src/views/AgentsView.tsx");

const ompAgent: Agent = {
  key: "host-1/hc:omp-130",
  deviceId: "host-1",
  source: "hc",
  localId: "omp-130",
  harness: "oh-my-pi",
  status: "idle",
  isShell: false,
  model: "anthropic/claude-opus-5-6",
  thinkingLevel: "medium",
  sessionKey: "omp:s-130",
  updatedAt: 1_700_000_000_000,
};

describe("Desktop ChatUI thinking preference & terminal sync regressions (#130)", () => {
  test("modelSwitchStatus & postSwitchModelRefresh normalize dot/hyphen versions, [1m] brackets, and none/off/auto suffixes", () => {
    assert.equal(areEquivalentModelIds("anthropic/claude-opus-5.6[1m]", "claude-opus-5-6"), true);
    assert.equal(areEquivalentModelIds("claude-opus-4.6 [1m]", "anthropic/claude-opus-4-6"), true);
    assert.equal(areEquivalentModelIds("claude-opus-5-6-none", "claude-opus-5.6"), true);
    assert.equal(areEquivalentModelIds("claude-opus-5-6-off", "claude-opus-5.6"), true);
    assert.equal(areEquivalentModelIds("claude-opus-5-6-auto", "claude-opus-5.6"), true);
    assert.equal(areEquivalentModelIds("openai/claude-opus-5.6", "anthropic/claude-opus-5-6"), false);

    resetRememberedModelEffortsForTest();
    rememberModelEffort("anthropic/claude-opus-5.6[1m]", "xhigh");
    assert.equal(
      getRememberedModelEffort("claude-opus-5-6", ["minimal", "low", "medium", "high", "xhigh"]),
      "xhigh",
    );
    resetRememberedModelEffortsForTest();

    assert.equal(
      doesObservedModelMatchTarget(
        { modelId: "anthropic/claude-opus-5-6", thinkingLevel: "xhigh" },
        { currentModel: "claude-opus-5.6[1m]", currentThinking: "xhigh" },
      ),
      true,
    );
    assert.equal(
      doesObservedModelMatchTarget(
        { modelId: "claude-opus-4-6-none" },
        { currentModel: "anthropic/claude-opus-4.6" },
      ),
      true,
    );
  });

  test("modelCatalogClient runs enrichResultFromTerminalTail BEFORE applyReasoningEventsFallback (including Tauri timeout branch)", async () => {
    invalidateModelCatalogCache();

    // Non-Tauri path: agent.thinkingLevel is stale "medium", RPC returns no currentThinking, live terminal shows ◕ xhigh
    const liveRes = await fetchAgentModelsWithFallback(ompAgent, [], {
      force: true,
      deps: {
        isTauri: () => false,
        rpcCall: async () => ({
          harness: "oh-my-pi",
          canSwitch: true,
          currentModel: "anthropic/claude-opus-5-6",
          models: [
            {
              id: "anthropic/claude-opus-5-6",
              label: "Claude Opus 5.6",
              provider: "anthropic",
              reasoning: true,
              thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh"],
              source: "current",
            },
          ],
        }),
        readTerminal: async () => "⬢ Claude Opus 5.6 · anthropic · \u25D5 xhigh ▶──12%──┃──1M\n",
      },
    });
    assert.equal(
      liveRes.currentThinking,
      "xhigh",
      "stale agent.thinkingLevel must NOT block enrichResultFromTerminalTail from reading live terminal xhigh",
    );

    // Tauri timeout fallback path: slow RPC times out race -> fallback must ALSO consult readTerminal
    const timeoutFallbackRes = await fetchAgentModelsWithFallback(ompAgent, [], {
      force: true,
      remoteRaceMs: 10,
      deps: {
        isTauri: () => true,
        getLocalHostId: async () => "host-1",
        rpcCall: () => new Promise(() => {}),
        invokeLocalAgentModels: async () => ({
          harness: "oh-my-pi",
          canSwitch: true,
          currentModel: "anthropic/claude-opus-5-6",
          thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh"],
          models: [
            {
              id: "anthropic/claude-opus-5-6",
              label: "Claude Opus 5.6",
              provider: "anthropic",
              reasoning: true,
              thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh"],
              source: "current",
            },
          ],
        }),
        readTerminal: async () => "⬢ Claude Opus 5.6 · anthropic · \u25D5 xhigh ▶──18%──┃──1M\n",
      },
    });
    assert.equal(
      timeoutFallbackRes.currentThinking,
      "xhigh",
      "Tauri timeout fallback must enrich from terminal tail before falling back to stale agent.thinkingLevel",
    );
  });

  test("computeAutoAgentModelMeta matches equivalent model IDs, prioritizes confirmed activeThinking over fallbackThinkingCandidate, and exposes syncFetched", () => {
    const fetched: AgentModelsResult = {
      harness: "oh-my-pi",
      canSwitch: true,
      currentModel: "anthropic/claude-opus-5-6",
      currentThinking: "xhigh",
      thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh"],
      models: [
        {
          id: "anthropic/claude-opus-5-6",
          label: "Claude Opus 5.6",
          provider: "anthropic",
          reasoning: true,
          thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh"],
          source: "current",
        },
      ],
    };

    const meta = computeAutoAgentModelMeta(ompAgent, {
      fetched,
      override: {
        currentModel: "claude-opus-5.6[1m]",
        fallbackThinkingCandidate: "medium",
      },
    });
    assert.equal(meta.currentThinking, "xhigh");
    assert.equal(typeof meta.syncFetched, "function");
  });

  test("EffortSliderControl with unset currentLevel does NOT fabricate medium as active selection", () => {
    const html = renderToStaticMarkup(
      createElement(EffortSliderControl, {
        levels: ["minimal", "low", "medium", "high", "xhigh"],
        currentLevel: "",
        modelLabel: "anthropic/claude-opus-5-6",
        stopTestIdPrefix: "test-effort",
        onSelect: () => {},
      }),
    );

    assert.equal(html.includes("is-active"), false, "unset effort must not mark medium stop as is-active");
    assert.equal(html.includes("is-current"), false, "unset effort must not mark medium dot as is-current");
    assert.equal(html.includes('class="effort-slider-thumb"'), false, "unset effort must not render fake thumb at medium");
    assert.equal(
      /<span class="effort-slider-title"[^>]*>中<\/span>/.test(html),
      false,
      "unset effort title must NOT fabricate '中' (medium)",
    );
  });

  test("ModelSwitchDropdown prefers fetched currentThinking and does not poison unknown live state from global localStorage", () => {
    const prevDocument = (globalThis as Record<string, unknown>).document;
    resetRememberedModelEffortsForTest();
    try {
      (globalThis as Record<string, unknown>).document = { body: {} };
      rememberModelEffort("anthropic/claude-opus-5-6", "medium");

      const unknownAgent: Agent = { ...ompAgent, key: "host-1/hc:omp-unknown", thinkingLevel: undefined };
      seedModelCatalogCacheForTest(unknownAgent, {
        harness: "oh-my-pi",
        canSwitch: true,
        currentModel: "anthropic/claude-opus-5-6",
        thinkingLevels: ["minimal", "low", "medium", "high", "xhigh"],
        models: [
          {
            id: "anthropic/claude-opus-5-6",
            label: "Claude Opus 5.6",
            provider: "anthropic",
            reasoning: true,
            thinkingLevels: ["minimal", "low", "medium", "high", "xhigh"],
            source: "current",
          },
        ],
      });
      const unknownHtml = renderToStaticMarkup(
        createElement(ModelSwitchDropdown, {
          open: true,
          mode: "thinking",
          onOpenChange: () => {},
          agent: unknownAgent,
          anchorRef: { current: null },
          currentModelHint: "anthropic/claude-opus-5-6",
          currentThinkingHint: undefined,
          onSelectModel: () => {},
          onSelectThinking: () => {},
        }),
      );
      assert.equal(
        unknownHtml.includes("is-active"),
        false,
        "ModelSwitchDropdown must not poison live unknown thinking with stale localStorage preference",
      );

      seedModelCatalogCacheForTest(ompAgent, {
        harness: "oh-my-pi",
        canSwitch: true,
        currentModel: "anthropic/claude-opus-5-6",
        currentThinking: "xhigh",
        thinkingLevels: ["minimal", "low", "medium", "high", "xhigh"],
        models: [
          {
            id: "anthropic/claude-opus-5-6",
            label: "Claude Opus 5.6",
            provider: "anthropic",
            reasoning: true,
            thinkingLevels: ["minimal", "low", "medium", "high", "xhigh"],
            source: "current",
          },
        ],
      });
      const liveHtml = renderToStaticMarkup(
        createElement(ModelSwitchDropdown, {
          open: true,
          mode: "thinking",
          onOpenChange: () => {},
          agent: ompAgent,
          anchorRef: { current: null },
          currentModelHint: "anthropic/claude-opus-5-6",
          currentThinkingHint: "medium",
          onSelectModel: () => {},
          onSelectThinking: () => {},
        }),
      );
      assert.match(liveHtml, /<span class="effort-slider-title"[^>]*>超高<\/span>/);
    } finally {
      invalidateModelCatalogCache();
      resetRememberedModelEffortsForTest();
      if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDocument;
    }
  });

  test("Compiled AssistantView renders truthful 默认 effort (never fabricated 中) when effort is unset, and AgentDetailPanel reflects live fetched xhigh across dot/bracket model variants", () => {
    const prevAsst = assistantStore.get();
    const prevCfg = assistantConfigStore.get();
    const prevSettings = settingsStore.get();
    try {
      settingsStore.set({ ...prevSettings, server: "https://pocket.example.com" });
      assistantStore.set({ ...prevAsst, loaded: true, ready: true, busy: false, items: [] });
      assistantConfigStore.set({
        ...prevCfg,
        loaded: true,
        config: {
          rev: 1,
          executionMode: "model",
          providers: [{ id: "openai", label: "OpenAI", protocol: "openai", hasKey: true }],
          models: [{ provider: "openai", model: "gpt-5.4" }], // effort unset
        } as never,
      });

      const unsetHtml = renderToStaticMarkup(
        createElement(ToastProvider, null, createElement(AssistantView, { onOpenAgent: () => {} })),
      );
      const switcherMatch = /data-testid="assistant-effort-switcher"[\s\S]*?<span class="composer-effort-label[^"]*">([^<]+)<\/span>/.exec(unsetHtml);
      assert.ok(switcherMatch, "AssistantView must render assistant-effort-switcher label");
      assert.equal(switcherMatch[1], "默认", "unset effort in AssistantView must display '默认', not fabricated '中'");

      assistantConfigStore.set({
        ...prevCfg,
        loaded: true,
        config: {
          rev: 2,
          executionMode: "model",
          providers: [{ id: "openai", label: "OpenAI", protocol: "openai", hasKey: true }],
          models: [{ provider: "openai", model: "gpt-5.4", effort: "xhigh" }],
        } as never,
      });
      const xhighHtml = renderToStaticMarkup(
        createElement(ToastProvider, null, createElement(AssistantView, { onOpenAgent: () => {} })),
      );
      const xhighMatch = /data-testid="assistant-effort-switcher"[\s\S]*?<span class="composer-effort-label[^"]*">([^<]+)<\/span>/.exec(xhighHtml);
      assert.equal(xhighMatch?.[1], "超高");

      // AgentDetailPanel: agent.model has dot + [1m] and stale agent.thinkingLevel="medium",
      // while cached fetched catalog has hyphenated "anthropic/claude-opus-5-6" + live "xhigh"
      const variantAgent: Agent = {
        ...ompAgent,
        key: "host-1/hc:omp-detail-130",
        model: "claude-opus-5.6[1m]",
        thinkingLevel: "medium",
      };
      seedModelCatalogCacheForTest(variantAgent, {
        harness: "oh-my-pi",
        canSwitch: true,
        currentModel: "anthropic/claude-opus-5-6",
        currentThinking: "xhigh",
        thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh"],
        models: [
          {
            id: "anthropic/claude-opus-5-6",
            label: "Claude Opus 5.6",
            provider: "anthropic",
            reasoning: true,
            thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh"],
            source: "current",
          },
        ],
      });
      const detailHtml = renderToStaticMarkup(
        createElement(ToastProvider, null, createElement(AgentDetailPanel, { agent: variantAgent, mode: "chat", visible: true })),
      );
      assert.match(
        detailHtml,
        /class="composer-effort-label[^"]*">超高<\/span>/,
        "AgentDetailPanel must display live fetched xhigh across dot/bracket model equivalence instead of stale medium",
      );
    } finally {
      invalidateModelCatalogCache();
      assistantStore.set(prevAsst);
      assistantConfigStore.set(prevCfg);
      settingsStore.set(prevSettings);
    }
  });
});
