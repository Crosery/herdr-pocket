import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { getOfficialAssistantPluginMeta } from "../../../packages/protocol/src/index.ts";
import {
  PluginProbeEpochFence,
  computePluginConfigFingerprint,
  resolvePluginAutoReuseState,
  resolvePluginReadinessModel,
  resolvePluginVerificationStatus,
} from "../src/lib/mobilePluginZeroBurdenHelper.ts";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandMiddlewareSource,
  createVirtualZustandSource,
  findNodes,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__T077_MOB_PLUGIN_FIRST_RUN_HOST__";
const ASYNC_KEY = "__T077_MOB_PLUGIN_FIRST_RUN_ASYNC__";
const TOAST_LOG_KEY = "__T077_MOB_PLUGIN_FIRST_RUN_TOASTS__";
const STACK_OPT_KEY = "__T077_MOB_PLUGIN_FIRST_RUN_STACK_OPTS__";
const host = createInteractiveReactHost();
const asyncStore = new Map<string, string>();
const toastLog: Array<{ message: string | null; tone: string }> = [];
const stackOptionsLog: Array<Record<string, unknown>> = [];

const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[ASYNC_KEY] = asyncStore;
g[TOAST_LOG_KEY] = toastLog;
g[STACK_OPT_KEY] = stackOptionsLog;

