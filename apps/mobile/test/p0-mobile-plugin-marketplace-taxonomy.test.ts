/**
 * Permanent P0 Mobile compiled-render regression suite for v0.3.46-beta.5:
 * 1. Real render of `apps/mobile/src/app/assistant-config/plugins.tsx`:
 *    - Audience filter bar (`全部插件` / `小羊专属` / `智能体与小羊通用`)
 *    - Assistant SDK plugins (`mobile-mkt-section-assistant-sdk`) & shared capabilities (`mobile-mkt-section-shared`)
 *      appear at the TOP of default `tab="all"`, strictly BEFORE `主题`
 *    - Webhook notification packs (`feishu-group-bot`, `bark-ios-push`) live in `mobile-mkt-section-notifications`
 *      and NEVER mix into `mobile-mkt-section-shared`
 *    - De-jargonized collapsed cards display `小羊专属` / `通用 · 助理与智能体` badges and hide visible `SDK v1` text
 * 2. Real render of `apps/mobile/src/app/(tabs)/index.tsx`:
 *    - Exposes 1-tap `mobile-assistant-plugins-btn` (`accessibilityLabel="助理插件"`) inside balanced right header cluster
 *    - Pressing it routes to `/assistant-config/plugins?tab=plugins`
 */
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { installMobileTsxHooks, renderToStaticMarkup } from "./_tsxRenderHelper.mjs";

const pushedRoutes: string[] = [];
const capturedPressHandlers = new Map<string, () => void>();
const mockSearchParams: { tab?: string; plugin?: string } = {};
let mockAssistantPlugins: Record<string, boolean> = {
  herdr: true,
  uniflo: true,
  "image-gen": true,
  "sticker-studio": true,
};
(globalThis as Record<string, unknown>).__hpBeta5PushedRoutes = pushedRoutes;
(globalThis as Record<string, unknown>).__hpBeta5PressHandlers = capturedPressHandlers;
(globalThis as Record<string, unknown>).__hpBeta5SearchParams = mockSearchParams;
(globalThis as Record<string, unknown>).__hpBeta5PluginsRef = () => mockAssistantPlugins;

