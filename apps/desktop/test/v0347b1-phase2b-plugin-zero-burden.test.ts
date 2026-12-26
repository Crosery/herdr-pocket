/**
 * Permanent deterministic regression suite for v0.3.47-beta.1 Phase 2B (Desktop & H5):
 * 1. `resolvePluginAutoReuseState`, `resolveActionChainAutoReuseState`, and `resolvePluginRepairActionCta`
 *    covering top-level + `health`-level `inheritedFromAssistant` / `effectiveProviderLabel`,
 *    all 4 `repairAction` values (`configure_plugin`, `enable_dependency`, `enable_opencu`, `install_opencu`),
 *    and `actionChainInheritedFromAssistant` / `actionChainEffectiveProviderLabel`.
 * 2. Real SSR rendering of `SdkPluginDetailView`, `SdkPluginCenterSection`, `PluginDynamicModelField`,
 *    and `ActionChainPluginPanel` verifying zero-burden badge, default-collapsed disclosure, auto-expand on override,
 *    and 1-click repair CTA.
 * 3. `ExperimentalSettingsWeb` strictly 4 top-level sections + `助理与团队` PocketModal `核心能力` 1-tap switches.
 * 4. Brand purity (zero forbidden words), zero emojis, zero native OS controls across all touched files.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { getOfficialAssistantPluginMeta } from "@herdr-pocket/protocol";
import {
  PLUGIN_AUTO_REUSE_BADGE_BASE,
  PLUGIN_CUSTOM_SECTION_TITLE,
  PLUGIN_DEFAULT_MODEL_HINT,
  buildPluginFetchModelsPayload,
  buildPluginTestDraftPayload,
  computeAssistantPrimaryModelSignature,
  findPendingPluginRepairCta,
  resolveActionChainAutoReuseState,
  resolvePluginAutoReuseState,
  resolvePluginRepairActionCta,
  type AssistantPluginConfigWithReuse,
} from "../src/lib/pluginZeroBurdenHelper.ts";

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

const DESKTOP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const readDesktop = (rel: string) => readFileSync(resolve(DESKTOP_ROOT, rel), "utf8");

const { SdkPluginCenterSection, SdkPluginDetailView } = await import("../src/components/SdkPluginCenterSection.tsx");
const { ActionChainPluginPanel } = await import("../src/views/settings/ActionChainPluginModal.tsx");
const { assistantStore, resolveAssistantPlugins } = await import("../src/lib/assistant.ts");
const { EXPERIMENTAL_WEB_SETTINGS_SECTIONS } = await import("../src/mobile/ExperimentalSettingsWeb.tsx");

function makeDummyController(
  effectiveConfigs: Record<string, AssistantPluginConfigWithReuse> = {},
) {
  return {
    effectiveConfigs,
    drafts: {},
    busyPluginId: null,
    testingId: null,
    testResults: {},
    resetDraft: () => {},
    updateFieldValue: () => {},
    updateSecretValue: () => {},
    handleSaveForm: async () => {},
    handleClearSecret: async () => {},
    handleTestConnection: async () => {},
  };
}

describe("v0.3.47-beta.1 Phase 2B: Desktop Plugin Zero-Burden & Experimental Web Settings", () => {
  test("1. resolvePluginAutoReuseState detects default reuse, top/health provider labels, custom overrides, and non-engineering plugins", () => {
    const imageGen = getOfficialAssistantPluginMeta("image-gen")!;
    const audioTts = getOfficialAssistantPluginMeta("audio-tts")!;
    const diagram = getOfficialAssistantPluginMeta("diagram-craft")!;

    // Empty custom fields -> autoReusing + collapsed advanced section
    const emptyRes = resolvePluginAutoReuseState(undefined, imageGen.configFields);
    assert.equal(emptyRes.autoReusing, true);
    assert.equal(emptyRes.hasCustomOverride, false);
    assert.equal(emptyRes.expanded, false);
    assert.equal(emptyRes.badgeLabel, PLUGIN_AUTO_REUSE_BADGE_BASE);
    assert.deepEqual(emptyRes.advancedFieldKeys, ["provider", "baseUrl", "apiKey", "model"]);

    // Audio TTS keeps user-facing defaultVoice outside advancedFieldKeys
    const audioRes = resolvePluginAutoReuseState({}, audioTts.configFields);
    assert.equal(audioRes.autoReusing, true);
    assert.equal(audioRes.advancedFieldKeys.includes("defaultVoice"), false);
    assert.equal(audioRes.advancedFieldKeys.includes("apiKey"), true);

    // Top-level inheritedFromAssistant + effectiveProviderLabel
    const topInherited = resolvePluginAutoReuseState(
      { values: {}, secrets: {}, inheritedFromAssistant: true, effectiveProviderLabel: "OpenAI" },
      imageGen.configFields,
    );
    assert.equal(topInherited.autoReusing, true);
    assert.equal(topInherited.expanded, false);
    assert.equal(topInherited.badgeLabel, "已自动复用小羊模型（OpenAI）· 开箱即用");

    // Health-level inheritedFromAssistant + effectiveProviderLabel
    const healthInherited = resolvePluginAutoReuseState(
      {
        values: {},
        secrets: {},
        health: { ok: true, state: "ready", message: "ok", inheritedFromAssistant: true, effectiveProviderLabel: "Gemini" },
      },
      imageGen.configFields,
    );
    assert.equal(healthInherited.autoReusing, true);
    assert.equal(healthInherited.badgeLabel, "已自动复用小羊模型（Gemini）· 开箱即用");

    // Custom baseUrl or sealed apiKey -> hasCustomOverride + auto-expanded
    const customUrl = resolvePluginAutoReuseState(
      { values: { baseUrl: "https://api.example.com/v1" }, secrets: {} },
      imageGen.configFields,
    );
    assert.equal(customUrl.hasCustomOverride, true);
    assert.equal(customUrl.autoReusing, false);
    assert.equal(customUrl.expanded, true);

    const customSecret = resolvePluginAutoReuseState(
      { values: {}, secrets: { apiKey: { set: true, hint: "1234" } } },
      imageGen.configFields,
    );
    assert.equal(customSecret.hasCustomOverride, true);
    assert.equal(customSecret.expanded, true);

    // Non-engineering plugin without inherited flag stays untouched
    const diagramRes = resolvePluginAutoReuseState({}, diagram.configFields);
    assert.equal(diagramRes.autoReusing, false);
    assert.deepEqual(diagramRes.advancedFieldKeys, []);

    // All 4 backend repairAction contracts
    assert.equal(resolvePluginRepairActionCta({ repairAction: "configure_plugin" })?.label, "展开自定义参数");
    assert.deepEqual(
      resolvePluginRepairActionCta(
        { repairAction: "enable_dependency", dependencyId: "image-gen" },
        (id) => getOfficialAssistantPluginMeta(id)?.nameZh,
      ),
      { action: "enable_dependency", label: "一键启用「AI 生图」", dependencyId: "image-gen" },
    );
    assert.equal(resolvePluginRepairActionCta({ repairAction: "enable_opencu" })?.label, "一键开启桌面操控");
    assert.equal(resolvePluginRepairActionCta({ repairAction: "install_opencu" })?.label, "前往安装桌面操控运行时");

    const pending = findPendingPluginRepairCta(
      {
        "sticker-studio": {
          values: {},
          secrets: {},
          health: { ok: false, state: "needs_config", message: "需启用生图", repairAction: "enable_dependency", dependencyId: "image-gen" },
        },
      },
      (id) => getOfficialAssistantPluginMeta(id)?.nameZh,
    );
    assert.equal(pending?.action, "enable_dependency");
    assert.equal(pending?.dependencyId, "image-gen");

    // Empty draft on test & fetch-models while auto-reusing with SDK defaults only
    const inheritedCfg: AssistantPluginConfigWithReuse = {
      values: { provider: "openai_compat", model: "gpt-image-1" },
      secrets: { apiKey: { set: false, hint: null } },
      inheritedFromAssistant: true,
      effectiveProviderLabel: "OpenAI",
    };
    const defaultDraft = {
      values: { provider: "openai_compat", baseUrl: "", model: "gpt-image-1" },
      secrets: {},
    };
    assert.equal(
      buildPluginTestDraftPayload(imageGen.configFields, inheritedCfg, defaultDraft),
      undefined,
      "Test plugin must omit draft when auto-reusing without explicit user edit",
    );
    assert.deepEqual(
      buildPluginFetchModelsPayload(imageGen.configFields, inheritedCfg, defaultDraft.values, defaultDraft.secrets),
      { force: true },
      "Refresh plugin models must send only { force: true } when auto-reusing without explicit user edit",
    );

    // Explicit user override sends draft values cleanly
    const editedDraft = {
      values: { provider: "openai_compat", baseUrl: "https://custom.example.com/v1", model: "flux-1.1-pro" },
      secrets: { apiKey: "sk-custom" },
    };
    assert.deepEqual(buildPluginTestDraftPayload(imageGen.configFields, inheritedCfg, editedDraft), {
      values: { provider: "openai_compat", baseUrl: "https://custom.example.com/v1", model: "flux-1.1-pro" },
      secrets: { apiKey: "sk-custom" },
    });
    assert.deepEqual(
      buildPluginFetchModelsPayload(imageGen.configFields, inheritedCfg, editedDraft.values, editedDraft.secrets),
      {
        values: { provider: "openai_compat", baseUrl: "https://custom.example.com/v1", model: "flux-1.1-pro" },
        secrets: { apiKey: "sk-custom" },
        force: true,
      },
    );

    // Primary model signature changes when models / acp.model / rev changes (triggers plugin reuse refresh)
    const sig1 = computeAssistantPrimaryModelSignature("gpt-4.1", {
      rev: 1,
      executionMode: "model",
      models: [{ provider: "openai", model: "gpt-4.1" }],
    });
    const sig2 = computeAssistantPrimaryModelSignature("claude-sonnet", {
      rev: 2,
      executionMode: "acp",
      models: [{ provider: "anthropic", model: "claude-sonnet" }],
      acp: { harness: "claude", model: "sonnet-4" },
    });
    assert.notEqual(sig1, sig2);

    // Verify SdkPluginCenterSection wires primary-model signature & detail-open refresh
    const sdkSrc = readDesktop("src/components/SdkPluginCenterSection.tsx");
    assert.match(sdkSrc, /computeAssistantPrimaryModelSignature/);
    assert.match(sdkSrc, /buildPluginTestDraftPayload/);
    assert.match(sdkSrc, /refreshConfigs/);
    const dynSrc = readDesktop("src/components/PluginDynamicModelField.tsx");
    assert.match(dynSrc, /buildPluginFetchModelsPayload/);
  });

  test("2. SdkPluginDetailView & SdkPluginCenterSection render auto-reuse badge, default-collapsed disclosure, default model hint, and 1-click repair CTA", () => {
    const imageGen = getOfficialAssistantPluginMeta("image-gen")!;
    const plugins = resolveAssistantPlugins({ "image-gen": true });

    // Default auto-reuse with health.effectiveProviderLabel
    const defaultHtml = renderToStaticMarkup(
      React.createElement(SdkPluginDetailView, {
        entry: imageGen,
        plugins,
        controller: makeDummyController({
          "image-gen": {
            values: {},
            secrets: {},
            health: {
              ok: true,
              state: "ready",
              message: "默认复用就绪",
              inheritedFromAssistant: true,
              effectiveProviderLabel: "Claude",
              repairAction: "enable_dependency",
              dependencyId: "image-gen",
            },
          },
        }),
        serverConnected: true,
        savingKey: null,
        onTogglePlugin: () => {},
      }),
    );

    assert.ok(defaultHtml.includes("已自动复用小羊模型（Claude）· 开箱即用"));
    assert.ok(defaultHtml.includes(PLUGIN_CUSTOM_SECTION_TITLE));
    assert.ok(defaultHtml.includes(PLUGIN_DEFAULT_MODEL_HINT));
    assert.ok(defaultHtml.includes('data-testid="sdk-plugin-repair-btn-image-gen"'));
    assert.ok(defaultHtml.includes("一键启用「AI 生图」"));
    const closedDetails = defaultHtml.match(/<details[^>]*data-testid="sdk-plugin-advanced-disclosure-image-gen"[^>]*>/);
    assert.ok(closedDetails, "Expected collapsible advanced disclosure element");
    assert.equal(/\bopen\b/.test(closedDetails[0]!), false, "Advanced disclosure must default collapsed when auto-reusing");

    // Custom override auto-expands disclosure
    const customHtml = renderToStaticMarkup(
      React.createElement(SdkPluginDetailView, {
        entry: imageGen,
        plugins,
        controller: makeDummyController({
          "image-gen": {
            values: { baseUrl: "https://api.example.com/v1", model: "gpt-image-1" },
            secrets: { apiKey: { set: true, hint: "9090" } },
          },
        }),
        serverConnected: true,
        savingKey: null,
        onTogglePlugin: () => {},
      }),
    );
    const openDetails = customHtml.match(/<details[^>]*data-testid="sdk-plugin-advanced-disclosure-image-gen"[^>]*>/);
    assert.ok(openDetails && /\bopen\b/.test(openDetails[0]!), "Advanced disclosure must auto-expand when custom creds exist");
    assert.equal(customHtml.includes('data-testid="sdk-plugin-auto-reuse-banner-image-gen"'), false);

    // Card list renders auto-reuse badge on empty model-backed plugin
    const listHtml = renderToStaticMarkup(
      React.createElement(SdkPluginCenterSection, {
        plugins,
        serverConnected: false,
        savingKey: null,
        queryWords: [],
        onTogglePlugin: () => {},
      }),
    );
    assert.ok(listHtml.includes('data-testid="sdk-plugin-auto-reuse-badge-image-gen"'));
    assert.ok(listHtml.includes(PLUGIN_AUTO_REUSE_BADGE_BASE));
  });

  test("3. ActionChainPluginPanel consumes actionChainInheritedFromAssistant & actionChainEffectiveProviderLabel and collapses custom form when auto-reusing", () => {
    const pureRes = resolveActionChainAutoReuseState({
      savedBackend: null,
      hasApiKey: false,
      actionChainInheritedFromAssistant: true,
      actionChainEffectiveProviderLabel: "Gemini",
    });
    assert.equal(pureRes.autoReusing, true);
    assert.equal(pureRes.expanded, false);
    assert.equal(pureRes.badgeLabel, "已自动复用小羊模型（Gemini）· 开箱即用");

    // Store fallback test (ensures zero-change compatibility when backend populates assistantStore.settings)
    const prevSettings = assistantStore.get().settings;
    try {
      assistantStore.set({
        settings: {
          ...prevSettings,
          ...({
            actionChainInheritedFromAssistant: true,
            actionChainEffectiveProviderLabel: "OpenAI",
          } as Record<string, unknown>),
        },
      });
      const autoHtml = renderToStaticMarkup(
        React.createElement(ActionChainPluginPanel, {
          installed: true,
          enabled: true,
          busy: false,
          savedBackend: null,
          hasApiKey: false,
          onInstall: async () => {},
          onToggleEnabled: async () => {},
          onUninstall: async () => {},
          onSaveBackend: async () => {},
        }),
      );
      assert.ok(autoHtml.includes('data-testid="action-chain-auto-reuse-banner"'));
      assert.ok(autoHtml.includes("已自动复用小羊模型（OpenAI）· 开箱即用"));
      assert.ok(autoHtml.includes(PLUGIN_CUSTOM_SECTION_TITLE));
      const fold = autoHtml.match(/<details[^>]*data-testid="action-chain-custom-disclosure"[^>]*>/);
      assert.ok(fold && !/\bopen\b/.test(fold[0]!), "ActionChain custom disclosure must default collapsed when auto-reusing");
    } finally {
      assistantStore.set({ settings: prevSettings });
    }
  });

  test("4. ExperimentalSettingsWeb stays strictly 4 sections and adds 1-tap 核心能力 controls inside 助理与团队 PocketModal", () => {
    assert.equal(EXPERIMENTAL_WEB_SETTINGS_SECTIONS.length, 4);
    assert.deepEqual(
      EXPERIMENTAL_WEB_SETTINGS_SECTIONS.map((s) => s.title),
      ["电脑与连接", "外观与提醒", "对话与助理", "关于与诊断"],
    );

    const webSrc = readDesktop("src/mobile/ExperimentalSettingsWeb.tsx");
    assert.match(webSrc, /title="助理与团队"/);
    assert.match(webSrc, /data-testid="experimental-web-core-capabilities"/);
    assert.match(webSrc, /核心能力/);
    assert.match(webSrc, /桌面操控（OpenCU）/);
    assert.match(webSrc, /AI 浏览器/);
    assert.match(webSrc, /扩展能力/);
    assert.match(webSrc, /已就绪/);
    assert.match(webSrc, /自动复用模型/);
    assert.match(webSrc, /experimental-web-toggle-opencu/);
    assert.match(webSrc, /experimental-web-toggle-aibrowser/);
    assert.match(webSrc, /experimental-web-jump-plugins/);
  });

  test("5. All Desktop Phase 2B files obey brand purity, zero emojis, zero raw /v1/assistant/ in TSX, and zero native controls", () => {
    const EMOJI_RE = /\p{Extended_Pictographic}/u;
    const FORBIDDEN_RE = /连接器|定时与连接|工具箱|配置|茶话会|社交账号|茶友|茶桌/u;
    const NATIVE_RE = /<(?:select|option)\b|<input\b[^>]*type=["'](?:checkbox|radio|range|color|date)["']|\bwindow\.(?:confirm|alert|prompt)\s*\(/;

    const files = [
      "src/lib/pluginZeroBurdenHelper.ts",
      "src/components/SdkPluginSettingsForm.tsx",
      "src/components/SdkPluginCenterSection.tsx",
      "src/components/PluginDynamicModelField.tsx",
      "src/views/settings/ActionChainPluginModal.tsx",
      "src/mobile/ExperimentalSettingsWeb.tsx",
    ];
    for (const rel of files) {
      const src = readDesktop(rel);
      assert.equal(EMOJI_RE.test(src), false, `${rel} must contain ZERO emojis`);
      assert.equal(FORBIDDEN_RE.test(src), false, `${rel} must contain ZERO forbidden wording`);
      assert.equal(NATIVE_RE.test(src), false, `${rel} must contain ZERO native OS controls`);
      if (rel.endsWith(".tsx")) {
        assert.equal(src.includes("/v1/assistant/"), false, `${rel} must never embed raw /v1/assistant/ paths`);
      }
    }
  });
});
