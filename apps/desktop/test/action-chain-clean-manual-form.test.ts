import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import {
  ACTION_CHAIN_QUICK_PRESETS,
  applyActionChainProtocolSwitch,
  validateActionChainManualForm,
} from "@herdr-pocket/protocol";
import { REQUIRED_TOKEN_KEYS, OPTIONAL_TOKEN_KEYS } from "../src/lib/themes.ts";

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (specifier === "ws") {
        return {
          url: "data:text/javascript,export default class WebSocket{};export class WebSocketServer{};",
          shortCircuit: true,
        };
      }
      throw err;
    }
  },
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
const { resolveLocalActionChainApiKey } = await import("../../../apps/hostd/src/actionChain/discovery.ts");
const { Assistant } = await import("../../../apps/relay/src/assistant/assistant.ts");
const { Store } = await import("../../../apps/relay/src/store.ts");

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const DESKTOP_MODAL_PATH = path.join(REPO_ROOT, "apps/desktop/src/views/settings/ActionChainPluginModal.tsx");
const DESKTOP_PLUGINS_PANE_PATH = path.join(REPO_ROOT, "apps/desktop/src/views/settings/PluginsPane.tsx");
const DESKTOP_THEME_CSS_PATH = path.join(REPO_ROOT, "apps/desktop/src/styles/theme-store.css");
const DESKTOP_TOKENS_CSS_PATH = path.join(REPO_ROOT, "apps/desktop/src/styles/tokens.css");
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