const STUBS: Record<string, string> = {
  "react-native": `
    import React from "react";
    export const Platform = { OS: "ios", select: (m) => m.ios ?? m.default };
    export const Keyboard = { dismiss: () => {}, addListener: () => ({ remove: () => {} }) };
    export const Linking = { openURL: async () => {} };
    export const StyleSheet = { hairlineWidth: 1, create: (s) => s, flatten: (s) => (Array.isArray(s) ? Object.assign({}, ...s.filter(Boolean)) : s || {}) };
    export const View = ({ children, testID }) => React.createElement("div", { "data-rn": "View", "data-testid": testID }, children);
    export const ScrollView = ({ children, testID }) => React.createElement("div", { "data-rn": "ScrollView", "data-testid": testID }, children);
    export const FlatList = ({ ListHeaderComponent }) => React.createElement("div", { "data-rn": "FlatList" }, typeof ListHeaderComponent === "function" ? React.createElement(ListHeaderComponent) : ListHeaderComponent);
    export const Image = ({ testID }) => React.createElement("img", { "data-rn": "Image", "data-testid": testID });
    export const TextInput = ({ value, placeholder }) => React.createElement("input", { value: value || "", placeholder: placeholder || "", readOnly: true });
    export const Pressable = ({ children, testID, accessibilityLabel, accessibilityRole, style, onPress }) => {
      if (testID && typeof onPress === "function") globalThis.__hpBeta5PressHandlers.set(testID, onPress);
      const flat = typeof style === "function" ? style({ pressed: false }) : style;
      return React.createElement(
        "button",
        {
          type: "button",
          "data-rn": "Pressable",
          "data-testid": testID,
          "aria-label": accessibilityLabel,
          role: accessibilityRole,
          "data-border-radius": flat && flat.borderRadius !== undefined ? String(flat.borderRadius) : "",
          "data-border-width": flat && flat.borderWidth !== undefined ? String(flat.borderWidth) : "",
          "data-bg": flat && flat.backgroundColor !== undefined ? String(flat.backgroundColor) : "",
          "data-border-bottom-width": flat && flat.borderBottomWidth !== undefined ? String(flat.borderBottomWidth) : "",
        },
        typeof children === "function" ? children({ pressed: false }) : children,
      );
    };
    export const Animated = { Value: class { constructor(v) { this.v = v; } }, View: ({ children }) => React.createElement("div", null, children), timing: () => ({ start: () => {} }) };
    export const useWindowDimensions = () => ({ width: 390, height: 844, scale: 2, fontScale: 1 });
    export default { Platform, Keyboard, Linking, StyleSheet, View, ScrollView, FlatList, Image, TextInput, Pressable, Animated, useWindowDimensions };
  `,
  "react-native-paper": `
    import React from "react";
    export const Text = ({ children }) => React.createElement("span", { "data-rn": "Text" }, children);
  `,
  "react-native-safe-area-context": `
    export const useSafeAreaInsets = () => ({ top: 44, bottom: 34, left: 0, right: 0 });
  `,
  "expo-router": `
    import React from "react";
    export const Stack = {
      Screen: (props) => {
        const left = typeof props?.options?.headerLeft === "function" ? props.options.headerLeft() : null;
        return left ? React.createElement("div", { "data-rn": "StackHeader" }, left) : null;
      },
    };
    export const router = { push: (to) => { globalThis.__hpBeta5PushedRoutes.push(String(to)); } };
    export const useLocalSearchParams = () => globalThis.__hpBeta5SearchParams || {};
    export const useFocusEffect = () => {};
    export const useSegments = () => ["(tabs)"];
  `,
  "expo-clipboard": `export const setStringAsync = async () => {};`,
  "expo-haptics": `export const impactAsync = async () => {}; export const ImpactFeedbackStyle = { Light: 1 };`,
  "expo-image-picker": `export const launchImageLibraryAsync = async () => ({ canceled: true });`,
  "@expo/vector-icons": `
    import React from "react";
    export const MaterialCommunityIcons = ({ name }) => React.createElement("i", { "data-icon": name });
  `,
  "react-native-qrcode-svg": `
    import React from "react";
    export default function QRCode() { return React.createElement("svg", { "data-qr": "1" }); }
  `,
  "../../components/ui": `
    import React from "react";
    export const PageBackground = ({ children }) => React.createElement("div", { "data-ui": "PageBackground" }, children);
    export const Card = ({ children }) => React.createElement("div", { "data-ui": "Card" }, children);
    export const SectionHeader = ({ title }) => React.createElement("h3", { "data-ui": "SectionHeader" }, title);
    export const IconTile = ({ icon, a11y }) => React.createElement("button", { type: "button", "data-icon-tile": icon, "aria-label": a11y });
    export const Badge = ({ text }) => React.createElement("span", null, text);
    export const PrimaryButton = ({ children }) => React.createElement("button", { type: "button" }, children);
  `,
  "../../components/rows": `
    import React from "react";
    export const Row = ({ title, sub, right, children }) => React.createElement("div", { "data-row": title }, React.createElement("span", null, title), sub ? React.createElement("span", null, sub) : null, right, children);
    export const RowDivider = () => React.createElement("hr");
    export const Toggle = ({ label, value }) => React.createElement("input", { type: "checkbox", "aria-label": label, checked: Boolean(value), readOnly: true });
  `,
  "../../components/configParts": `
    import React from "react";
    export const ConfigSnackbar = () => null;
    export const Field = ({ title, children }) => React.createElement("div", null, title, children);
    export const Input = ({ value, placeholder }) => React.createElement("input", { value: value || "", placeholder: placeholder || "", readOnly: true });
    export const Pill = ({ text }) => React.createElement("span", { "data-pill": text }, text);
  `,
  "../../components/pocket": `
    import React from "react";
    export const PocketButton = ({ children }) => React.createElement("button", { type: "button" }, children);
    export const PocketChip = ({ label }) => React.createElement("span", null, label);
    export const PocketChips = () => null;
    export const PocketSegmented = ({ segments }) => React.createElement("div", { "data-segmented": "1" }, (segments || []).map((s) => React.createElement("span", { key: s.value }, s.label)));
    export const PocketSheet = () => null;
    export const PocketKeyboardAvoidingView = ({ children }) => React.createElement("div", null, children);
    export const PocketToast = () => null;
    export const RowAction = ({ a11y }) => React.createElement("button", { type: "button", "aria-label": a11y });
  `,
  "../../theme/theme": `
    export const usePalette = () => ({
      dark: false,
      pageTop: "#FFF",
      ink: "#111827",
      muted: "#52525B",
      faint: "#9CA3AF",
      primary: "#E11D48",
      onPrimary: "#FFF",
      divider: "#E5E7EB",
      surface: "#FFF",
      surface2: "#F8F9FA",
      surface3: "#F1F5F9",
      accentText: "#BE123C",
      accentContainer: "#FFF1F2",
      almaDotBlocked: "#EF4444",
    });
  `,
  "../../theme/tokens": `
    export const fonts = { body: "sans", bodySemi: "sans", bodyBold: "sans", mono: "mono", monoBold: "mono" };
    export const radius = { xs: 6, sm: 8, md: 12, lg: 16, pill: 999 };
    export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 20 };
  `,
  "../../lib/assistant": `
    const baseState = {
      pluginConfigs: {},
      webhooks: [],
      loaded: true,
      ready: true,
      busy: false,
      busyLabel: null,
      items: [],
      reminders: [],
      error: null,
      voice: false,
      actionChainEnabled: false,
      actionChainBackend: null,
      actionChainHasApiKey: false,
      actionChainKeyPreview: "",
    };
    const getState = () => ({ ...baseState, plugins: globalThis.__hpBeta5PluginsRef() });
    export const MOBILE_SOCIAL_PLATFORMS = [
      { id: "wechat", name: "微信", icon: "wechat", tagline: "扫码接入微信" },
      { id: "qq", name: "QQ", icon: "qqchat", tagline: "扫码接入 QQ" },
    ];
    export const brandForMobileConnector = () => "wechat";
    export const cancelSocialProvision = async () => {};
    export const completeDemoSocialProvision = async () => ({});
    export const connectSocialManual = async () => ({ connector: { label: "微信", ownerPaired: true } });
    export const filterMobileSocialPlatforms = () => MOBILE_SOCIAL_PLATFORMS;
    export const formatMobileSocialLiveState = () => ({ label: "在线", tone: "good" });
    export const loadAssistant = async () => {};
    export const loadMobilePluginConfigs = async () => ({ configs: {}, health: {} });
    export const pollSocialProvision = async () => ({});
    export const probeActionChainBackend = async () => ({ ok: true, latencyMs: 10 });
    export const saveMobilePluginConfig = async () => ({ config: { values: {}, secrets: {} }, health: { ok: true, state: "ready", message: "ok" } });
    export const shouldShowMobileSocialSection = (tab, count) => count > 0 && (tab === "all" || tab === "social");
    export const startSocialProvision = async () => ({});
    export const testMobilePluginConfig = async () => ({ ok: true, state: "ready", message: "ok" });
    export const testSocialConnector = async () => ({ ok: true, message: "ok" });
    export const updateActionChainSettings = async () => {};
    export const updateAssistantPlugins = async () => {};
    export const useAssistant = (sel) => (sel ? sel(getState()) : getState());
    useAssistant.getState = getState;
  `,
  "../../lib/assistantConfig": `
    const cfgState = { config: { rev: 1, connectors: [] }, configStale: false };
    export const changeConfig = async () => ({ rev: 2, connectors: [] });
    export const loadConfig = async () => {};
    export const useAssistantConfig = (sel) => (sel ? sel(cfgState) : cfgState);
  `,
  "../../lib/extensions": `
    export const DEFAULT_MOBILE_THEME_ID = "pink-sakura";
    export const MOBILE_BUILTIN_ACTION_CHAIN_PACK = { id: "action-chain", nameZh: "行动链快决策", version: "1.0.0", category: "capability", icon: "sparkles", descriptionZh: "快决策" };
    export const MOBILE_BUILTIN_COMPUTER_USE_PACK = { id: "computer-use", nameZh: "跨端桌面操控 (OpenCU)", version: "1.0.0", category: "capability", icon: "monitor", descriptionZh: "跨端操控" };
    export const OFFICIAL_EXT_SOURCE_ID = "official";
    export const OPENCU_UPSTREAM_ATTRIBUTION = { name: "Daily-AC/opencu", license: "MIT", repoUrl: "https://github.com/Daily-AC/opencu" };
    export const getAvailableMobileThemes = () => [{ pack: { id: "pink-sakura", name: "Sakura", nameZh: "樱粉", version: "1.0.0", descriptionZh: "默认主题", modes: ["light"], defaultMode: "light", preview: {}, tags: [] }, source: "builtin" }];
    export const getMobilePluginWebhookPresets = () => [];
    export const getMobileStoreThemes = () => [];
    export const getMobileStorePlugins = () => [
      { sourceId: "official", entry: { id: "feishu-group-bot", name: "Feishu Bot", nameZh: "飞书群机器人", version: "1.0.0", category: "webhook", icon: "bell", descriptionZh: "推送到飞书群" } },
      { sourceId: "official", entry: { id: "bark-ios-push", name: "Bark", nameZh: "Bark iOS 推送", version: "1.0.0", category: "webhook", icon: "bell", descriptionZh: "推送到 iOS" } },
    ];
    export const isActionChainPlugin = (p) => p.id === "action-chain";
    export const isAiBrowserPlugin = (p) => p.id === "ai-browser";
    export const isComputerUsePlugin = (p) => p.id === "computer-use";
    export const isThemeUpdateAvailable = () => false;
    export const resolvePluginDisplayIcon = (p) => p.icon || "blocks";
    export const resolvePluginUpstream = () => undefined;
    const extState = {
      activeThemeId: "pink-sakura",
      installedPlugins: [],
      sources: [],
      catalogs: { official: { status: "ready" } },
      plugins: { aiBrowser: false, computerUse: false },
      refreshAllSources: async () => {},
      setActiveTheme: () => {},
      setPluginEnabled: () => {},
      setPocketPluginEnabled: () => {},
      installPlugin: async () => ({ nameZh: "ok", version: "1.0.0" }),
      installBuiltinPlugin: (p) => p,
      uninstallPlugin: () => {},
      installTheme: async () => ({ nameZh: "ok", version: "1.0.0" }),
      uninstallTheme: () => {},
      addSource: () => ({ ok: true }),
      removeSource: () => {},
      toggleSource: () => {},
    };
    export const useExtensions = () => extState;
    useExtensions.getState = () => extState;
  `,
};

