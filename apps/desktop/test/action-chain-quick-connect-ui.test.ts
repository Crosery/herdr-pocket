import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const { ActionChainPluginPanel } = await import("../src/views/settings/ActionChainPluginModal.tsx");
const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

test("ActionChainPluginPanel renders one-click quick-connect presets, sealed key field, and live probe button", () => {
  const html = renderToStaticMarkup(
    React.createElement(ActionChainPluginPanel, {
      installed: true,
      enabled: true,
      busy: false,
      savedBackend: {
        provider: "openai_json",
        model: "ui-decision-4b",
        baseUrl: "https://decision.example.com/v1/chat/completions",
        bypassProxy: true,
      },
      hasApiKey: true,
      keyPreview: "sk-…9876",
      onInstall: async () => {},
      onToggleEnabled: async () => {},
      onUninstall: async () => {},
      onSaveBackend: async () => {},
      onDiscoverModels: async () => ({ models: [], hasProxy: false }),
      onProbeBackend: async () => ({
        ok: true,
        latencyMs: 120,
        provider: "openai_json",
        model: "ui-decision-4b",
      }),
    }),
  );

  assert.match(html, /data-testid="action-chain-quick-connect"/);
  assert.match(html, /Google Gemini Decision 2/);
  assert.match(html, /OpenAI 兼容决策网关/);
  assert.match(html, /本地 \/ 自托管 SystemOne/);
  assert.match(html, /data-testid="action-chain-api-key-input"/);
  assert.match(html, /type="password"/);
  assert.match(html, /已保存/);
  assert.match(html, /sk-…9876/);
  assert.match(html, /data-testid="action-chain-probe-btn"/);
  assert.match(html, /测试连通/);
  assert.match(html, /data-testid="action-chain-model-input"/);
  assert.match(html, /data-testid="action-chain-url-input"/);
  assert.match(html, /data-testid="action-chain-key-env-input"/);
  assert.match(html, /data-testid="action-chain-save-backend-btn"/);
});

test("Action-Chain Desktop & Mobile UI copy stays completely free of forbidden wording", () => {
  const desktopModal = readFileSync(
    path.join(REPO_ROOT, "apps/desktop/src/views/settings/ActionChainPluginModal.tsx"),
    "utf8",
  );
  const mobilePlugins = readFileSync(
    path.join(REPO_ROOT, "apps/mobile/src/app/assistant-config/plugins.tsx"),
    "utf8",
  );
  const protocolPlugin = readFileSync(
    path.join(REPO_ROOT, "packages/protocol/src/actionChainPlugin.ts"),
    "utf8",
  );

  const stripComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(stripComments(desktopModal), /配置/, "ActionChainPluginModal.tsx must not contain '配置' in user copy");
  assert.doesNotMatch(stripComments(mobilePlugins), /配置/, "mobile plugins.tsx must not contain '配置' in user copy");
  assert.doesNotMatch(stripComments(protocolPlugin), /配置/, "actionChainPlugin.ts must not contain '配置' in user copy");
});