describe("Action-Chain Clean Manual Form — Real Behavioral & Token Regression", () => {
  test("P0-1: validateActionChainManualForm forces localAuthSource='' and prevents legacy OMP resurrection", () => {
    const legacyPrevious = {
      provider: "openai_json" as const,
      model: "legacy-model",
      baseUrl: "https://decision.example.com/v1",
      localAuthSource: "omp:custom-decision",
      bypassProxy: true,
    };

    const res = validateActionChainManualForm(
      {
        provider: "openai_json",
        model: "gpt-4.1-mini",
        baseUrl: "https://decision.example.com/v1",
        apiKeyEnv: "",
        bypassProxy: true,
        supportsImages: true,
      },
      legacyPrevious,
    );

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.backend.localAuthSource, undefined, "Saved backend must strip legacy omp:* localAuthSource");
      assert.equal(res.backend.model, "gpt-4.1-mini");
      assert.equal(res.backend.supportsImages, true);
    }

    const desktopSrc = readFileSync(DESKTOP_MODAL_PATH, "utf8");
    const mobileSrc = readFileSync(MOBILE_PLUGINS_PATH, "utf8");
    assert.equal(/setLocalAuthSource/.test(desktopSrc), false, "Desktop modal must not hold hidden localAuthSource state");
    assert.match(desktopSrc, /validateActionChainManualForm/, "Desktop modal must validate via validateActionChainManualForm");
    assert.match(mobileSrc, /validateActionChainManualForm/, "Mobile plugins must validate via validateActionChainManualForm");
  });

  test("P0-2: hostd resolveLocalActionChainApiKey NEVER scrapes ~/.omp or ~/.pi by URL origin", () => {
    const homeDir = mkdtempSync(path.join(os.tmpdir(), "hp-ac-no-origin-scrape-"));
    try {
      const ompDir = path.join(homeDir, ".omp", "agent");
      const piDir = path.join(homeDir, ".pi", "agent");
      mkdirSync(ompDir, { recursive: true });
      mkdirSync(piDir, { recursive: true });

      writeFileSync(
        path.join(ompDir, "models.yml"),
        [
          "providers:",
          "  secret-gw:",
          "    baseUrl: https://decision.example.com/v1",
          "    api: openai-completions",
          "    apiKey: OMP_ORIGIN_SECRET_DO_NOT_LEAK",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        path.join(piDir, "models.json"),
        JSON.stringify({
          providers: {
            "pi-gw": {
              baseUrl: "https://systemone.example.com/v1/systemone",
              apiKey: "PI_ORIGIN_SECRET_DO_NOT_LEAK",
            },
          },
        }),
        "utf8",
      );

      // Matching origin WITHOUT localAuthSource must return empty key (no silent scraping!)
      assert.deepEqual(
        resolveLocalActionChainApiKey(
          { provider: "openai_json", baseUrl: "https://decision.example.com/v1/chat/completions" },
          { homeDir, env: {}, loadLoginShellEnv: false },
        ),
        { apiKey: "", authMode: "none" },
      );
      assert.deepEqual(
        resolveLocalActionChainApiKey(
          { provider: "systemone", baseUrl: "https://systemone.example.com/v1/systemone" },
          { homeDir, env: {}, loadLoginShellEnv: false },
        ),
        { apiKey: "", authMode: "none" },
      );

      // Explicit synced key and explicit env var continue to work deterministically
      assert.deepEqual(
        resolveLocalActionChainApiKey(
          { provider: "openai_json", baseUrl: "https://decision.example.com/v1", apiKeyEnv: "MY_DECISION_KEY" },
          { homeDir, env: { MY_DECISION_KEY: "ENV_EXPLICIT_KEY" }, loadLoginShellEnv: false },
        ),
        { apiKey: "ENV_EXPLICIT_KEY", authMode: "env:MY_DECISION_KEY" },
      );
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  test("P0-3: Relay discoverActionChainModels dispatches ZERO actionChain.discover RPCs to hosts and client discovery dead code is removed", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "hp-relay-no-discover-rpc-"));
    const store = new Store(path.join(dir, "relay.db"));
    let rpcCalls = 0;
    try {
      const assistant = new Assistant({
        store,
        host: {
          devices: () => [{ id: "host-1", name: "Mac", kind: "host", online: true, lastSeen: Date.now(), version: "0.3.44" }],
          agents: () => [],
          ask: async () => {
            rpcCalls += 1;
            throw new Error("discoverActionChainModels must never invoke host RPC");
          },
          broadcast: () => {},
        },
        actionChainSecrets: {
          getKey: () => ({ hasKey: false }),
          setKey: () => {},
          listAssistantModels: () => {
            throw new Error("discoverActionChainModels must never scrape assistant models");
          },
          getProviderKey: () => undefined,
        },
      });

      const res = await assistant.discoverActionChainModels("host-1");
      assert.equal(rpcCalls, 0, "Relay must dispatch 0 actionChain.discover RPCs");
      assert.deepEqual(res, { models: [], hasProxy: false });
      assistant.close();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }

    for (const rel of [
      "apps/desktop/src/lib/assistant.ts",
      "apps/desktop/src/lib/mock.ts",
      "apps/mobile/src/lib/assistant.ts",
      "apps/mobile/src/lib/mock.ts",
      "apps/desktop/src/views/settings/PluginsPane.tsx",
    ]) {
      const src = readFileSync(path.join(REPO_ROOT, rel), "utf8");
      assert.equal(/discoverActionChainModels/.test(src), false, `${rel} must not contain dead discoverActionChainModels`);
    }
  });

  test("P1-5 & P1-7: Protocol switching preserves user-typed fields, empty baseUrl is blocked for openai_json/systemone, and Desktop renders single protocol switcher", () => {
    const geminiPreset = ACTION_CHAIN_QUICK_PRESETS.find((p) => p.provider === "gemini_decisions")!;
    const openaiPreset = ACTION_CHAIN_QUICK_PRESETS.find((p) => p.provider === "openai_json")!;
    const sysPreset = ACTION_CHAIN_QUICK_PRESETS.find((p) => p.provider === "systemone")!;

    // 1. User-typed custom fields MUST survive protocol switching intact
    const switchedCustom = applyActionChainProtocolSwitch(
      {
        model: "my-custom-decision-v2",
        baseUrl: "https://custom-gw.example.com/v1",
        apiKeyEnv: "MY_CUSTOM_DECISION_KEY",
      },
      sysPreset,
    );
    assert.equal(switchedCustom.provider, "systemone");
    assert.equal(switchedCustom.model, "my-custom-decision-v2");
    assert.equal(switchedCustom.baseUrl, "https://custom-gw.example.com/v1");
    assert.equal(switchedCustom.apiKeyEnv, "MY_CUSTOM_DECISION_KEY");
    assert.equal(switchedCustom.localAuthSource, "");

    // 2. Empty or preset-default fields switch cleanly to the new preset's defaults
    const fromEmpty = applyActionChainProtocolSwitch({ model: "", baseUrl: "", apiKeyEnv: "" }, geminiPreset);
    assert.equal(fromEmpty.provider, "gemini_decisions");
    assert.equal(fromEmpty.model, geminiPreset.model);
    assert.equal(fromEmpty.baseUrl, geminiPreset.baseUrl);
    assert.equal(fromEmpty.apiKeyEnv, geminiPreset.apiKeyEnv);

    const fromGeminiDefaultToSys = applyActionChainProtocolSwitch(fromEmpty, sysPreset);
    assert.equal(fromGeminiDefaultToSys.provider, "systemone");
    assert.equal(fromGeminiDefaultToSys.baseUrl, sysPreset.baseUrl);
    assert.equal(fromGeminiDefaultToSys.model, "");
    assert.equal(fromGeminiDefaultToSys.apiKeyEnv, "");

    // 3. Required baseUrl check for openai_json and systemone
    const emptyOpenai = validateActionChainManualForm({
      provider: openaiPreset.provider,
      model: "gpt-4.1-mini",
      baseUrl: "   ",
      apiKeyEnv: "",
    });
    assert.equal(emptyOpenai.ok, false);
    if (!emptyOpenai.ok) {
      assert.equal(emptyOpenai.field, "baseUrl");
      assert.match(emptyOpenai.message, /URL/);
    }

    const emptySys = validateActionChainManualForm({
      provider: sysPreset.provider,
      model: "",
      baseUrl: "",
      apiKeyEnv: "",
    });
    assert.equal(emptySys.ok, false);
    if (!emptySys.ok) assert.equal(emptySys.field, "baseUrl");

    // Gemini allows empty baseUrl (uses official default endpoint)
    const emptyGemini = validateActionChainManualForm({
      provider: geminiPreset.provider,
      model: "gemini-decision-2",
      baseUrl: "",
      apiKeyEnv: "",
    });
    assert.equal(emptyGemini.ok, true);

    // 4. Desktop panel renders single 3-protocol switcher (ZERO duplicate PocketSelect combobox) + switches + clear key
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
        onProbeBackend: async () => ({ ok: true, latencyMs: 88, provider: "openai_json", model: "gpt-4.1-mini" }),
      }),
    );

    assert.equal(html.includes("pk-select"), false, "Normal 3-protocol form must NOT render a duplicate PocketSelect dropdown");
    assert.match(html, /data-testid="action-chain-quick-connect"/);
    assert.match(html, /Google Gemini Decision 2/);
    assert.match(html, /OpenAI 兼容决策网关/);
    assert.match(html, /本地 \/ 自托管 SystemOne/);
    assert.match(html, /已保存 \(sk-…4321\)/);
    assert.match(html, /data-testid="action-chain-clear-key-btn"/);
    assert.match(html, /data-testid="action-chain-bypass-proxy-switch"/);
    assert.match(html, /data-testid="action-chain-supports-images-switch"/);
    assert.equal(/配置/.test(html), false, "Rendered Desktop HTML must stay free of forbidden '配置' wording");

    const desktopSrc = readFileSync(DESKTOP_MODAL_PATH, "utf8");
    const pluginsPaneSrc = readFileSync(DESKTOP_PLUGINS_PANE_PATH, "utf8");
    const mobileSrc = readFileSync(MOBILE_PLUGINS_PATH, "utf8");
    for (const [label, re] of FORBIDDEN_AUTO_IMPORT_PATTERNS) {
      assert.equal(re.test(desktopSrc), false, `ActionChainPluginModal.tsx must not contain ${label}`);
      assert.equal(re.test(pluginsPaneSrc), false, `PluginsPane.tsx must not contain ${label}`);
      assert.equal(re.test(mobileSrc), false, `Mobile plugins.tsx must not contain ${label}`);
      assert.equal(re.test(html), false, `Rendered HTML must not contain ${label}`);
    }

    // P1-6: Mobile exposes 清除密钥 with actionChainApiKey: null + non-destructive switch + toggles
    assert.match(mobileSrc, /handleClearActionChainApiKey/);
    assert.match(mobileSrc, /actionChainApiKey:\s*null/);
    assert.match(mobileSrc, /清除密钥/);
    assert.match(mobileSrc, /applyActionChainProtocolSwitch/);
    assert.match(mobileSrc, /跳过本机代理直连/);
    assert.match(mobileSrc, /发送屏幕图像帧/);
    assert.equal(/配置/.test(mobileSrc), false, "Mobile plugins.tsx must stay free of forbidden '配置' wording");
  });

  test("P0-4: Every CSS var(--*) token in theme-store.css .ac-* rules is genuinely defined in tokens.css / themes.ts (0 IACVT)", () => {
    const themeStoreCss = readFileSync(DESKTOP_THEME_CSS_PATH, "utf8");
    const tokensCss = readFileSync(DESKTOP_TOKENS_CSS_PATH, "utf8");

    const acStart = themeStoreCss.indexOf("/* Action-Chain");
    assert.ok(acStart >= 0, "Expected Action-Chain CSS section in theme-store.css");
    const acCss = themeStoreCss.slice(acStart);

    // Collect all real CSS custom properties defined in tokens.css + themes.ts + runtime --ts scale var
    const definedTokens = new Set<string>(["--ts"]);
    for (const m of tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi)) {
      definedTokens.add(m[1]!);
    }
    for (const key of [...REQUIRED_TOKEN_KEYS, ...OPTIONAL_TOKEN_KEYS]) {
      definedTokens.add(`--${key}`);
    }

    const usedTokens = new Set<string>();
    for (const m of acCss.matchAll(/var\(\s*(--[a-z0-9-]+)/gi)) {
      usedTokens.add(m[1]!);
    }
    assert.ok(usedTokens.size > 0, "Expected .ac-* rules to reference design tokens");

    const undefinedTokens = [...usedTokens].filter((t) => !definedTokens.has(t));
    assert.deepEqual(
      undefinedTokens,
      [],
      `Found undefined CSS tokens in .ac-* rules (IACVT hazard): ${undefinedTokens.join(", ")}`,
    );

    assert.match(acCss, /\.ac-proto-btn:focus-visible\s*\{[^}]*box-shadow:\s*var\(--ring-focus\)/);
    assert.match(acCss, /\.ac-proto-btn-sub\s*\{[^}]*text-overflow:\s*ellipsis/);
  });
});