installMobileTsxHooks({
  namespace: "beta5-mobile-taxonomy",
  stubs: STUBS,
  transpileTs: true,
  stripBinaryRequires: true,
});

const { default: PluginsScreen } = await import("../src/app/assistant-config/plugins.tsx");
const { MobileSdkPluginCenter } = await import("../src/components/MobileSdkPluginCenter.tsx");

test("Mobile PluginsScreen places Assistant SDK & Shared Capability plugins at top above Themes, separates webhook notifications, and renders audience filter", () => {
  const html = renderToStaticMarkup(React.createElement(PluginsScreen));

  // 0. Sleek unified rounded search bar sits at top ABOVE category bar with integrated magnify icon
  const searchIdx = html.indexOf('data-testid="mobile-marketplace-search"');
  const segIdx = html.indexOf('data-segmented="1"');
  assert.ok(searchIdx > 0, "Mobile marketplace must render sleek rounded mobile-marketplace-search container");
  assert.ok(segIdx > searchIdx, "Sleek search bar must sit cleanly above the category segmented control");
  const searchSlice = html.slice(searchIdx, segIdx);
  assert.ok(searchSlice.includes('data-icon="magnify"'), "Search bar must integrate leading search icon inside container");

  // 1. Audience filter bar uses minimal borderless underline text tabs (ZERO oval pill borders!)
  assert.ok(html.includes('data-testid="mobile-marketplace-audience-filter"'));
  assert.ok(html.includes('data-testid="mobile-audience-all"'));
  assert.ok(html.includes('data-testid="mobile-audience-assistant"'));
  assert.ok(html.includes('data-testid="mobile-audience-shared"'));
  assert.match(
    html,
    /data-testid="mobile-audience-all"[^>]*role="tab"[^>]*data-border-radius="0"[^>]*data-border-width="0"[^>]*data-bg="transparent"[^>]*data-border-bottom-width="2"/,
    "Mobile audience filter must render borderless underline text tabs, never rounded pills",
  );

  // 2. Section order: Assistant SDK -> Shared Capabilities -> Notifications -> Themes (never buried below Themes!)
  const asstIdx = html.indexOf('data-testid="mobile-mkt-section-assistant-sdk"');
  const sharedIdx = html.indexOf('data-testid="mobile-mkt-section-shared"');
  const notifyIdx = html.indexOf('data-testid="mobile-mkt-section-notifications"');
  const themeIdx = html.indexOf('<h3 data-ui="SectionHeader">主题</h3>');

  assert.ok(asstIdx > 0, "Assistant SDK section must render on default tab=all");
  assert.ok(sharedIdx > asstIdx, "Shared capability section must follow Assistant SDK section");
  assert.ok(notifyIdx > sharedIdx, "Notifications section must follow Shared capability section");
  assert.ok(themeIdx > notifyIdx, "Themes must appear AFTER plugin sections on default tab=all");

  // 3. Strict separation: webhook bots live ONLY in notifications section, NOT in shared section
  const sharedSlice = html.slice(sharedIdx, notifyIdx);
  const notifySlice = html.slice(notifyIdx, themeIdx);
  assert.equal(sharedSlice.includes("飞书群机器人"), false, "Feishu webhook bot must NOT appear inside shared capabilities");
  assert.equal(sharedSlice.includes("Bark iOS 推送"), false, "Bark push must NOT appear inside shared capabilities");
  assert.ok(notifySlice.includes("飞书群机器人"), "Feishu webhook bot must appear in notifications section");
  assert.ok(notifySlice.includes("Bark iOS 推送"), "Bark push must appear in notifications section");

  // 4. Calm grouped native rows: quiet plain-text status, chevron navigation, ZERO inline forms, ZERO SDK v1 pill, 0 retired wording
  assert.ok(html.includes('data-icon="chevron-right"'), "Catalog rows must indicate navigation to dedicated detail page");
  assert.equal(html.includes('data-testid="mobile-sdk-form-'), false, "Catalog view must never mount inline accordion forms");
  assert.equal(html.includes(">SDK v1<"), false, "Calm Mobile SDK rows must hide visible SDK v1 pill");
  assert.equal(/配置|工具箱|连接器/.test(html), false, "Mobile marketplace must never emit retired wording");
});

