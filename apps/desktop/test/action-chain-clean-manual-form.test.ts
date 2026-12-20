import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test, { describe } from "node:test";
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
const DESKTOP_MODAL_PATH = path.join(REPO_ROOT, "apps/desktop/src/views/settings/ActionChainPluginModal.tsx");
const DESKTOP_PLUGINS_PANE_PATH = path.join(REPO_ROOT, "apps/desktop/src/views/settings/PluginsPane.tsx");
const MOBILE_PLUGINS_PATH = path.join(REPO_ROOT, "apps/mobile/src/app/assistant-config/plugins.tsx");

const FORBIDDEN_AUTO_IMPORT_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["一键快速接入", /一键快速接入/],
  ["一键导入", /一键导入/],
  ["一键接入", /一键接入/],
  ["重新扫描", /重新扫描/],
  ["已扫描", /已扫描/],
  ["OMP", /\bOMP\b/i],
  ["ui-decision-4b", /ui-decision-4b/i],
  ["自动复用本机", /自动复用本机/],
];

describe("Action-Chain Clean Manual Form Regression (Desktop + Mobile)", () => {
  test("Desktop & Mobile UI sources completely eliminate one-click import / OMP scan cards and auto-discovery", () => {
    const desktopSrc = readFileSync(DESKTOP_MODAL_PATH, "utf8");
    const pluginsPaneSrc = readFileSync(DESKTOP_PLUGINS_PANE_PATH, "utf8");
    const mobileSrc = readFileSync(MOBILE_PLUGINS_PATH, "utf8");

    for (const [label, pattern] of FORBIDDEN_AUTO_IMPORT_PATTERNS) {
      assert.equal(pattern.test(desktopSrc), false, `Desktop ActionChainPluginModal.tsx must not contain ${label}`);
      assert.equal(pattern.test(pluginsPaneSrc), false, `Desktop PluginsPane.tsx must not contain ${label}`);
      assert.equal(pattern.test(mobileSrc), false, `Mobile plugins.tsx must not contain ${label}`);
    }

    assert.equal(/\brunDiscover\b/.test(desktopSrc), false, "Desktop modal must not auto-scan OMP models");
    assert.equal(/onDiscoverModels\s*\(/.test(desktopSrc), false, "Desktop modal must never invoke onDiscoverModels");
    assert.equal(/action-chain-discover-refresh-btn/.test(desktopSrc), false, "Desktop modal must not render rescan button");
    assert.equal(/discoverActionChainModels/.test(pluginsPaneSrc), false, "Desktop PluginsPane.tsx must not wire OMP auto-discovery");
    assert.equal(/discoverActionChainModels/.test(mobileSrc), false, "Mobile plugins screen must not auto-discover OMP models");
  });

  test("Desktop ActionChainPluginPanel renders clean 3-protocol switcher, manual fields, key sync, proxy/image switches, and never calls onDiscoverModels", () => {
    let discoverCalls = 0;
    const html = renderToStaticMarkup(
      React.createElement(ActionChainPluginPanel, {
        installed: true,
        enabled: true,
        busy: false,
        savedBackend: {
          provider: "openai_json",
          model: "gpt-4.1-mini",
          baseUrl: "https://decision.example.com/v1",
          apiKeyEnv: "DECISION_API_KEY",
          bypassProxy: true,
          supportsImages: true,
        },
        hasApiKey: true,
        keyPreview: "sk-…4321",
        onInstall: async () => {},
        onToggleEnabled: async () => {},
        onUninstall: async () => {},
        onSaveBackend: async () => {},
        onDiscoverModels: async () => {
          discoverCalls += 1;
          return { models: [], hasProxy: false };
        },
        onProbeBackend: async () => ({
          ok: true,
          latencyMs: 88,
          provider: "openai_json",
          model: "gpt-4.1-mini",
        }),
      }),
    );

    assert.equal(discoverCalls, 0, "Rendering ActionChainPluginPanel must never call onDiscoverModels");

    for (const [label, pattern] of FORBIDDEN_AUTO_IMPORT_PATTERNS) {
      assert.equal(pattern.test(html), false, `Rendered Desktop HTML must not contain ${label}`);
    }

    assert.match(html, /data-testid="action-chain-quick-connect"/);
    assert.match(html, /Google Gemini Decision 2/);
    assert.match(html, /OpenAI 兼容决策网关/);
    assert.match(html, /本地 \/ 自托管 SystemOne/);
    assert.match(html, /data-testid="action-chain-model-input"/);
    assert.match(html, /data-testid="action-chain-url-input"/);
    assert.match(html, /data-testid="action-chain-api-key-input"/);
    assert.match(html, /data-testid="action-chain-key-env-input"/);
    assert.match(html, /已保存 \(sk-…4321\)/);
    assert.match(html, /data-testid="action-chain-clear-key-btn"/);
    assert.match(html, /data-testid="action-chain-bypass-proxy-switch"/);
    assert.match(html, /跳过本机代理直连/);
    assert.match(html, /data-testid="action-chain-supports-images-switch"/);
    assert.match(html, /发送屏幕图像帧/);
    assert.match(html, /data-testid="action-chain-probe-btn"/);
    assert.match(html, /测试连通/);
    assert.match(html, /data-testid="action-chain-save-backend-btn"/);
    assert.match(html, /保存模型参数/);
    assert.equal(/配置/.test(html), false, "Rendered HTML must stay free of forbidden '配置' wording");
  });

  test("Mobile plugins screen exposes clean manual form with protocol chips, key sync, proxy/image toggles, probe and save", () => {
    const mobileSrc = readFileSync(MOBILE_PLUGINS_PATH, "utf8");
    assert.match(mobileSrc, /决策模型与协议设置/);
    assert.match(mobileSrc, /决策模型名称/);
    assert.match(mobileSrc, /决策服务地址 URL/);
    assert.match(mobileSrc, /API Key（中继加密同步/);
    assert.match(mobileSrc, /跳过本机代理直连/);
    assert.match(mobileSrc, /发送屏幕图像帧/);
    assert.match(mobileSrc, /测试连通/);
    assert.match(mobileSrc, /保存模型参数/);
    assert.equal(/配置/.test(mobileSrc), false, "Mobile plugins.tsx must stay free of forbidden '配置' wording");
  });
});