installMobileTsxHooks({
  namespace: "t077-mob-plugin-first-run",
  transpileTs: true,
  stripBinaryRequires: true,
  resolveOverride(specifier) {
    if (specifier.endsWith("modules/pocket-native")) {
      return { url: "virtual-t077-mob-plugin-first-run:pocket-native", shortCircuit: true };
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
      const mk = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = mk("View");
      export const ScrollView = mk("ScrollView");
      export const Pressable = mk("Pressable");
      export const TextInput = mk("TextInput");
      export const Text = mk("Text");
      export const Platform = { OS: "android", Version: 34, select: (m) => m.android ?? m.default, constants: {} };
      export const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s, flatten: (s) => s };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
      export function useWindowDimensions() { return { width: 390, height: 844 }; }
      export const Linking = { openURL: async () => true, canOpenURL: async () => true };
      export default { Platform, View, ScrollView, Pressable, TextInput, Text, StyleSheet, Dimensions };
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export function Text(props) { return createElement("Text", props, props?.children); }
    `,
    "react-native-safe-area-context": `
      export function useSafeAreaInsets() { return { top: 24, bottom: 24, left: 0, right: 0 }; }
    `,
    "@expo/vector-icons": `
      import { createElement } from "react";
      export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }
    `,
    "expo-clipboard": `export async function setStringAsync() {}`,
    "react-native-qrcode-svg": `export default function QRCode() { return null; }`,
    "expo-router": `
      import { createElement } from "react";
      export const Stack = {
        Screen(props) {
          globalThis.${STACK_OPT_KEY}.push(props.options || {});
          const left = typeof props.options?.headerLeft === "function" ? props.options.headerLeft() : null;
          return createElement("StackHeader", { title: props.options?.title }, left, props.options?.title ? createElement("Text", null, props.options.title) : null);
        },
      };
      export const router = { push() {}, replace() {}, back() {}, navigate() {} };
      export function useIsFocused() { return true; }
      export function usePreventRemove() { return () => {}; }
      export function useFocusEffect() {}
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
    "./ui": `
      import { createElement } from "react";
      export function PocketToast(props) {
        if (props.visible && props.message) {
          globalThis.${TOAST_LOG_KEY}.push({ message: props.message, tone: props.tone || "info" });
        }
        return props.visible ? createElement("PocketToast", { tone: props.tone, message: props.message }) : null;
      }
      export function Card(props) { return createElement("Card", props, props.children); }
      export function PageBackground(props) { return createElement("PageBackground", props, props.children); }
      export function SectionHeader(props) { return createElement("SectionHeader", props, createElement("Text", null, props.title)); }
    `,
    "../../components/ui": `
      import { createElement } from "react";
      export function PocketToast(props) {
        if (props.visible && props.message) {
          globalThis.${TOAST_LOG_KEY}.push({ message: props.message, tone: props.tone || "info" });
        }
        return props.visible ? createElement("PocketToast", { tone: props.tone, message: props.message }) : null;
      }
      export function Card(props) { return createElement("Card", props, props.children); }
      export function PageBackground(props) { return createElement("PageBackground", props, props.children); }
      export function SectionHeader(props) { return createElement("SectionHeader", props, createElement("Text", null, props.title)); }
    `,
    "./Mascot": `export function Mascot() { return null; }`,
    "../../components/MobilePluginCoverArt": `
      import { createElement } from "react";
      export const MOBILE_COVER_DEFAULT_HEIGHT = 96;
      export function MobilePluginCoverArt(props) { return createElement("MobilePluginCoverArt", props); }
    `,
    "../../components/MobileOpenCuRuntimePanel": `export function MobileOpenCuRuntimePanel() { return null; }`,
    "../../components/MobileSettingsQuickConnectSection": `export function MobileSettingsQuickConnectSection() { return null; }`,
    "../../components/MobileFeishuBotCard": `
      import { createElement } from "react";
      export function MobileFeishuBotCard(props) { return createElement("MobileFeishuBotCard", props); }
    `,
    "../../components/MobileFeishuTargetBar": `
      import { createElement } from "react";
      export function MobileFeishuTargetBar(props) { return createElement("MobileFeishuTargetBar", props); }
    `,
    "../../components/pocket": `
      import { createElement } from "react";
      export function PocketSheet(props) { return props.visible ? createElement("PocketSheet", props, props.children) : null; }
      export function PocketButton(props) { return createElement("Pressable", { accessibilityRole: "button", onPress: props.onPress }, props.children); }
      export function PocketChip(props) { return createElement("Pressable", { onPress: props.onPress }, createElement("Text", null, props.label)); }
      export function PocketChips(props) { return createElement("View", props, props.children); }
      export function PocketSegmented(props) {
        return createElement("PocketSegmented", props, (props.segments || []).map((s) =>
          createElement("Pressable", { key: s.value, testID: "seg-" + s.value, onPress: () => props.onChange?.(s.value) }, createElement("Text", null, s.label)),
        ));
      }
      export function RowAction(props) { return createElement("Pressable", { onPress: props.onPress }); }
      export function PocketDialog() { return null; }
      export function PocketSpinner() { return null; }
    `,
    "./pocket": `
      import { createElement } from "react";
      export function PocketButton(props) { return createElement("Pressable", { onPress: props.onPress }, props.children); }
      export function PocketChip(props) { return createElement("Pressable", { onPress: props.onPress }, createElement("Text", null, props.label)); }
      export function PocketChips(props) { return createElement("View", props, props.children); }
      export function PocketDialog() { return null; }
      export function PocketSpinner() { return null; }
    `,
    "../../components/rows": `
      import { createElement } from "react";
      export function Row(props) {
        return createElement("Row", props,
          createElement("Pressable", { testID: "row-" + props.title, onPress: props.onPress }, createElement("Text", null, props.title)),
          props.right,
        );
      }
      export function RowDivider() { return null; }
      export function Toggle(props) { return createElement("Toggle", props); }
    `,
    "../../theme/theme": `
      import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}";
      export function usePalette() { return makePalette(globalThis.${HOST_KEY}.isDark()); }
    `,
    "../theme/theme": `
      import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}";
      export function usePalette() { return makePalette(globalThis.${HOST_KEY}.isDark()); }
    `,
    "../lib/useKeyboardState": `export function useKeyboardState() { return { keyboardOpen: false }; }`,
    "../../lib/relay": `export async function call() { return { ok: true }; } export function pingNow() {}`,
    "../../lib/session": `export async function signOut() {}`,
  },
});

const { makePalette } = await import("../src/theme/tokens.ts");
const { MobileSdkPluginCenter, MobileSdkPluginDetailPage } = await import("../src/components/MobileSdkPluginCenter.tsx");
const { ConfigSnackbar } = await import("../src/components/configParts.tsx");
const { default: PluginsScreen } = await import("../src/app/assistant-config/plugins.tsx");
const assistantMod = await import("../src/lib/assistant.ts");
const assistantCfgMod = await import("../src/lib/assistantConfig.ts");

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const RETIRED_RE = /配置|工具箱|连接器|茶话会|社交账号|茶友|茶桌/u;

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count += 1;
    pos += needle.length;
  }
  return count;
}