test("Mobile PluginsScreen renders Dedicated Full-Screen Plugin Detail Subpage with reversible Back button, dependency jump, and clean parameter form", () => {
  try {
    mockSearchParams.plugin = "sticker-studio";
    const stickerHtml = renderToStaticMarkup(React.createElement(PluginsScreen));
    assert.ok(stickerHtml.includes('data-testid="mobile-sdk-plugin-detail-page"'));
    assert.ok(stickerHtml.includes('data-testid="mobile-sdk-plugin-detail-back"'));
    assert.ok(stickerHtml.includes('data-testid="mobile-sdk-dep-jump-image-gen"'));
    assert.ok(stickerHtml.includes("前往设置 AI 生图"));
    assert.ok(stickerHtml.includes("提供的能力"));
    assert.equal(stickerHtml.includes('data-testid="mobile-sdk-card-image-gen"'), false, "Dedicated detail subpage must replace catalog list");
    assert.equal(/配置|工具箱|连接器/.test(stickerHtml), false);

    mockSearchParams.plugin = "image-gen";
    const imageHtml = renderToStaticMarkup(React.createElement(PluginsScreen));
    assert.ok(imageHtml.includes('data-testid="mobile-sdk-plugin-detail-page"'));
    assert.ok(imageHtml.includes('data-testid="mobile-sdk-form-image-gen"'));
    assert.ok(imageHtml.includes('data-testid="mobile-sdk-save-btn-image-gen"'));
    assert.ok(imageHtml.includes("参数设置"));
    assert.equal(/配置|工具箱|连接器/.test(imageHtml), false);
  } finally {
    delete mockSearchParams.plugin;
  }
});

