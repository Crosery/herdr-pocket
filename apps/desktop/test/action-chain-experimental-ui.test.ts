import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as Tooltip from "@radix-ui/react-tooltip";
import ts from "typescript";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "export default {};", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const HERE = dirname(fileURLToPath(import.meta.url));
const EXP_PANE_PATH = resolve(HERE, "../src/views/settings/ExperimentalPane.tsx");
const SETTINGS_FRAME_PATH = resolve(HERE, "../src/views/settings/SettingsFrame.tsx");
const PLUGINS_PANE_PATH = resolve(HERE, "../src/views/settings/PluginsPane.tsx");
const AC_MODAL_PATH = resolve(HERE, "../src/views/settings/ActionChainPluginModal.tsx");

describe("Action-Chain Marketplace Relocation UI (Desktop & HarmonyOS)", () => {
  test("ExperimentalPane contains ZERO Action-Chain card or switch", async () => {
    const { assistantStore } = await import("../src/lib/assistant.ts");
    const { ExperimentalPane } = await import("../src/views/settings/ExperimentalPane.tsx");
    const prev = assistantStore.get();
    try {
      assistantStore.set({
        settings: { confirm: "never", plugins: prev.settings.plugins, actionChainEnabled: true },
      });
      const html = renderToStaticMarkup(createElement(ExperimentalPane));
      assert.equal(html.includes('data-testid="exp-card-action-chain"'), false);
      assert.equal(html.includes('data-testid="exp-action-chain-switch"'), false);
      assert.equal(html.includes("行动链"), false);
    } finally {
      assistantStore.set({ settings: prev.settings });
    }
  });

  test("SettingsFrame routes 行动链 / 快决策 search keywords to 扩展市场 instead of 实验性功能", () => {
    const src = readFileSync(resolve(HERE, "../src/views/settings/settingsGroups.ts"), "utf8");
    const pluginsIdx = src.indexOf('id: "plugins"');
    const expIdx = src.indexOf('id: "experimental"');
    const pluginsBlock = pluginsIdx >= 0 ? src.slice(pluginsIdx, pluginsIdx + 360) : "";
    const expBlock = expIdx >= 0 ? src.slice(expIdx, expIdx + 360) : "";
    assert.match(pluginsBlock, /行动链/, "扩展市场 nav entry must index 行动链");
    assert.match(pluginsBlock, /快决策/, "扩展市场 nav entry must index 快决策");
    assert.equal(/行动链|action-chain|快决策/.test(expBlock), false, "实验性功能 nav entry must not list 行动链");
  });

  test("PluginsPane lists 行动链快决策 as NOT installed by default and syncs ON via assistant_settings frame", async () => {
    const { assistantStore, onAssistantFrame } = await import("../src/lib/assistant.ts");
    const { pluginStore, uninstallPlugin } = await import("../src/lib/extensions.ts");
    const { PluginsPane } = await import("../src/views/settings/PluginsPane.tsx");
    const prevAssistant = assistantStore.get();
    const prevInstalled = pluginStore.get().installed;
    try {
      uninstallPlugin("action-chain");
      assistantStore.set({
        settings: { confirm: "never", plugins: prevAssistant.settings.plugins },
      });

      const defaultHtml = renderToStaticMarkup(
        createElement(Tooltip.Provider, null, createElement(PluginsPane, { initialTab: "plugins" })),
      );
      assert.match(defaultHtml, /data-testid="ext-plugin-card-action-chain"/);
      assert.match(defaultHtml, /行动链快决策/);
      const defaultCard = defaultHtml.slice(defaultHtml.indexOf('data-testid="ext-plugin-card-action-chain"'));
      const defaultCardEnd = defaultCard.indexOf("</article>");
      const defaultCardSlice = defaultCardEnd > 0 ? defaultCard.slice(0, defaultCardEnd) : defaultCard;
      assert.doesNotMatch(defaultCardSlice, /mkt-card-installed-dot/);
      assert.match(defaultCardSlice, />安装</);
      assert.match(defaultHtml, /data-testid="action-chain-card-install-btn"/);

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

      const enabledHtml = renderToStaticMarkup(
        createElement(Tooltip.Provider, null, createElement(PluginsPane, { initialTab: "plugins" })),
      );
      const enabledCard = enabledHtml.slice(enabledHtml.indexOf('data-testid="ext-plugin-card-action-chain"'));
      const enabledCardEnd = enabledCard.indexOf("</article>");
      const enabledCardSlice = enabledCardEnd > 0 ? enabledCard.slice(0, enabledCardEnd) : enabledCard;
      assert.match(enabledCardSlice, /mkt-card-installed-dot[^>]*>(?:<[^>]+>)*已启用</);
      assert.match(enabledHtml, /data-testid="action-chain-card-config-btn"/);
      assert.match(enabledHtml, /data-testid="action-chain-card-uninstall-btn"/);
    } finally {
      assistantStore.set({ settings: prevAssistant.settings });
      if (!prevInstalled.some((p) => p.pack.id === "action-chain")) {
        uninstallPlugin("action-chain");
      }
    }
  });

  test("ExperimentalPane, PluginsPane & ActionChainPluginModal obey Pocket primitive & CSS guardrails", () => {
    for (const [label, path] of [
      ["ExperimentalPane.tsx", EXP_PANE_PATH],
      ["PluginsPane.tsx", PLUGINS_PANE_PATH],
      ["ActionChainPluginModal.tsx", AC_MODAL_PATH],
    ] as const) {
      const src = readFileSync(path, "utf8");
      assert.equal(/<select\b/i.test(src), false, `${label}: must use PocketSelect, never native <select>`);
      assert.equal(/<input[^>]+type=["']checkbox["']/i.test(src), false, `${label}: must use PocketSwitch, never native checkbox`);
      assert.equal(/\bwindow\.confirm\b/.test(src), false, `${label}: must never call window.confirm`);
      assert.equal(/:has\(/.test(src), false, `${label}: must not use :has()`);
    }
    const modalSrc = readFileSync(AC_MODAL_PATH, "utf8");
    const pluginsSrc = readFileSync(PLUGINS_PANE_PATH, "utf8");
    assert.match(modalSrc, /data-testid="action-chain-plugin-config-modal"/);
    assert.match(modalSrc, /data-testid="action-chain-run-selftest-btn"/);
    assert.match(modalSrc, /export function ActionChainPluginPanel/);
    assert.match(pluginsSrc, /<ActionChainPluginModal[\s\S]*?inline/, "PluginsPane must render ActionChainPluginModal inline (zero modal-on-modal)");
    assert.match(modalSrc, /PocketSelect/);
    assert.match(modalSrc, /PocketInput/);
    assert.match(modalSrc, /PocketSwitch/);
  });
});
