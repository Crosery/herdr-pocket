/**
 * Permanent regression suite for Mobile 5-IM QR provisioning, runtime state matrix,
 * and REAL React element tree rendering of `PluginsScreen` (zero `readFileSync` regex!).
 *
 * Covers:
 * - All 5 official QR IM platforms (`wechat`, `feishu`, `qq`, `wecom`, `dingtalk`)
 * - Full 5-platform x 7-state runtime matrix (`connected+paired`, `connected+unpaired`,
 *   `needs_pairing`, `needs_credentials`, `expired`, `failed`, `undefined`)
 * - Demo-mode QR start -> poll -> confirm -> manual credential binding & connector test
 * - Real `renderToStaticMarkup(<PluginsScreen />)` React element tree assertions across
 *   default 5-platform view, mixed live/legacy-unsealed anti-fake-green badges,
 *   horizontal 6-tab bar, and empty social search section hiding.
 */
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import ts from "typescript";
import { SOCIAL_QR_PLATFORMS, type AssistantConnectorConfig } from "../../../packages/protocol/src/index.ts";

const reactDomServerSpec = "react-dom/server";
const { renderToStaticMarkup } = (await import(reactDomServerSpec)) as {
  renderToStaticMarkup: (element: React.ReactElement) => string;
};

interface NodeFsLike {
  readFileSync: (p: string, enc: string) => string;
}

interface NodeUrlLike {
  fileURLToPath: (u: URL | string) => string;
}

interface NodeModuleLike {
  registerHooks: (hooks: {
    resolve?: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (specifier: string, context: { parentURL?: string }) => unknown,
    ) => unknown;
    load?: (
      url: string,
      context: unknown,
      nextLoad: (url: string, context: unknown) => unknown,
    ) => unknown;
  }) => void;
}

const fsSpec = "node:fs";
const urlSpec = "node:url";
const modSpec = "node:module";
const nodeFs = (await import(fsSpec)) as NodeFsLike;
const nodeUrl = (await import(urlSpec)) as NodeUrlLike;
const nodeModule = (await import(modSpec)) as NodeModuleLike;

const PROTOCOL_ENTRY_URL = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;

const storeState = {
  server: "demo://herdr-pocket",
  set: () => {},
};
let mockConfigState: { rev: number; connectors: AssistantConnectorConfig[] } = {
  rev: 1,
  connectors: [],
};
let mockSearchParams: { tab?: string } = { tab: "all" };

