/**
 * Permanent regression suite for Mobile Track 1 (v0.3.46-beta.4):
 * - Same-`rev` bridge `assistant_config` refresh on all 5 bridges (`*-bridge`) without breaking non-bridge dedup.
 * - Real React rendering of `<MobileChannelOriginMicro />` across WeChat owner DM, WeChat group with human name,
 *   Assistant outbound reply, QQ reachout, opaque `m.wechat` filtering, `[微信]` stripping, and App default (0 tag).
 * - Real interactive React hook-host execution of `<PluginsScreen />` QR provisioning completion:
 *   confirmation state (`已接入 <平台>，正在返回社交账号列表…`) + 1-tap `立即返回` + automatic return
 *   after `QR_COMPLETE_AUTO_RETURN_MS` (1200ms) with clean timer disposal.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  QR_COMPLETE_AUTO_RETURN_MS,
  stripRedundantChannelPrefix,
  type AssistantConfigView,
  type AssistantConnectorConfig,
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
} from "./_tsxRenderHelper.mjs";

const GLOBAL_HOST_KEY = "__hpMobileT1ReactHost";
const INITIAL_CONFIG_REV = 9;
const OLDER_CONFIG_REV = 8;
const AUTO_RETURN_BUFFER_MS = 160;
const MICRO_TICK_WAIT_MS = 25;

const host = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[GLOBAL_HOST_KEY] = host;

const mockSettingsState = {
  server: "https://pocket.example.com" as string | null,
  textScale: 1,
  set: () => {},
};
const mockLiveState = {
  self: { id: "phone-1", name: "MyPhone" },
  devices: {} as Record<string, { name: string }>,
  lifecycle: undefined,
  lifecycleServerSynced: true,
  lifecycleLegacyFallback: false,
};
const mockRouteParams: { tab?: string } = { tab: "social" };

let mockPollStatus: "pending" | "connected" = "pending";
let mockAttemptCounter = 0;
let cancelledAttempts: string[] = [];
let loadConfigFetchCount = 0;
let serverConfigPayload: AssistantConfigView = {
  rev: INITIAL_CONFIG_REV,
  name: "小羊",
  providers: [],
  models: [],
  voice: { provider: null, key: { set: false, hint: null, from: null } },
  connectors: [
    {
      id: "c_wx_1",
      kind: "wechat",
      role: "im",
      label: "微信",
      enabled: true,
      liveState: "connecting",
      ownerPaired: true,
    },
  ],
  edited: false,
  warnings: [],
};

const STUBS: Record<string, string> = {
  react: createVirtualReactHostSource(GLOBAL_HOST_KEY),
  "react/jsx-runtime": createVirtualJsxRuntimeSource(),
  zustand: createVirtualZustandSource(),
  "react-native": `
    import React from "react";
    export const Platform = { OS: "ios" };
    export const Linking = { openURL: async () => {} };
    export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s };
    export const View = ({ children, ...rest }) => React.createElement("View", rest, children);
    export const Pressable = ({ children, onPress, ...rest }) =>
      React.createElement("Pressable", { ...rest, onPress }, typeof children === "function" ? children({ pressed: false }) : children);
    export const ScrollView = ({ children, ...rest }) => React.createElement("ScrollView", rest, children);
    export default { Platform, Linking, StyleSheet, View, Pressable, ScrollView };
  `,
  "react-native-paper": `
    import React from "react";
    export const Text = ({ children, ...rest }) => React.createElement("Text", rest, children);
  `,
  "expo-router": `
    import React from "react";
    export const Stack = { Screen: () => null };
    export const router = { push: () => {} };
    export function useFocusEffect() {}
    export function useLocalSearchParams() { return globalThis.__hpMobileT1RouteParams || {}; }
  `,
  "expo-clipboard": `export async function setStringAsync() {}`,
  "@expo/vector-icons": `
    import React from "react";
    export const MaterialCommunityIcons = ({ name, color, size }) =>
      React.createElement("Icon", { name, color, size });
  `,
  "react-native-qrcode-svg": `
    import React from "react";
    export default function QRCode({ value }) {
      return React.createElement("QRCode", { value });
    }
  `,
  "./store": `
    export const safeAsyncStorage = { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} };
    export function useSettings(sel) {
      const s = globalThis.__hpMobileT1Settings;
      return sel ? sel(s) : s;
    }
    useSettings.getState = () => globalThis.__hpMobileT1Settings;
    useSettings.subscribe = () => () => {};
    export function useLive(sel) {
      const s = globalThis.__hpMobileT1Live;
      return sel ? sel(s) : s;
    }
    useLive.getState = () => globalThis.__hpMobileT1Live;
    useLive.setState = (patch) => Object.assign(globalThis.__hpMobileT1Live, patch);
    export function findAgent() { return undefined; }
  `,
  "../lib/store": `
    export function useSettings(sel) {
      const s = globalThis.__hpMobileT1Settings;
      return sel ? sel(s) : s;
    }
    useSettings.getState = () => globalThis.__hpMobileT1Settings;
    export function findAgent() { return undefined; }
  `,
  "./auth": `export async function loadToken() { return "tok-mobile-t1"; }`,
  "./mock": `export function isMockServer(s) { return typeof s === "string" && s.startsWith("demo://"); }`,
  "./mockConfig": `export const mockConfig = { restart: () => {} };`,
  "./mobileAssistantOnboarding": `export function markLocalAssistantOnboardingDismissed() {}`,
  "./assistantWorkspace": `export async function syncAssistantWorkspace() {}`,
  "./assistant": `export async function applyMobileOnboardingPresets() { return { seededTasks: 0, existingPresets: [] }; }`,
  "../lib/assistant": `export async function ackIncident() { return { ok: true }; }`,
  "../lib/markdown": `export function fixCjkEmphasis(s) { return s; }`,
  "./chat": `export const mdStyles = () => ({});`,
  "./md": `import React from "react"; export const Md = ({ children }) => React.createElement("Md", null, children);`,
  "./icons": `import React from "react"; export const CuteIcon = ({ name }) => React.createElement("CuteIcon", { name });`,
  "../../lib/assistant": `
    export const MOBILE_SOCIAL_PLATFORMS = [
      { id: "wechat", name: "微信", tagline: "扫码接入微信", instruction: "请使用微信扫码", idLabel: "地址", idPlaceholder: "", secretLabel: "Token", secretPlaceholder: "" },
      { id: "feishu", name: "飞书 / Lark", tagline: "扫码接入飞书", instruction: "请使用飞书扫码", idLabel: "App ID", idPlaceholder: "", secretLabel: "Secret", secretPlaceholder: "" },
      { id: "qq", name: "QQ", tagline: "扫码接入 QQ", instruction: "请使用 QQ 扫码", idLabel: "App ID", idPlaceholder: "", secretLabel: "Secret", secretPlaceholder: "" },
      { id: "wecom", name: "企业微信", tagline: "扫码接入企微", instruction: "请使用企微扫码", idLabel: "Bot ID", idPlaceholder: "", secretLabel: "Secret", secretPlaceholder: "" },
      { id: "dingtalk", name: "钉钉", tagline: "扫码接入钉钉", instruction: "请使用钉钉扫码", idLabel: "Client ID", idPlaceholder: "", secretLabel: "Secret", secretPlaceholder: "" },
    ];
    export function brandForMobileConnector(c) { return c.kind; }
    export function filterMobileSocialPlatforms(q) { return MOBILE_SOCIAL_PLATFORMS; }
    export function shouldShowMobileSocialSection(tab, count) { return tab === "social" || count > 0; }
    export function formatMobileSocialLiveState(c) {
      if (c.liveState === "connected" && c.ownerPaired) return { label: c.kind === "wechat" ? "长轮询在线" : "长连接在线", tone: "good" };
      if (c.liveState === "connecting") return { label: "连接中", tone: "plain" };
      return { label: "待接入", tone: "plain" };
    }
    export async function startSocialProvision(platform) {
      return globalThis.__hpMobileT1QrBridge.start(platform);
    }
    export async function pollSocialProvision(id) {
      return globalThis.__hpMobileT1QrBridge.poll(id);
    }
    export async function cancelSocialProvision(id) {
      return globalThis.__hpMobileT1QrBridge.cancel(id);
    }
    export async function completeDemoSocialProvision(id) {
      return globalThis.__hpMobileT1QrBridge.completeDemo(id);
    }
    export async function connectSocialManual() { return { connector: { id: "c_m", kind: "qq", label: "QQ", enabled: true } }; }
    export async function testSocialConnector() { return { ok: true, message: "ok" }; }
    export async function loadAssistant() {}
    export async function loadMobilePluginConfigs() { return { configs: {}, health: {} }; }
    export async function saveMobilePluginConfig() { return { config: { values: {}, secrets: {} }, health: { ok: true, state: "ready", message: "ok" } }; }
    export async function testMobilePluginConfig() { return { ok: true, state: "ready", message: "ok" }; }
    export async function updateAssistantPlugins() {}
    export async function updateActionChainSettings() {}
    export async function probeActionChainBackend() { return { ok: true }; }
    export function useAssistant(sel) {
      const s = {
        plugins: { herdr: true, uniflo: true, browser: false, workspace: false, webfetch: false, webhooks: false },
        pluginConfigs: {},
        webhooks: [],
        loaded: true,
        actionChainEnabled: false,
        actionChainBackend: undefined,
        actionChainHasApiKey: false,
        actionChainKeyPreview: undefined,
      };
      return sel ? sel(s) : s;
    }
  `,
  "../../lib/extensions": `
    export const DEFAULT_MOBILE_THEME_ID = "default";
    export const OFFICIAL_EXT_SOURCE_ID = "official";
    export const OPENCU_UPSTREAM_ATTRIBUTION = { name: "OpenCU" };
    export const MOBILE_BUILTIN_ACTION_CHAIN_PACK = { id: "action-chain", name: "Action Chain", nameZh: "行动链", version: "1.0.0", category: "capability", icon: "sparkles", descriptionZh: "行动链" };
    export const MOBILE_BUILTIN_COMPUTER_USE_PACK = { id: "computer-use", name: "Computer Use", nameZh: "电脑操控", version: "1.0.0", category: "capability", icon: "monitor", descriptionZh: "电脑操控" };
    export function getAvailableMobileThemes() { return []; }
    export function getMobileStoreThemes() { return []; }
    export function getMobileStorePlugins() { return []; }
    export function getMobilePluginWebhookPresets() { return []; }
    export function isActionChainPlugin() { return false; }
    export function isAiBrowserPlugin() { return false; }
    export function isComputerUsePlugin() { return false; }
    export function isThemeUpdateAvailable() { return false; }
    export function resolvePluginDisplayIcon() { return "blocks"; }
    export function resolvePluginUpstream() { return undefined; }
    export function useExtensions() {
      return {
        installedPlugins: [],
        plugins: { computerUse: false },
        sources: [],
        catalogs: {},
        activeThemeId: "default",
        setActiveTheme: () => {},
        refreshAllSources: async () => {},
      };
    }
    useExtensions.getState = () => ({ catalogs: {}, refreshAllSources: async () => {} });
  `,
  "../../components/ui": `
    import React from "react";
    export const PageBackground = ({ children }) => React.createElement("PageBackground", null, children);
    export const Card = ({ children }) => React.createElement("Card", null, children);
    export const SectionHeader = ({ title }) => React.createElement("SectionHeader", { title }, title);
  `,
  "../../components/rows": `
    import React from "react";
    export const Row = ({ title, sub, right, onPress }) =>
      React.createElement("Row", { title, onPress }, React.createElement("Text", null, title), sub ? React.createElement("Text", null, sub) : null, right);
    export const RowDivider = () => React.createElement("RowDivider", null);
    export const Toggle = ({ label, value }) => React.createElement("Toggle", { label, value });
  `,
  "../../components/configParts": `
    import React from "react";
    export const ConfigSnackbar = ({ message }) => message ? React.createElement("Snackbar", null, message) : null;
    export const Field = ({ title, children }) => React.createElement("Field", { title }, children);
    export const Input = ({ value, placeholder }) => React.createElement("Input", { value, placeholder });
    export const Pill = ({ text, tone }) => React.createElement("Pill", { tone }, text);
  `,
  "../../components/pocket": `
    import React from "react";
    export const PocketButton = ({ children, onPress }) => React.createElement("PocketButton", { onPress }, children);
    export const PocketChip = ({ label }) => React.createElement("PocketChip", null, label);
    export const PocketChips = ({ children }) => React.createElement("PocketChips", null, children);
    export const PocketSegmented = ({ segments, value }) => React.createElement("PocketSegmented", { value, count: segments.length });
    export const PocketSheet = ({ visible, title, onDismiss, children }) =>
      visible ? React.createElement("PocketSheet", { title, onDismiss }, children) : null;
    export const RowAction = ({ a11y, onPress }) => React.createElement("RowAction", { a11y, onPress });
  `,
  "../theme/theme": `
    export function usePalette() {
      return {
        dark: false,
        ink: "#111827",
        muted: "#52525B",
        faint: "#71717A",
        primary: "#18181B",
        onPrimary: "#FFFFFF",
        divider: "#E4E4E7",
        surface: "#FFFFFF",
        surface2: "#F4F4F5",
        surface3: "#E4E4E7",
        accentText: "#1D4ED8",
        accentContainer: "#EFF6FF",
        accentPressed: "#DBEAFE",
        mint: "#15803D",
        mintContainer: "#DCFCE7",
        sky: "#0369A1",
        skyContainer: "#E0F2FE",
        lavender: "#6366F1",
        error: "#B91C1C",
        errorContainer: "#FEE2E2",
        errorBorder: "#FCA5A5",
        warn: "#A16207",
        warnContainer: "#FEF9C3",
        dusk: "#6D28D9",
        duskContainer: "#EDE9FE",
      };
    }
  `,
  "../../theme/theme": `
    export function usePalette() {
      return {
        dark: false,
        ink: "#111827",
        muted: "#52525B",
        faint: "#71717A",
        primary: "#18181B",
        onPrimary: "#FFFFFF",
        divider: "#E4E4E7",
        surface: "#FFFFFF",
        surface2: "#F4F4F5",
        surface3: "#E4E4E7",
        accentText: "#1D4ED8",
        mint: "#15803D",
        sky: "#0369A1",
        lavender: "#6366F1",
        error: "#B91C1C",
      };
    }
  `,
  "../theme/tokens": `
    export const fonts = { body: "Nunito", bodySemi: "NunitoSemi", bodyBold: "NunitoBold", mono: "Mono" };
    export const radius = { xs: 8, sm: 12, md: 16, pill: 999 };
    export const space = { xxs: 2, xs: 4, sm: 8, md: 12, lg: 16 };
    export function statusColors() { return { fg: "#15803D", bg: "#DCFCE7" }; }
  `,
  "../../theme/tokens": `
    export const fonts = { body: "Nunito", bodySemi: "NunitoSemi", bodyBold: "NunitoBold", mono: "Mono" };
    export const radius = { xs: 8, sm: 12, md: 16, pill: 999 };
    export const space = { xxs: 2, xs: 4, sm: 8, md: 12, lg: 16 };
  `,
};

(globalThis as Record<string, unknown>).__hpMobileT1Settings = mockSettingsState;
(globalThis as Record<string, unknown>).__hpMobileT1Live = mockLiveState;
(globalThis as Record<string, unknown>).__hpMobileT1RouteParams = mockRouteParams;
(globalThis as Record<string, unknown>).__hpMobileT1QrBridge = {
  start: async (platform: string) => {
    const id = `m_att_${++mockAttemptCounter}`;
    return {
      id,
      platform,
      status: "pending",
      qrUrl: `https://pocket.example.com/qr/${platform}/${id}`,
      instruction: `请使用${platform}扫码`,
      statusText: "等待扫码",
      demoMode: true,
      createdAt: Date.now(),
      expiresAt: Date.now() + 120_000,
    };
  },
  poll: async (id: string) => ({
    id,
    platform: "wechat",
    status: mockPollStatus,
    qrUrl: `https://pocket.example.com/qr/wechat/${id}`,
    instruction: "已扫码",
    statusText: mockPollStatus === "connected" ? "已接入" : "等待扫码",
    connectorId: "c_wx_new",
    connectorLabel: "微信新号",
    createdAt: Date.now(),
    expiresAt: Date.now() + 120_000,
  }),
  cancel: async (id: string) => {
    cancelledAttempts.push(id);
  },
  completeDemo: async (id: string) => ({
    id,
    platform: "wechat",
    status: "connected",
    qrUrl: `https://pocket.example.com/qr/wechat/${id}`,
    instruction: "已完成",
    statusText: "已接入",
    connectorId: "c_wx_new",
    connectorLabel: "微信新号",
    demoMode: true,
    createdAt: Date.now(),
    expiresAt: Date.now() + 120_000,
  }),
};

installMobileTsxHooks({
  namespace: "mobile-t1",
  stubs: STUBS,
  transpileTs: true,
  stripBinaryRequires: true,
});

const { onAssistantConfigFrame, loadConfig, useAssistantConfig } = await import("../src/lib/assistantConfig.ts");
const {
  formatMobileOriginBadge,
  formatMobileOriginMicroIndicator,
  resolveMobileOriginDotColorKey,
} = await import("../src/lib/assistantInlineProse.ts");
const { MobileChannelOriginMicro } = await import("../src/components/MobileChannelOriginMicro.tsx");
const { default: PluginsScreen } = await import("../src/app/assistant-config/plugins.tsx");

test("Mobile onAssistantConfigFrame refreshes same-rev bridge liveState transitions across all 5 bridges while keeping non-bridge same-rev dedup", async () => {
  const origFetch = globalThis.fetch;
  loadConfigFetchCount = 0;
  globalThis.fetch = (async () => {
    loadConfigFetchCount += 1;
    return new Response(JSON.stringify(serverConfigPayload), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    useAssistantConfig.setState({
      config: {
        ...serverConfigPayload,
        rev: INITIAL_CONFIG_REV,
        connectors: [
          {
            id: "c_wx_1",
            kind: "wechat",
            role: "im",
            label: "微信",
            enabled: true,
            liveState: "connecting",
            ownerPaired: true,
          },
        ],
      },
      configStale: false,
    });

    // Regular client edit at same rev is still ignored (preserves protected dedup invariant)
    onAssistantConfigFrame({ type: "assistant_config", what: "config", rev: INITIAL_CONFIG_REV, by: "other" });
    await new Promise((r) => setTimeout(r, MICRO_TICK_WAIT_MS));
    assert.equal(loadConfigFetchCount, 0);
    assert.equal(useAssistantConfig.getState().configStale, false);

    // Strictly older rev from bridge is still ignored
    onAssistantConfigFrame({ type: "assistant_config", what: "config", rev: OLDER_CONFIG_REV, by: "wechat-bridge" });
    await new Promise((r) => setTimeout(r, MICRO_TICK_WAIT_MS));
    assert.equal(loadConfigFetchCount, 0);

    // Same-rev bridge transition MUST refresh immediately and update liveState connecting -> connected!
    serverConfigPayload = {
      ...serverConfigPayload,
      rev: INITIAL_CONFIG_REV,
      connectors: [
        {
          id: "c_wx_1",
          kind: "wechat",
          role: "im",
          label: "微信",
          enabled: true,
          liveState: "connected",
          ownerPaired: true,
        },
      ],
    };

    for (const bridgeActor of [
      "wechat-bridge",
      "feishu-bridge",
      "qq-bridge",
      "wecom-bridge",
      "dingtalk-bridge",
    ] as const) {
      const beforeCount: number = loadConfigFetchCount;
      onAssistantConfigFrame({ type: "assistant_config", what: "config", rev: INITIAL_CONFIG_REV, by: bridgeActor });
      await new Promise((r) => setTimeout(r, MICRO_TICK_WAIT_MS));
      assert.equal(loadConfigFetchCount, beforeCount + 1, `${bridgeActor} same-rev frame MUST trigger exactly 1 loadConfig()`);
      assert.equal(useAssistantConfig.getState().config?.connectors?.[0]?.liveState, "connected");
    }

    // P1-3a: Mounted <PluginsScreen /> + 1 bridge frame issues EXACTLY 1 GET (0 duplicate stale-effect refetch!)
    host.reset();
    let mountedTree = host.render(PluginsScreen);
    host.flushEffects();
    const fetchBeforeMountedBridge: number = loadConfigFetchCount;
    onAssistantConfigFrame({ type: "assistant_config", what: "config", rev: INITIAL_CONFIG_REV, by: "wechat-bridge" });
    mountedTree = host.render(PluginsScreen);
    host.flushEffects();
    await new Promise((r) => setTimeout(r, MICRO_TICK_WAIT_MS));
    assert.equal(
      loadConfigFetchCount,
      fetchBeforeMountedBridge + 1,
      "P1-3: mounted PluginsScreen must issue at most 1 HTTP GET per bridge event (0 double-fetch)",
    );
    assert.ok(mountedTree.length > 0);
    host.reset();

    // P1-3b: Out-of-order concurrent same-rev loadConfig(): slow connecting MUST NOT overwrite fresher fast connected
    let releaseSlowMobile!: () => void;
    let notifySlowMobileStarted!: () => void;
    const slowMobileStarted = new Promise<void>((r) => {
      notifySlowMobileStarted = r;
    });
    let raceCall = 0;
    globalThis.fetch = (async () => {
      raceCall += 1;
      if (raceCall === 1) {
        notifySlowMobileStarted();
        await new Promise<void>((r) => {
          releaseSlowMobile = r;
        });
        return new Response(
          JSON.stringify({
            ...serverConfigPayload,
            rev: INITIAL_CONFIG_REV,
            connectors: [
              {
                id: "c_wx_1",
                kind: "wechat",
                role: "im",
                label: "微信",
                enabled: true,
                liveState: "connecting",
                ownerPaired: true,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          ...serverConfigPayload,
          rev: INITIAL_CONFIG_REV,
          connectors: [
            {
              id: "c_wx_1",
              kind: "wechat",
              role: "im",
              label: "微信",
              enabled: true,
              liveState: "connected",
              ownerPaired: true,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const slowMobileLoad = loadConfig();
    await slowMobileStarted;
    const fastMobileLoad = loadConfig();
    await fastMobileLoad;
    assert.equal(useAssistantConfig.getState().config?.connectors?.[0]?.liveState, "connected");
    releaseSlowMobile();
    await slowMobileLoad;
    assert.equal(
      useAssistantConfig.getState().config?.connectors?.[0]?.liveState,
      "connected",
      "P1-3: slower out-of-order same-rev connecting response MUST NOT regress Mobile store to connecting",
    );
  } finally {
    host.reset();
    globalThis.fetch = origFetch;
  }
});

test("Mobile <MobileChannelOriginMicro /> renders clean borderless bottom indicators with 0 m.wechat, 0 [微信], semantic dots & 0 app label", () => {
  assert.equal(stripRedundantChannelPrefix("[微信] 你好", { channel: "wechat" }), "你好");
  assert.equal(formatMobileOriginBadge({ channel: "wechat", chatType: "dm", sender: "m.wechat" }), "来自 微信");
  assert.equal(formatMobileOriginBadge({ channel: "wechat", chatType: "dm", sender: "酒馆店长" }), "来自 微信 · 酒馆店长");
  assert.equal(formatMobileOriginMicroIndicator({ channel: "wechat", chatType: "dm", sender: "m.wechat", direction: "inbound" }, "user"), "微信");
  assert.equal(formatMobileOriginMicroIndicator({ channel: "wechat", chatType: "group", sender: "张三", direction: "inbound" }, "user"), "微信群 · 张三");
  assert.equal(formatMobileOriginMicroIndicator({ channel: "wechat", chatType: "dm", direction: "outbound_reply" }, "assistant"), "同步回微信");
  assert.equal(formatMobileOriginMicroIndicator({ channel: "qq", chatType: "dm", direction: "outbound_reachout" }, "assistant"), "发往 QQ");
  assert.equal(formatMobileOriginMicroIndicator({ channel: "app", chatType: "dm" }, "user"), null);
  assert.equal(resolveMobileOriginDotColorKey("wechat"), "mint");
  assert.equal(resolveMobileOriginDotColorKey("qq"), "accentText");

  // Real SSOT component renders (the exact MobileChannelOriginMicro rendered inside (tabs)/index.tsx Meta)
  const testPalette = {
    faint: "#71717A",
    muted: "#52525B",
    mint: "#15803D",
    sky: "#0369A1",
    accentText: "#1D4ED8",
    lavender: "#6366F1",
    error: "#B91C1C",
  };
  host.reset();
  const wxUserTree = host.render(MobileChannelOriginMicro, {
    origin: { channel: "wechat", chatType: "dm", sender: "m.wechat", direction: "inbound" },
    role: "user",
    palette: testPalette,
  });
  assert.equal(collectText(wxUserTree), "微信");
  assert.equal(collectText(wxUserTree).includes("m.wechat"), false);
  const wxTagNode = findNodes(wxUserTree, (n) => n.props?.testID === "assistant-origin-tag")[0];
  assert.ok(wxTagNode, "must expose testID=assistant-origin-tag");
  const wxStyle = flattenStyle(wxTagNode.props?.style);
  assert.equal(wxStyle.borderWidth, undefined, "micro-indicator must have 0 border box");
  assert.equal(wxStyle.backgroundColor, undefined, "micro-indicator must have 0 box background");
  const wxDot = findNodes(wxUserTree, (n) => flattenStyle(n.props?.style).width === 5)[0];
  assert.equal(flattenStyle(wxDot?.props?.style).backgroundColor, "#15803D", "WeChat dot uses mint token");

  host.reset();
  const wxGroupTree = host.render(MobileChannelOriginMicro, {
    origin: { channel: "wechat", chatType: "group", sender: "张三", direction: "inbound" },
    role: "user",
    palette: testPalette,
  });
  assert.equal(collectText(wxGroupTree), "微信群 · 张三");

  host.reset();
  const qqOutTree = host.render(MobileChannelOriginMicro, {
    origin: { channel: "qq", chatType: "dm", direction: "outbound_reachout" },
    role: "assistant",
    palette: testPalette,
  });
  assert.equal(collectText(qqOutTree), "发往 QQ");
  const qqDot = findNodes(qqOutTree, (n) => flattenStyle(n.props?.style).width === 5)[0];
  assert.equal(flattenStyle(qqDot?.props?.style).backgroundColor, "#1D4ED8", "QQ dot uses accentText token");

  host.reset();
  const appTree = host.render(MobileChannelOriginMicro, {
    origin: { channel: "app", chatType: "dm" },
    role: "user",
    palette: testPalette,
  });
  assert.equal(appTree.length, 0, "default App message renders 0 channel indicator");
});

test("Mobile <PluginsScreen /> QR completion shows confirmation + 立即返回 and auto-returns to parent social list after QR_COMPLETE_AUTO_RETURN_MS", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(serverConfigPayload), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;

  try {
    useAssistantConfig.setState({
      config: {
        ...serverConfigPayload,
        connectors: [] as AssistantConnectorConfig[],
      },
      configStale: false,
    });
    cancelledAttempts = [];
    mockPollStatus = "pending";

    // Flow A: Automatic return after QR_COMPLETE_AUTO_RETURN_MS (1200ms)
    host.reset();
    let tree = host.render(PluginsScreen);
    host.flushEffects();

    const wechatRow = findNodes(tree, (n) => n.tag === "Row" && n.props?.title === "微信")[0];
    assert.ok(wechatRow && typeof wechatRow.props?.onPress === "function", "expected WeChat social row");
    wechatRow.props.onPress();
    await new Promise((r) => setTimeout(r, MICRO_TICK_WAIT_MS));

    tree = host.render(PluginsScreen);
    host.flushEffects();
    assert.equal(findNodes(tree, (n) => n.tag === "PocketSheet").length, 1, "WeChat QR sheet must open");
    assert.equal(findNodes(tree, (n) => n.tag === "QRCode").length, 1, "QRCode must render before completion");

    // Trigger demo QR completion -> status becomes "connected" (still carrying qrUrl!)
    const demoConfirmBtn = findNodes(
      tree,
      (n) => n.tag === "PocketButton" && collectText([n]).includes("模拟扫码确认"),
    )[0];
    assert.ok(demoConfirmBtn && typeof demoConfirmBtn.props?.onPress === "function");
    demoConfirmBtn.props.onPress();
    await new Promise((r) => setTimeout(r, MICRO_TICK_WAIT_MS));

    tree = host.render(PluginsScreen);
    host.flushEffects();
    const completedText = collectText(tree);
    assert.match(completedText, /已接入 微信，正在返回社交账号列表/);
    assert.equal(
      findNodes(tree, (n) => n.props?.testID === "mobile-social-qr-completed").length,
      1,
      "completed checkmark block must replace QRCode immediately",
    );
    assert.equal(
      findNodes(tree, (n) => n.props?.testID === "mobile-social-qr-return-now").length,
      1,
      "1-tap 立即返回 button must be visible",
    );

    // Wait for QR_COMPLETE_AUTO_RETURN_MS (1200ms) timer to fire and close sheet back to parent list
    await new Promise((r) => setTimeout(r, QR_COMPLETE_AUTO_RETURN_MS + AUTO_RETURN_BUFFER_MS));
    tree = host.render(PluginsScreen);
    host.flushEffects();
    assert.equal(
      findNodes(tree, (n) => n.tag === "PocketSheet").length,
      0,
      "QR sheet must automatically return to parent social accounts list after QR_COMPLETE_AUTO_RETURN_MS",
    );
    assert.equal(cancelledAttempts.length, 0, "completed QR attempt must NOT send spurious cancel request");

    // Flow B: Manual 1-tap 立即返回 returns immediately and cancels auto-return timer cleanly
    const wechatRowAgain = findNodes(tree, (n) => n.tag === "Row" && n.props?.title === "微信")[0];
    assert.ok(wechatRowAgain && typeof wechatRowAgain.props?.onPress === "function");
    wechatRowAgain.props.onPress();
    await new Promise((r) => setTimeout(r, MICRO_TICK_WAIT_MS));

    tree = host.render(PluginsScreen);
    host.flushEffects();
    const demoConfirmBtn2 = findNodes(
      tree,
      (n) => n.tag === "PocketButton" && collectText([n]).includes("模拟扫码确认"),
    )[0];
    assert.ok(demoConfirmBtn2 && typeof demoConfirmBtn2.props?.onPress === "function");
    demoConfirmBtn2.props.onPress();
    await new Promise((r) => setTimeout(r, MICRO_TICK_WAIT_MS));

    tree = host.render(PluginsScreen);
    host.flushEffects();
    const returnNowBtn = findNodes(
      tree,
      (n) => n.tag === "PocketButton" && collectText([n]).includes("立即返回"),
    )[0];
    assert.ok(returnNowBtn && typeof returnNowBtn.props?.onPress === "function");
    returnNowBtn.props.onPress();

    tree = host.render(PluginsScreen);
    host.flushEffects();
    assert.equal(
      findNodes(tree, (n) => n.tag === "PocketSheet").length,
      0,
      "clicking 立即返回 must close QR sheet immediately back to parent list",
    );

    // Flow C (P2-1): Switching platform mid-async demo completion ignores stale completion & never auto-closes new sheet
    let releaseStaleDemo!: (v: unknown) => void;
    const origCompleteDemo = (
      (globalThis as Record<string, unknown>).__hpMobileT1QrBridge as { completeDemo: (id: string) => Promise<unknown> }
    ).completeDemo;
    (
      (globalThis as Record<string, unknown>).__hpMobileT1QrBridge as { completeDemo: (id: string) => Promise<unknown> }
    ).completeDemo = () => new Promise((resolve) => {
      releaseStaleDemo = resolve;
    });

    try {
      const wxRow3 = findNodes(tree, (n) => n.tag === "Row" && n.props?.title === "微信")[0];
      assert.ok(wxRow3 && typeof wxRow3.props?.onPress === "function");
      wxRow3.props.onPress();
      await new Promise((r) => setTimeout(r, MICRO_TICK_WAIT_MS));
      tree = host.render(PluginsScreen);
      host.flushEffects();

      const demoBtn3 = findNodes(
        tree,
        (n) => n.tag === "PocketButton" && collectText([n]).includes("模拟扫码确认"),
      )[0];
      assert.ok(demoBtn3 && typeof demoBtn3.props?.onPress === "function");
      demoBtn3.props.onPress();

      // Dismiss WeChat and open QQ BEFORE stale WeChat demo promise resolves
      const sheet3 = findNodes(tree, (n) => n.tag === "PocketSheet")[0];
      assert.ok(sheet3 && typeof sheet3.props?.onDismiss === "function");
      sheet3.props.onDismiss();
      tree = host.render(PluginsScreen);
      host.flushEffects();

      const qqRow = findNodes(tree, (n) => n.tag === "Row" && n.props?.title === "QQ")[0];
      assert.ok(qqRow && typeof qqRow.props?.onPress === "function");
      qqRow.props.onPress();
      await new Promise((r) => setTimeout(r, MICRO_TICK_WAIT_MS));
      tree = host.render(PluginsScreen);
      host.flushEffects();

      // Now resolve stale WeChat completion -> MUST be ignored and QQ QR sheet MUST remain open!
      releaseStaleDemo({
        id: "stale_wx_id",
        platform: "wechat",
        status: "connected",
        instruction: "stale",
        statusText: "已接入",
        connectorId: "c_stale",
        connectorLabel: "旧微信",
        createdAt: Date.now(),
        expiresAt: Date.now() + 120_000,
      });
      await new Promise((r) => setTimeout(r, MICRO_TICK_WAIT_MS));
      tree = host.render(PluginsScreen);
      host.flushEffects();
      assert.equal(
        findNodes(tree, (n) => n.props?.testID === "mobile-social-qr-completed").length,
        0,
        "P2-1: stale demo completion from prior platform MUST NOT mark newly opened QQ sheet completed",
      );
      assert.equal(findNodes(tree, (n) => n.tag === "PocketSheet").length, 1, "QQ sheet must stay open");
    } finally {
      (
        (globalThis as Record<string, unknown>).__hpMobileT1QrBridge as { completeDemo: (id: string) => Promise<unknown> }
      ).completeDemo = origCompleteDemo;
    }
  } finally {
    host.reset();
    globalThis.fetch = origFetch;
  }
});
