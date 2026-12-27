/**
 * Regression suite for PR #129 (Closes #129):
 * Fix mobile tap latency regressions introduced after v0.3.42 in v0.3.46-beta.18.
 *
 * Verifies with REAL compiled components & pure helpers (zero `.tsx` source grep):
 * 1. `computeMobileLiveAgentTitleSig` only scans referenced host buckets (never `Object.values`)
 *    and short-circuits in O(1) for empty targets.
 * 2. Narrow primitive selectors for `ExperimentalTabBar`, `ExperimentalSessionChrome`,
 *    `ExperimentalSessionsHub`, and `ExperimentalAssistantHub` stay identical across
 *    volatile CPU/RSS/runtime/preview heartbeats and assistant streaming chunks.
 * 3. Real compiled `ExperimentalSessionsHub` renders virtualized `FlatList` + memoized rows,
 *    and closed sheets in `ExperimentalSessionChrome` / `ExperimentalAssistantHub` stay unmounted.
 * 4. Real compiled `Md` & `MobileLivingCompanion` enforce Android `selectable={false}` and
 *    Android idle animated WebP pause while preserving iOS native behavior; `MOBILE_WEBRTC_LONG_SERVER_METHODS`
 *    includes `"host.metrics"`.
 * 5. Real compiled `TabsLayout` preserves `V3TabBarWithBackdrop` + memoized `Tabs` `tabBar`/`options`,
 *    and real compiled `AssistantScreen` passes referentially stable (`===`) callbacks to
 *    `AssistantChatBody` across re-renders in both Classic and V3 modes (plus Android user-bubble `selectable={false}`).
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type {
  Agent,
  AssistantInlineAnchor,
  AssistantItem,
  Device,
  ProjectBotOverviewSnapshot,
} from "@herdr-pocket/protocol";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualZustandMiddlewareSource,
  createVirtualZustandSource,
  findNodes,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_PR129_TAP_LATENCY_HOST__";
const SCROLL_CALLS_KEY = "__HP_PR129_SCROLL_CALLS__";
const CHAT_BODY_PROPS_KEY = "__HP_PR129_CHAT_BODY_PROPS__";
const LOOP_CALLS_KEY = "__HP_PR129_ANIMATED_LOOPS__";
const PLATFORM_KEY = "__HP_PR129_PLATFORM_OS__";

const host = createInteractiveReactHost();
const scrollCalls: unknown[] = [];
const chatBodyPropsLog: Array<Record<string, unknown>> = [];
const animatedLoopLog: string[] = [];

const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[SCROLL_CALLS_KEY] = scrollCalls;
g[CHAT_BODY_PROPS_KEY] = chatBodyPropsLog;
g[LOOP_CALLS_KEY] = animatedLoopLog;
g[PLATFORM_KEY] = "android";
g.__HP_PR129_ASYNC__ = new Map<string, string>();

const NS = "hp-pr129-tap-latency";

function createMemoAwareReactSource(): string {
  return `
    const H = () => globalThis[${JSON.stringify(HOST_KEY)}];
    function sameDeps(a, b) {
      if (!a || !b || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i += 1) {
        if (!Object.is(a[i], b[i])) return false;
      }
      return true;
    }
    export function useState(init) { return H().useState(init); }
    export function useRef(init) { return H().useRef(init); }
    export function useCallback(fn, deps) {
      const ref = H().useRef(null);
      if (!ref.current || !sameDeps(ref.current.deps, deps)) {
        ref.current = { deps, fn };
      }
      return ref.current.fn;
    }
    export function useMemo(factory, deps) {
      const ref = H().useRef(null);
      if (!ref.current || !sameDeps(ref.current.deps, deps)) {
        ref.current = { deps, value: factory() };
      }
      return ref.current.value;
    }
    export function useEffect(fn, deps) { return H().useEffect(fn, deps); }
    export function useLayoutEffect(fn, deps) { return H().useEffect(fn, deps); }
    export function useSyncExternalStore(subscribe, getSnapshot) { return getSnapshot(); }
    export function createContext(defaultValue) {
      const ctx = { _currentValue: defaultValue };
      ctx.Provider = ({ value, children }) => {
        const prev = ctx._currentValue;
        ctx._currentValue = value;
        const out = createElement(Fragment, null, children);
        ctx._currentValue = prev;
        return out;
      };
      return ctx;
    }
    export function useContext(ctx) { return ctx ? ctx._currentValue : undefined; }
    export function memo(c) {
      if (c && c.name === "AssistantChatBody") {
        return function SpyAssistantChatBody(props) {
          globalThis[${JSON.stringify(CHAT_BODY_PROPS_KEY)}].push(props);
          return c(props);
        };
      }
      return c;
    }
    export function forwardRef(fn) { return function Forwarded(props) { return fn(props, props?.ref ?? null); }; }
    export const Fragment = Symbol.for("react.fragment");
    export function createElement(type, props, ...children) {
      const flat = children.length === 0 ? undefined : children.length === 1 ? children[0] : children;
      return { $$type: "el", type, props: { ...(props || {}), ...(flat !== undefined ? { children: flat } : {}) } };
    }
    export default {
      useState, useRef, useCallback, useMemo, useEffect, useLayoutEffect, useSyncExternalStore,
      createContext, useContext, memo, forwardRef, Fragment, createElement,
    };
  `;
}

installMobileTsxHooks({
  namespace: NS,
  resolveOverride(specifier, context) {
    if (specifier.endsWith("modules/pocket-native")) return { url: `virtual-${NS}:pocket-native`, shortCircuit: true };
    if (specifier === "../theme/theme" || specifier === "../../theme/theme") return { url: `virtual-${NS}:theme-hook`, shortCircuit: true };
    if (specifier === "../icons" || specifier === "../../components/icons" || specifier.endsWith("/components/icons")) return { url: `virtual-${NS}:icons`, shortCircuit: true };
    if (specifier === "../pocket" || specifier === "./pocket" || specifier === "../../components/pocket") return { url: `virtual-${NS}:pocket`, shortCircuit: true };
    if (specifier === "../rows") return { url: `virtual-${NS}:rows`, shortCircuit: true };
    if (specifier === "../ui" || specifier === "../../components/ui") return { url: `virtual-${NS}:ui`, shortCircuit: true };
    if (specifier === "../agents" || specifier === "../../components/agents") return { url: `virtual-${NS}:agents`, shortCircuit: true };
    if (specifier === "../CreateAgentSheet") return { url: `virtual-${NS}:CreateAgentSheet`, shortCircuit: true };
    if (specifier === "../HostMetricsSheet") return { url: `virtual-${NS}:HostMetricsSheet`, shortCircuit: true };
    if (specifier === "../HostToolsSheet") return { url: `virtual-${NS}:HostToolsSheet`, shortCircuit: true };
    if (specifier === "../MobilePortalModal") return { url: `virtual-${NS}:MobilePortalModal`, shortCircuit: true };
    if (specifier === "../MobileSmartSearchResults") return { url: `virtual-${NS}:MobileSmartSearchResults`, shortCircuit: true };
    if (specifier === "./MobileMermaidBlock") return { url: `virtual-${NS}:MobileMermaidBlock`, shortCircuit: true };
    if (specifier === "./LiveAvatarDiySheet") return { url: `virtual-${NS}:LiveAvatarDiySheet`, shortCircuit: true };
    if (specifier === "./LiveDynamicAvatar") return { url: `virtual-${NS}:LiveDynamicAvatar`, shortCircuit: true };
    if (specifier === "../../components/UpdatePrompt") return { url: `virtual-${NS}:UpdatePrompt`, shortCircuit: true };
    if (specifier === "../../components/MobileWalkthroughOverlay") return { url: `virtual-${NS}:MobileWalkthroughOverlay`, shortCircuit: true };
    if (specifier === "../../components/MobileAssistantOnboardingModal") return { url: `virtual-${NS}:MobileAssistantOnboardingModal`, shortCircuit: true };
    if (specifier === "../../components/MobileLightboxModal") return { url: `virtual-${NS}:MobileLightboxModal`, shortCircuit: true };
    if (specifier === "../../components/MobileCalendarTab") return { url: `virtual-${NS}:MobileCalendarTab`, shortCircuit: true };
    if (specifier === "../../components/MobileTeaHouseView") return { url: `virtual-${NS}:MobileTeaHouseView`, shortCircuit: true };
    if (specifier === "../../components/chat") return { url: `virtual-${NS}:chat`, shortCircuit: true };
    if (specifier === "../../components/md") return { url: `virtual-${NS}:md-stub`, shortCircuit: true };
    if (specifier === "../../components/MobileTextSelectModal") return { url: `virtual-${NS}:MobileTextSelectModal`, shortCircuit: true };
    if (specifier === "../../components/CallScreen") return { url: `virtual-${NS}:CallScreen`, shortCircuit: true };
    if (specifier === "../../components/notice") return { url: `virtual-${NS}:notice-stub`, shortCircuit: true };
    if (specifier === "../../components/MobileConnectorSetupCard") return { url: `virtual-${NS}:MobileConnectorSetupCard`, shortCircuit: true };
    if (specifier === "../../components/MobilePluginSetupCard") return { url: `virtual-${NS}:MobilePluginSetupCard`, shortCircuit: true };
    if (specifier === "../../components/MobileProjectBotProxyCard") return { url: `virtual-${NS}:MobileProjectBotProxyCard`, shortCircuit: true };
    if (specifier === "../../components/MobileQuietBackgroundNoticeGroup") return { url: `virtual-${NS}:MobileQuietBackgroundNoticeGroup`, shortCircuit: true };
    if (specifier === "../../components/MobileChannelOriginMicro") return { url: `virtual-${NS}:MobileChannelOriginMicro`, shortCircuit: true };
    if (specifier === "../../components/MobileAssistantMediaAttachments") return { url: `virtual-${NS}:MobileAssistantMediaAttachments`, shortCircuit: true };
    if (specifier === "../../components/reminders") return { url: `virtual-${NS}:reminders`, shortCircuit: true };
    if (specifier === "../../components/PocketKeyboardAvoidingView") return { url: `virtual-${NS}:PocketKeyboardAvoidingView`, shortCircuit: true };
    if (specifier === "../../components/MobileLivingCompanion" && context.parentURL?.includes("(tabs)/index.tsx")) {
      return { url: `virtual-${NS}:MobileLivingCompanion-stub`, shortCircuit: true };
    }
    if (specifier === "../../lib/relay") return { url: `virtual-${NS}:relay`, shortCircuit: true };
    if (specifier === "../../lib/useKeyboardState") return { url: `virtual-${NS}:useKeyboardState`, shortCircuit: true };
    if (specifier === "../../lib/voice") return { url: `virtual-${NS}:voice`, shortCircuit: true };
    if (specifier === "../../lib/attach") return { url: `virtual-${NS}:attach`, shortCircuit: true };
    return null;
  },
  stubs: {
    react: createMemoAwareReactSource(),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "pocket-native": `
      import { createElement } from "react";
      export const PocketNative = null;
      export function PocketAnimatedImageView(props) { return createElement("PocketAnimatedImageView", props); }
    `,
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const ScrollView = makeHost("ScrollView");
      export function FlatList(props) {
        if (props?.ref && typeof props.ref === "object") {
          props.ref.current = { scrollToOffset: (arg) => { globalThis.${SCROLL_CALLS_KEY}.push(arg); }, scrollToEnd() {} };
        }
        const items = Array.isArray(props.data) ? props.data : [];
        return createElement(
          "FlatList",
          props,
          items.map((item, index) => {
            const key = typeof props.keyExtractor === "function" ? props.keyExtractor(item, index) : String(index);
            return createElement("View", { key }, props.renderItem?.({ item, index }));
          }),
        );
      }
      export const Pressable = makeHost("Pressable");
      export const RefreshControl = makeHost("RefreshControl");
      export const TextInput = makeHost("TextInput");
      export const Text = makeHost("Text");
      export const Image = Object.assign(makeHost("Image"), {
        resolveAssetSource: (src) => ({ uri: "asset://clip-" + String(src) }),
      });
      export const ActivityIndicator = makeHost("ActivityIndicator");
      export const Keyboard = { dismiss() {}, addListener() { return { remove() {} }; } };
      export const Platform = {
        get OS() { return globalThis.${PLATFORM_KEY}; },
        Version: 34,
        select: (m) => m[globalThis.${PLATFORM_KEY}] ?? m.default,
        constants: {},
      };
      export const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s, flatten: (s) => (Array.isArray(s) ? Object.assign({}, ...s.filter(Boolean)) : s || {}) };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
      export function useWindowDimensions() { return { width: 390, height: 844 }; }
      export const Linking = { openURL: async () => true, canOpenURL: async () => true };
      export const PermissionsAndroid = { PERMISSIONS: {}, RESULTS: {}, request: async () => "granted" };
      export const AccessibilityInfo = { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) };
      export const Easing = { inOut: () => (t) => t, sin: (t) => t };
      class FakeAnimatedValue {
        constructor(v) { this.value = v; }
        setValue(v) { this.value = v; }
        stopAnimation() {}
      }
      export const Animated = {
        Value: FakeAnimatedValue,
        View: makeHost("AnimatedView"),
        multiply: (a, b) => ({ a, b }),
        timing: () => ({ start() {}, stop() {} }),
        spring: () => ({ start() {}, stop() {} }),
        sequence: () => ({ start() {}, stop() {} }),
        parallel: () => ({ start() {}, stop() {} }),
        loop: () => ({
          start() { globalThis.${LOOP_CALLS_KEY}.push("loop-start"); },
          stop() {},
        }),
      };
    `,
    "react-native-paper": `import { createElement } from "react"; export function Text(props) { return createElement("Text", props, props?.children); }`,
    "react-native-safe-area-context": `export function useSafeAreaInsets() { return { top: 44, bottom: 24, left: 0, right: 0 }; }`,
    "@expo/vector-icons": `import { createElement } from "react"; export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }`,
    "expo-clipboard": `export async function setStringAsync() {} export async function getStringAsync() { return ""; }`,
    "expo-haptics": `export async function selectionAsync() {} export async function impactAsync() {}`,
    "expo-linking": `export function openURL() { return Promise.resolve(true); } export function addEventListener() { return { remove() {} }; } export async function getInitialURL() { return null; }`,
    "expo-router": `
      import { createElement } from "react";
      export function Redirect(props) { return createElement("Redirect", props); }
      export function Tabs(props) { return createElement("Tabs", props, props?.children); }
      Tabs.Screen = function TabsScreen(props) { return createElement("TabsScreen", props); };
      export const routerPushCalls = [];
      export const router = { push(arg) { routerPushCalls.push(arg); }, replace() {}, back() {}, navigate() {}, canGoBack() { return true; }, setParams() {} };
      export function useRouter() { return router; }
      export function useFocusEffect() {}
      export function useIsFocused() { return true; }
      export function useLocalSearchParams() { return {}; }
    `,
    "expo-router/js-tabs": `import { createElement } from "react"; export function BottomTabBar(props) { return createElement("BottomTabBar", props); }`,
    "@tanstack/react-query": `export function useQueryClient() { return { invalidateQueries() {}, getQueryData() { return undefined; } }; }`,
    "react-native-reanimated": `
      import { createElement } from "react";
      export const FadeIn = { duration: () => ({}) };
      export const Easing = { bezier: () => (t) => t };
      export default { View: (props) => createElement("ReanimatedView", props, props?.children) };
    `,
    "react-native-markdown-display": `
      import { createElement } from "react";
      export const styles = { body: {}, text: {}, textgroup: {}, paragraph: {}, code_inline: {} };
      export const renderRules = {
        paragraph: (n, c) => createElement("View", { key: n.key }, c),
        list_item: (n, c) => createElement("View", { key: n.key }, c),
      };
      export function MarkdownIt() {
        return {
          inline: { ruler: { before() {}, after() {}, push() {} } },
          validateLink() { return true; },
          parse(text) { return text; },
        };
      }
      export function removeTextStyleProps(s) { return s; }
      export class AstRenderer {
        constructor(rules, styleMap) {
          this.rules = rules;
          this.styleMap = styleMap;
          this.render = (ast) => createElement(
            "View",
            { key: "md-root" },
            this.rules.textgroup({ key: "tg-1" }, this.rules.text({ key: "t-1", content: ast.paragraph }, null, [], this.styleMap, {}), [], this.styleMap),
            ast.html ? this.rules.html_block({ key: "hb-1", content: ast.html }, null, [], this.styleMap, {}) : null,
          );
        }
      }
      export function parser(src, renderFn) {
        const text = String(src || "");
        const htmlIdx = text.indexOf("<div>");
        return renderFn({ paragraph: htmlIdx >= 0 ? text.slice(0, htmlIdx).trim() : text, html: htmlIdx >= 0 ? text.slice(htmlIdx) : "" });
      }
      export default { styles, renderRules, MarkdownIt, AstRenderer, parser };
    `,
    "@react-native-async-storage/async-storage": `
      export default {
        async getItem(k) { return globalThis.__HP_PR129_ASYNC__.get(k) ?? null; },
        async setItem(k, v) { globalThis.__HP_PR129_ASYNC__.set(k, v); },
        async removeItem(k) { globalThis.__HP_PR129_ASYNC__.delete(k); },
      };
    `,
    "expo-secure-store": `export async function getItemAsync() { return "tok_test"; } export async function setItemAsync() {} export async function deleteItemAsync() {}`,
    "expo-constants": `export default { expoConfig: { version: "0.3.46-beta.19" }, nativeAppVersion: "0.3.46-beta.19" };`,
    "expo-crypto": `export async function getRandomBytesAsync(n) { return new Uint8Array(n); } export async function digestStringAsync() { return "0".repeat(64); } export const CryptoDigestAlgorithm = { SHA256: "SHA-256" };`,
    expo: `export function requireOptionalNativeModule() { return null; } export function requireNativeView() { return null; }`,
    icons: `import { createElement } from "react"; export function CuteIcon(props) { return createElement("CuteIcon", props); }`,
    pocket: `
      import { createElement } from "react";
      export function PocketSheet(props) { return props.visible ? createElement("PocketSheet", props, props.title ? createElement("Text", null, props.title) : null, props.children) : null; }
      export function PocketDialog(props) { return props.visible ? createElement("PocketDialog", props, props.children) : null; }
      export function PocketSearch(props) { return createElement("PocketSearch", props); }
      export function PocketButton(props) { return createElement("PocketButton", props, props.children); }
    `,
    rows: `import { createElement } from "react"; export function Row(props) { return createElement("Row", props, props.children); } export function RowDivider() { return null; } export function Toggle(props) { return createElement("Toggle", props); }`,
    ui: `import { createElement } from "react"; export function Card(props) { return createElement("Card", props, props.children); } export function EmptyState(props) { return createElement("EmptyState", props, props.title ? createElement("Text", null, props.title) : null); } export function HarnessAvatar(props) { return createElement("HarnessAvatar", props); } export function IconTile(props) { return createElement("IconTile", props); } export function PageBackground(props) { return createElement("PageBackground", props, props.children); } export function PocketToast(props) { return props.visible ? createElement("PocketToast", props, props.message) : null; } export function SendPill(props) { return createElement("SendPill", props); }`,
    agents: `import { createElement } from "react"; export function ConnectionBanner() { return null; } export function SpaceBadge(props) { return createElement("SpaceBadge", props); } export function openAgent() {}`,
    CreateAgentSheet: `export function CreateAgentSheet() { return null; }`,
    HostMetricsSheet: `export function HostMetricsSheet() { return null; }`,
    HostToolsSheet: `export function HostToolsSheet() { return null; }`,
    MobilePortalModal: `export function MobilePortalModal() { return null; }`,
    MobileSmartSearchResults: `export function MobileSmartSearchResults() { return null; } export function useMobileSmartSearch() { return { results: { spaces: [], titles: [], messages: [] }, deepLoading: false, deepError: null, agentByKey: new Map(), agentBySessionKey: new Map() }; }`,
    MobileMermaidBlock: `export function MobileMermaidBlock() { return null; }`,
    LiveAvatarDiySheet: `export function LiveAvatarDiySheet() { return null; } export function LiveAvatarPickerSection() { return null; }`,
    LiveDynamicAvatar: `export function LiveDynamicAvatar() { return null; }`,
    UpdatePrompt: `export function UpdatePrompt() { return null; }`,
    MobileWalkthroughOverlay: `export function MobileWalkthroughOverlay() { return null; }`,
    MobileAssistantOnboardingModal: `export function MobileAssistantOnboardingModal() { return null; }`,
    MobileLightboxModal: `export function MobileLightboxModal() { return null; }`,
    MobileCalendarTab: `export function MobileCalendarTab() { return null; }`,
    MobileTeaHouseView: `export function MobileTeaHouseView() { return null; }`,
    chat: `export function mdStyles() { return {}; }`,
    "md-stub": `import { createElement } from "react"; export function Md(props) { return createElement("Md", props, props.children); }`,
    MobileTextSelectModal: `export function MobileTextSelectModal() { return null; }`,
    CallScreen: `export function CallBar() { return null; } export function CallScreen() { return null; }`,
    "notice-stub": `import { createElement } from "react"; export function AgentLink() { return null; } export function MobileInlineExtras() { return null; } export function NoticeBubble(props) { return createElement("NoticeBubble", props); } export function NoticeIcon() { return null; } export function noticeLook() { return { icon: "bell", fg: "#000", bg: "#fff" }; }`,
    MobileConnectorSetupCard: `export function MobileConnectorSetupCard() { return null; }`,
    MobilePluginSetupCard: `export function MobilePluginSetupCard() { return null; } export function readMobilePluginSetupCard() { return null; }`,
    MobileProjectBotProxyCard: `export function MobileInlineProjectProxyReceipt() { return null; } export function MobileProjectOverviewStrip() { return null; }`,
    MobileQuietBackgroundNoticeGroup: `export function MobileQuietBackgroundNoticeGroup() { return null; }`,
    MobileChannelOriginMicro: `export function MobileChannelOriginMicro() { return null; }`,
    MobileAssistantMediaAttachments: `export function MobileAssistantMediaAttachments() { return null; }`,
    reminders: `export function RemindersSheet() { return null; }`,
    PocketKeyboardAvoidingView: `import { createElement } from "react"; export function PocketKeyboardAvoidingView(props) { return createElement("PocketKeyboardAvoidingView", props, props.children); }`,
    "MobileLivingCompanion-stub": `import { createElement } from "react"; export function MobileLivingCompanion(props) { return createElement("MobileLivingCompanion", props); } export function CompanionPickerSheet() { return null; }`,
    "theme-hook": `import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}"; export function usePalette() { return makePalette(false); }`,
    useKeyboardState: `export function useKeyboardState() { return { keyboardOpen: false, keyboardHeight: 0, showSeq: 0 }; } export function bumpKeyboardShowSeq() {}`,
    relay: `export async function call() { return { ok: true }; } export function pingNow() {}`,
    voice: `export function dismissCallMessage() {} export async function startCall() { return null; } export function useVoice(sel) { const s = { status: "idle", message: null }; return sel ? sel(s) : s; }`,
    attach: `export function canPickImages() { return false; } export async function pickImages() { return []; }`,
  },
});

const {
  EMPTY_MOBILE_NOTICE_AGENT_TARGETS,
  computeMobileLiveAgentTitleSig,
  extractMobileNoticeAgentTargets,
} = await import("../src/lib/mobileNoticeTitleSig.ts");
const {
  computeExperimentalTabNeedsYouCount,
  countOnlineBlockedNonShellAgents,
  countPendingAssistantActions,
  countProjectBotNeedsYou,
  parseExperimentalAssistantActionSig,
  parseExperimentalAssistantLiveSummarySig,
  parseNextReplyAgentSig,
  selectExperimentalAssistantActionSig,
  selectExperimentalAssistantLiveSummarySig,
  selectExperimentalSessionsHubSig,
  selectNextReplyAgentSig,
  selectPendingAssistantActionListSig,
} = await import("../src/lib/experimentalRenderSelectors.ts");
const {
  resolveCompanionPauseWhenIdle,
  resolvePlatformTextSelectable,
} = await import("../src/lib/mobileRenderStability.ts");
const { shouldPlayCompanionMotion } = await import("../src/lib/mobileCompanion.ts");
const { MOBILE_WEBRTC_LONG_SERVER_METHODS } = await import("../src/lib/direct.ts");
const storeMod = await import("../src/lib/store.ts");
const assistantMod = await import("../src/lib/assistant.ts");
const sessionsHubMod = await import("../src/components/experimental/ExperimentalSessionsHub.tsx");
const sessionChromeMod = await import("../src/components/experimental/ExperimentalSessionChrome.tsx");
const assistantHubMod = await import("../src/components/experimental/ExperimentalAssistantHub.tsx");
const tabsLayoutMod = await import("../src/app/(tabs)/_layout.tsx");
const assistantScreenMod = await import("../src/app/(tabs)/index.tsx");
const mdMod = await import("../src/components/md.tsx");
const companionMod = await import("../src/components/MobileLivingCompanion.tsx");
const { makePalette } = await import("../src/theme/tokens.ts");

function makeDevice(id: string, online = true, name = id, extra: Partial<Device> = {}): Device {
  return { id, name, kind: "host", online, createdAt: 1, lastSeenAt: 100, ...extra };
}

function makeAgent(overrides: Partial<Agent> & { key: string; deviceId: string }): Agent {
  return {
    source: "hc",
    localId: overrides.key,
    harness: "claude",
    title: "默认标题",
    status: "working",
    statusSince: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    isShell: false,
    preview: "initial preview",
    costUsd: 0.1,
    contextTokens: 1_000,
    ...overrides,
  };
}

describe("PR #129: Mobile tap latency regressions", () => {
  test("1. computeMobileLiveAgentTitleSig only scans referenced host buckets and handles empty targets in O(1)", () => {
    const accessedHosts: string[] = [];
    const rawBuckets: Record<string, Agent[]> = {
      h1: [
        makeAgent({ key: "h1/a1", deviceId: "h1", title: "前端重构" }),
        makeAgent({ key: "h1/a2", deviceId: "h1", title: "其他任务" }),
      ],
      h2: [makeAgent({ key: "h2/b1", deviceId: "h2", title: "无关主机任务" })],
      h3: [makeAgent({ key: "h3/c1", deviceId: "h3", name: "发布脚本" })],
    };
    const trackedBuckets = new Proxy(rawBuckets, {
      get(target, prop, receiver) {
        if (typeof prop === "string") accessedHosts.push(prop);
        return Reflect.get(target, prop, receiver);
      },
      ownKeys(target) {
        accessedHosts.push("__OWN_KEYS__");
        return Reflect.ownKeys(target);
      },
    });

    const emptyTargets = extractMobileNoticeAgentTargets([], undefined);
    assert.equal(emptyTargets, EMPTY_MOBILE_NOTICE_AGENT_TARGETS);
    assert.equal(computeMobileLiveAgentTitleSig(trackedBuckets, emptyTargets), "");
    assert.deepEqual(accessedHosts, [], "empty target notice must never touch agentsByHost");

    const nonAgentAnchors: AssistantInlineAnchor[] = [
      { id: "anc-1", label: "文档", targetKind: "file", targetId: "/tmp/a.md", status: "done" },
    ];
    assert.equal(extractMobileNoticeAgentTargets(nonAgentAnchors, undefined), EMPTY_MOBILE_NOTICE_AGENT_TARGETS);

    const h1Targets = extractMobileNoticeAgentTargets(
      [{ id: "anc-2", label: "前端", targetKind: "agent", targetId: "h1/a1", status: "running" }],
      undefined,
    );
    assert.deepEqual(h1Targets.hostIds, ["h1"]);
    assert.equal(computeMobileLiveAgentTitleSig(trackedBuckets, h1Targets), "h1/a1=前端重构|");
    assert.deepEqual(accessedHosts, ["h1"], "must scan ONLY referenced host bucket h1");

    accessedHosts.length = 0;
    const twoHostTargets = extractMobileNoticeAgentTargets(
      [
        { id: "anc-2", label: "前端", targetKind: "agent", targetId: "h1/a1", status: "running" },
        { id: "anc-3", label: "发布", targetKind: "agent", targetId: "h3/c1", status: "done" },
      ],
      "h1/a1",
    );
    assert.deepEqual(twoHostTargets.keys, ["h1/a1", "h3/c1"]);
    assert.deepEqual(twoHostTargets.hostIds, ["h1", "h3"]);
    assert.equal(computeMobileLiveAgentTitleSig(trackedBuckets, twoHostTargets), "h1/a1=前端重构|h3/c1=发布脚本|");
    assert.deepEqual(accessedHosts, ["h1", "h3"], "must never scan unrelated host h2 or enumerate Object.values");
  });

  test("2. Experimental* derived primitive selectors return identical values on volatile CPU/RSS/preview/streaming heartbeats", () => {
    const baseDevices: Record<string, Device> = {
      h1: makeDevice("h1", true, "Mac Studio", { lastSeenAt: 1_000 }),
      h2: makeDevice("h2", false, "Offline Box", { lastSeenAt: 900 }),
      viewer: { id: "viewer", name: "Pixel", kind: "viewer", online: true, createdAt: 1, lastSeenAt: 1_000 },
    };
    const tickedDevices: Record<string, Device> = {
      h1: makeDevice("h1", true, "Mac Studio", { lastSeenAt: 9_999 }),
      h2: makeDevice("h2", false, "Offline Box", { lastSeenAt: 9_999 }),
      viewer: { id: "viewer", name: "Pixel 9", kind: "viewer", online: true, createdAt: 1, lastSeenAt: 9_999 },
    };

    const baseAgents: Record<string, Agent[]> = {
      h1: [
        makeAgent({ key: "h1/cur", deviceId: "h1", title: "当前任务", status: "working" }),
        makeAgent({ key: "h1/blk", deviceId: "h1", title: "等待确认", status: "blocked", statusSince: 5_000 }),
        makeAgent({ key: "h1/done", deviceId: "h1", title: "已完成任务", status: "done", statusSince: 4_000 }),
      ],
      h2: [makeAgent({ key: "h2/off", deviceId: "h2", title: "离线阻塞", status: "blocked", statusSince: 9_000 })],
    };
    const noisyAgents: Record<string, Agent[]> = {
      h1: [
        makeAgent({
          key: "h1/cur",
          deviceId: "h1",
          title: "当前任务",
          status: "working",
          updatedAt: 9_999_999,
          preview: "streaming token 42...",
          costUsd: 4.2,
          contextTokens: 120_000,
          model: "claude-opus-4",
          runtime: {
            processes: [{ pid: 1, ppid: 0, name: "node", command: "node", state: "running", cpuPct: 95.5, rssKb: 512_000 }],
          },
        }),
        makeAgent({
          key: "h1/blk",
          deviceId: "h1",
          title: "等待确认",
          status: "blocked",
          statusSince: 5_000,
          updatedAt: 9_999_999,
          preview: "volatile preview ignored when title exists",
          costUsd: 1.9,
          runtime: { processes: [] },
        }),
        makeAgent({
          key: "h1/done",
          deviceId: "h1",
          title: "已完成任务",
          status: "done",
          statusSince: 4_000,
          updatedAt: 9_999_999,
          preview: "changed preview",
        }),
      ],
      h2: [makeAgent({ key: "h2/off", deviceId: "h2", title: "离线阻塞", status: "blocked", statusSince: 9_000, updatedAt: 9_999_999 })],
    };

    const baseItems: AssistantItem[] = [
      { id: "m1", ts: 100, role: "assistant", text: "hello" },
      { id: "m2", ts: 200, role: "assistant", text: "approval", action: { id: "a1", kind: "send", summary: "确认发送", state: "pending", createdAt: 200 } },
    ];
    const streamedItems: AssistantItem[] = [
      ...baseItems,
      { id: "m3", ts: 300, role: "assistant", text: "streaming chunk 1 2 3...", streaming: true },
    ];
    const overview: ProjectBotOverviewSnapshot = {
      generatedAt: 1,
      llmCalls: 0,
      activeProjectId: "p1",
      totalProjects: 1,
      totals: { needs_you: 1, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 },
      projects: [
        {
          bot: { projectId: "p1", name: "前端经理", repoPath: "/repo", color: "#E11D48", soulSummary: "", memorySummary: "", secretGrants: [], advisorEnabled: true, createdAt: 1, updatedAt: 1 },
          counts: { needs_you: 1, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 },
          totalItems: 1,
          latestNeedsYouItem: {
            itemId: "i1", projectId: "p1", title: "边界确认", summary: "确认范围", status: "needs_you", cardKind: "pm_alignment",
            alignment: {}, replies: [], premiseAttackCount: 0, sameErrorFailureCount: 0, reviewRounds: 0, createdAt: 1, updatedAt: 500,
          },
          latestUpdatedAt: 500,
        },
      ],
    };

    assert.equal(countOnlineBlockedNonShellAgents(baseAgents, baseDevices), 1);
    assert.equal(countOnlineBlockedNonShellAgents(noisyAgents, tickedDevices), 1);
    assert.equal(countPendingAssistantActions(baseItems), 1);
    assert.equal(countPendingAssistantActions(streamedItems), 1);
    assert.equal(countProjectBotNeedsYou(overview), 1);
    assert.equal(computeExperimentalTabNeedsYouCount({ blockedAgents: 1, pendingApprovals: 1, projectNeedsYou: 1, remoteTotal: null }), 3);

    const chromeSigA = selectNextReplyAgentSig(baseAgents, baseDevices, "h1/cur");
    const chromeSigB = selectNextReplyAgentSig(noisyAgents, tickedDevices, "h1/cur");
    assert.equal(chromeSigA, chromeSigB);
    assert.deepEqual(parseNextReplyAgentSig(chromeSigA), { key: "h1/blk", title: "等待确认" });

    const hubLiveA = selectExperimentalAssistantLiveSummarySig(baseAgents, baseDevices);
    const hubLiveB = selectExperimentalAssistantLiveSummarySig(noisyAgents, tickedDevices);
    assert.equal(hubLiveA, hubLiveB);
    assert.deepEqual(parseExperimentalAssistantLiveSummarySig(hubLiveA), {
      onlineHostsCount: 1,
      workingCount: 1,
      blockedRawCount: 1,
      firstBlockedTitle: "等待确认",
    });

    const hubActA = selectExperimentalAssistantActionSig(baseItems);
    const hubActB = selectExperimentalAssistantActionSig(streamedItems);
    assert.equal(hubActA, hubActB);
    assert.deepEqual(parseExperimentalAssistantActionSig(hubActA), { pendingCount: 1, firstPendingSummary: "确认发送" });

    assert.equal(selectExperimentalSessionsHubSig(baseAgents, baseDevices, false), selectExperimentalSessionsHubSig(noisyAgents, tickedDevices, false));
    assert.equal(selectPendingAssistantActionListSig(baseItems), selectPendingAssistantActionListSig(streamedItems));

    const openFn = () => {};
    assert.equal(
      sessionsHubMod.sameExperimentalSessionRowProps(
        { agent: baseAgents.h1![0]!, online: true, hostName: null, showDivider: false, firstInCard: true, lastInCard: true, accentCard: false, minuteBucket: 1, onOpen: openFn },
        { agent: noisyAgents.h1![0]!, online: true, hostName: null, showDivider: false, firstInCard: true, lastInCard: true, accentCard: false, minuteBucket: 1, onOpen: openFn },
      ),
      true,
    );
    assert.equal(
      sessionsHubMod.sameExperimentalSessionRowProps(
        { agent: baseAgents.h1![0]!, online: true, hostName: null, showDivider: false, firstInCard: true, lastInCard: true, accentCard: false, minuteBucket: 1, onOpen: openFn },
        { agent: makeAgent({ ...baseAgents.h1![0]!, status: "done" }), online: true, hostName: null, showDivider: false, firstInCard: true, lastInCard: true, accentCard: false, minuteBucket: 1, onOpen: openFn },
      ),
      false,
    );
  });

  test("3. Compiled ExperimentalSessionsHub uses virtualized FlatList and closed sheets stay unmounted in Chrome & AssistantHub", async () => {
    g[PLATFORM_KEY] = "android";
    const devices: Record<string, Device> = { h1: makeDevice("h1", true, "Mac Studio") };
    const agents: Record<string, Agent[]> = {
      h1: [
        makeAgent({ key: "h1/blk", deviceId: "h1", status: "blocked", title: "阻塞任务" }),
        makeAgent({ key: "h1/work", deviceId: "h1", status: "working", title: "构建任务" }),
      ],
    };
    storeMod.useSettings.setState({ mobileUiV3: true, showShells: false, agentGrouping: "status", foldedGroups: [], hostFilter: null });
    storeMod.useLive.setState({ link: "online", devices, agents });
    assistantMod.useAssistant.setState({ items: [] });

    host.reset();
    scrollCalls.length = 0;
    const hubTree = host.render(sessionsHubMod.ExperimentalSessionsHub as unknown as (p: Record<string, unknown>) => unknown, {});
    const flatLists = findNodes(hubTree, (n) => n.tag === "FlatList");
    assert.equal(flatLists.length, 1, "ExperimentalSessionsHub must render a virtualized FlatList when available");
    assert.equal(flatLists[0]!.props.removeClippedSubviews, true, "Android FlatList must enable removeClippedSubviews");
    assert.ok(collectText(hubTree).includes("阻塞任务"));
    assert.ok(collectText(hubTree).includes("构建任务"));

    (flatLists[0]!.props.onScroll as (e: unknown) => void)({ nativeEvent: { contentOffset: { y: 200 } } });
    const scrolledHub = host.render(sessionsHubMod.ExperimentalSessionsHub as unknown as (p: Record<string, unknown>) => unknown, {});
    const pill = findNodes(scrolledHub, (n) => n.props.testID === "experimental-queue-pill")[0];
    assert.ok(pill);
    const { routerPushCalls } = (await import("expo-router")) as unknown as { routerPushCalls: unknown[] };
    routerPushCalls.length = 0;
    (pill.props.onPress as () => void)();
    assert.equal(routerPushCalls.length, 1, "condensed attention bar jumps directly to next blocked session");

    host.reset();
    const chromeTree = host.render(sessionChromeMod.ExperimentalSessionChrome as unknown as (p: Record<string, unknown>) => unknown, {
      agent: agents.h1![1]!,
      tab: "chat",
      chatAllowed: true,
      padLeft: 16,
      padRight: 16,
      topInset: 44,
      hostName: "Mac Studio",
      runtimeTotal: 0,
      portalCount: 0,
      switcherCount: 2,
      switcherA11y: "切换会话",
      onSelectTab: () => {},
      onOpenPortals: () => {},
      onTriggerComposerCommand: () => {},
    });
    assert.equal(findNodes(chromeTree, (n) => n.tag === "PocketSheet").length, 0, "closed switcher/drawer sheets must stay unmounted");

    host.reset();
    const assistantTree = host.render(assistantHubMod.ExperimentalAssistantHub as unknown as (p: Record<string, unknown>) => unknown, {
      palette: makePalette(false),
      assistantName: "小羊",
      online: true,
      busy: false,
      busyLabel: null,
      renderCompanion: () => null,
      renderChatBody: () => null,
      renderComposer: () => null,
      onOpenPicker: () => {},
      onError: () => {},
      onSendFollowUp: async () => true,
    });
    assert.equal(findNodes(assistantTree, (n) => n.tag === "PocketSheet").length, 0, "closed assistant hub sheets must stay unmounted");
    assert.ok(collectText(assistantTree).includes("需要输入 · 阻塞任务"));
  });

  test("4. Real compiled Md & MobileLivingCompanion enforce Android selectable/idle-WebP guards, and direct.ts includes host.metrics", async () => {
    assert.equal(resolvePlatformTextSelectable(true, "android"), false);
    assert.equal(resolvePlatformTextSelectable(true, "ios"), true);
    assert.equal(resolveCompanionPauseWhenIdle(false, "android"), true);
    assert.equal(resolveCompanionPauseWhenIdle(false, "ios"), false);

    assert.equal(
      shouldPlayCompanionMotion({
        appActive: true,
        screenFocused: true,
        reducedMotion: false,
        hasMotionClip: true,
        mood: "idle",
        busy: false,
        pauseWhenIdle: resolveCompanionPauseWhenIdle(false, "android"),
      }),
      false,
    );
    assert.equal(
      shouldPlayCompanionMotion({
        appActive: true,
        screenFocused: true,
        reducedMotion: false,
        hasMotionClip: true,
        mood: "thinking",
        busy: true,
        pauseWhenIdle: resolveCompanionPauseWhenIdle(false, "android"),
      }),
      true,
    );

    // Real compiled Md: Android disables selectable on textgroup & html_block; iOS preserves selectable=true
    const RenderMd = mdMod.Md as unknown as (p: Record<string, unknown>) => unknown;
    mdMod.clearMobileMarkdownCaches();
    g[PLATFORM_KEY] = "android";
    host.reset();
    const androidMd = host.render(RenderMd, { children: "段落文本\n<div>html块</div>", style: {} });
    const androidTexts = findNodes(androidMd, (n) => n.tag === "Text");
    assert.ok(androidTexts.length >= 2);
    assert.equal(
      androidTexts.some((n) => n.props.selectable === true),
      false,
      "Android Md must never set selectable=true on Text nodes",
    );

    mdMod.clearMobileMarkdownCaches();
    g[PLATFORM_KEY] = "ios";
    host.reset();
    const iosMd = host.render(RenderMd, { children: "段落文本\n<div>html块</div>", style: {} });
    const iosTexts = findNodes(iosMd, (n) => n.tag === "Text");
    assert.ok(
      iosTexts.some((n) => n.props.selectable === true),
      "iOS Md must preserve native selectable=true on root Text containers",
    );

    // Real compiled MobileLivingCompanion: Android idle starts ZERO Animated.loop; iOS idle mounts PocketAnimatedImageView(paused=false)
    const RenderCompanion = companionMod.MobileLivingCompanion as unknown as (p: Record<string, unknown>) => unknown;
    storeMod.useSettings.setState({ companionId: "xiaoyang-color", lastBuiltInCompanionId: "xiaoyang-color", liveAvatarDiyEnabled: false, liveAvatarRig: null });

    g[PLATFORM_KEY] = "android";
    animatedLoopLog.length = 0;
    host.reset();
    const androidComp = host.render(RenderCompanion, { mood: "idle", busy: false, pauseWhenIdle: false, size: 46 });
    host.flushEffects();
    assert.equal(findNodes(androidComp, (n) => n.tag === "Image").length, 1);
    assert.equal(animatedLoopLog.length, 0, "Android idle companion must NOT start continuous breath/motion loop");

    g[PLATFORM_KEY] = "ios";
    animatedLoopLog.length = 0;
    host.reset();
    host.render(RenderCompanion, { mood: "idle", busy: false, pauseWhenIdle: false, size: 46 });
    host.flushEffects();
    await Promise.resolve();
    await Promise.resolve();
    const iosComp = host.render(RenderCompanion, { mood: "idle", busy: false, pauseWhenIdle: false, size: 46 });
    const iosNativeViews = findNodes(iosComp, (n) => n.tag === "PocketAnimatedImageView");
    assert.equal(iosNativeViews.length, 1, "iOS companion must mount PocketAnimatedImageView");
    assert.equal(iosNativeViews[0]!.props.paused, false, "iOS hero companion stays dynamically alive when pauseWhenIdle=false");

    assert.equal(
      MOBILE_WEBRTC_LONG_SERVER_METHODS.has("host.metrics"),
      true,
      'MOBILE_WEBRTC_LONG_SERVER_METHODS must include "host.metrics"',
    );
  });

  test("5. Real compiled TabsLayout preserves V3TabBarWithBackdrop + stable navigator, and AssistantScreen stabilizes AssistantChatBody callbacks", () => {
    g[PLATFORM_KEY] = "android";
    storeMod.useSettings.setState({ server: "demo://herdr-pocket", mobileUiV3: true });
    storeMod.useLive.setState({
      link: "online",
      hasSnapshot: true,
      devices: { h1: makeDevice("h1", true, "Mac Studio") },
      agents: { h1: [makeAgent({ key: "h1/a1", deviceId: "h1", status: "working" })] },
    });
    assistantMod.useAssistant.setState({ items: [], unread: 0, busy: false, loaded: true, ready: true });

    // (a) TabsLayout: preserves V3TabBarWithBackdrop and keeps tabBar & screen options referentially stable across badge changes
    const RenderTabsLayout = tabsLayoutMod.default as unknown as (p: Record<string, unknown>) => unknown;
    host.reset();
    const layout1 = host.render(RenderTabsLayout, {});
    const tabs1 = findNodes(layout1, (n) => n.tag === "Tabs")[0]!;
    assert.ok(tabs1, "TabsLayout must render <Tabs>");
    assert.equal(typeof tabs1.props.tabBar, "function", "V3 mode must pass tabBar renderer");

    // Invoke tabBar -> renders V3TabBarWithBackdrop containing ExperimentalTabBar
    const routes = [
      { key: "k-idx", name: "index" },
      { key: "k-ag", name: "agents" },
      { key: "k-set", name: "settings" },
    ];
    const tabBarEl = (tabs1.props.tabBar as (p: Record<string, unknown>) => unknown)({
      state: { index: 0, routes },
      descriptors: { "k-idx": { options: {} }, "k-ag": { options: {} }, "k-set": { options: {} } },
      emitter: { emit: () => ({ defaultPrevented: false }) },
      navigateToTab: () => {},
    });
    const expandedBar = host.expandElement(tabBarEl, "v3-tab-bar-check");
    assert.equal(findNodes(expandedBar, (n) => n.props.testID === "experimental-tab-bar").length, 1);

    // Mutate blocked count & unread count -> TabsLayout navigator & tabBar stay referentially identical
    storeMod.useLive.setState({
      agents: { h1: [makeAgent({ key: "h1/a1", deviceId: "h1", status: "blocked" })] },
    });
    assistantMod.useAssistant.setState({ unread: 5 });
    const layout2 = host.render(RenderTabsLayout, {});
    const tabs2 = findNodes(layout2, (n) => n.tag === "Tabs")[0]!;
    assert.equal(tabs1.props.tabBar, tabs2.props.tabBar, "Tabs tabBar reference must stay identical across badge updates");
    const screens1 = findNodes(layout1, (n) => n.tag === "TabsScreen");
    const screens2 = findNodes(layout2, (n) => n.tag === "TabsScreen");
    assert.equal(screens1.length, 4);
    for (let i = 0; i < 4; i += 1) {
      assert.equal(screens1[i]!.props.options, screens2[i]!.props.options, `Tabs.Screen[${i}] options must be hoisted & stable`);
    }

    // (b) AssistantScreen: stabilizes AssistantChatBody callbacks in both Classic & V3 modes + Android user bubble selectable=false
    const RenderAssistant = assistantScreenMod.default as unknown as (p: Record<string, unknown>) => unknown;
    const userMsg: AssistantItem = { id: "u-1", ts: 1_000, role: "user", text: "你好，帮我看下日志" };

    for (const mobileUiV3 of [false, true]) {
      storeMod.useSettings.setState({ server: "demo://herdr-pocket", mobileUiV3 });
      assistantMod.useAssistant.setState({ items: [userMsg], busy: false, loaded: true, ready: true, reminders: [] });
      chatBodyPropsLog.length = 0;
      host.reset();

      const tree1 = host.render(RenderAssistant, {});
      // On Android, user bubble Text must NOT have selectable=true
      const userTexts = findNodes(tree1, (n) => n.tag === "Text" && collectText([n]).includes("你好，帮我看下日志"));
      assert.ok(userTexts.length >= 1, `mobileUiV3=${mobileUiV3}: expected rendered user bubble`);
      assert.equal(userTexts[0]!.props.selectable, false, `mobileUiV3=${mobileUiV3}: Android user bubble must set selectable=false`);

      // Trigger re-render (busy flips true) -> AssistantChatBody callback props must remain ===
      assistantMod.useAssistant.setState({ busy: true, busyLabel: "思考中" });
      host.render(RenderAssistant, {});
      assert.ok(chatBodyPropsLog.length >= 2, `mobileUiV3=${mobileUiV3}: expected >= 2 AssistantChatBody renders`);
      const p1 = chatBodyPropsLog[0]!;
      const p2 = chatBodyPropsLog[1]!;
      assert.equal(p1.onPickSuggestion, p2.onPickSuggestion, `mobileUiV3=${mobileUiV3}: onPickSuggestion must be memoized`);
      assert.equal(p1.onOpenPicker, p2.onOpenPicker, `mobileUiV3=${mobileUiV3}: onOpenPicker must be memoized`);
      if (mobileUiV3) {
        assert.equal(p1.onOpenTask, p2.onOpenTask, `mobileUiV3=true: onOpenTask must be memoized`);
      } else {
        assert.equal(typeof p1.onOpenTask, "function", "classic: onOpenTask must remain wired");
        const eq = (assistantScreenMod as { areAssistantChatBodyPropsEqual?: (a: Record<string, unknown>, b: Record<string, unknown>) => boolean })
          .areAssistantChatBodyPropsEqual;
        assert.equal(
          eq?.(p1, { ...p1, onOpenTask: p2.onOpenTask }),
          true,
          "classic: AssistantChatBody memo comparator must skip re-renders despite inline onOpenTask wrapper",
        );
        assert.equal(
          eq?.(p1, { ...p1, busy: !p1.busy }),
          false,
          "classic: AssistantChatBody memo comparator must still re-render when real data props change",
        );
      }
      assert.equal(p1.onPrefillReply, p2.onPrefillReply, `mobileUiV3=${mobileUiV3}: onPrefillReply must be memoized`);
    }
  });
});