const STUBS: Record<string, string> = {
  "react-native": `
    import React from "react";
    export const Platform = { OS: "ios" };
    export const Linking = { openURL: async () => {} };
    export const View = ({ children }) => React.createElement("div", { "data-rn": "View" }, children);
    export const Pressable = ({ children }) =>
      React.createElement("button", { type: "button", "data-rn": "Pressable" }, typeof children === "function" ? children({ pressed: false }) : children);
    export const ScrollView = ({ children, horizontal }) =>
      React.createElement("div", { "data-rn": "ScrollView", "data-horizontal": horizontal ? "true" : "false" }, children);
    export default { Platform, Linking, View, Pressable, ScrollView };
  `,
  "react-native-paper": `
    import React from "react";
    export const Text = ({ children }) => React.createElement("span", { "data-rn": "Text" }, children);
  `,
  "expo-router": `
    import React from "react";
    export const Stack = { Screen: () => null };
    export function useLocalSearchParams() { return globalThis.__hpMobileSocialRouteParams || {}; }
  `,
  "expo-clipboard": `export async function setStringAsync() {}`,
  "@expo/vector-icons": `
    import React from "react";
    export const MaterialCommunityIcons = ({ name }) => React.createElement("i", { "data-icon": name });
  `,
  "react-native-qrcode-svg": `
    import React from "react";
    export default function QRCode({ value }) {
      return React.createElement("div", { "data-rn": "QRCode", "data-qr-value": value });
    }
  `,
  zustand: `export function create() {
    return (init) => {
      let state = {};
      const setState = (patch) => {
        const next = typeof patch === "function" ? patch(state) : patch;
        state = { ...state, ...next };
      };
      const getState = () => state;
      state = init(setState, getState);
      const hook = (sel) => (sel ? sel(state) : state);
      hook.getState = getState;
      hook.setState = setState;
      hook.subscribe = () => () => {};
      return hook;
    };
  }`,
  "./store": `export const safeAsyncStorage = { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} };
    export const useSettings = {
      getState: () => globalThis.__hpMobileSocialTestStore,
      subscribe: () => () => {},
    };`,
  "./auth": "export async function loadToken() { return 'tok-demo'; }",
  "./mock": `export function isMockServer(s) { return typeof s === "string" && s.startsWith("demo://"); }
    export const mockAssistant = {
      bind: () => {},
      state: () => ({ items: [], busy: false, ready: true, voice: false, reminders: [], settings: { confirm: "never" } }),
    };`,
  "./assistantConfig": `
    export function useAssistantConfig(sel) {
      const s = { config: globalThis.__hpMobileSocialMockConfig };
      return sel ? sel(s) : s;
    }
    useAssistantConfig.getState = () => ({ config: globalThis.__hpMobileSocialMockConfig });
    useAssistantConfig.setState = (patch) => { if (patch?.config) globalThis.__hpMobileSocialMockConfig = patch.config; };
    export async function loadConfig() {}
    export async function changeConfig(patch) {
      globalThis.__hpMobileSocialMockConfig = {
        ...globalThis.__hpMobileSocialMockConfig,
        rev: globalThis.__hpMobileSocialMockConfig.rev + 1,
        ...(patch.connectors ? { connectors: patch.connectors } : {}),
      };
      return globalThis.__hpMobileSocialMockConfig;
    }
    export function onAssistantConfigFrame() {}
    export function onAssistantMemoriesFrame() {}`,
  "../../lib/assistantConfig": `
    export function useAssistantConfig(sel) {
      const s = { config: globalThis.__hpMobileSocialMockConfig };
      return sel ? sel(s) : s;
    }
    useAssistantConfig.getState = () => ({ config: globalThis.__hpMobileSocialMockConfig });
    useAssistantConfig.setState = (patch) => { if (patch?.config) globalThis.__hpMobileSocialMockConfig = patch.config; };
    export async function loadConfig() {}
    export async function changeConfig(patch) {
      globalThis.__hpMobileSocialMockConfig = {
        ...globalThis.__hpMobileSocialMockConfig,
        rev: globalThis.__hpMobileSocialMockConfig.rev + 1,
        ...(patch.connectors ? { connectors: patch.connectors } : {}),
      };
      return globalThis.__hpMobileSocialMockConfig;
    }`,
  "../../lib/extensions": `
    export const DEFAULT_MOBILE_THEME_ID = "default";
    export const OFFICIAL_EXT_SOURCE_ID = "official";
    export const OPENCU_UPSTREAM_ATTRIBUTION = { name: "OpenCU" };
    export const MOBILE_BUILTIN_ACTION_CHAIN_PACK = { id: "action-chain", name: "Action Chain", nameZh: "动作链", version: "1.0.0", category: "capability", icon: "sparkles", descriptionZh: "动作链" };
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
    export const PageBackground = ({ children }) => React.createElement("div", { "data-ui": "PageBackground" }, children);
    export const Card = ({ children }) => React.createElement("div", { "data-ui": "Card" }, children);
    export const SectionHeader = ({ title }) => React.createElement("h2", { "data-ui": "SectionHeader" }, title);
  `,
  "../../components/rows": `
    import React from "react";
    export const Row = ({ title, sub, right }) => React.createElement("div", { "data-ui": "Row", "data-title": title }, React.createElement("strong", null, title), sub ? React.createElement("small", null, sub) : null, right);
    export const RowDivider = () => React.createElement("hr");
    export const Toggle = ({ label, value }) => React.createElement("input", { type: "checkbox", "aria-label": label, checked: Boolean(value), readOnly: true });
  `,
  "../../components/configParts": `
    import React from "react";
    export const ConfigSnackbar = () => null;
    export const Field = ({ label, children }) => React.createElement("label", null, label, children);
    export const Input = ({ value, placeholder }) => React.createElement("input", { value: value || "", placeholder, readOnly: true });
    export const Pill = ({ text, tone }) => React.createElement("span", { "data-ui": "Pill", "data-tone": tone || "plain" }, text);
  `,
  "../../components/pocket": `
    import React from "react";
    export const PocketButton = ({ children }) => React.createElement("button", { type: "button", "data-ui": "PocketButton" }, children);
    export const PocketChip = ({ label }) => React.createElement("span", null, label);
    export const PocketChips = ({ children }) => React.createElement("div", null, children);
    export const PocketSegmented = ({ segments, value, style }) =>
      React.createElement(
        "div",
        {
          "data-ui": "PocketSegmented",
          "data-count": String(segments.length),
          "data-active": value,
          "data-min-width": String(style?.minWidth || 0),
        },
        segments.map((s) => React.createElement("span", { key: s.value, "data-tab": s.value }, s.label)),
      );
    export const PocketSheet = ({ visible, title, children }) =>
      visible ? React.createElement("div", { "data-ui": "PocketSheet", "data-title": title }, children) : null;
    export const RowAction = ({ a11y }) => React.createElement("button", { type: "button", "aria-label": a11y });
  `,
  "../../theme/theme": `
    export function usePalette() {
      return {
        dark: false,
        ink: "#111",
        muted: "#666",
        primary: "#111",
        onPrimary: "#fff",
        divider: "#eee",
        surface: "#fff",
        surface2: "#f5f5f5",
        accentText: "#111",
      };
    }
  `,
  "../../theme/tokens": `
    export const fonts = { bodyBold: "System", mono: "Menlo" };
    export const radius = { sm: 8, md: 12, pill: 999 };
    export const space = { xs: 4, sm: 8, md: 12, lg: 16 };
  `,
  "./almaMobile": "export function nextAssistantDraftAfterSend(d) { return d; }",
  "./mobileCompanion": "export function resolveMobileCompanionCharacter() { return { id: 'sheep', name: '小羊' }; }",
  "./mobileLinkPriority": "export function mobileLinkPriority() { return 0; }",
  "./mobileAssistantOnboarding": `export const LEGACY_RELAY_ONBOARDING_LOCAL_TOAST = "";
    export function bindLocalOnboardingDismissalStorage() {}
    export function clearLocalAssistantOnboardingDismissed() {}
    export function isLocalAssistantOnboardingDismissed() { return false; }
    export function markLocalAssistantOnboardingDismissed() {}`,
};