test("MobileSdkPluginCenter audienceFilter accurately slices assistant (10) vs shared (5) plugins", () => {
  const palette = {
    ink: "#111827",
    muted: "#52525B",
    primary: "#E11D48",
    onPrimary: "#FFFFFF",
    divider: "#E5E7EB",
    surface: "#FFFFFF",
    surface2: "#F8F9FA",
    accentText: "#BE123C",
    accentContainer: "#FFF1F2",
  };
  const asstHtml = renderToStaticMarkup(
    React.createElement(MobileSdkPluginCenter, {
      palette,
      plugins: { "image-gen": true, herdr: true },
      audienceFilter: "assistant",
      onTogglePlugin: () => {},
    }),
  );
  const sharedHtml = renderToStaticMarkup(
    React.createElement(MobileSdkPluginCenter, {
      palette,
      plugins: { "image-gen": true, herdr: true },
      audienceFilter: "shared",
      onTogglePlugin: () => {},
    }),
  );
  assert.equal((asstHtml.match(/data-testid="mobile-sdk-card-/g) ?? []).length, 10);
  assert.equal((sharedHtml.match(/data-testid="mobile-sdk-card-/g) ?? []).length, 5);
  assert.ok(asstHtml.includes('data-testid="mobile-sdk-card-image-gen"'));
  assert.equal(asstHtml.includes('data-testid="mobile-sdk-card-herdr"'), false);
  assert.ok(sharedHtml.includes('data-testid="mobile-sdk-card-herdr"'));
  assert.equal(sharedHtml.includes('data-testid="mobile-sdk-card-image-gen"'), false);
});

test("Mobile PluginsScreen hides ghost empty plugin headers on tab=installed with 0 enabled plugins and keeps audience search counts consistent", () => {
  const prevPlugins = mockAssistantPlugins;
  try {
    mockSearchParams.tab = "installed";
    mockAssistantPlugins = {};
    const installedHtml = renderToStaticMarkup(React.createElement(PluginsScreen));
    assert.equal(
      installedHtml.includes('data-testid="mobile-mkt-section-assistant-sdk"'),
      false,
      "tab=installed with 0 enabled assistant plugins must hide empty assistant section header",
    );
    assert.equal(
      installedHtml.includes('data-testid="mobile-mkt-section-shared"'),
      false,
      "tab=installed with 0 enabled shared plugins must hide empty shared section header",
    );
    assert.ok(installedHtml.includes("暂无已启用的插件"), "tab=installed with 0 plugins should render clean empty message");
  } finally {
    delete mockSearchParams.tab;
    mockAssistantPlugins = prevPlugins;
  }

  const palette = {
    ink: "#111827",
    muted: "#52525B",
    primary: "#E11D48",
    onPrimary: "#FFFFFF",
    divider: "#E5E7EB",
    surface: "#FFFFFF",
    surface2: "#F8F9FA",
    accentText: "#BE123C",
    accentContainer: "#FFF1F2",
  };
  const searchHtml = renderToStaticMarkup(
    React.createElement(MobileSdkPluginCenter, {
      palette,
      plugins: { "image-gen": true },
      audienceFilter: "assistant",
      queryWords: ["小羊专属"],
      onTogglePlugin: () => {},
    }),
  );
  assert.equal((searchHtml.match(/data-testid="mobile-sdk-card-/g) ?? []).length, 10);
});
