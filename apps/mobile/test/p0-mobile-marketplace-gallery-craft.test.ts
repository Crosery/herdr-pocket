/**
 * Permanent P0 Mobile regression suite for v0.3.46-beta.7:
 * Extension Marketplace Minimalist Visual Cover Gallery Redesign (1:1 Mobile Parity).
 *
 * Uses the real compiled TSX interactive React host (`_tsxRenderHelper.mjs`) with ZERO
 * `readFileSync` on `.tsx`/`.css` files. Covers:
 * 1. `resolveMobileCoverSpec` & `<MobilePluginCoverArt />` across all 15 official SDK plugins,
 *    shared capability packs, notification templates, workflow plugins, themes & icon themes
 *    in BOTH Light and Dark `makePalette()` modes (zero emoji, zero external URLs, zero banned
 *    green hexes, zero hardcoded white wireframe frames in Dark mode).
 * 2. `<MobileSdkPluginCenter layout="gallery" />` renders dotted-pastel covers, 0 nested
 *    4-category sub-group headers, 0 bare `snake_case` tool names, 0 `SDK v1`, 0 retired copy,
 *    and supports full card-tap -> `MobileSdkPluginDetailPage` (with hero cover + metadata box)
 *    -> dependency jump -> reversible Back navigation.
 * 3. Real `<PluginsScreen />` in Light & Dark themes: gallery covers across SDK plugins, shared
 *    packs (AI Browser / OpenCU / Action Chain), notification templates (Feishu / DingTalk / Bark),
 *    and themes; leading 14px icons on zero-radius underline audience tabs; interactive audience
 *    filtering and detail round-trip; full visual/copy/color hygiene.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  ALL_ASSISTANT_PLUGIN_IDS,
  OFFICIAL_ASSISTANT_PLUGIN_CATALOG,
} from "../../../packages/protocol/src/index.ts";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandSource,
  findNodes,
  flattenStyle,
  installMobileTsxHooks,
  type RenderedNode,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_BETA7_MOBILE_GALLERY_HOST__";
const PLUGINS_KEY = "__HP_BETA7_MOBILE_GALLERY_PLUGINS__";
const ACTIVATED_THEMES_KEY = "__HP_BETA7_MOBILE_GALLERY_ACTIVATED_THEMES__";
const host = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;
(globalThis as Record<string, unknown>)[ACTIVATED_THEMES_KEY] = [] as string[];
(globalThis as Record<string, unknown>)[PLUGINS_KEY] = {
  herdr: true,
  uniflo: true,
  "image-gen": true,
  "sticker-studio": true,
  "diagram-craft": false,
} as Record<string, boolean>;

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const RETIRED_COPY_RE = /配置|工具箱|连接器/;
const BANNED_GREEN_HEX_RE = /#(?:15803d|059669|10b981|22c55e|4ade80|16a34a|34d399)\b/i;
const EXTERNAL_URL_RE = /\bhttps?:\/\/|data:image\//i;
const BARE_SNAKE_TOOL_RE =
  /\b(?:image_generate|image_edit|video_generate|sticker_create|tts_speak|diagram_render_svg|doc_outline_digest|translate_prepare_brief|rss_fetch_feed|brief_compose_digest|list_agents|search_sessions|browser_act|inspect_workspace|web_search)\b/;

installMobileTsxHooks({
  namespace: "hp-beta7-mobile-gallery",
  transpileTs: true,
  stripBinaryRequires: true,
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const Platform = { OS: "ios", select: (m) => m.ios ?? m.default };
      export const Linking = { openURL: async () => true };
      export const View = makeHost("View");
      export const ScrollView = makeHost("ScrollView");
      export const Pressable = makeHost("Pressable");
      export const TextInput = makeHost("TextInput");
      export default { Platform, Linking, View, ScrollView, Pressable, TextInput };
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export function Text(props) { return createElement("Text", props, props?.children); }
    `,
    "react-native-reanimated": `
      export const Easing = { bezier: () => (t) => t };
    `,
    "@expo/vector-icons": `
      import { createElement } from "react";
      export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }
    `,
    "expo-router": `
      export const Stack = { Screen: () => null };
      export function useLocalSearchParams() { return {}; }
    `,
    "expo-clipboard": `export async function setStringAsync() {}`,
    "react-native-qrcode-svg": `
      import { createElement } from "react";
      export default function QRCode(props) { return createElement("QRCode", props); }
    `,
    "../../components/ui": `
      import { createElement } from "react";
      export function PageBackground(props) { return createElement("PageBackground", props, props?.children); }
      export function Card(props) { return createElement("Card", props, props?.children); }
      export function SectionHeader(props) { return createElement("SectionHeader", props, props?.title, props?.right); }
    `,
    "../../components/rows": `
      import { createElement } from "react";
      export function Row(props) { return createElement("Row", props, props?.title, props?.sub, props?.right, props?.children); }
      export function RowDivider() { return createElement("RowDivider", null); }
      export function Toggle(props) { return createElement("Toggle", props); }
    `,
    "../../components/configParts": `
      import { createElement } from "react";
      export function ConfigSnackbar(props) { return props?.message ? createElement("ConfigSnackbar", props, props.message) : null; }
      export function Field(props) { return createElement("Field", props, props?.title, props?.children); }
      export function Input(props) { return createElement("Input", props); }
      export function Pill(props) { return createElement("Pill", props, props?.text); }
    `,
    "../../components/pocket": `
      import { createElement } from "react";
      export function PocketButton(props) { return createElement("PocketButton", props, props?.children); }
      export function PocketChip(props) { return createElement("PocketChip", props, props?.label); }
      export function PocketChips(props) { return createElement("PocketChips", props, props?.children); }
      export function PocketSegmented(props) {
        return createElement(
          "PocketSegmented",
          props,
          (props?.segments || []).map((s) => createElement("Segment", { key: s.value, value: s.value }, s.label)),
        );
      }
      export function PocketSheet(props) { return props?.visible ? createElement("PocketSheet", props, props?.children) : null; }
      export function RowAction(props) { return createElement("RowAction", props); }
    `,
    "../../theme/theme": `
      import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}";
      export function usePalette() { return makePalette(globalThis.${HOST_KEY}.isDark()); }
    `,
    "../../lib/assistant": `
      const base = {
        pluginConfigs: {
          "image-gen": {
            values: { provider: "openai_compat", baseUrl: "https://api.example.com/v1", model: "gpt-image-1" },
            secrets: { apiKey: { set: true, hint: "9012" } },
          },
        },
        webhooks: [],
        loaded: true,
        actionChainEnabled: false,
        actionChainBackend: null,
        actionChainHasApiKey: false,
        actionChainKeyPreview: "",
      };
      const getState = () => ({ ...base, plugins: globalThis.${PLUGINS_KEY} });
      export const MOBILE_SOCIAL_PLATFORMS = [
        { id: "wechat", name: "微信", icon: "wechat", tagline: "扫码接入微信" },
      ];
      export const brandForMobileConnector = () => "wechat";
      export const cancelSocialProvision = async () => {};
      export const completeDemoSocialProvision = async () => ({});
      export const connectSocialManual = async () => ({ connector: { label: "微信", ownerPaired: true } });
      export const filterMobileSocialPlatforms = () => MOBILE_SOCIAL_PLATFORMS;
      export const formatMobileSocialLiveState = () => ({ label: "在线", tone: "good" });
      export const loadAssistant = async () => {};
      export const loadMobilePluginConfigs = async () => ({ configs: base.pluginConfigs, health: {} });
      export const pollSocialProvision = async () => ({});
      export const probeActionChainBackend = async () => ({ ok: true, latencyMs: 12 });
      export const saveMobilePluginConfig = async () => ({ config: { values: {}, secrets: {} }, health: { ok: true, state: "ready", message: "已就绪" } });
      export const shouldShowMobileSocialSection = (tab, count) => count > 0 && (tab === "all" || tab === "social");
      export const startSocialProvision = async () => ({});
      export const testMobilePluginConfig = async () => ({ ok: true, state: "ready", message: "连通正常" });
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
      export const DEFAULT_MOBILE_THEME_ID = "minimal-white";
      export const MOBILE_BUILTIN_ACTION_CHAIN_PACK = {
        id: "action-chain",
        name: "Action Chain",
        nameZh: "行动链快决策",
        version: "1.0.0",
        category: "capability",
        icon: "sparkles",
        descriptionZh: "四级快速定位与移动鼠标让权保护",
      };
      export const MOBILE_BUILTIN_COMPUTER_USE_PACK = {
        id: "computer-use",
        name: "Computer Use",
        nameZh: "跨端桌面操控 (OpenCU)",
        version: "1.0.0",
        category: "capability",
        icon: "monitor",
        descriptionZh: "跨平台桌面与 Android 自动化操控",
        upstream: { name: "Daily-AC/opencu", license: "MIT", repoUrl: "https://github.com/Daily-AC/opencu" },
      };
      export const OFFICIAL_EXT_SOURCE_ID = "official";
      export const OPENCU_UPSTREAM_ATTRIBUTION = { name: "Daily-AC/opencu", license: "MIT", repoUrl: "https://github.com/Daily-AC/opencu" };
      export const getAvailableMobileThemes = () => [
        {
          pack: {
            id: "minimal-white",
            name: "Minimal White",
            nameZh: "极简纯白",
            version: "1.0.0",
            descriptionZh: "高可读中性界面，支持明暗双主题自动切换",
            modes: ["light", "dark"],
            defaultMode: "light",
            preview: {
              light: { page: "#FFFFFF", surface: "#F8F9FA", primary: "#18181B", ink: "#111214", accent: "#2563EB" },
              dark: { page: "#0E0F12", surface: "#16171C", primary: "#E4E4E7", ink: "#F4F5F8", accent: "#93C5FD" },
            },
            tags: ["minimal"],
          },
          source: "builtin",
        },
        {
          pack: {
            id: "pink-sakura",
            name: "Sakura Pink",
            nameZh: "柔和樱粉",
            version: "1.0.0",
            descriptionZh: "温和低饱和粉调外观，适配明暗双主题",
            modes: ["light", "dark"],
            defaultMode: "light",
            preview: {
              light: { page: "#FFF8FA", surface: "#FFFFFF", primary: "#E11D48", ink: "#1F1621", accent: "#BE185D" },
              dark: { page: "#161116", surface: "#1F171F", primary: "#FDA4AF", ink: "#F8F1F4", accent: "#FB7185" },
            },
            tags: ["pink"],
          },
          source: "builtin",
        },
      ];
      export const getMobilePluginWebhookPresets = () => [];
      export const getMobileStoreThemes = () => [];
      export const getMobileStorePlugins = () => [
        { sourceId: "official", entry: { id: "ai-browser", name: "AI Browser", nameZh: "AI 浏览器", version: "1.0.0", category: "capability", icon: "globe", descriptionZh: "跨平台浏览器，支持操作流与接口抓包" } },
        { sourceId: "official", entry: { id: "feishu-group-bot", name: "Feishu Bot", nameZh: "飞书群机器人", version: "1.0.0", category: "webhook", icon: "bell", descriptionZh: "将任务播报推送到飞书群" } },
        { sourceId: "official", entry: { id: "dingtalk-group-bot", name: "DingTalk Bot", nameZh: "钉钉群机器人", version: "1.0.0", category: "webhook", icon: "bell", descriptionZh: "将异常告警推送到钉钉群" } },
        { sourceId: "official", entry: { id: "bark-ios-push", name: "Bark Push", nameZh: "Bark iOS 推送", version: "1.0.0", category: "webhook", icon: "bell", descriptionZh: "向 iPhone 发送实时轻量推送" } },
      ];
      export const isActionChainPlugin = (p) => p.id === "action-chain";
      export const isAiBrowserPlugin = (p) => p.id === "ai-browser";
      export const isComputerUsePlugin = (p) => p.id === "computer-use";
      export const isThemeUpdateAvailable = () => false;
      export const resolvePluginUpstream = (p) => p.upstream;
      const extState = {
        activeThemeId: "minimal-white",
        installedPlugins: [],
        sources: [],
        catalogs: { official: { status: "ready" } },
        plugins: { aiBrowser: false, computerUse: false },
        refreshAllSources: async () => {},
        setActiveTheme: (id) => {
          globalThis.${ACTIVATED_THEMES_KEY}.push(String(id));
        },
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
  },
});

const { makePalette } = await import("../src/theme/tokens.ts");
const {
  MOBILE_COVER_DEFAULT_HEIGHT,
  MOBILE_COVER_DETAIL_HEIGHT,
  MobilePluginCoverArt,
  resolveMobileCoverSpec,
} = await import("../src/components/MobilePluginCoverArt.tsx");
const { MobileSdkPluginCenter } = await import("../src/components/MobileSdkPluginCenter.tsx");
const { default: PluginsScreen } = await import("../src/app/assistant-config/plugins.tsx");

function collectAllStyleStrings(nodes: RenderedNode[]): string[] {
  const out: string[] = [];
  const walk = (list: Array<RenderedNode | string>) => {
    for (const item of list) {
      if (typeof item === "string" || !item || typeof item !== "object") continue;
      const st = flattenStyle(item.props?.style);
      for (const v of Object.values(st)) {
        if (typeof v === "string") out.push(v);
      }
      if (typeof item.props?.color === "string") out.push(item.props.color);
      if (Array.isArray(item.children)) walk(item.children);
    }
  };
  walk(nodes);
  return out;
}

function collectAccessibilityLabels(nodes: RenderedNode[]): string[] {
  const out: string[] = [];
  const walk = (list: Array<RenderedNode | string>) => {
    for (const item of list) {
      if (typeof item === "string" || !item || typeof item !== "object") continue;
      if (typeof item.props?.accessibilityLabel === "string") out.push(item.props.accessibilityLabel);
      if (Array.isArray(item.children)) walk(item.children);
    }
  };
  walk(nodes);
  return out;
}

test("resolveMobileCoverSpec & MobilePluginCoverArt cover every SDK plugin, capability pack, notification, workflow, theme & icon-theme in Light and Dark", () => {
  const lightPalette = makePalette(false);
  const darkPalette = makePalette(true);

  const matrix: Array<{ id: string; kind: "sdk" | "capability" | "notification" | "workflow" | "theme" | "icon-theme" }> = [
    ...ALL_ASSISTANT_PLUGIN_IDS.map((id) => ({ id, kind: "sdk" as const })),
    { id: "ai-browser", kind: "capability" },
    { id: "computer-use", kind: "capability" },
    { id: "action-chain", kind: "capability" },
    { id: "feishu-group-bot", kind: "notification" },
    { id: "dingtalk-group-bot", kind: "notification" },
    { id: "wecom-group-bot", kind: "notification" },
    { id: "bark-ios-push", kind: "notification" },
    { id: "agent-workflow-quota-guard", kind: "workflow" },
    { id: "minimal-white", kind: "theme" },
    { id: "uniflo-mono", kind: "icon-theme" },
  ];

  const seenFamilies = new Set<string>();

  for (const item of matrix) {
    const spec = resolveMobileCoverSpec(item.id, item.kind);
    seenFamilies.add(spec.family);

    assert.notEqual(spec.backdropLight, spec.backdropDark, `${item.id}: Light & Dark backdrops must differ`);
    assert.notEqual(spec.accentLight, spec.accentDark, `${item.id}: Light & Dark accents must differ`);
    assert.equal(BANNED_GREEN_HEX_RE.test(JSON.stringify(spec)), false, `${item.id}: cover spec must not contain banned green hexes`);
    assert.equal(EMOJI_RE.test(JSON.stringify(spec)), false, `${item.id}: cover spec must contain zero emoji`);
    assert.equal(EXTERNAL_URL_RE.test(JSON.stringify(spec)), false, `${item.id}: cover spec must contain zero external URLs`);

    for (const [dark, palette] of [
      [false, lightPalette],
      [true, darkPalette],
    ] as const) {
      host.reset();
      const tree = host.render(MobilePluginCoverArt, {
        pluginId: item.id,
        kind: item.kind,
        palette,
        badgeLabel: item.kind === "sdk" ? "已启用" : undefined,
        badgeActive: item.kind === "sdk",
      });
      const root = findNodes(tree, (n) => n.props?.testID === `mobile-plugin-cover-${item.id}`)[0];
      assert.ok(root, `dark=${dark} ${item.id}: must render cover root`);
      const rootStyle = flattenStyle(root.props?.style);
      assert.equal(rootStyle.height, MOBILE_COVER_DEFAULT_HEIGHT);
      assert.equal(rootStyle.backgroundColor, dark ? spec.backdropDark : spec.backdropLight);

      const visibleText = collectText(tree);
      assert.equal(EMOJI_RE.test(visibleText), false, `dark=${dark} ${item.id}: cover text must contain zero emoji`);

      const styles = collectAllStyleStrings(tree);
      for (const colorVal of styles) {
        assert.equal(BANNED_GREEN_HEX_RE.test(colorVal), false, `dark=${dark} ${item.id}: banned green color ${colorVal}`);
        if (dark && item.kind !== "theme") {
          assert.equal(/^#(?:fff|ffffff)$/i.test(colorVal.trim()), false, `dark=${dark} ${item.id}: dark cover must never hardcode white surface`);
        }
      }
    }
  }

  // All 7 wireframe families must be covered across the catalog
  for (const family of ["studio", "audio", "diagram", "editorial", "kanban", "window", "theme"] as const) {
    assert.ok(seenFamilies.has(family), `Missing cover family ${family}`);
  }
});

test("MobileSdkPluginCenter layout='gallery' omits nested sub-groups, hides snake_case tools, aligns needs_config warn badge, and navigates card tap -> detail -> dep jump -> back", () => {
  for (const dark of [false, true]) {
    host.reset();
    host.setDark(dark);
    const palette = makePalette(dark);
    const enabledMap: Record<string, boolean> = {
      "sticker-studio": true,
      "image-gen": false,
      "video-gen": true,
      "diagram-craft": true,
      herdr: true,
    };

    let tree = host.render(MobileSdkPluginCenter, {
      palette,
      plugins: enabledMap,
      layout: "gallery" as const,
      onTogglePlugin: () => {},
    });

    // 1. Flat gallery omits nested 4-category sub-group headers
    const groupNodes = findNodes(tree, (n) => typeof n.props?.testID === "string" && n.props.testID.startsWith("mobile-sdk-group-"));
    assert.equal(groupNodes.length, 0, `dark=${dark}: gallery mode must omit nested mobile-sdk-group-* headings`);

    // 2. Every official SDK plugin renders a 12px-radius gallery card with 96px cover art
    for (const entry of OFFICIAL_ASSISTANT_PLUGIN_CATALOG) {
      const card = findNodes(tree, (n) => n.props?.testID === `mobile-sdk-card-${entry.id}`)[0];
      assert.ok(card, `dark=${dark}: missing gallery card for ${entry.id}`);
      assert.equal(flattenStyle(card.props?.style).borderRadius, 12);
      const cover = findNodes([card], (n) => n.props?.testID === `mobile-plugin-cover-${entry.id}`)[0];
      assert.ok(cover, `dark=${dark}: gallery card ${entry.id} must render MobilePluginCoverArt`);
      assert.equal(flattenStyle(cover.props?.style).height, MOBILE_COVER_DEFAULT_HEIGHT);
    }

    // 2b. P1-4: Enabled plugin in needs_config state (video-gen with no API config) renders "待设置" + warn dot (NEVER "已启用" / accentText!)
    const videoCard = findNodes(tree, (n) => n.props?.testID === "mobile-sdk-card-video-gen")[0];
    assert.ok(videoCard, `dark=${dark}: missing video-gen card`);
    const videoBadge = findNodes([videoCard], (n) => n.props?.testID === "mobile-plugin-cover-badge-video-gen")[0];
    assert.ok(videoBadge, `dark=${dark}: needs_config enabled card must render cover badge`);
    assert.equal(collectText([videoBadge]), "待设置", `dark=${dark}: needs_config cover badge must say 待设置, never 已启用`);
    const videoDot = findNodes([videoBadge], (n) => n.props?.testID === "mobile-plugin-cover-badge-dot-video-gen")[0];
    assert.ok(videoDot, `dark=${dark}: missing cover badge dot for video-gen`);
    assert.equal(flattenStyle(videoDot.props?.style).backgroundColor, palette.warn, `dark=${dark}: needs_config cover badge dot must use warn tone`);
    assert.notEqual(flattenStyle(videoDot.props?.style).backgroundColor, palette.accentText);
    assert.ok(collectText([videoCard]).includes("官方 · 待设置"));
    assert.ok(collectText([videoCard]).includes("参数设置"));

    // Ready enabled plugin (diagram-craft) renders "已启用" + accentText dot; disabled plugin (image-gen) renders no badge
    const diagramBadge = findNodes(tree, (n) => n.props?.testID === "mobile-plugin-cover-badge-diagram-craft")[0];
    assert.ok(diagramBadge, `dark=${dark}: ready enabled plugin must render cover badge`);
    assert.equal(collectText([diagramBadge]), "已启用");
    const diagramDot = findNodes([diagramBadge], (n) => n.props?.testID === "mobile-plugin-cover-badge-dot-diagram-craft")[0];
    assert.equal(flattenStyle(diagramDot?.props?.style).backgroundColor, palette.accentText);
    assert.equal(
      findNodes(tree, (n) => n.props?.testID === "mobile-plugin-cover-badge-image-gen").length,
      0,
      `dark=${dark}: disabled plugin must not render cover badge`,
    );

    // 2c. P1-4 on MobileSdkPluginDetailPage hero banner: tapping video-gen shows matching "待设置" + warn dot
    const videoBtn = findNodes(tree, (n) => n.props?.testID === "mobile-sdk-params-btn-video-gen")[0];
    assert.ok(videoBtn && typeof videoBtn.props?.onPress === "function");
    videoBtn.props.onPress();
    tree = host.render(MobileSdkPluginCenter, {
      palette,
      plugins: enabledMap,
      layout: "gallery" as const,
      onTogglePlugin: () => {},
    });
    const videoDetailCover = findNodes(tree, (n) => n.props?.testID === "mobile-sdk-detail-cover-video-gen")[0];
    assert.ok(videoDetailCover, `dark=${dark}: detail page must render video-gen hero cover`);
    const videoDetailBadge = findNodes([videoDetailCover], (n) => n.props?.testID === "mobile-plugin-cover-badge-video-gen")[0];
    assert.ok(videoDetailBadge);
    assert.equal(collectText([videoDetailBadge]), "待设置");
    const videoDetailDot = findNodes([videoDetailBadge], (n) => n.props?.testID === "mobile-plugin-cover-badge-dot-video-gen")[0];
    assert.equal(flattenStyle(videoDetailDot?.props?.style).backgroundColor, palette.warn);
    const backFromVideo = findNodes(tree, (n) => n.props?.testID === "mobile-sdk-plugin-detail-back")[0];
    assert.ok(backFromVideo && typeof backFromVideo.props?.onPress === "function");
    backFromVideo.props.onPress();
    tree = host.render(MobileSdkPluginCenter, {
      palette,
      plugins: enabledMap,
      layout: "gallery" as const,
      onTogglePlugin: () => {},
    });

    // 3. Collapsed gallery cards have 0 bare snake_case tool names, 0 SDK v1, 0 retired copy, 0 emoji, 0 banned green hexes
    const galleryText = collectText(tree);
    const galleryA11y = collectAccessibilityLabels(tree).join(" ");
    assert.equal(BARE_SNAKE_TOOL_RE.test(galleryText), false, `dark=${dark}: gallery text must hide bare snake_case tool names`);
    assert.equal(BARE_SNAKE_TOOL_RE.test(galleryA11y), false, `dark=${dark}: gallery accessibility labels must hide bare snake_case tool names`);
    assert.equal(galleryText.includes("SDK v1"), false, `dark=${dark}: gallery must hide SDK v1`);
    assert.equal(RETIRED_COPY_RE.test(galleryText), false, `dark=${dark}: gallery must emit 0 retired words`);
    assert.equal(EMOJI_RE.test(galleryText), false, `dark=${dark}: gallery must emit 0 emoji`);
    assert.ok(galleryText.includes("创意媒体"));
    assert.ok(galleryText.includes("效率工具"));
    assert.ok(galleryText.includes("通用能力"));
    assert.ok(galleryText.includes("官方 · 联动 AI 生图"));

    for (const colorVal of collectAllStyleStrings(tree)) {
      assert.equal(BANNED_GREEN_HEX_RE.test(colorVal), false, `dark=${dark}: gallery rendered banned green ${colorVal}`);
    }

    // 4. Tap sticker-studio gallery card -> navigates into MobileSdkPluginDetailPage with hero cover & metadata box
    const stickerBtn = findNodes(tree, (n) => n.props?.testID === "mobile-sdk-params-btn-sticker-studio")[0];
    assert.ok(stickerBtn && typeof stickerBtn.props?.onPress === "function");
    stickerBtn.props.onPress();

    tree = host.render(MobileSdkPluginCenter, {
      palette,
      plugins: enabledMap,
      layout: "gallery" as const,
      onTogglePlugin: () => {},
    });
    assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-sdk-plugin-detail-page").length, 1);
    const heroCover = findNodes(tree, (n) => n.props?.testID === "mobile-sdk-detail-cover-sticker-studio")[0];
    assert.ok(heroCover, `dark=${dark}: detail page must render hero MobilePluginCoverArt`);
    assert.equal(flattenStyle(heroCover.props?.style).height, MOBILE_COVER_DETAIL_HEIGHT);

    const metaBox = findNodes(tree, (n) => n.props?.testID === "mobile-sdk-detail-meta-sticker-studio")[0];
    assert.ok(metaBox, `dark=${dark}: detail page must render structured metadata info box`);
    const metaText = collectText([metaBox]);
    for (const label of ["插件信息", "版本", "使用对象", "所属分类", "联动依赖", "AI 生图", "来源", "官方内置", "当前状态"]) {
      assert.ok(metaText.includes(label), `dark=${dark}: detail metadata box missing ${label}`);
    }

    // 5. Dependency 1-tap jump from sticker-studio -> image-gen detail page
    const depJump = findNodes(tree, (n) => n.props?.testID === "mobile-sdk-dep-jump-image-gen")[0];
    assert.ok(depJump && typeof depJump.props?.onPress === "function");
    depJump.props.onPress();

    tree = host.render(MobileSdkPluginCenter, {
      palette,
      plugins: enabledMap,
      layout: "gallery" as const,
      onTogglePlugin: () => {},
    });
    assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-sdk-detail-cover-image-gen").length, 1);
    assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-sdk-detail-meta-image-gen").length, 1);
    assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-sdk-form-image-gen").length, 1);

    // 6. Reversible Back button returns cleanly to gallery card grid
    const backBtn = findNodes(tree, (n) => n.props?.testID === "mobile-sdk-plugin-detail-back")[0];
    assert.ok(backBtn && typeof backBtn.props?.onPress === "function");
    backBtn.props.onPress();

    tree = host.render(MobileSdkPluginCenter, {
      palette,
      plugins: enabledMap,
      layout: "gallery" as const,
      onTogglePlugin: () => {},
    });
    assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-sdk-plugin-detail-page").length, 0);
    assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-sdk-card-sticker-studio").length, 1);
  }
});

test("PluginsScreen renders full gallery marketplace across SDK, shared packs, notification templates & themes in Light and Dark with interactive filtering & detail navigation", () => {
  for (const dark of [false, true]) {
    host.reset();
    host.setDark(dark);

    let tree = host.render(PluginsScreen);
    host.flushEffects();

    // 1. Audience tabs keep zero-radius transparent 2px underline style AND render 14px leading icons
    for (const [id, expectedIcon] of [
      ["mobile-audience-all", "view-grid-outline"],
      ["mobile-audience-assistant", "auto-fix"],
      ["mobile-audience-shared", "layers-outline"],
    ] as const) {
      const tabNode = findNodes(tree, (n) => n.props?.testID === id)[0];
      assert.ok(tabNode, `dark=${dark}: missing ${id}`);
      const st = flattenStyle(tabNode.props?.style);
      assert.equal(st.borderRadius, 0);
      assert.equal(st.borderWidth, 0);
      assert.equal(st.backgroundColor, "transparent");
      assert.equal(st.borderBottomWidth, 2);
      const iconNode = findNodes([tabNode], (n) => n.tag === "MaterialCommunityIcons" && n.props?.name === expectedIcon)[0];
      assert.ok(iconNode, `dark=${dark}: ${id} must render leading icon ${expectedIcon}`);
      assert.equal(iconNode.props?.size, 14);
    }

    // 2. Quiet single-line section headers & ZERO nested SDK sub-group headers
    const screenText = collectText(tree);
    assert.ok(screenText.includes("小羊专属 · 创意与效率"));
    assert.ok(screenText.includes("智能体与小羊通用 · 跨端执行与核心能力"));
    assert.ok(screenText.includes("消息推送与通知 · 常用群通知模板"));
    const themeHeader = findNodes(tree, (n) => n.tag === "SectionHeader" && n.props?.title === "主题")[0];
    assert.ok(themeHeader, `dark=${dark}: must preserve SectionHeader title="主题"`);
    assert.equal(
      findNodes(tree, (n) => typeof n.props?.testID === "string" && n.props.testID.startsWith("mobile-sdk-group-")).length,
      0,
      `dark=${dark}: PluginsScreen gallery must omit nested mobile-sdk-group-* headings`,
    );

    // 3. Shared extension packs, notification robots & themes all render gallery covers
    for (const extId of ["ai-browser", "computer-use", "action-chain", "feishu-group-bot", "dingtalk-group-bot", "bark-ios-push"]) {
      const extCard = findNodes(tree, (n) => n.props?.testID === `mobile-ext-card-${extId}`)[0];
      assert.ok(extCard, `dark=${dark}: missing gallery card mobile-ext-card-${extId}`);
      assert.equal(flattenStyle(extCard.props?.style).borderRadius, 12);
      const cover = findNodes([extCard], (n) => n.props?.testID === `mobile-plugin-cover-${extId}`)[0];
      assert.ok(cover, `dark=${dark}: mobile-ext-card-${extId} must include MobilePluginCoverArt`);
    }
    const themeCard = findNodes(tree, (n) => n.props?.testID === "mobile-theme-card-minimal-white")[0];
    assert.ok(themeCard, `dark=${dark}: missing gallery theme card`);
    assert.equal(findNodes([themeCard], (n) => n.props?.testID === "mobile-plugin-cover-minimal-white").length, 1);

    // 4. Cleanliness: 0 retired words, 0 SDK v1, 0 bare snake_case tool names, 0 emoji, 0 banned green hexes
    assert.equal(RETIRED_COPY_RE.test(screenText), false, `dark=${dark}: PluginsScreen must emit 0 retired copy`);
    assert.equal(screenText.includes("SDK v1"), false, `dark=${dark}: PluginsScreen must hide SDK v1`);
    assert.equal(BARE_SNAKE_TOOL_RE.test(screenText), false, `dark=${dark}: PluginsScreen must hide bare snake_case tool names`);
    assert.equal(EMOJI_RE.test(screenText), false, `dark=${dark}: PluginsScreen must emit 0 emoji`);
    for (const colorVal of collectAllStyleStrings(tree)) {
      assert.equal(BANNED_GREEN_HEX_RE.test(colorVal), false, `dark=${dark}: PluginsScreen rendered banned green ${colorVal}`);
    }

    // 5. Interactive audience filter switch -> shared only -> assistant only -> all
    const sharedTab = findNodes(tree, (n) => n.props?.testID === "mobile-audience-shared")[0];
    assert.ok(sharedTab && typeof sharedTab.props?.onPress === "function");
    sharedTab.props.onPress();
    tree = host.render(PluginsScreen);
    assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-mkt-section-shared").length, 1);
    assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-mkt-section-assistant-sdk").length, 0);
    assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-mkt-section-notifications").length, 0);

    const allTab = findNodes(tree, (n) => n.props?.testID === "mobile-audience-all")[0];
    assert.ok(allTab && typeof allTab.props?.onPress === "function");
    allTab.props.onPress();
    tree = host.render(PluginsScreen);
    assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-mkt-section-assistant-sdk").length, 1);

    // 6. Interactive card tap inside PluginsScreen opens MobileSdkPluginDetailPage & back returns cleanly
    const imageCardBtn = findNodes(tree, (n) => n.props?.testID === "mobile-sdk-params-btn-image-gen")[0];
    assert.ok(imageCardBtn && typeof imageCardBtn.props?.onPress === "function");
    imageCardBtn.props.onPress();
    tree = host.render(PluginsScreen);
    assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-sdk-plugin-detail-page").length, 1);
    assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-sdk-detail-cover-image-gen").length, 1);
    assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-sdk-detail-meta-image-gen").length, 1);

    const backBtn = findNodes(tree, (n) => n.props?.testID === "mobile-sdk-plugin-detail-back")[0];
    assert.ok(backBtn && typeof backBtn.props?.onPress === "function");
    backBtn.props.onPress();
    tree = host.render(PluginsScreen);
    assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-sdk-plugin-detail-page").length, 0);
    assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-sdk-card-image-gen").length, 1);

    // 7. P2-2: Tapping an installed non-active theme cover switches theme AND shows toast feedback; tapping active theme is a no-op
    const activated = (globalThis as Record<string, unknown>)[ACTIVATED_THEMES_KEY] as string[];
    activated.length = 0;
    const activeThemeCover = findNodes(tree, (n) => n.props?.testID === "mobile-theme-cover-press-minimal-white")[0];
    assert.ok(activeThemeCover && typeof activeThemeCover.props?.onPress === "function");
    activeThemeCover.props.onPress();
    tree = host.render(PluginsScreen);
    assert.deepEqual(activated, [], `dark=${dark}: tapping already-active theme cover must not re-switch`);

    const sakuraCover = findNodes(tree, (n) => n.props?.testID === "mobile-theme-cover-press-pink-sakura")[0];
    assert.ok(sakuraCover && typeof sakuraCover.props?.onPress === "function");
    sakuraCover.props.onPress();
    tree = host.render(PluginsScreen);
    assert.deepEqual(activated, ["pink-sakura"], `dark=${dark}: tapping installed inactive theme cover must activate it`);
    assert.ok(
      collectText(tree).includes("已切换为「柔和樱粉」"),
      `dark=${dark}: tapping installed inactive theme cover must display toast feedback`,
    );
  }
});
