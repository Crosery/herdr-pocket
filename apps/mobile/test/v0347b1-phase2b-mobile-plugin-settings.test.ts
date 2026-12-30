/**
 * Permanent deterministic regression suite for v0.3.47-beta.1 Phase 2B (Mobile):
 * 1. `resolvePluginAutoReuseState`, `resolvePluginRepairActionCta`, `findPendingPluginRepairCta`,
 *    `buildPluginTestDraftPayload`, `buildPluginFetchModelsPayload`, and `computeAssistantPrimaryModelSignature`
 *    covering top-level + `health`-level `inheritedFromAssistant` / `effectiveProviderLabel`,
 *    all 4 `repairAction` values (`configure_plugin`, `enable_dependency`, `enable_opencu`, `install_opencu`),
 *    and default collapse vs custom override auto-expand.
 * 2. Real compiled interactive rendering (`createInteractiveReactHost` + `host.render`) of
 *    `MobileSdkPluginCenter`, `MobileSdkPluginDetailPage`, `MobileSdkPluginSettingsForm`, and
 *    `MobilePluginDynamicModelField` across Light & Dark themes — verifying auto-reuse badge,
 *    collapsible `自定义模型与密钥（可选）`, default model hint, 1-tap repair CTA, zero-leak draft test/fetch payloads,
 *    and `onRefreshPluginConfigs` reaction to `assistantModelSig`.
 * 3. Real compiled interactive rendering of `ExperimentalSettingsScreen` across Light & Dark themes —
 *    strictly 4 top-level sections + opening `助理与团队` PocketSheet + toggling 1-tap `核心能力` switches
 *    (`桌面操控（OpenCU）`, `AI 浏览器`, `扩展能力`).
 * 4. Rendered brand purity (zero forbidden words), zero emojis, and zero leaked `/v1/assistant/` strings
 *    across Light & Dark UI trees.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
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
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandMiddlewareSource,
  createVirtualZustandSource,
  findNodes,
  flattenStyle,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_PHASE2B_MOB_PLUGINS_HOST__";
const ASYNC_KEY = "__HP_PHASE2B_MOB_PLUGINS_ASYNC__";
const ROUTER_LOG_KEY = "__HP_PHASE2B_MOB_PLUGINS_ROUTER__";
const host = createInteractiveReactHost();
const asyncStore = new Map<string, string>();
const routerLog: Array<{ method: string; target: unknown }> = [];

const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[ASYNC_KEY] = asyncStore;
g[ROUTER_LOG_KEY] = routerLog;

installMobileTsxHooks({
  namespace: "hp-phase2b-mob-plugin-settings",
  transpileTs: true,
  stripBinaryRequires: true,
  resolveOverride(specifier) {
    if (specifier.endsWith("modules/pocket-native")) {
      return { url: "virtual-hp-phase2b-mob-plugin-settings:pocket-native", shortCircuit: true };
    }
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "pocket-native": "export const PocketNative = null; export const PocketAnimatedImageView = null;",
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const ScrollView = makeHost("ScrollView");
      export const Pressable = makeHost("Pressable");
      export const TextInput = makeHost("TextInput");
      export const Text = makeHost("Text");
      export const Platform = { OS: "ios", Version: 18, select: (m) => m.ios ?? m.default, constants: {} };
      export const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s, flatten: (s) => s };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
      export function useWindowDimensions() { return { width: 390, height: 844 }; }
      export const Linking = { openURL: async () => true, canOpenURL: async () => true };
      export const PermissionsAndroid = { PERMISSIONS: { POST_NOTIFICATIONS: "POST_NOTIFICATIONS", RECORD_AUDIO: "RECORD_AUDIO" }, RESULTS: { GRANTED: "granted" }, request: async () => "granted" };
      export const AccessibilityInfo = { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) };
      export default { Platform, View, ScrollView, Pressable, TextInput, Text, StyleSheet, Dimensions };
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export function Text(props) { return createElement("Text", props, props?.children); }
    `,
    "react-native-safe-area-context": `
      export function useSafeAreaInsets() { return { top: 47, bottom: 34, left: 0, right: 0 }; }
    `,
    "@expo/vector-icons": `
      import { createElement } from "react";
      export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }
    `,
    "expo-router": `
      export const router = {
        push(t) { globalThis.${ROUTER_LOG_KEY}.push({ method: "push", target: t }); },
        replace(t) { globalThis.${ROUTER_LOG_KEY}.push({ method: "replace", target: t }); },
        back() { globalThis.${ROUTER_LOG_KEY}.push({ method: "back", target: null }); },
        navigate(t) { globalThis.${ROUTER_LOG_KEY}.push({ method: "navigate", target: t }); },
        canGoBack() { return true; },
        setParams() {},
      };
      export function useFocusEffect() {}
      export function useIsFocused() { return true; }
      export function useLocalSearchParams() { return {}; }
    `,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t };`,
    "@react-native-async-storage/async-storage": `
      export default {
        async getItem(k) { return globalThis.${ASYNC_KEY}.get(k) ?? null; },
        async setItem(k, v) { globalThis.${ASYNC_KEY}.set(k, String(v)); },
        async removeItem(k) { globalThis.${ASYNC_KEY}.delete(k); },
      };
    `,
    "expo-secure-store": `
      export async function getItemAsync() { return "tok-demo"; }
      export async function setItemAsync() {}
      export async function deleteItemAsync() {}
    `,
    "expo-constants": `export default { expoConfig: { version: "0.3.47-beta.1" }, nativeAppVersion: "0.3.47-beta.1" };`,
    "expo-crypto": `
      export async function getRandomBytesAsync(n) { return new Uint8Array(n); }
      export async function digestStringAsync() { return "0".repeat(64); }
      export const CryptoDigestAlgorithm = { SHA256: "SHA-256" };
    `,
    expo: `export function requireOptionalNativeModule() { return null; } export function requireNativeView() { return null; }`,
    "../pocket": `
      import { createElement } from "react";
      export function PocketSheet(props) {
        if (!props.visible) return null;
        return createElement(
          "PocketSheet",
          props,
          props.title ? createElement("Text", null, props.title) : null,
          props.sub ? createElement("Text", null, props.sub) : null,
          props.children,
        );
      }
      export function PocketDialog(props) {
        if (!props.visible) return null;
        return createElement("PocketDialog", props, props.title ? createElement("Text", null, props.title) : null, props.body ? createElement("Text", null, props.body) : null, props.children);
      }
      export function PocketButton(props) {
        return createElement("Pressable", { accessibilityRole: "button", onPress: props.onPress, disabled: props.disabled }, createElement("Text", null, props.children));
      }
      export function PocketSegmented(props) {
        return createElement(
          "PocketSegmented",
          props,
          (props.segments || []).map((s) =>
            createElement("Pressable", { key: s.value, accessibilityRole: "tab", accessibilityLabel: s.label, onPress: () => props.onChange?.(s.value) }, createElement("Text", null, s.label)),
          ),
        );
      }
      export function PocketSpinner(props) { return createElement("PocketSpinner", props); }
    `,
    "../rows": `
      import { createElement } from "react";
      export function Row(props) {
        return createElement(
          "Row",
          props,
          createElement("Pressable", { accessibilityRole: "button", accessibilityLabel: props.title, onPress: props.onPress, disabled: props.dim },
            props.title ? createElement("Text", null, props.title) : null,
            props.sub ? createElement("Text", null, props.sub) : null,
          ),
          props.right,
          props.children,
        );
      }
      export function RowDivider() { return null; }
      export function Toggle(props) {
        return createElement("Toggle", {
          accessibilityRole: "switch",
          accessibilityLabel: props.label,
          accessibilityState: { checked: Boolean(props.value), disabled: Boolean(props.disabled) },
          value: Boolean(props.value),
          disabled: Boolean(props.disabled),
          onChange: props.onChange,
          onPress: () => { if (!props.disabled) props.onChange?.(!props.value); },
        });
      }
    `,
    "../ui": `
      import { createElement } from "react";
      export function Card(props) { return createElement("Card", props, props.children); }
      export function HarnessAvatar(props) { return createElement("HarnessAvatar", props); }
      export function PageBackground(props) { return createElement("PageBackground", props, props.children); }
      export function PageTitle(props) { return createElement("PageTitle", props, props.children, props.sub ? createElement("Text", null, props.sub) : null); }
      export function SectionHeader(props) { return createElement("SectionHeader", props, createElement("Text", null, props.title)); }
    `,
    "../HostMetricsSheet": `export function HostMetricsSheet() { return null; }`,
    "../HostToolsSheet": `export function HostToolsSheet() { return null; }`,
    "../MobilePortalModal": `export function MobilePortalModal() { return null; }`,
    "../MobileLivingCompanion": `export function CompanionPickerSheet() { return null; }`,
    "../StatusIndicatorGlyph": `export function StatusIndicatorSkinPickerSheet() { return null; }`,
    "../../theme/theme": `
      import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}";
      export function usePalette() { return makePalette(globalThis.${HOST_KEY}.isDark()); }
    `,
    "../../lib/relay": `export async function call() { return { ok: true }; } export function pingNow() {}`,
    "../../lib/alerts": `export const alertsInBackground = true; export const alertsSupported = true; export async function askNotificationPermission() {} export function useAlerts() { return { connected: true, notificationsAllowed: true, batteryUnrestricted: true }; }`,
    "../../lib/update": `export const updatesSupported = true; export function currentVersion() { return "0.3.47-beta.1"; } export async function checkForUpdate() {} export async function downloadUpdate() {} export async function installUpdate() {} export function useNewRelease() { return null; } export function useUpdate() { return { phase: "idle", progress: 0, note: null, conflict: null }; }`,
    "../../lib/voice": `export const voiceprintSupported = true; export function syncNativeVoice() {}`,
    "../../lib/session": `export async function signOut() {}`,
  },
});

const { makePalette } = await import("../src/theme/tokens.ts");
const storeMod = await import("../src/lib/store.ts");
const extensionsMod = await import("../src/lib/extensions.ts");
const assistantMod = await import("../src/lib/assistant.ts");
const { MobileSdkPluginCenter, MobileSdkPluginDetailPage } = await import("../src/components/MobileSdkPluginCenter.tsx");
const { MobileSdkPluginSettingsForm } = await import("../src/components/MobileSdkPluginSettingsForm.tsx");
const { MobilePluginDynamicModelField } = await import("../src/components/MobilePluginDynamicModelField.tsx");
const {
  EXPERIMENTAL_SETTINGS_SECTIONS,
  ExperimentalSettingsScreen,
} = await import("../src/components/experimental/ExperimentalSettingsScreen.tsx");

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const FORBIDDEN_RE = /连接器|定时与连接|工具箱|配置|茶话会|社交账号|茶友|茶桌/u;

async function flushMicrotasks(): Promise<void> {
  await new Promise((r) => setTimeout(r, 20));
}

describe("v0.3.47-beta.1 Phase 2B: Mobile Plugin Zero-Burden & Experimental Settings", () => {
  test("1. resolvePluginAutoReuseState, repair CTAs, and zero-leak draft payload builders handle all contracts", () => {
    const imageGen = getOfficialAssistantPluginMeta("image-gen")!;
    const emptyRes = resolvePluginAutoReuseState(undefined, imageGen.configFields);
    assert.equal(emptyRes.autoReusing, false);
    assert.equal(emptyRes.readinessState, "unconfigured");
    assert.equal(emptyRes.hasCustomOverride, false);
    assert.equal(emptyRes.expanded, true);
    assert.deepEqual(emptyRes.advancedFieldKeys, ["provider", "baseUrl", "apiKey", "model"]);

    const inheritedTop = resolvePluginAutoReuseState(
      { values: {}, secrets: {}, inheritedFromAssistant: true, effectiveProviderLabel: "OpenAI" },
      imageGen.configFields,
    );
    assert.equal(inheritedTop.autoReusing, true);
    assert.equal(inheritedTop.badgeLabel, "已复用（OpenAI）· 待测试");

    const inheritedHealth = resolvePluginAutoReuseState(
      {
        values: {},
        secrets: {},
        health: { ok: true, state: "ready", message: "就绪", inheritedFromAssistant: true, effectiveProviderLabel: "Claude" },
      },
      imageGen.configFields,
    );
    assert.equal(inheritedHealth.autoReusing, true);
    assert.equal(inheritedHealth.badgeLabel, "已复用（Claude）· 待测试");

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

    const s1 = computeAssistantPrimaryModelSignature("gpt-4.1", { rev: 1, models: [{ provider: "openai", model: "gpt-4.1" }] });
    const s2 = computeAssistantPrimaryModelSignature("gpt-4.1", { rev: 2, executionMode: "acp", acp: { harness: "codex", model: "o3" } });
    assert.notEqual(s1, s2);
  });

  test("2. MobileSdkPluginCenter, MobileSdkPluginDetailPage & MobileSdkPluginSettingsForm interactively handle auto-reuse, collapse/expand, repair CTA, zero-leak test draft, and config refresh across Light & Dark", async () => {
    storeMod.useSettings.setState({ server: "demo://herdr-pocket" });
    const imageGen = getOfficialAssistantPluginMeta("image-gen")!;
    const RenderDetail = MobileSdkPluginDetailPage as unknown as (props: Record<string, unknown>) => unknown;
    const RenderCenter = MobileSdkPluginCenter as unknown as (props: Record<string, unknown>) => unknown;
    const RenderForm = MobileSdkPluginSettingsForm as unknown as (props: Record<string, unknown>) => unknown;

    for (const dark of [false, true]) {
      const palette = makePalette(dark);
      const toggled: Array<{ id: string; next: boolean }> = [];
      const testedDrafts: Array<{ pluginId: string; draft: unknown }> = [];
      let refreshCount = 0;

      // (a) Detail page in inherited auto-reuse mode
      host.reset();
      host.setDark(dark);
      const detailProps = {
        palette,
        entry: imageGen,
        plugins: { "image-gen": true },
        pluginConfigs: {
          "image-gen": {
            values: { provider: "openai_compat", model: "gpt-image-1" },
            secrets: { apiKey: { set: false, hint: null } },
            health: {
              ok: true,
              state: "ready",
              message: "已复用",
              inheritedFromAssistant: true,
              effectiveProviderLabel: "Gemini",
              repairAction: "enable_dependency",
              dependencyId: "image-gen",
            },
          },
        },
        assistantModelSig: "sig-v1",
        onRefreshPluginConfigs: async () => {
          refreshCount += 1;
          return undefined;
        },
        onBack: () => {},
        onTogglePlugin: (id: string, next: boolean) => { toggled.push({ id, next }); },
        onTestPluginConfig: async (pluginId: string, draft?: unknown) => {
          testedDrafts.push({ pluginId, draft });
          return { ok: true, state: "ready", message: "复用测试成功" };
        },
      };

      const defaultTree = host.render(RenderDetail, detailProps);
      host.flushEffects();
      await flushMicrotasks();
      assert.equal(refreshCount, 1, "mounting DetailPage must trigger onRefreshPluginConfigs");

      const defaultText = collectText(defaultTree);
      assert.ok(defaultText.includes("已复用（Gemini）· 待测试"));
      assert.ok(defaultText.includes(MOBILE_PLUGIN_CUSTOM_SECTION_TITLE));
      assert.ok(defaultText.includes(MOBILE_PLUGIN_DEFAULT_MODEL_HINT));
      assert.ok(defaultText.includes("一键启用「AI 生图」"));
      assert.equal(EMOJI_RE.test(defaultText), false);
      assert.equal(FORBIDDEN_RE.test(defaultText), false);
      assert.equal(defaultText.includes("/v1/assistant/"), false);

      const advToggle = findNodes(defaultTree, (n) => n.props.testID === "mobile-sdk-advanced-toggle-image-gen")[0];
      assert.ok(advToggle);
      assert.equal((advToggle.props.accessibilityState as { expanded?: boolean })?.expanded, false);
      const advBody = findNodes(defaultTree, (n) => n.props.testID === "mobile-sdk-advanced-body-image-gen")[0];
      assert.equal(flattenStyle(advBody?.props.style).display, "none");

      // Interactively expand advanced custom section
      (advToggle.props.onPress as () => void)();
      const expandedTree = host.render(RenderDetail, detailProps);
      const expandedToggle = findNodes(expandedTree, (n) => n.props.testID === "mobile-sdk-advanced-toggle-image-gen")[0];
      assert.equal((expandedToggle?.props.accessibilityState as { expanded?: boolean })?.expanded, true);
      const expandedBody = findNodes(expandedTree, (n) => n.props.testID === "mobile-sdk-advanced-body-image-gen")[0];
      assert.equal(flattenStyle(expandedBody?.props.style).display, "flex");

      // Interactively click repair CTA -> calls onTogglePlugin("image-gen", true)
      const repairBtn = findNodes(expandedTree, (n) => n.props.testID === "mobile-sdk-repair-btn-image-gen")[0];
      assert.ok(repairBtn);
      (repairBtn.props.onPress as () => void)();
      assert.deepEqual(toggled[0], { id: "image-gen", next: true });

      // Interactively click Test button while auto-reusing with SDK defaults -> draft MUST be undefined (uses buildPluginTestDraftPayload)
      const testBtn = findNodes(expandedTree, (n) => n.props.testID === "mobile-sdk-test-btn-image-gen")[0];
      assert.ok(testBtn);
      (testBtn.props.onPress as () => void)();
      await flushMicrotasks();
      assert.deepEqual(testedDrafts, [{ pluginId: "image-gen", draft: undefined }]);

      // Changing assistantModelSig triggers onRefreshPluginConfigs again
      host.render(RenderDetail, { ...detailProps, assistantModelSig: "sig-v2" });
      host.flushEffects();
      await flushMicrotasks();
      assert.equal(refreshCount, 2, "updating assistantModelSig must refresh plugin configs");

      // (b) Custom override auto-expands MobileSdkPluginSettingsForm & hides auto-reuse banner
      host.reset();
      host.setDark(dark);
      const customTree = host.render(RenderForm, {
        palette,
        entry: imageGen,
        savedCfg: {
          values: { baseUrl: "https://api.example.com/v1" },
          secrets: { apiKey: { set: true, hint: "8899" } },
        },
        draft: { values: { baseUrl: "https://api.example.com/v1" }, secrets: {} },
        saving: false,
        testing: false,
        hasSaveHandler: true,
        hasTestHandler: true,
        onSetField: () => {},
        onSetSecret: () => {},
        onClearSecret: () => {},
        onSave: () => {},
        onTest: () => {},
      });
      const customToggle = findNodes(customTree, (n) => n.props.testID === "mobile-sdk-advanced-toggle-image-gen")[0];
      assert.equal((customToggle?.props.accessibilityState as { expanded?: boolean })?.expanded, true);
      const customBody = findNodes(customTree, (n) => n.props.testID === "mobile-sdk-advanced-body-image-gen")[0];
      assert.equal(flattenStyle(customBody?.props.style).display, "flex");
      const customText = collectText(customTree);
      assert.equal(customText.includes("已自动复用"), false);
      assert.ok(customText.includes("参数已填"));

      // (c) Center list renders auto-reuse badge when plugin genuinely inherits assistant model & tapping opens detail page
      host.reset();
      host.setDark(dark);
      let centerRefresh = 0;
      const centerProps = {
        palette,
        layout: "gallery",
        plugins: { "image-gen": true },
        pluginConfigs: {
          "image-gen": {
            values: {},
            secrets: {},
            inheritedFromAssistant: true,
          },
        },
        assistantModelSig: "sig-center-1",
        onRefreshPluginConfigs: async () => { centerRefresh += 1; },
        onTogglePlugin: () => {},
      };
      const centerTree = host.render(RenderCenter, centerProps);
      host.flushEffects();
      await flushMicrotasks();
      assert.equal(centerRefresh, 1);
      assert.equal(findNodes(centerTree, (n) => n.props.testID === "mobile-sdk-auto-reuse-badge-image-gen").length, 1);
      const centerText = collectText(centerTree);
      assert.ok(centerText.includes("复用主模型") || centerText.includes(MOBILE_PLUGIN_AUTO_REUSE_BADGE_BASE));
      assert.equal(EMOJI_RE.test(centerText), false);
      assert.equal(FORBIDDEN_RE.test(centerText), false);
      assert.equal(centerText.includes("/v1/assistant/"), false);

      // Click card to open standalone detail page
      const openBtn = findNodes(centerTree, (n) => n.props.testID === "mobile-sdk-params-btn-image-gen")[0];
      assert.ok(openBtn);
      (openBtn.props.onPress as () => void)();
      const openedDetail = host.render(RenderCenter, centerProps);
      assert.equal(findNodes(openedDetail, (n) => n.props.testID === "mobile-sdk-plugin-detail-page").length, 1);
    }
  });

  test("3. MobilePluginDynamicModelField sends { force: true } via buildPluginFetchModelsPayload when auto-reusing and supports selecting/resetting upstream models across Light & Dark", async () => {
    const imageGen = getOfficialAssistantPluginMeta("image-gen")!;
    const modelField = imageGen.configFields!.find((f) => f.dynamicModels)!;
    const RenderDyn = MobilePluginDynamicModelField as unknown as (props: Record<string, unknown>) => unknown;

    storeMod.useSettings.setState({ server: "https://pocket.example.com" });
    const postPayloads: unknown[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "GET" && url.includes("/models")) {
        return new Response(JSON.stringify({ pluginId: "image-gen", catalog: null, profiles: [], usage: [] }), { status: 200 });
      }
      if (method === "POST" && url.includes("/models")) {
        postPayloads.push(init?.body ? JSON.parse(String(init.body)) : undefined);
        return new Response(
          JSON.stringify({
            pluginId: "image-gen",
            catalog: {
              pluginId: "image-gen",
              provider: "openai_compat",
              endpointFingerprint: "fp-1",
              fetchedAt: 1_000,
              nextRefreshAt: 99_000,
              models: [
                { id: "gpt-image-1", label: "gpt-image-1", modality: "image", modalityMatch: true },
                { id: "flux-1.1-pro", label: "flux-1.1-pro", modality: "image", modalityMatch: true },
              ],
            },
            profiles: [],
            usage: [],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    try {
      for (const dark of [false, true]) {
        postPayloads.length = 0;
        const selectedChanges: string[] = [];
        const palette = makePalette(dark);

        host.reset();
        host.setDark(dark);
        const propsAuto = {
          palette,
          entry: imageGen,
          field: modelField,
          value: "gpt-image-1",
          draftValues: { provider: "openai_compat", baseUrl: "", model: "gpt-image-1" },
          draftSecrets: {},
          savedConfig: {
            values: { provider: "openai_compat", model: "gpt-image-1" },
            secrets: { apiKey: { set: false, hint: null } },
            inheritedFromAssistant: true,
            effectiveProviderLabel: "OpenAI",
          },
          autoReusing: true,
          effectiveProviderLabel: "OpenAI",
          onChange: (next: string) => { selectedChanges.push(next); },
        };
        const tree1 = host.render(RenderDyn, propsAuto);
        host.flushEffects();
        await flushMicrotasks();

        const hintText = collectText(tree1);
        assert.ok(hintText.includes(`${MOBILE_PLUGIN_DEFAULT_MODEL_HINT}（OpenAI）`));
        assert.equal(EMOJI_RE.test(hintText), false);
        assert.equal(FORBIDDEN_RE.test(hintText), false);

        // Tap "拉取模型" while auto-reusing with SDK defaults -> MUST send strictly { force: true }
        const fetchBtn = findNodes(tree1, (n) => n.props.testID === "mobile-plugin-fetch-models-btn")[0];
        assert.ok(fetchBtn);
        (fetchBtn.props.onPress as () => void)();
        await flushMicrotasks();
        assert.deepEqual(postPayloads, [{ force: true }]);

        // Re-render to see fetched upstream model options and select flux-1.1-pro
        const treeAfterFetch = host.render(RenderDyn, propsAuto);
        const fluxOpt = findNodes(treeAfterFetch, (n) => n.props.testID === "mobile-plugin-model-opt-flux-1.1-pro")[0];
        assert.ok(fluxOpt, "expected fetched upstream model option flux-1.1-pro");
        (fluxOpt.props.onPress as () => void)();
        assert.deepEqual(selectedChanges, ["flux-1.1-pro"]);

        // Render with custom override value + tap "恢复默认复用" -> calls onChange("")
        const customTree = host.render(RenderDyn, {
          ...propsAuto,
          value: "flux-1.1-pro",
          draftValues: { provider: "openai_compat", baseUrl: "https://custom.example.com/v1", model: "flux-1.1-pro" },
          draftSecrets: { apiKey: "sk-custom" },
          autoReusing: false,
        });
        const customFetchBtn = findNodes(customTree, (n) => n.props.testID === "mobile-plugin-fetch-models-btn")[0];
        (customFetchBtn!.props.onPress as () => void)();
        await flushMicrotasks();
        assert.deepEqual(postPayloads[1], {
          values: { provider: "openai_compat", baseUrl: "https://custom.example.com/v1", model: "flux-1.1-pro" },
          secrets: { apiKey: "sk-custom" },
          force: true,
        });

        const resetBtn = findNodes(customTree, (n) => n.props.testID === "mobile-plugin-model-reset-default-image-gen")[0];
        assert.ok(resetBtn);
        (resetBtn.props.onPress as () => void)();
        assert.equal(selectedChanges[selectedChanges.length - 1], "");
      }
    } finally {
      globalThis.fetch = origFetch;
      storeMod.useSettings.setState({ server: "demo://herdr-pocket" });
    }
  });

  test("4. ExperimentalSettingsScreen renders strictly 4 sections, interactive 助理与团队 核心能力 switches, and zero emojis/forbidden copy across Light & Dark", async () => {
    assert.deepEqual(
      EXPERIMENTAL_SETTINGS_SECTIONS.map((s) => [s.id, s.title]),
      [
        ["computers", "电脑与连接"],
        ["appearance_alerts", "外观与提醒"],
        ["chat_assistant", "对话与助理"],
        ["about_diagnostics", "关于与诊断"],
      ],
    );

    const RenderSettings = ExperimentalSettingsScreen as unknown as (props: Record<string, unknown>) => unknown;

    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      routerLog.length = 0;

      storeMod.useSettings.setState({
        server: "demo://herdr-pocket",
        defaultAgentMode: "chat",
        mobileUiV3: true,
      });
      storeMod.useLive.setState({
        link: "online",
        devices: { h1: { id: "h1", name: "Mac Studio", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 } },
      });
      assistantMod.useAssistant.setState({
        loaded: true,
        confirm: "always",
        plugins: { herdr: false, uniflo: false, browser: false, workspace: false, webfetch: false, webhooks: false },
        pluginConfigs: {},
      });
      extensionsMod.useExtensions.setState({
        plugins: { computerUse: false, aiBrowser: false },
      });

      const tree = host.render(RenderSettings, {});
      const sectionHeaders = findNodes(tree, (n) => n.tag === "SectionHeader").map((n) => n.props.title);
      assert.deepEqual(sectionHeaders, ["电脑与连接", "外观与提醒", "对话与助理", "关于与诊断"]);

      const baseText = collectText(tree);
      assert.equal(EMOJI_RE.test(baseText), false, "ExperimentalSettingsScreen must render ZERO emojis");
      assert.equal(FORBIDDEN_RE.test(baseText), false, "ExperimentalSettingsScreen must render ZERO forbidden wording");
      assert.equal(baseText.includes("/v1/assistant/"), false, "ExperimentalSettingsScreen must render ZERO raw /v1/assistant/ paths");

      // Tap "助理与团队" row to open PocketSheet with 1-tap 核心能力 switches
      const assistantRowBtn = findNodes(tree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "助理与团队")[0];
      assert.ok(assistantRowBtn, "expected '助理与团队' row");
      (assistantRowBtn.props.onPress as () => void)();

      const sheetTree = host.render(RenderSettings, {});
      assert.equal(findNodes(sheetTree, (n) => n.props.testID === "experimental-settings-core-capabilities").length, 1);
      const sheetText = collectText(sheetTree);
      assert.ok(sheetText.includes("核心能力"));
      assert.ok(sheetText.includes("桌面操控（OpenCU）"));
      assert.ok(sheetText.includes("AI 浏览器"));
      assert.ok(sheetText.includes("扩展能力"));
      assert.ok(sheetText.includes("自动复用模型"));
      assert.equal(EMOJI_RE.test(sheetText), false);
      assert.equal(FORBIDDEN_RE.test(sheetText), false);
      assert.equal(sheetText.includes("/v1/assistant/"), false);

      assert.equal(collectText(findNodes(sheetTree, (n) => n.props.testID === "experimental-cap-status-opencu")), "未开启");
      assert.equal(collectText(findNodes(sheetTree, (n) => n.props.testID === "experimental-cap-status-aibrowser")), "未开启");
      assert.equal(collectText(findNodes(sheetTree, (n) => n.props.testID === "experimental-cap-status-plugins")), "自动复用模型");

      // Toggle 桌面操控（OpenCU） -> updates useExtensions + status chip flips to 已就绪
      const openCuToggle = findNodes(sheetTree, (n) => n.tag === "Toggle" && n.props.accessibilityLabel === "桌面操控（OpenCU）")[0];
      assert.ok(openCuToggle);
      (openCuToggle.props.onChange as (v: boolean) => void)(true);
      assert.equal(extensionsMod.useExtensions.getState().plugins.computerUse, true);

      // Toggle AI 浏览器 -> updates useExtensions + status chip flips to 已开启
      const aiBrowserToggle = findNodes(sheetTree, (n) => n.tag === "Toggle" && n.props.accessibilityLabel === "AI 浏览器")[0];
      assert.ok(aiBrowserToggle);
      (aiBrowserToggle.props.onChange as (v: boolean) => void)(true);
      assert.equal(extensionsMod.useExtensions.getState().plugins.aiBrowser, true);

      const updatedSheetTree = host.render(RenderSettings, {});
      assert.equal(collectText(findNodes(updatedSheetTree, (n) => n.props.testID === "experimental-cap-status-opencu")), "已就绪");
      assert.equal(collectText(findNodes(updatedSheetTree, (n) => n.props.testID === "experimental-cap-status-aibrowser")), "已开启");

      // Tap "扩展能力" row -> navigates to /assistant-config/plugins
      const pluginsRowBtn = findNodes(updatedSheetTree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "扩展能力")[0];
      assert.ok(pluginsRowBtn);
      (pluginsRowBtn.props.onPress as () => void)();
      assert.ok(
        routerLog.some((e) => e.method === "push" && e.target === "/assistant-config/plugins"),
        "tapping 扩展能力 must navigate to /assistant-config/plugins",
      );
    }
  });
});
