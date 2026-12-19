import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const HERE = dirname(fileURLToPath(import.meta.url));
const EXP_PANE_PATH = resolve(HERE, "../src/views/settings/ExperimentalPane.tsx");

describe("Action-Chain Experimental UI (Desktop & HarmonyOS)", () => {
  test("default OFF shows compact toggle with zero expanded backend clutter", async () => {
    const { assistantStore } = await import("../src/lib/assistant.ts");
    const { ExperimentalPane } = await import("../src/views/settings/ExperimentalPane.tsx");
    const prev = assistantStore.get();
    try {
      assistantStore.set({
        settings: { confirm: "never", plugins: prev.settings.plugins },
      });
      const html = renderToStaticMarkup(createElement(ExperimentalPane));
      assert.match(html, /data-testid="exp-card-action-chain"/);
      assert.match(html, /data-testid="exp-action-chain-switch"/);
      assert.match(html, /行动链快决策插件（实验性）/);
      assert.equal(html.includes('data-testid="exp-action-chain-backend-panel"'), false);
    } finally {
      assistantStore.set({ settings: prev.settings });
    }
  });

  test("inbound assistant_settings WS frame toggles actionChainEnabled ON and reveals Pocket controls", async () => {
    const { assistantStore, onAssistantFrame } = await import("../src/lib/assistant.ts");
    const { ExperimentalPane } = await import("../src/views/settings/ExperimentalPane.tsx");
    const prev = assistantStore.get();
    try {
      const handled = onAssistantFrame({
        type: "assistant_settings",
        settings: {
          confirm: "never",
          actionChainEnabled: true,
          actionChainBackend: {
            provider: "systemone",
            baseUrl: "https://decision.example.com",
            model: "decision-4b",
          },
        },
        by: "test",
      });
      assert.equal(handled, true);
      assert.equal(assistantStore.get().settings.actionChainEnabled, true);
      assert.equal(assistantStore.get().settings.actionChainBackend?.provider, "systemone");

      const html = renderToStaticMarkup(createElement(ExperimentalPane));
      assert.match(html, /data-testid="exp-action-chain-backend-panel"/);
      assert.match(html, /data-testid="exp-action-chain-save-btn"/);
    } finally {
      assistantStore.set({ settings: prev.settings });
    }
  });

  test("ExperimentalPane obeys ui-component-rules and brand purity (no native select/checkbox, no retired copy)", () => {
    const src = readFileSync(EXP_PANE_PATH, "utf8");
    assert.equal(/<select\b/i.test(src), false, "Must use PocketSelect, never native <select>");
    assert.equal(/<input[^>]+type=["']checkbox["']/i.test(src), false, "Must use PocketSwitch, never native checkbox");
    assert.equal(/配置/.test(src), false, "Client UI copy must avoid retired wording");
  });
});
