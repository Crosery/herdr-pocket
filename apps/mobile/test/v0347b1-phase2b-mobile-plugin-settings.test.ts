/**
 * Permanent deterministic regression suite for v0.3.47-beta.1 Phase 2B (Mobile):
 * 1. `resolvePluginAutoReuseState`, `resolvePluginRepairActionCta`, and `findPendingPluginRepairCta`
 *    covering top-level + `health`-level `inheritedFromAssistant` / `effectiveProviderLabel`,
 *    all 4 `repairAction` values (`configure_plugin`, `enable_dependency`, `enable_opencu`, `install_opencu`),
 *    default collapse vs custom override auto-expand.
 * 2. Real `renderToStaticMarkup` rendering of `MobileSdkPluginCenter` & `MobileSdkPluginDetailPage`
 *    verifying auto-reuse badge, collapsible `自定义模型与密钥（可选）`, default model hint, and 1-tap repair CTA.
 * 3. `ExperimentalSettingsScreen` strictly 4 top-level sections + `助理与团队` PocketSheet `核心能力` 1-tap switches.
 * 4. Brand purity (zero forbidden words), zero emojis, zero raw `/v1/assistant/` in TSX.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import React from "react";
import { getOfficialAssistantPluginMeta } from "../../../packages/protocol/src/index.ts";
import {
  MOBILE_PLUGIN_AUTO_REUSE_BADGE_BASE,
  MOBILE_PLUGIN_CUSTOM_SECTION_TITLE,
  MOBILE_PLUGIN_DEFAULT_MODEL_HINT,
  buildPluginFetchModelsPayload,
  buildPluginTestDraftPayload,
  computeAssistantPrimaryModelSignature,
  findPendingPluginRepairCta,
  resolvePluginAutoReuseState,
  resolvePluginRepairActionCta,
} from "../src/lib/mobilePluginZeroBurdenHelper.ts";
import {
  MOBILE_ROOT,
  installMobileTsxHooks,
  nodeFs,
  nodePath,
  renderToStaticMarkup,
} from "./_tsxRenderHelper.mjs";

const storeState = { server: "demo://herdr-pocket" };
const STUBS: Record<string, string> = {
  "react-native": `
    import React from "react";
    export const Platform = { OS: "ios" };
    export const View = ({ children, testID, style }) =>
      React.createElement("div", { "data-rn": "View", "data-testid": testID, "data-display": style?.display || "" }, children);
    export const ScrollView = ({ children, testID }) => React.createElement("div", { "data-rn": "ScrollView", "data-testid": testID }, children);
    export const Pressable = ({ children, testID, accessibilityLabel, accessibilityState }) =>
      React.createElement(
        "button",
        {
          type: "button",
          "data-rn": "Pressable",
          "data-testid": testID,
          "aria-label": accessibilityLabel,
          "aria-expanded": accessibilityState?.expanded === undefined ? undefined : String(accessibilityState.expanded),
        },
        typeof children === "function" ? children({ pressed: false }) : children,
      );
    export default { Platform, View, ScrollView, Pressable };
  `,
  "react-native-paper": `
    import React from "react";
    export const Text = ({ children, testID }) => React.createElement("span", { "data-rn": "Text", "data-testid": testID }, children);
  `,
  "@expo/vector-icons": `
    import React from "react";
    export const MaterialCommunityIcons = ({ name }) => React.createElement("i", { "data-icon": name });
  `,
  "./store": `export const useSettings = { getState: () => globalThis.__hpPhase2bMobStore };`,
  "./auth": "export async function loadToken() { return 'tok-demo'; }",
  "./mock": `export function isMockServer(s) { return typeof s === "string" && s.startsWith("demo://"); }`,
};

(globalThis as Record<string, unknown>).__hpPhase2bMobStore = storeState;

installMobileTsxHooks({
  namespace: "hp-phase2b-mob-plugin-settings",
  stubs: STUBS,
  transpileTs: true,
  stripBinaryRequires: true,
});

const { MobileSdkPluginCenter, MobileSdkPluginDetailPage } = await import("../src/components/MobileSdkPluginCenter.tsx");

const LIGHT_PALETTE = {
  ink: "#111827",
  muted: "#52525B",
  primary: "#E11D6D",
  onPrimary: "#FFFFFF",
  divider: "#E5E7EB",
  surface: "#FFFFFF",
  surface2: "#F8F9FA",
  accentText: "#BE185D",
  accentContainer: "#FFF1F5",
};

const readMobile = (rel: string) => nodeFs.readFileSync(nodePath.join(MOBILE_ROOT, rel), "utf8");

describe("v0.3.47-beta.1 Phase 2B: Mobile Plugin Zero-Burden & Experimental Settings", () => {
  test("1. resolvePluginAutoReuseState & resolvePluginRepairActionCta handle all inheritance, override, and repair contracts", () => {
    const imageGen = getOfficialAssistantPluginMeta("image-gen")!;
    const emptyRes = resolvePluginAutoReuseState(undefined, imageGen.configFields);
    assert.equal(emptyRes.autoReusing, true);
    assert.equal(emptyRes.hasCustomOverride, false);
    assert.equal(emptyRes.expanded, false);
    assert.equal(emptyRes.badgeLabel, MOBILE_PLUGIN_AUTO_REUSE_BADGE_BASE);
    assert.deepEqual(emptyRes.advancedFieldKeys, ["provider", "baseUrl", "apiKey", "model"]);

    const inheritedTop = resolvePluginAutoReuseState(
      { values: {}, secrets: {}, inheritedFromAssistant: true, effectiveProviderLabel: "OpenAI" },
      imageGen.configFields,
    );
    assert.equal(inheritedTop.autoReusing, true);
    assert.equal(inheritedTop.badgeLabel, "已自动复用小羊模型（OpenAI）· 开箱即用");

    const inheritedHealth = resolvePluginAutoReuseState(
      {
        values: {},
        secrets: {},
        health: { ok: true, state: "ready", message: "就绪", inheritedFromAssistant: true, effectiveProviderLabel: "Claude" },
      },
      imageGen.configFields,
    );
    assert.equal(inheritedHealth.autoReusing, true);
    assert.equal(inheritedHealth.badgeLabel, "已自动复用小羊模型（Claude）· 开箱即用");

    const overridden = resolvePluginAutoReuseState(
      { values: { baseUrl: "https://api.example.com/v1" }, secrets: { apiKey: { set: true, hint: "3344" } } },
      imageGen.configFields,
    );
    assert.equal(overridden.hasCustomOverride, true);
    assert.equal(overridden.autoReusing, false);
    assert.equal(overridden.expanded, true);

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

    const pending = findPendingPluginRepairCta({
      "image-gen": { values: {}, secrets: {}, health: { ok: false, state: "needs_config", message: "需开启", repairAction: "enable_opencu" } },
    });
    assert.equal(pending?.action, "enable_opencu");

    // Empty draft on test & fetch-models while auto-reusing with SDK defaults only
    const inheritedCfg = {
      values: { provider: "openai_compat", model: "gpt-image-1" },
      secrets: { apiKey: { set: false, hint: null } },
      inheritedFromAssistant: true,
      effectiveProviderLabel: "OpenAI",
    };
    const defaultDraft = {
      values: { provider: "openai_compat", baseUrl: "", model: "gpt-image-1" },
      secrets: {},
    };
    assert.equal(buildPluginTestDraftPayload(imageGen.configFields, inheritedCfg, defaultDraft), undefined);
    assert.deepEqual(
      buildPluginFetchModelsPayload(imageGen.configFields, inheritedCfg, defaultDraft.values, defaultDraft.secrets),
      { force: true },
    );

    const editedDraft = {
      values: { provider: "openai_compat", baseUrl: "https://custom.example.com/v1", model: "flux-1.1-pro" },
      secrets: { apiKey: "sk-mob" },
    };
    assert.deepEqual(buildPluginTestDraftPayload(imageGen.configFields, inheritedCfg, editedDraft), {
      values: { provider: "openai_compat", baseUrl: "https://custom.example.com/v1", model: "flux-1.1-pro" },
      secrets: { apiKey: "sk-mob" },
    });
    assert.deepEqual(
      buildPluginFetchModelsPayload(imageGen.configFields, inheritedCfg, editedDraft.values, editedDraft.secrets),
      {
        values: { provider: "openai_compat", baseUrl: "https://custom.example.com/v1", model: "flux-1.1-pro" },
        secrets: { apiKey: "sk-mob" },
        force: true,
      },
    );

    // Primary model signature updates when model or acp.model changes
    const s1 = computeAssistantPrimaryModelSignature("gpt-4.1", { rev: 1, models: [{ provider: "openai", model: "gpt-4.1" }] });
    const s2 = computeAssistantPrimaryModelSignature("gpt-4.1", { rev: 2, executionMode: "acp", acp: { harness: "codex", model: "o3" } });
    assert.notEqual(s1, s2);

    const mobCenterSrc = readMobile("src/components/MobileSdkPluginCenter.tsx");
    assert.match(mobCenterSrc, /buildPluginTestDraftPayload/);
    assert.match(mobCenterSrc, /onRefreshPluginConfigs/);
    const mobDynSrc = readMobile("src/components/MobilePluginDynamicModelField.tsx");
    assert.match(mobDynSrc, /buildPluginFetchModelsPayload/);
  });

  test("2. MobileSdkPluginDetailPage & MobileSdkPluginCenter render auto-reuse badge, collapsed advanced section, default model hint, and repair CTA", () => {
    const imageGen = getOfficialAssistantPluginMeta("image-gen")!;
    const defaultHtml = renderToStaticMarkup(
      React.createElement(MobileSdkPluginDetailPage, {
        palette: LIGHT_PALETTE,
        entry: imageGen,
        plugins: { "image-gen": true },
        pluginConfigs: {
          "image-gen": {
            values: {},
            secrets: {},
            health: {
              ok: true,
              state: "ready",
              message: "已复用",
              inheritedFromAssistant: true,
              effectiveProviderLabel: "Gemini",
              repairAction: "enable_dependency",
              dependencyId: "image-gen",
            },
          } as never,
        },
        onBack: () => {},
        onTogglePlugin: () => {},
      }),
    );

    assert.ok(defaultHtml.includes("已自动复用小羊模型（Gemini）· 开箱即用"));
    assert.ok(defaultHtml.includes(MOBILE_PLUGIN_CUSTOM_SECTION_TITLE));
    assert.ok(defaultHtml.includes(MOBILE_PLUGIN_DEFAULT_MODEL_HINT));
    assert.ok(defaultHtml.includes('data-testid="mobile-sdk-advanced-toggle-image-gen"'));
    assert.ok(defaultHtml.includes('aria-expanded="false"'));
    assert.ok(defaultHtml.includes('data-testid="mobile-sdk-advanced-body-image-gen" data-display="none"'));
    assert.ok(defaultHtml.includes('data-testid="mobile-sdk-repair-btn-image-gen"'));
    assert.ok(defaultHtml.includes("一键启用「AI 生图」"));

    // Custom override expands advanced section automatically
    const customHtml = renderToStaticMarkup(
      React.createElement(MobileSdkPluginDetailPage, {
        palette: LIGHT_PALETTE,
        entry: imageGen,
        plugins: { "image-gen": true },
        pluginConfigs: {
          "image-gen": {
            values: { baseUrl: "https://api.example.com/v1" },
            secrets: { apiKey: { set: true, hint: "8899" } },
          },
        },
        onBack: () => {},
        onTogglePlugin: () => {},
      }),
    );
    assert.ok(customHtml.includes('aria-expanded="true"'));
    assert.ok(customHtml.includes('data-testid="mobile-sdk-advanced-body-image-gen" data-display="flex"'));
    assert.equal(customHtml.includes('data-testid="mobile-sdk-auto-reuse-banner-image-gen"'), false);

    // Center list renders auto-reuse badge
    const centerHtml = renderToStaticMarkup(
      React.createElement(MobileSdkPluginCenter, {
        palette: LIGHT_PALETTE,
        plugins: { "image-gen": true },
        onTogglePlugin: () => {},
      }),
    );
    assert.ok(centerHtml.includes('data-testid="mobile-sdk-auto-reuse-badge-image-gen"'));
    assert.ok(centerHtml.includes(MOBILE_PLUGIN_AUTO_REUSE_BADGE_BASE));
  });

  test("3. ExperimentalSettingsScreen preserves strictly 4 top-level sections and exposes 1-tap 核心能力 inside 助理与团队 PocketSheet", () => {
    const src = readMobile("src/components/experimental/ExperimentalSettingsScreen.tsx");
    assert.match(src, /id:\s*"computers",\s*title:\s*"电脑与连接"/);
    assert.match(src, /id:\s*"appearance_alerts",\s*title:\s*"外观与提醒"/);
    assert.match(src, /id:\s*"chat_assistant",\s*title:\s*"对话与助理"/);
    assert.match(src, /id:\s*"about_diagnostics",\s*title:\s*"关于与诊断"/);
    assert.match(src, /testID="experimental-settings-core-capabilities"/);
    assert.match(src, /核心能力/);
    assert.match(src, /桌面操控（OpenCU）/);
    assert.match(src, /AI 浏览器/);
    assert.match(src, /扩展能力/);
    assert.match(src, /experimental-cap-status-opencu/);
    assert.match(src, /experimental-cap-status-aibrowser/);
    assert.match(src, /experimental-cap-status-plugins/);
    assert.match(src, /自动复用模型/);
    assert.match(src, /\/assistant-config\/plugins/);
  });

  test("4. All Mobile Phase 2B files obey brand purity, zero emojis, zero hardcoded hex colors in new modules, and zero raw /v1/assistant/ in TSX", () => {
    const EMOJI_RE = /\p{Extended_Pictographic}/u;
    const FORBIDDEN_RE = /连接器|定时与连接|工具箱|配置|茶话会|社交账号|茶友|茶桌/u;
    const HEX_COLOR_RE = /#[0-9a-fA-F]{3,8}\b/;

    const allFiles = [
      "src/lib/mobilePluginZeroBurdenHelper.ts",
      "src/components/MobileSdkPluginSettingsForm.tsx",
      "src/components/MobileSdkPluginCenter.tsx",
      "src/components/MobilePluginDynamicModelField.tsx",
      "src/components/experimental/ExperimentalSettingsScreen.tsx",
    ];
    for (const rel of allFiles) {
      const src = readMobile(rel);
      assert.equal(EMOJI_RE.test(src), false, `${rel} must contain ZERO emojis`);
      assert.equal(FORBIDDEN_RE.test(src), false, `${rel} must contain ZERO forbidden wording`);
      if (rel.endsWith(".tsx")) {
        assert.equal(src.includes("/v1/assistant/"), false, `${rel} must never embed raw /v1/assistant/ paths`);
      }
    }

    for (const rel of [
      "src/lib/mobilePluginZeroBurdenHelper.ts",
      "src/components/MobileSdkPluginSettingsForm.tsx",
      "src/components/MobilePluginDynamicModelField.tsx",
      "src/components/experimental/ExperimentalSettingsScreen.tsx",
    ]) {
      const src = readMobile(rel);
      assert.equal(HEX_COLOR_RE.test(src), false, `${rel} must use Palette tokens with ZERO hardcoded hex colors`);
    }
  });
});