describe("T-39 Mobile Plugin First-Run 5-State Readiness, Anti-Stale Probe & Deduplicated Compact UI", () => {
  test("1. 5-state machine accurately separates unconfigured, inheritable, inherited_unverified, incomplete_config, and verified", () => {
    const imageGen = getOfficialAssistantPluginMeta("image-gen")!;

    // (1) unconfigured: isolated relay with ZERO configured models
    const unconf = resolvePluginReadinessModel(
      {
        values: {},
        secrets: {},
        assistantContext: { activeModel: null, config: { models: [], providers: [] } },
      },
      imageGen.configFields,
    );
    assert.equal(unconf.state, "unconfigured");
    assert.equal(unconf.isInheriting, false);
    assert.equal(unconf.isVerified, false);
    assert.equal(unconf.label, "待设置");
    assert.equal(resolvePluginAutoReuseState(undefined, imageGen.configFields).autoReusing, false);
    assert.equal(resolvePluginAutoReuseState(undefined, imageGen.configFields).badgeLabel, "");

    // (2) inheritable: real compatible assistant model with API key set (not yet server-inherited)
    const inheritable = resolvePluginReadinessModel(
      {
        values: {},
        secrets: {},
        assistantContext: {
          activeModel: "gpt-4.1",
          config: {
            models: [{ provider: "openai", model: "gpt-4.1" }],
            providers: [{ id: "openai", label: "OpenAI", protocol: "openai", key: { set: true } }],
          },
        },
      },
      imageGen.configFields,
    );
    assert.equal(inheritable.state, "inheritable");
    assert.equal(inheritable.hasCompatibleAssistantModel, true);
    assert.equal(inheritable.isInheriting, false);
    assert.equal(inheritable.label, "可复用 · OpenAI · gpt-4.1");

    // Provider with key.set=false MUST NOT be treated as inheritable
    const noKeyAssistant = resolvePluginReadinessModel(
      {
        values: {},
        secrets: {},
        assistantContext: {
          activeModel: "gpt-4.1",
          config: {
            models: [{ provider: "openai", model: "gpt-4.1" }],
            providers: [{ id: "openai", label: "OpenAI", protocol: "openai", key: { set: false } }],
          },
        },
      },
      imageGen.configFields,
    );
    assert.equal(noKeyAssistant.state, "unconfigured");

    // (3) inherited_unverified: server confirms inheritance, not live-verified yet
    const inhUnverified = resolvePluginReadinessModel(
      {
        values: {},
        secrets: {},
        inheritedFromAssistant: true,
        effectiveProviderLabel: "Gemini",
        health: { ok: true, state: "ready", message: "已继承", verificationLevel: "static_config", inheritedFromAssistant: true },
      },
      imageGen.configFields,
    );
    assert.equal(inhUnverified.state, "inherited_unverified");
    assert.equal(inhUnverified.isInheriting, true);
    assert.equal(inhUnverified.isVerified, false);
    assert.equal(inhUnverified.label, "已复用（Gemini）· 待测试");

    // (4) incomplete_config: user filled baseUrl but omitted apiKey
    const partialCustom = resolvePluginReadinessModel(
      {
        draftValues: { baseUrl: "https://api.example.com/v1" },
        draftSecrets: {},
      },
      imageGen.configFields,
    );
    assert.equal(partialCustom.state, "incomplete_config");
    assert.equal(partialCustom.label, "参数不足");
    assert.deepEqual(partialCustom.missingFieldLabels, ["API 密钥"]);
    assert.match(partialCustom.nextStep, /API 密钥/);

    // (5) verified: ONLY when live_verified AND not dirty
    const verified = resolvePluginReadinessModel(
      {
        values: {},
        secrets: {},
        inheritedFromAssistant: true,
        effectiveProviderLabel: "OpenAI",
        health: { ok: true, state: "ready", message: "连通成功", verificationLevel: "live_verified", inheritedFromAssistant: true },
      },
      imageGen.configFields,
    );
    assert.equal(verified.state, "verified");
    assert.equal(verified.isVerified, true);
    assert.equal(verified.label, "已复用（OpenAI）· 已验证");

    // Editing immediately invalidates verified
    const dirtyAfterVerified = resolvePluginReadinessModel(
      {
        values: {},
        secrets: {},
        inheritedFromAssistant: true,
        effectiveProviderLabel: "OpenAI",
        dirtySinceVerification: true,
        health: { ok: true, state: "ready", message: "连通成功", verificationLevel: "live_verified", inheritedFromAssistant: true },
      },
      imageGen.configFields,
    );
    assert.equal(dirtyAfterVerified.state, "inherited_unverified");
    assert.equal(dirtyAfterVerified.isVerified, false);
    assert.equal(
      resolvePluginVerificationStatus({
        health: { ok: true, state: "ready", message: "ok", verificationLevel: "live_verified" },
        inheritedFromAssistant: true,
        dirtySinceVerification: true,
      })?.isLiveVerified,
      false,
    );
  });

  test("2. PluginProbeEpochFence & MobileSdkPluginDetailPage discard late probe results after edit/model switch and never emit success checkmark on missing config", async () => {
    const fence = new PluginProbeEpochFence();
    const fp1 = computePluginConfigFingerprint({ assistantModelSig: "m1", values: { baseUrl: "https://a.example.com" } });
    const fp2 = computePluginConfigFingerprint({ assistantModelSig: "m2", values: { baseUrl: "https://a.example.com" } });
    const t1 = fence.begin("image-gen", fp1);
    assert.equal(fence.canCommit(t1, fp1), true);
    fence.invalidate("image-gen");
    assert.equal(fence.canCommit(t1, fp1), false, "invalidate must reject late probe");
    const t2 = fence.begin("image-gen", fp2);
    assert.equal(fence.canCommit(t1, fp2), false);
    assert.equal(fence.canCommit(t2, fp2), true);

    // Real component test: late slow probe resolved AFTER assistantModelSig changed MUST NOT pollute state
    const imageGen = getOfficialAssistantPluginMeta("image-gen")!;
    const palette = makePalette(false);
    let resolveLateProbe!: (v: { ok: boolean; state: "ready"; message: string; verificationLevel: "live_verified" }) => void;
    const toasts: Array<{ msg: string; isError?: boolean }> = [];
    let probeCalls = 0;

    const RenderDetail = MobileSdkPluginDetailPage as unknown as (props: Record<string, unknown>) => unknown;
    host.reset();
    host.setDark(false);

    const baseProps = {
      palette,
      entry: imageGen,
      plugins: { "image-gen": false },
      pluginConfigs: {
        "image-gen": {
          values: {},
          secrets: {},
          health: { ok: false, state: "needs_config", message: "待填写服务地址与 API 密钥", repairAction: "configure_plugin" },
        },
      },
      hideTopBar: true,
      assistantModelSig: "sig-empty-1",
      assistantContext: { activeModel: null, config: { models: [], providers: [] } },
      onBack: () => {},
      onTogglePlugin: () => {},
      onToast: (msg: string, isError?: boolean) => toasts.push({ msg, isError }),
      onTestPluginConfig: async () => {
        probeCalls += 1;
        if (probeCalls === 1) {
          return { ok: false, state: "needs_config", message: "待填写服务地址与 API 密钥", repairAction: "configure_plugin" };
        }
        return new Promise((r) => {
          resolveLateProbe = r;
        });
      },
    };

    // Initial unconfigured detail page: ZERO fake auto-reuse, 1 title, 0 duplicate back bar, <=1 missing-config message
    let tree = host.render(RenderDetail, baseProps);
    const text1 = collectText(tree);
    assert.equal(text1.includes("已自动复用"), false, "unconfigured relay must NEVER claim 已自动复用");
    assert.equal(text1.includes("开箱即用"), false, "must NEVER claim 开箱即用");
    assert.equal(text1.includes("默认复用中"), false, "unconfigured disclosure must NEVER say 默认复用中");
    assert.equal(countOccurrences(text1, "AI 生图"), 1, "detail page must render AI 生图 title exactly once");
    assert.equal(countOccurrences(text1, "待填写服务地址与 API 密钥"), 1, "missing-config text must appear at most once");
    assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-sdk-plugin-detail-back").length, 0, "hideTopBar omits redundant inner back button");
    assert.equal(EMOJI_RE.test(text1), false);
    assert.equal(RETIRED_RE.test(text1), false);

    // Click Test Connection -> returns needs_config -> MUST flag isError=true so ConfigSnackbar renders tone="error" (no checkmark!)
    const testBtn = findNodes(tree, (n) => n.props.testID === "mobile-sdk-test-btn-image-gen")[0]!;
    (testBtn.props.onPress as () => void)();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0]!.isError, true, "needs_config test result must emit error toast, never success checkmark");

    // Verify ConfigSnackbar renders tone="error" both via explicit tone and fallback heuristic
    toastLog.length = 0;
    host.render(ConfigSnackbar as unknown as (p: Record<string, unknown>) => unknown, {
      message: "AI 生图：待填写服务地址与 API 密钥",
      tone: "error",
      onDismiss: () => {},
    });
    assert.equal(toastLog.at(-1)?.tone, "error");
    toastLog.length = 0;
    host.render(ConfigSnackbar as unknown as (p: Record<string, unknown>) => unknown, {
      message: "AI 生图：待填写服务地址与 API 密钥",
      onDismiss: () => {},
    });
    assert.equal(toastLog.at(-1)?.tone, "error", "ConfigSnackbar heuristic must never render success checkmark on 待填写");

    // Start probe #2 (in-flight), then change assistantModelSig before it resolves -> late live_verified MUST be discarded!
    host.reset();
    tree = host.render(RenderDetail, baseProps);
    const testBtn2 = findNodes(tree, (n) => n.props.testID === "mobile-sdk-test-btn-image-gen")[0]!;
    (testBtn2.props.onPress as () => void)();
    // Change model signature while probe #2 is still in flight
    host.render(RenderDetail, { ...baseProps, assistantModelSig: "sig-new-2" });
    host.flushEffects();
    const prevToastLen = toasts.length;
    resolveLateProbe({ ok: true, state: "ready", message: "旧配置测通", verificationLevel: "live_verified" });
    await new Promise((r) => setTimeout(r, 20));
    const afterLate = host.render(RenderDetail, { ...baseProps, assistantModelSig: "sig-new-2" });
    assert.equal(toasts.length, prevToastLen, "late probe response after model change must be silently discarded");
    assert.equal(collectText(afterLate).includes("旧配置测通"), false, "stale probe message must not pollute new state");
    assert.equal(collectText(afterLate).includes("已验证"), false, "stale live_verified must not pollute new state");
  });

  test("3. MobileSdkPluginCenter & PluginsScreen render compact high-density list (0 giant covers), flat search results, single detail back/title, and intact Feishu connections tab", () => {
    assistantMod.useAssistant.setState({
      loaded: true,
      model: null,
      plugins: { herdr: true, uniflo: true, browser: false, workspace: false, webfetch: false, webhooks: false },
      pluginConfigs: {
        "image-gen": {
          values: {},
          secrets: {},
          health: { ok: false, state: "needs_config", message: "待填写服务地址与 API 密钥" },
        },
      },
      webhooks: [],
    });
    assistantCfgMod.useAssistantConfig.setState({
      config: { rev: 1, models: [], providers: [], connectors: [] } as never,
      configStale: false,
    });

    const RenderCenter = MobileSdkPluginCenter as unknown as (props: Record<string, unknown>) => unknown;
    const palette = makePalette(false);

    // Compact gallery renders ZERO MobilePluginCoverArt banners and ZERO fake auto-reuse badges on unconfigured relay
    host.reset();
    const listTree = host.render(RenderCenter, {
      palette,
      plugins: {},
      layout: "gallery",
      assistantContext: { activeModel: null, config: { models: [], providers: [] } },
      onTogglePlugin: () => {},
    });
    assert.equal(findNodes(listTree, (n) => n.tag === "MobilePluginCoverArt").length, 0, "compact list must not mount giant cover art");
    const listText = collectText(listTree);
    assert.equal(listText.includes("已自动复用"), false);
    assert.equal(listText.includes("开箱即用"), false);
    assert.ok(listText.includes("待设置"));
    assert.equal(RETIRED_RE.test(listText), false);
    assert.equal(EMOJI_RE.test(listText), false);

    // Flat search results show matching plugin cleanly without nested groups
    host.reset();
    const searchTree = host.render(RenderCenter, {
      palette,
      plugins: {},
      layout: "catalog",
      queryWords: ["生图"],
      assistantContext: { activeModel: null, config: { models: [], providers: [] } },
      onTogglePlugin: () => {},
    });
    assert.equal(findNodes(searchTree, (n) => typeof n.props.testID === "string" && n.props.testID.startsWith("mobile-sdk-group-")).length, 0);
    assert.equal(findNodes(searchTree, (n) => n.props.testID === "mobile-sdk-card-image-gen").length, 1);

    // PluginsScreen full flow: open detail -> strictly 1 back button, 1 title "AI 生图", 0 fake reuse; switch to Connections -> Feishu row intact
    host.reset();
    stackOptionsLog.length = 0;
    let screenTree = host.render(PluginsScreen as unknown as (p: Record<string, unknown>) => unknown, {});
    const imageBtn = findNodes(screenTree, (n) => n.props.testID === "mobile-sdk-params-btn-image-gen")[0]!;
    assert.ok(imageBtn);
    (imageBtn.props.onPress as () => void)();
    screenTree = host.render(PluginsScreen as unknown as (p: Record<string, unknown>) => unknown, {});
    const detailScreenText = collectText(screenTree);
    assert.equal(findNodes(screenTree, (n) => n.props.testID === "mobile-sdk-plugin-detail-back").length, 1, "must have strictly 1 back button on detail screen");
    assert.equal(countOccurrences(detailScreenText, "AI 生图"), 1, "must render AI 生图 title exactly once across StackHeader + detail page");
    assert.equal(detailScreenText.includes("已自动复用"), false);
    assert.equal(RETIRED_RE.test(detailScreenText), false);

    // Clicking the single back button returns to list
    const singleBack = findNodes(screenTree, (n) => n.props.testID === "mobile-sdk-plugin-detail-back")[0]!;
    (singleBack.props.onPress as () => void)();
    screenTree = host.render(PluginsScreen as unknown as (p: Record<string, unknown>) => unknown, {});
    assert.equal(findNodes(screenTree, (n) => n.props.testID === "mobile-sdk-card-image-gen").length, 1);

    // Switch to 连接 tab -> Feishu row preserved intact (T-29 boundary)
    const socialSeg = findNodes(screenTree, (n) => n.props.testID === "seg-social")[0]!;
    assert.ok(socialSeg);
    (socialSeg.props.onPress as () => void)();
    screenTree = host.render(PluginsScreen as unknown as (p: Record<string, unknown>) => unknown, {});
    assert.ok(collectText(screenTree).includes("飞书"), "Connections tab must preserve Feishu entry intact");

    // Switch back to 全部 and type a search query -> hides outer section headers & audience filter for flat search results
    const allSeg = findNodes(screenTree, (n) => n.props.testID === "seg-all")[0]!;
    (allSeg.props.onPress as () => void)();
    screenTree = host.render(PluginsScreen as unknown as (p: Record<string, unknown>) => unknown, {});
    assert.ok(
      findNodes(screenTree, (n) => n.tag === "SectionHeader" && n.props.title === "小羊专属").length === 1,
      "non-search view renders outer section headers",
    );
    const searchInput = findNodes(
      screenTree,
      (n) => n.tag === "TextInput" && n.props.placeholder === "搜索扩展",
    )[0]!;
    assert.ok(searchInput && typeof searchInput.props.onChangeText === "function");
    (searchInput.props.onChangeText as (v: string) => void)("生图");
    screenTree = host.render(PluginsScreen as unknown as (p: Record<string, unknown>) => unknown, {});
    assert.equal(
      findNodes(screenTree, (n) => n.props.testID === "mobile-marketplace-audience-filter").length,
      0,
      "search mode hides audience filter bar",
    );
    assert.equal(
      findNodes(
        screenTree,
        (n) =>
          n.tag === "SectionHeader" &&
          (n.props.title === "小羊专属" || n.props.title === "通用能力" || n.props.title === "消息通知"),
      ).length,
      0,
      "search mode hides outer plugin SectionHeader headings for a flat single-column result list",
    );
    assert.equal(findNodes(screenTree, (n) => n.props.testID === "mobile-sdk-card-image-gen").length, 1);
  });

  test("4. Mobile shares protocol readiness SSOT with zero copy, enforces single-flight probe/save, clears interrupted testing state, and preserves newer draft B during save A", async () => {
    // True single-source-of-truth identity verification (runtime reference equality with packages/protocol)
    const protoReadiness = await import("../../../packages/protocol/src/pluginReadinessModel.ts");
    const mobileReadiness = await import("../src/lib/mobilePluginReadinessModel.ts");
    assert.equal(mobileReadiness.resolvePluginReadinessModel, protoReadiness.resolvePluginReadinessModel);
    assert.equal(mobileReadiness.PluginConfigOperationFence, protoReadiness.PluginConfigOperationFence);
    assert.equal(mobileReadiness.PluginProbeEpochFence, protoReadiness.PluginProbeEpochFence);
    assert.equal(mobileReadiness.computePluginConfigFingerprint, protoReadiness.computePluginConfigFingerprint);

    const imageGen = getOfficialAssistantPluginMeta("image-gen")!;
    const palette = makePalette(false);
    const baseUrlA = "https://alpha.example.com/v1";
    const baseUrlB = "https://beta.example.com/v1";
    const RenderDetail = MobileSdkPluginDetailPage as unknown as (props: Record<string, unknown>) => unknown;

    const mountHarness = () => {
      host.reset();
      host.setDark(false);
      const probes: Array<{ resolve: (v: { ok: boolean; state: "ready"; message: string; verificationLevel: "live_verified" }) => void; reject: (e: Error) => void }> = [];
      const saves: Array<{ resolve: (v: { config: { values: Record<string, unknown>; secrets: Record<string, unknown> }; health: { ok: boolean; state: "ready"; message: string; verificationLevel: "static_config" } }) => void }> = [];
      const notices: Array<{ msg: string; isError?: boolean }> = [];
      let inputs: Array<Record<string, unknown>> = [];
      let tree: ReturnType<typeof host.render>;
      const props: Record<string, unknown> = {
        entry: imageGen,
        plugins: { [imageGen.id]: true },
        palette,
        pluginConfigs: {},
        assistantModelSig: "sig-m1",
        onBack: () => {},
        onTogglePlugin: () => {},
        onToast: (msg: string, isError?: boolean) => notices.push({ msg, isError }),
        onTestPluginConfig: () => new Promise((resolve, reject) => probes.push({ resolve, reject })),
        onSavePluginConfig: () => new Promise((resolve) => saves.push({ resolve })),
        ui: {
          renderInput: (p: Record<string, unknown>) => {
            inputs.push(p);
            return null;
          },
        },
      };
      const render = () => {
        inputs = [];
        tree = host.render(RenderDetail, props);
        host.flushEffects();
      };
      const flush = async () => {
        await new Promise<void>((r) => setImmediate(() => r()));
        render();
        await new Promise<void>((r) => setImmediate(() => r()));
        render();
      };
      const btn = (kind: string) => findNodes(tree, (n) => n.props.testID === `mobile-sdk-${kind}-${imageGen.id}`)[0]?.props;
      const press = (kind: string) => {
        const b = btn(kind);
        assert.ok(b, `missing button ${kind}`);
        if (!b.disabled && typeof b.onPress === "function") (b.onPress as () => void)();
      };
      const urlInput = () => inputs.find((p) => typeof p.placeholder === "string" && p.placeholder.startsWith("https://"));
      render();
      if (!urlInput()) {
        press("advanced-toggle");
        render();
      }
      assert.ok(urlInput());
      return {
        props,
        probes,
        saves,
        notices,
        flush,
        press,
        btn,
        edit: (val: string) => {
          const inp = urlInput();
          assert.ok(inp && typeof inp.onChangeText === "function");
          (inp.onChangeText as (v: string) => void)(val);
        },
        urlValue: () => String(urlInput()?.value ?? ""),
        isTesting: () => collectText(findNodes(tree, (n) => n.props.testID === `mobile-sdk-test-btn-${imageGen.id}`)).includes("测试中"),
        isSaving: () => collectText(findNodes(tree, (n) => n.props.testID === `mobile-sdk-save-btn-${imageGen.id}`)).includes("保存中"),
        fullText: () => collectText(tree),
      };
    };

    // (a) Interrupted probe (edit / model switch / save) clears testing state & unlocks button immediately
    for (const kind of ["edit", "model", "save"] as const) {
      const h = mountHarness();
      h.edit(baseUrlA);
      await h.flush();
      h.press("test-btn");
      await h.flush();
      assert.equal(h.probes.length, 1);
      assert.equal(h.isTesting(), true);
      assert.equal(h.btn("test-btn")?.disabled, true);

      if (kind === "edit") {
        h.edit(baseUrlB);
      } else if (kind === "model") {
        h.props.assistantModelSig = "sig-m2";
      } else {
        h.press("save-btn");
      }
      await h.flush();
      assert.equal(h.isTesting(), false, `mobile testing indicator must clear on ${kind}`);
      assert.equal(h.btn("test-btn")?.disabled, false, `mobile test button must unlock on ${kind}`);

      if (kind === "save") {
        h.saves[0]!.resolve({
          config: { values: { baseUrl: baseUrlA }, secrets: {} },
          health: { ok: true, state: "ready", message: "保存确认", verificationLevel: "static_config" },
        });
        await h.flush();
      }

      h.probes[0]!.resolve({ ok: true, state: "ready", message: "过期探测通过", verificationLevel: "live_verified" });
      await h.flush();
      assert.equal(h.isTesting(), false);
      assert.equal(h.fullText().includes("过期探测通过"), false);
      if (kind !== "save") assert.equal(h.notices.length, 0);
    }

    // (b) Same-frame double press on save & test sends strictly 1 RPC and 1 toast
    for (const op of ["save", "test"] as const) {
      const h = mountHarness();
      h.edit(baseUrlA);
      await h.flush();
      h.press(`${op}-btn`);
      h.press(`${op}-btn`);
      await h.flush();
      if (op === "save") {
        assert.equal(h.saves.length, 1, "mobile same-frame double save must fire strictly 1 RPC");
        h.saves[0]!.resolve({
          config: { values: { baseUrl: baseUrlA }, secrets: {} },
          health: { ok: true, state: "ready", message: "已保存", verificationLevel: "static_config" },
        });
      } else {
        assert.equal(h.probes.length, 1, "mobile same-frame double test must fire strictly 1 RPC");
        h.probes[0]!.resolve({ ok: true, state: "ready", message: "探测通过", verificationLevel: "live_verified" });
      }
      await h.flush();
      assert.equal(h.notices.length, 1);
      assert.equal(h.isTesting(), false);
      assert.equal(h.isSaving(), false);
    }

    // (c) Edit draft B & probe B while Save A is in flight -> Save A preserves draft B & B's probe and warns B is unsaved
    const h = mountHarness();
    h.edit(baseUrlA);
    await h.flush();
    h.press("save-btn");
    await h.flush();
    assert.equal(h.saves.length, 1);

    h.edit(baseUrlB);
    await h.flush();
    h.press("test-btn");
    await h.flush();
    assert.equal(h.probes.length, 1);
    h.probes[0]!.resolve({ ok: true, state: "ready", message: "草稿 B 探测通过", verificationLevel: "live_verified" });
    await h.flush();

    h.saves[0]!.resolve({
      config: { values: { baseUrl: baseUrlA }, secrets: {} },
      health: { ok: true, state: "ready", message: "旧保存静态检查", verificationLevel: "static_config" },
    });
    await h.flush();

    assert.equal(h.isSaving(), false);
    assert.equal(h.urlValue(), baseUrlB, "Mobile Save A must NOT clobber newer draft B");
    assert.equal(h.fullText().includes("草稿 B 探测通过"), true, "Mobile Save A must NOT overwrite newer draft B probe result");
    const lastNotice = h.notices[h.notices.length - 1]?.msg ?? "";
    assert.ok(lastNotice.includes("尚未保存"), `stale draft save toast must clarify draft B is unsaved (got: ${lastNotice})`);
  });
});