(globalThis as Record<string, unknown>).__hpMobileSocialTestStore = storeState;
(globalThis as Record<string, unknown>).__hpMobileSocialMockConfig = mockConfigState;
(globalThis as Record<string, unknown>).__hpMobileSocialRouteParams = mockSearchParams;

nodeModule.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: PROTOCOL_ENTRY_URL, shortCircuit: true };
    }
    if (specifier in STUBS) {
      return { url: `virtual-mobile-social:${encodeURIComponent(specifier)}`, shortCircuit: true };
    }
    if (specifier.endsWith(".webp") || specifier.endsWith(".png")) {
      return { url: `virtual-mobile-asset:${encodeURIComponent(specifier)}`, shortCircuit: true };
    }
    if (context.parentURL?.startsWith("virtual-mobile-social:")) {
      return nextResolve(specifier, { ...context, parentURL: import.meta.url });
    }
    if (specifier.startsWith(".") && context.parentURL?.startsWith("file://")) {
      for (const ext of [".ts", ".tsx"]) {
        try {
          const candidate = new URL(`${specifier}${ext}`, context.parentURL);
          nodeFs.readFileSync(nodeUrl.fileURLToPath(candidate), "utf8");
          return { url: candidate.href, shortCircuit: true };
        } catch {
          // continue
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("virtual-mobile-asset:")) {
      return { format: "module", shortCircuit: true, source: "export default 1;" };
    }
    if (url.startsWith("virtual-mobile-social:")) {
      const key = decodeURIComponent(url.slice("virtual-mobile-social:".length));
      return { format: "module", shortCircuit: true, source: STUBS[key] ?? "export default {};" };
    }
    if (url.endsWith(".ts") || url.endsWith(".tsx")) {
      const filePath = nodeUrl.fileURLToPath(url);
      // Replace CommonJS `require("...webp")` in RN asset tables so ESM evaluation succeeds cleanly in Node.
      const src = nodeFs
        .readFileSync(filePath, "utf8")
        .replace(/require\(["'][^"']+\.(?:webp|png)["']\)/g, "1");
      const out = ts.transpileModule(src, {
        fileName: filePath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const mobileAssistant = await import("../src/lib/assistant.ts");
const { default: PluginsScreen } = await import("../src/app/assistant-config/plugins.tsx");

test("MOBILE_SOCIAL_PLATFORMS covers all 5 official QR IM platforms including QQ", () => {
  const ids = mobileAssistant.MOBILE_SOCIAL_PLATFORMS.map((p) => p.id);
  assert.deepEqual(ids, [...SOCIAL_QR_PLATFORMS]);
  assert.ok(ids.includes("qq"));
  assert.ok(ids.includes("wechat"));
  assert.ok(ids.includes("feishu"));
  assert.ok(ids.includes("wecom"));
  assert.ok(ids.includes("dingtalk"));
});

test("Runtime 5-platform x 7-state matrix: formatMobileSocialLiveState never falsely renders green 已启用 and aligns all live badges", () => {
  const platforms: Array<{ kind: AssistantConnectorConfig["kind"]; expectedOnline: string }> = [
    { kind: "wechat", expectedOnline: "长轮询在线" },
    { kind: "feishu", expectedOnline: "长连接在线" },
    { kind: "qq", expectedOnline: "长连接在线" },
    { kind: "wecom", expectedOnline: "长连接在线" },
    { kind: "dingtalk", expectedOnline: "长连接在线" },
  ];

  for (const { kind, expectedOnline } of platforms) {
    assert.deepEqual(
      mobileAssistant.formatMobileSocialLiveState({
        id: `${kind}_ok`,
        kind,
        label: kind,
        enabled: true,
        liveState: "connected",
        ownerPaired: true,
      }),
      { label: expectedOnline, tone: "good" },
    );

    assert.deepEqual(
      mobileAssistant.formatMobileSocialLiveState({
        id: `${kind}_unpaired`,
        kind,
        label: kind,
        enabled: true,
        liveState: "connected",
        ownerPaired: false,
      }),
      { label: "待认主", tone: "soft" },
    );

    assert.deepEqual(
      mobileAssistant.formatMobileSocialLiveState({
        id: `${kind}_pair`,
        kind,
        label: kind,
        enabled: true,
        liveState: "needs_pairing",
        ownerPaired: false,
      }),
      { label: "待认主", tone: "soft" },
    );

    for (const [state, expectedLabel] of [
      ["needs_credentials", "需补全密钥"],
      ["expired", "已过期需重扫"],
      ["failed", "连接异常"],
      [undefined, "需重新扫码"],
    ] as const) {
      const res = mobileAssistant.formatMobileSocialLiveState({
        id: `${kind}_${state ?? "undef"}`,
        kind,
        label: kind,
        enabled: true,
        ...(state ? { liveState: state } : {}),
      });
      assert.equal(res.label, expectedLabel, `${kind}/${state ?? "undef"} label mismatch`);
      assert.notEqual(res.tone, "good", `${kind}/${state ?? "undef"} must NEVER render green good tone`);
      assert.notEqual(res.label, "已启用", `${kind}/${state ?? "undef"} must NEVER render 已启用`);
    }
  }
});

test("Mobile 5-IM demo QR start -> poll -> complete and manual credential binding work across all 5 platforms", async () => {
  (globalThis as Record<string, unknown>).__hpMobileSocialMockConfig = { rev: 1, connectors: [] };

  for (const platform of SOCIAL_QR_PLATFORMS) {
    const attempt = await mobileAssistant.startSocialProvision(platform);
    assert.equal(attempt.platform, platform);
    assert.equal(attempt.status, "pending");
    assert.ok(attempt.qrUrl?.includes(platform));

    const polled = await mobileAssistant.pollSocialProvision(attempt.id);
    assert.equal(polled.id, attempt.id);

    const done = await mobileAssistant.completeDemoSocialProvision(attempt.id);
    assert.equal(done?.status, "connected");
    assert.ok(done?.connectorId);
  }

  const stored = (globalThis as unknown as { __hpMobileSocialMockConfig: { connectors: AssistantConnectorConfig[] } })
    .__hpMobileSocialMockConfig.connectors;
  assert.equal(stored.length, 5);

  const manualQq = await mobileAssistant.connectSocialManual({
    platform: "qq",
    appId: "102998877",
    appSecret: "demo_secret",
    label: "QQ手动测试",
  });
  assert.equal(manualQq.connector.kind, "qq");
  assert.equal(manualQq.connector.liveState, "needs_pairing");
  assert.ok(manualQq.connector.pairingCode);

  const testRes = await mobileAssistant.testSocialConnector({ id: manualQq.connector.id, kind: "qq" });
  assert.equal(testRes.ok, true);
});

test("Runtime social platform search filter & section visibility hide empty social card on all-tab and keep empty state on social-tab", () => {
  assert.equal(mobileAssistant.filterMobileSocialPlatforms("").length, 5);
  assert.deepEqual(
    mobileAssistant.filterMobileSocialPlatforms("qq").map((p) => p.id),
    ["qq"],
  );
  assert.deepEqual(
    mobileAssistant.filterMobileSocialPlatforms("企业微信").map((p) => p.id),
    ["wecom"],
  );
  assert.deepEqual(
    mobileAssistant.filterMobileSocialPlatforms("钉钉").map((p) => p.id),
    ["dingtalk"],
  );
  assert.deepEqual(mobileAssistant.filterMobileSocialPlatforms("zz_nonexistent_platform_999"), []);

  assert.equal(mobileAssistant.shouldShowMobileSocialSection("all", 0), false);
  assert.equal(mobileAssistant.shouldShowMobileSocialSection("all", 2), true);
  assert.equal(mobileAssistant.shouldShowMobileSocialSection("social", 0), true);
  assert.equal(mobileAssistant.shouldShowMobileSocialSection("social", 5), true);
  assert.equal(mobileAssistant.shouldShowMobileSocialSection("themes", 5), false);
});

test("Real React render of <PluginsScreen />: renders horizontal 6-tab bar, all 5 IM platforms, anti-fake-green live pills, and brand-clean output", () => {
  // 1. Default empty connectors render on "all" tab -> 6 tabs inside horizontal ScrollView + all 5 IM rows with "扫码接入"
  (globalThis as Record<string, unknown>).__hpMobileSocialRouteParams = { tab: "all" };
  (globalThis as Record<string, unknown>).__hpMobileSocialMockConfig = { rev: 1, connectors: [] };
  const emptyHtml = renderToStaticMarkup(React.createElement(PluginsScreen));
  assert.match(emptyHtml, /data-rn="ScrollView"[^>]*data-horizontal="true"/, "6-tab bar must render inside a horizontal ScrollView");
  assert.match(emptyHtml, /data-ui="PocketSegmented"[^>]*data-count="6"/, "PocketSegmented must render all 6 market tabs");
  assert.match(emptyHtml, /社交账号（扫码一键接入）/);
  for (const label of ["微信", "飞书 / Lark", "QQ", "企业微信", "钉钉"]) {
    assert.ok(emptyHtml.includes(`data-title="${label}"`), `rendered PluginsScreen must include ${label} row`);
  }
  assert.match(emptyHtml, /data-ui="Pill"[^>]*>扫码接入</);
  assert.doesNotMatch(emptyHtml, /xc-reminder|omp-im|ibuki|小吹/i);

  // 2. Render with mixed live & legacy unsealed connectors on "social" tab -> accurate pills, ZERO fake green "已启用"
  (globalThis as Record<string, unknown>).__hpMobileSocialRouteParams = { tab: "social" };
  (globalThis as Record<string, unknown>).__hpMobileSocialMockConfig = {
    rev: 2,
    connectors: [
      { id: "c_wx", kind: "wechat", role: "im", label: "微信", enabled: true, liveState: "connected", ownerPaired: true },
      { id: "c_fs", kind: "feishu", role: "im", label: "飞书", enabled: true, liveState: "needs_pairing", ownerPaired: false },
      { id: "c_qq", kind: "qq", role: "im", label: "QQ", enabled: true, liveState: "connected", ownerPaired: false },
      { id: "c_wc", kind: "wecom", role: "im", label: "企业微信", enabled: true, liveState: "needs_credentials" },
      { id: "c_dt", kind: "dingtalk", role: "im", label: "钉钉", enabled: true, liveState: "expired" },
    ],
  };
  const liveHtml = renderToStaticMarkup(React.createElement(PluginsScreen));
  assert.match(liveHtml, /data-tone="good">长轮询在线</);
  assert.match(liveHtml, /data-tone="soft">待认主</);
  assert.match(liveHtml, /data-tone="plain">需补全密钥</);
  assert.match(liveHtml, /data-tone="plain">已过期需重扫</);
  assert.equal(liveHtml.includes(">已启用<"), false, "rendered social tab must NEVER show fake green 已启用");

  // 3. Render with legacy beta.1 unenriched WeChat connector (liveState: undefined) -> MUST show plain "需重新扫码", NEVER good "已启用"
  (globalThis as Record<string, unknown>).__hpMobileSocialMockConfig = {
    rev: 3,
    connectors: [
      { id: "c_wx_beta1", kind: "wechat", role: "im", label: "旧微信", enabled: true, endpoint: "https://ilinkai.weixin.qq.com/" },
    ],
  };
  const legacyHtml = renderToStaticMarkup(React.createElement(PluginsScreen));
  assert.match(legacyHtml, /data-tone="plain">需重新扫码</);
  assert.equal(legacyHtml.includes('data-tone="good">已启用<'), false);
});
