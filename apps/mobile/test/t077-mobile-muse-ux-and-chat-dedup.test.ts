/**
 * Permanent runtime & real-component regression suite for Mobile tactile motion physics,
 * rect-collision avoidance, feathered streaming, dual-layer ring-free avatar, `manage_task`
 * classification parity, and single active running-indicator deduplication across
 * `PhoneAssistantHero`, `ChatView`, and `AssistantScreen`.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { Agent, AssistantItem, ConvEvent } from "@herdr-pocket/protocol";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualZustandMiddlewareSource,
  createVirtualZustandSource,
  findNodes,
  flattenStyle,
  installMobileTsxHooks,
  type RenderedNode,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_T077_MOBILE_HOST__";
const STATE_KEY = "__HP_T077_MOBILE_STATE__";

const host = createInteractiveReactHost();
const rtState = {
  reducedMotion: false,
  keyboardOpen: false,
  keyboardHeight: 0,
  keyboardDismissCalls: 0,
  hapticCalls: 0,
  loopCalls: 0,
  timingCalls: [] as Array<{ toValue: number; duration: number }>,
  springCalls: [] as Array<{ toValue: number }>,
  copiedTexts: [] as string[],
  queryData: undefined as { events: ConvEvent[]; more?: boolean; sessionKey?: string } | undefined,
};

const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[STATE_KEY] = rtState;

function createScopedReactSource(globalHostKey: string): string {
  return `
    const H = () => globalThis[${JSON.stringify(globalHostKey)}];
    export function useState(init) { return H().useState(init); }
    export function useRef(init) { return H().useRef(init); }
    export function useCallback(fn) { return fn; }
    export function useMemo(fn) { return fn(); }
    export function useEffect(fn, deps) { return H().useEffect(fn, deps); }
    export function useLayoutEffect(fn, deps) { return H().useEffect(fn, deps); }
    export function useSyncExternalStore(_sub, getSnap) { return getSnap(); }
    export function createContext(defaultValue) {
      const ctx = { _currentValue: defaultValue };
      ctx.Provider = ({ value, children }) => {
        const prev = ctx._currentValue;
        function PushCtx() { ctx._currentValue = value; return null; }
        function PopCtx() { ctx._currentValue = prev; return null; }
        return [createElement(PushCtx, null), children, createElement(PopCtx, null)];
      };
      return ctx;
    }
    export function useContext(ctx) { return ctx ? ctx._currentValue : undefined; }
    export function memo(c) { return c; }
    export function forwardRef(fn) { return function Forwarded(props) { return fn(props, props?.ref ?? null); }; }
    export const Fragment = Symbol.for("react.fragment");
    export function createElement(type, props, ...children) {
      const flat = children.length === 0 ? undefined : children.length === 1 ? children[0] : children;
      return { $$type: "el", type, props: { ...(props || {}), ...(flat !== undefined ? { children: flat } : {}) } };
    }
    export default {
      useState, useRef, useCallback, useMemo, useEffect, useLayoutEffect,
      useSyncExternalStore, createContext, useContext, memo, forwardRef, Fragment, createElement,
    };
  `;
}

const NS = "hp-t077-mobile-ux";

installMobileTsxHooks({
  namespace: NS,
  transpileTs: true,
  stripBinaryRequires: true,
  resolveOverride(specifier, context) {
    const parent = context?.parentURL ?? "";
    const v = (k: string) => ({ url: `virtual-${NS}:${k}`, shortCircuit: true as const });
    if (specifier.endsWith("modules/pocket-native")) return v("pocket-native");
    if (specifier === "../theme/theme" || specifier === "../../theme/theme") return v("theme");
    if (specifier === "../lib/useKeyboardState" || specifier === "../../lib/useKeyboardState") return v("useKeyboardState");
    if (specifier === "../lib/relay" || specifier === "../../lib/relay") return v("relay");
    if (specifier === "../lib/attach" || specifier === "../../lib/attach") return v("attach");
    if (specifier === "../lib/voice" || specifier === "../../lib/voice") return v("voice");
    if (specifier === "../lib/teaHouse" || specifier === "../../lib/teaHouse") return v("teaHouse");
    if (specifier === "./md" || specifier === "../../components/md") return v("md");
    if (specifier === "./ui" || specifier === "../../components/ui") return v("ui");
    if (specifier === "./pocket" || specifier === "../pocket" || specifier === "../../components/pocket") return v("pocket");
    if (specifier === "./outbox" && parent.includes("/src/components/")) return v("comp-outbox");
    if (specifier === "./DocumentImage") return v("doc-image");
    if (specifier === "./icons" || specifier === "../../components/icons") return v("icons");
    if (specifier === "./ModelBrandIcon") return v("model-icon");
    if (specifier === "./MobileLightboxModal" || specifier === "../../components/MobileLightboxModal") return v("lightbox");
    if (specifier === "./MobileTextSelectModal" || specifier === "../../components/MobileTextSelectModal") return v("text-select");
    if (specifier === "./MobileComposerAttachments") return v("composer-att");
    if (specifier === "./MobileChatAttachmentBubbles") return v("chat-att-bubbles");
    if (specifier === "./MobileCommandCard") return v("cmd-card");
    if (specifier === "./PeerMessageRow") return v("peer-row");
    if (specifier === "./MobileChatEmptyNotice") return v("empty-notice");
    if (specifier === "../PocketKeyboardAvoidingView" || specifier === "../../components/PocketKeyboardAvoidingView") return v("kav");
    if (specifier === "../../components/CallScreen") return v("call-screen");
    if (specifier === "../../components/MobileLivingCompanion") return v("living-companion");
    if (specifier === "../../components/MobileCalendarTab") return v("calendar-tab");
    if (specifier === "../../components/MobileTeaHouseView") return v("tea-view");
    if (specifier === "../../components/agents") return v("agents-comp");
    if (specifier === "../../components/notice") return v("notice-comp");
    if (specifier === "../../components/MobileConnectorSetupCard") return v("conn-setup");
    if (specifier === "../../components/MobilePluginSetupCard") return v("plugin-setup");
    if (specifier === "../../components/MobileProjectBotProxyCard") return v("proj-proxy");
    if (specifier === "../../components/MobileQuietBackgroundNoticeGroup") return v("quiet-group");
    if (specifier === "../../components/experimental/ExperimentalAssistantHub") return v("exp-hub");
    if (specifier === "../../components/MobileChannelOriginMicro") return v("origin-micro");
    if (specifier === "../../components/MobileAssistantMediaAttachments") return v("media-att");
    if (specifier === "../../components/reminders") return v("reminders");
    if (specifier === "./PhoneIdentityFields") return v("phone-identity-fields");
    return null;
  },
  stubs: {
    react: createScopedReactSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "pocket-native": "export const PocketNative = null; export const PocketAnimatedImageView = null;",
    "@react-native-async-storage/async-storage": `export default { async getItem() { return null; }, async setItem() {}, async removeItem() {} };`,
    "expo-secure-store": `export async function getItemAsync() { return "tok"; } export async function setItemAsync() {} export async function deleteItemAsync() {}`,
    "expo-constants": `export default { expoConfig: { version: "0.3.47" }, nativeAppVersion: "0.3.47" };`,
    "expo-router": `export const router = { push() {}, replace() {}, navigate() {}, back() {} }; export function useFocusEffect() {} export function useIsFocused() { return true; } export function useLocalSearchParams() { return {}; }`,
    "expo-linking": `export async function openURL() { return true; } export async function getInitialURL() { return null; } export function addEventListener() { return { remove() {} }; }`,
    "expo-clipboard": `export async function setStringAsync(v) { globalThis.${STATE_KEY}.copiedTexts.push(String(v)); }`,
    "expo-haptics": `export const ImpactFeedbackStyle = { Light: "light" }; export async function selectionAsync() { globalThis.${STATE_KEY}.hapticCalls += 1; } export async function impactAsync() { globalThis.${STATE_KEY}.hapticCalls += 1; }`,
    "expo-crypto": `export async function getRandomBytesAsync(n) { return new Uint8Array(n); } export async function digestStringAsync() { return "0".repeat(64); }`,
    "react-native-safe-area-context": `export function useSafeAreaInsets() { return { top: 47, bottom: 34, left: 0, right: 0 }; }`,
    "react-native-worklets": `export function scheduleOnRN(fn) { fn(); }`,
    "react-native-reanimated": `
      import { createElement } from "react";
      const AnimatedView = (p) => createElement("ReanimatedView", p, p?.children);
      export default { View: AnimatedView };
      export const FadeIn = { duration: (ms) => ({ __kind: "FadeIn", duration: ms }) };
      export const Easing = { bezier: () => (t) => t };
      export function useReducedMotion() { return globalThis.${STATE_KEY}.reducedMotion; }
      export function cancelAnimation() {}
      export function useSharedValue(v) { return { value: v, get: () => v, set: () => {} }; }
      export function useAnimatedStyle(fn) { return typeof fn === "function" ? fn() : {}; }
      export function withTiming(v) { return v; }
      export function withSpring(v) { return v; }
      export function withRepeat(v) { return v; }
    `,
    "@expo/vector-icons": `import { createElement } from "react"; export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }`,
    "react-native-paper": `import { createElement } from "react"; export function Text(props) { return createElement("Text", props, props?.children); } export function IconButton(props) { return createElement("IconButton", props); }`,
    "@shopify/flash-list": `
      import { createElement } from "react";
      export function FlashList(props) {
        const items = Array.isArray(props.data) ? props.data : [];
        return createElement("FlashList", props, items.map((item, index) => props.renderItem?.({ item, index })));
      }
    `,
    "@tanstack/react-query": `
      export function useQuery() {
        return { data: globalThis.${STATE_KEY}.queryData, isLoading: false, isFetching: false, isError: false, error: null, refetch: async () => ({ data: globalThis.${STATE_KEY}.queryData }) };
      }
      export function useQueryClient() {
        return { invalidateQueries() {}, setQueryData() {}, removeQueries() {}, getQueryData() { return undefined; } };
      }
    `,
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const ScrollView = makeHost("ScrollView");
      export const RefreshControl = makeHost("RefreshControl");
      export const TextInput = makeHost("TextInput");
      export const Text = makeHost("Text");
      export const Image = makeHost("Image");
      export const ActivityIndicator = makeHost("ActivityIndicator");
      export const Modal = (props) => (props.visible ? createElement("Modal", props, props.children) : null);
      export function Pressable(props) {
        const style = typeof props.style === "function" ? props.style({ pressed: false }) : props.style;
        const pressedStyle = typeof props.style === "function" ? props.style({ pressed: true }) : props.style;
        const children = typeof props.children === "function" ? props.children({ pressed: false }) : props.children;
        return createElement("Pressable", { ...props, style, __pressedStyle: pressedStyle }, children);
      }
      export function FlatList(props) {
        const items = Array.isArray(props.data) ? props.data : [];
        const header = typeof props.ListHeaderComponent === "function" ? props.ListHeaderComponent() : props.ListHeaderComponent;
        const rows = items.map((item, index) => props.renderItem?.({ item, index }));
        return createElement("FlatList", props, header, ...rows);
      }
      class AnimValue {
        constructor(v) { this._v = v; }
        setValue(v) { this._v = v; }
        stopAnimation() {}
        interpolate({ outputRange }) { return this._v >= 1 ? outputRange[1] : outputRange[0]; }
      }
      export const Animated = {
        Value: AnimValue,
        View: makeHost("AnimatedView"),
        Text: makeHost("AnimatedText"),
        timing(val, cfg) {
          globalThis.${STATE_KEY}.timingCalls.push({ toValue: cfg.toValue, duration: cfg.duration });
          return { start(cb) { val.setValue(cfg.toValue); cb?.({ finished: true }); }, stop() {} };
        },
        spring(val, cfg) {
          globalThis.${STATE_KEY}.springCalls.push({ toValue: cfg.toValue });
          return { start(cb) { val.setValue(cfg.toValue); cb?.({ finished: true }); }, stop() {} };
        },
        sequence(list) {
          return { start(cb) { for (const a of list) a?.start?.(); cb?.({ finished: true }); }, stop() {} };
        },
        loop() {
          globalThis.${STATE_KEY}.loopCalls += 1;
          return { start() {}, stop() {} };
        },
      };
      export const PanResponder = { create: (panHandlers) => ({ panHandlers }) };
      export const Keyboard = {
        dismiss() { globalThis.${STATE_KEY}.keyboardDismissCalls += 1; },
        addListener() { return { remove() {} }; },
      };
      export const Platform = { OS: "ios", Version: "18.0", select: (m) => m.ios ?? m.default, constants: {} };
      export const AppState = { currentState: "active", addEventListener() { return { remove() {} }; } };
      export const AccessibilityInfo = {
        isReduceMotionEnabled: async () => globalThis.${STATE_KEY}.reducedMotion,
        addEventListener: () => ({ remove() {} }),
      };
      export const Linking = { openURL: async () => true, canOpenURL: async () => true };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
      export function useWindowDimensions() { return { width: 390, height: 844 }; }
      export const StyleSheet = {
        hairlineWidth: 0.5,
        absoluteFill: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 },
        create: (s) => s,
        flatten: (s) => (!s ? {} : Array.isArray(s) ? Object.assign({}, ...s.filter(Boolean)) : s),
      };
    `,
    theme: `
      import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}";
      export function usePalette() { return makePalette(globalThis.${HOST_KEY}.isDark()); }
    `,
    useKeyboardState: `
      export function useKeyboardState() {
        const s = globalThis.${STATE_KEY};
        return { keyboardOpen: s.keyboardOpen, keyboardHeight: s.keyboardHeight, keyboardScreenY: 844 - s.keyboardHeight, showSeq: 0, animationDuration: 0 };
      }
      export function bumpKeyboardShowSeq() {}
    `,
    relay: `
      export async function call() { return { ok: true }; }
      export function subscribe() { return () => {}; }
      export function pingNow() {}
    `,
    attach: `
      export function canPickImages() { return true; }
      export async function pickImages() { return []; }
      export function splitPictures(text) { return { text, lines: [], count: 0 }; }
    `,
    voice: `export function dismissCallMessage() {} export async function startCall() { return null; } export function useVoice(sel) { return sel({ status: "idle", message: null }); }`,
    teaHouse: `export function useTeaHouse(sel) { return sel({ totalUnread: 0 }); }`,
    md: `import { createElement } from "react"; export const MdImageContext = { Provider: ({ children }) => children }; export function Md(props) { return createElement("Md", props, props.children); }`,
    ui: `import { createElement } from "react"; export const Card = (p) => createElement("Card", p, p.children); export const HarnessAvatar = (p) => createElement("HarnessAvatar", p); export const IconTile = (p) => createElement("IconTile", p); export const PageBackground = (p) => createElement("PageBackground", p, p.children); export const PocketToast = () => null; export const SendPill = (p) => createElement("SendPill", p); export const EmptyState = (p) => createElement("EmptyState", p);`,
    pocket: `import { createElement } from "react"; export const PocketButton = (p) => createElement("PocketButton", p, p.children); export const PocketSpinner = (p) => createElement("PocketSpinner", p);`,
    "comp-outbox": `import { createElement } from "react"; export const SendMark = (p) => createElement("SendMark", p);`,
    "doc-image": `export function DocumentImage() { return null; }`,
    icons: `import { createElement } from "react"; export const CuteIcon = (p) => createElement("CuteIcon", p);`,
    "model-icon": `import { createElement } from "react"; export const ModelBrandIcon = (p) => createElement("ModelBrandIcon", p);`,
    lightbox: `export function MobileLightboxModal() { return null; }`,
    "text-select": `export function MobileTextSelectModal() { return null; }`,
    "composer-att": `export function MobilePendingFileChips() { return null; }`,
    "chat-att-bubbles": `export function MobileSentFileChips() { return null; } export function MobileSentImageGrid() { return null; } export function MobileSentMediaCards() { return null; } export function resolveMobilePhotoGridLayout() { return { tileWidth: 80, tileHeight: 80, maxGridWidth: 260 }; }`,
    "cmd-card": `export function MobileCommandCard() { return null; }`,
    "peer-row": `export function PeerMessageRow() { return null; }`,
    "empty-notice": `export function MobileChatEmptyNotice() { return null; }`,
    kav: `import { createElement } from "react"; export const PocketKeyboardAvoidingView = (p) => createElement("PocketKeyboardAvoidingView", p, p.children);`,
    "call-screen": `export function CallBar() { return null; } export function CallScreen() { return null; }`,
    "living-companion": `import { createElement } from "react"; export const MobileLivingCompanion = (p) => createElement("MobileLivingCompanion", p); export const CompanionPickerSheet = () => null;`,
    "calendar-tab": `export function MobileCalendarTab() { return null; }`,
    "tea-view": `export function MobileTeaHouseView() { return null; }`,
    "agents-comp": `export function openAgent() {}`,
    "notice-comp": `export function AgentLink() { return null; } export function MobileInlineExtras() { return null; } export function NoticeBubble() { return null; } export function NoticeIcon() { return null; } export function noticeLook() { return { bg: "#EEE", fg: "#111" }; }`,
    "conn-setup": `export function MobileConnectorSetupCard() { return null; }`,
    "plugin-setup": `export function MobilePluginSetupCard() { return null; } export function readMobilePluginSetupCard() { return null; }`,
    "proj-proxy": `export function MobileInlineProjectProxyReceipt() { return null; } export function MobileProjectOverviewStrip() { return null; }`,
    "quiet-group": `export function MobileQuietBackgroundNoticeGroup() { return null; }`,
    "exp-hub": `export function ExperimentalAssistantHub() { return null; }`,
    "origin-micro": `export function MobileChannelOriginMicro() { return null; }`,
    "media-att": `export function MobileAssistantMediaAttachments() { return null; }`,
    reminders: `export function RemindersSheet() { return null; }`,
    "phone-identity-fields": `export function PhoneIdentityFields() { return null; } export function ProfileSummary() { return null; } export function usePhoneProfile() { return { journal: { dismiss() {} } }; }`,
  },
});

const physics = await import("../src/lib/mobileMusePhysics.ts");
const motion = await import("../src/theme/pocketMotion.ts");
const tapPerf = await import("../src/lib/mobileTapPerf.ts");
const elements = await import("../src/components/MobileMuseElements.tsx");
const { PhoneAssistantHero } = await import("../src/components/experimental/PhoneAssistantHero.tsx");
const { ChatView } = await import("../src/components/chat.tsx");
const { default: AssistantScreen } = await import("../src/app/(tabs)/index.tsx");
const { makePalette } = await import("../src/theme/tokens.ts");
const { useLive, usePending, useSettings } = await import("../src/lib/store.ts");
const { useAssistant, useAssistantDraft } = await import("../src/lib/assistant.ts");

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function resetRuntime() {
  rtState.reducedMotion = false;
  rtState.keyboardOpen = false;
  rtState.keyboardHeight = 0;
  rtState.keyboardDismissCalls = 0;
  rtState.hapticCalls = 0;
  rtState.loopCalls = 0;
  rtState.timingCalls = [];
  rtState.springCalls = [];
  rtState.copiedTexts = [];
  rtState.queryData = undefined;
}

// ---------------------------------------------------------------------------
// 1. Pure Motion, Collision, Stream, Keyboard, manage_task & Indicator Engine
// ---------------------------------------------------------------------------

describe("T077-1: Pure physics, collision solver, feathered streamer, calm cadence & manage_task parity", () => {
  test("solveFloatingPillOffset resolves >=8pt non-overlapping Y slot & passes 1,000-trial seeded PBT", () => {
    const basic = physics.solveFloatingPillOffset({
      viewportWidth: 390,
      viewportHeight: 844,
      safeTop: 47,
      safeBottom: 34,
      preferredAnchor: "top",
      reservedRects: [
        { x: 0, y: 0, width: 390, height: 104 }, // top header
        { x: 220, y: 112, width: 160, height: 48 }, // floating PiP / call pill overlapping center X
        { x: 0, y: 740, width: 390, height: 104 }, // bottom composer
      ],
    });
    assert.equal(basic.collided, false);
    assert.equal(basic.fitsViewport, true);
    assert.ok(basic.top >= 112 + 48 + 8, `expected pill below PiP + 8pt clearance, got ${basic.top}`);
    assert.ok(basic.bottom <= 740 - 8, `expected pill above composer - 8pt clearance, got ${basic.bottom}`);
    assert.ok(basic.minClearance >= 8);

    // Side rect outside pill horizontal span should NOT displace centered pill
    const sideOnly = physics.solveFloatingPillOffset({
      viewportWidth: 390,
      viewportHeight: 844,
      pillWidth: 180,
      preferredAnchor: "top",
      reservedRects: [{ x: 0, y: 0, width: 40, height: 120 }],
    });
    assert.equal(sideOnly.displaced, false);
    assert.equal(sideOnly.top, 8);
    assert.equal(sideOnly.collided, false);

    // 1,000-trial deterministic seeded property sweep
    const rng = mulberry32(0x0770_c011);
    for (let i = 0; i < 1_000; i += 1) {
      const vw = 320 + Math.floor(rng() * 200);
      const vh = 560 + Math.floor(rng() * 440);
      const safeTop = Math.floor(rng() * 54);
      const safeBottom = Math.floor(rng() * 40);
      const pillWidth = 140 + Math.floor(rng() * 120);
      const count = 1 + Math.floor(rng() * 4);
      const rects = Array.from({ length: count }, () => ({
        x: Math.floor(rng() * vw),
        y: Math.floor(rng() * vh),
        width: 40 + Math.floor(rng() * (vw - 40)),
        height: 24 + Math.floor(rng() * 110),
      }));
      const res = physics.solveFloatingPillOffset({
        viewportWidth: vw,
        viewportHeight: vh,
        pillWidth,
        pillHeight: 32,
        clearance: 8,
        safeTop,
        safeBottom,
        preferredAnchor: i % 2 === 0 ? "top" : "bottom",
        reservedRects: rects,
      });
      assert.ok(res.top >= 0 && res.bottom <= vh + 1e-6, `trial ${i}: pill must stay within viewport`);
      assert.equal(res.fitsViewport, true, `trial ${i}: must fit viewport`);
      if (!res.collided) {
        assert.ok(res.minClearance >= 8 - 1e-6, `trial ${i}: non-collided slot must keep >=8pt clearance`);
      }
    }
  });

  test("computeFeatheredStreamState snaps burst >100 chars to len-20 with fading tail and settles cleanly under reducedMotion", () => {
    const burstText = "测试流式输出内容".repeat(25); // 200 chars
    const burst = physics.computeFeatheredStreamState({
      targetText: burstText,
      prevSolidLength: 10,
      streaming: true,
    });
    assert.equal(burst.snappedForBurst, true);
    assert.equal(burst.isFeathering, true);
    assert.equal(burst.solidText.length, burstText.length - 20);
    assert.equal(burst.featheredTailText.length, 20);
    assert.equal(burst.solidText + burst.featheredTailText, burstText);
    assert.ok(burst.featheredTail.length >= 2);
    for (let i = 1; i < burst.featheredTail.length; i += 1) {
      assert.ok(
        burst.featheredTail[i]!.opacity < burst.featheredTail[i - 1]!.opacity,
        "feathered tail opacity must strictly decrease toward trailing edge",
      );
    }

    // Normal incremental step (backlog <= 100)
    const normal = physics.computeFeatheredStreamState({
      targetText: "A".repeat(50),
      prevSolidLength: 10,
      streaming: true,
      stepChars: 8,
    });
    assert.equal(normal.snappedForBurst, false);
    assert.equal(normal.solidText.length, 18);
    assert.ok(normal.featheredTailText.length <= 20);

    // Reduced motion or settled -> instant full solid text, zero feathering
    const reduced = physics.computeFeatheredStreamState({ targetText: burstText, prevSolidLength: 0, streaming: true, reducedMotion: true });
    assert.equal(reduced.solidText, burstText);
    assert.equal(reduced.featheredTail.length, 0);
    assert.equal(reduced.isFeathering, false);

    const settled = physics.computeFeatheredStreamState({ targetText: burstText, prevSolidLength: 0, streaming: false });
    assert.equal(settled.solidText, burstText);
    assert.equal(settled.featheredTail.length, 0);

    // 300-trial seeded PBT for text conservation & tail cap <= 20
    const rng = mulberry32(0x0770_fea7);
    for (let i = 0; i < 300; i += 1) {
      const len = Math.floor(rng() * 260);
      const txt = "x".repeat(len);
      const prev = Math.floor(rng() * (len + 1));
      const st = physics.computeFeatheredStreamState({ targetText: txt, prevSolidLength: prev, streaming: true });
      assert.ok(st.featheredTailText.length <= 20);
      assert.equal(st.featheredTail.map((s) => s.text).join(""), st.featheredTailText);
      if (len - prev > 100) {
        assert.equal(st.snappedForBurst, true);
        assert.equal(st.solidText.length, len - 20);
        assert.equal(st.solidText + st.featheredTailText, txt);
      }
    }
  });

  test("CALM_WAITING_CADENCE defines exact 1950ms 3-act cadence, keyboard progress clamps [0,1], and manage_task never mislabels status/list as cancel", () => {
    assert.equal(physics.CALM_WAITING_CADENCE.cycleMs, 1950);
    assert.equal(physics.CALM_WAITING_CADENCE.staggerMs, 150);
    assert.equal(physics.CALM_WAITING_CADENCE.bounceDurationMs, 600);
    assert.equal(physics.CALM_WAITING_CADENCE.bouncePeakPt, -6);
    assert.equal(physics.CALM_WAITING_CADENCE.restMs, 450);

    const peakDot0 = physics.sampleCalmWaitingDotPose(0, 300, false);
    assert.equal(peakDot0.phase, "bounce");
    assert.equal(peakDot0.translateY, -6);

    const dipDot0 = physics.sampleCalmWaitingDotPose(0, 900, false);
    assert.equal(dipDot0.phase, "dip");
    assert.equal(dipDot0.opacity, 0.3);

    const restAll = physics.sampleCalmWaitingDotPose(2, 1650, false);
    assert.equal(restAll.phase, "rest");
    assert.equal(restAll.translateY, 0);
    assert.equal(restAll.opacity, 1);

    const staticPose = physics.sampleCalmWaitingDotPose(0, 300, true);
    assert.equal(staticPose.translateY, 0);
    assert.equal(staticPose.opacity, 0.65);

    // Keyboard companion progress exact formula
    assert.equal(physics.computeKeyboardCompanionProgress({ imeHeight: 0, navInset: 34, targetImeHeight: 300 }), 1);
    assert.equal(physics.computeKeyboardCompanionProgress({ imeHeight: 34, navInset: 34, targetImeHeight: 300 }), 1);
    assert.equal(physics.computeKeyboardCompanionProgress({ imeHeight: 167, navInset: 34, targetImeHeight: 300 }), 0.5);
    assert.equal(physics.computeKeyboardCompanionProgress({ imeHeight: 300, navInset: 34, targetImeHeight: 300 }), 0);
    assert.equal(physics.computeKeyboardCompanionProgress({ imeHeight: 380, navInset: 34, targetImeHeight: 300 }), 0);

    // Swipe-down keyboard dismiss thresholds
    assert.equal(physics.shouldDismissKeyboardOnComposerSwipe(32, 0.2, 4), true);
    assert.equal(physics.shouldDismissKeyboardOnComposerSwipe(15, 0.6, 2), true);
    assert.equal(physics.shouldDismissKeyboardOnComposerSwipe(30, 0.5, 40), false);
    assert.equal(physics.shouldDismissKeyboardOnComposerSwipe(-20, -0.5, 0), false);

    // Accurate manage_task classification (status/list/send_input/kill including escaped JSON quotes)
    const stObj = physics.classifyBackgroundTaskAction("manage_task", { Action: "status", TaskId: "kill-worker-9" });
    assert.equal(stObj?.action, "status");
    assert.equal(stObj?.label, "查看后台任务");
    assert.equal(stObj?.isCancel, false);
    assert.equal(stObj?.tone, "neutral");

    const listStr = physics.classifyBackgroundTaskAction("manage_task", '{"Action":"list"}');
    assert.equal(listStr?.action, "list");
    assert.equal(listStr?.label, "查看后台任务");
    assert.equal(listStr?.isCancel, false);

    const inputAct = physics.classifyBackgroundTaskAction("manage_task", { Action: "send_input", Input: "yes\n" });
    assert.equal(inputAct?.action, "send_input");
    assert.equal(inputAct?.label, "向后台任务输入");
    assert.equal(inputAct?.isCancel, false);

    const killEscaped = physics.classifyBackgroundTaskAction("manage_task", '{\\"Action\\": \\"kill\\", \\"TaskId\\": \\"t42\\"}');
    assert.equal(killEscaped?.action, "cancel");
    assert.equal(killEscaped?.label, "取消后台任务");
    assert.equal(killEscaped?.isCancel, true);
    assert.equal(killEscaped?.tone, "error");

    assert.equal(physics.classifyBackgroundTaskAction("read_file", { Path: "README.md" }), null);
    assert.equal(tapPerf.classifyMobileSemanticHeaderIcon("manage_task", undefined, { Action: "status" }), "console");
    assert.equal(tapPerf.classifyMobileSemanticHeaderIcon("manage_task", undefined, '{\\"Action\\":\\"kill\\"}'), "close-circle-outline");

    // Motion constants parity
    assert.equal(motion.POCKET_PRESS_SCALE.card, 0.95);
    assert.equal(motion.POCKET_PRESS_SCALE.primary, 0.9);
    assert.equal(motion.POCKET_PRESS_SCALE.microIcon, 0.85);
    assert.equal(motion.resolveDisclosureRotationDeg(false), 0);
    assert.equal(motion.resolveDisclosureRotationDeg(true), 90);
  });

  test("shouldRenderBottomThinkingIndicator deduplicates active inline traces & resolveTurnElapsedSec prevents stale 1h 11m carry-over", () => {
    // Tools group with streamingThinking: true MUST suppress duplicate bottom working row
    assert.equal(
      physics.shouldRenderBottomThinkingIndicator({
        isWorking: true,
        tailRow: { type: "tools", streamingThinking: true, items: [{ result: "ok" }] },
      }),
      false,
    );
    // Running tool or streaming thinking/assistant tail suppresses bottom working row
    assert.equal(physics.shouldRenderBottomThinkingIndicator({ isWorking: true, tailRow: { type: "tools", items: [{ result: undefined }] } }), false);
    assert.equal(physics.shouldRenderBottomThinkingIndicator({ isWorking: true, tailRow: { type: "thinking", streaming: true } }), false);
    assert.equal(physics.shouldRenderBottomThinkingIndicator({ isWorking: true, tailRow: { type: "assistant", streaming: true } }), false);
    assert.equal(physics.shouldRenderBottomThinkingIndicator({ isWorking: true, tailRow: { role: "assistant", traceSteps: [{ status: "running" }] } }), false);
    // Plain user tail while working permits sole bottom working indicator
    assert.equal(physics.shouldRenderBottomThinkingIndicator({ isWorking: true, tailRow: { type: "user" } }), true);
    assert.equal(physics.shouldRenderBottomThinkingIndicator({ isWorking: false, tailRow: { type: "user" } }), false);

    // Per-turn elapsed reset rejects stale 1h 11m (4260s) statusSince on new turn
    const now = 1_800_000_000_000;
    const staleStatusSince = now - (71 * 60_000);
    const freshTurnSec = physics.resolveTurnElapsedSec({
      active: true,
      nowMs: now,
      lastUserTurnTsMs: now - 1_000,
      statusSinceMs: staleStatusSince,
      prevElapsedSec: 4260,
      isNewTurn: true,
    });
    assert.equal(freshTurnSec, 1);
    assert.equal(physics.formatTurnElapsedCompact(freshTurnSec), "刚开始");
    assert.equal(physics.formatTurnElapsedCompact(14), "14s");
    assert.equal(physics.formatTurnElapsedCompact(125), "2m 05s");

    // Monotonic against backwards clock jitter within the same turn
    const monotonic = physics.resolveTurnElapsedSec({
      active: true,
      nowMs: now,
      turnStartedAtMs: now - 5_000,
      prevElapsedSec: 12,
      isNewTurn: false,
    });
    assert.equal(monotonic, 12);
  });
});

// ---------------------------------------------------------------------------
// 2. Real Compiled React Renderer Tests for MobileMuseElements (Light & Dark)
// ---------------------------------------------------------------------------

describe("T077-2: Real compiled React component renders across Light/Dark & Reduced Motion", () => {
  test("CalmWaitingBubble, FloatingLiveStatusPill, FeatheredStreamText, DualLayerLivingAvatar, TactilePressSurface, SpringMessageActionBar & SwipeDismiss", async () => {
    for (const dark of [false, true]) {
      resetRuntime();
      host.reset();
      host.setDark(dark);
      const pal = makePalette(dark);

      // CalmWaitingBubble: 68x44 pill, 3x8pt dots, 6pt gap, 0 Animated.loop calls
      const calmTree = host.render(elements.CalmWaitingBubble, { palette: pal, reducedMotion: false, active: true });
      const pill = findNodes(calmTree, (n) => n.props.testID === "calm-waiting-bubble")[0]!;
      const pillStyle = flattenStyle(pill.props.style);
      assert.equal(pillStyle.width, 68);
      assert.equal(pillStyle.height, 44);
      assert.equal(pillStyle.gap, 6);
      assert.equal(findNodes(calmTree, (n) => String(n.props.testID ?? "").startsWith("calm-waiting-bubble-dot-")).length, 3);
      assert.equal(rtState.loopCalls, 0);

      // CalmWaitingBubble under reducedMotion renders static Views with opacity 0.65
      host.reset();
      const staticCalm = host.render(elements.CalmWaitingBubble, { palette: pal, reducedMotion: true, active: true });
      const dot0 = findNodes(staticCalm, (n) => n.props.testID === "calm-waiting-bubble-dot-0")[0]!;
      assert.equal(dot0.tag, "View");
      assert.equal(flattenStyle(dot0.props.style).opacity, 0.65);

      // FloatingLiveStatusPill: avoids header rect with >=8pt clearance and rotates 0° -> 90° on expand
      host.reset();
      let expanded = false;
      const renderFloating = () =>
        host.render(elements.FloatingLiveStatusPill, {
          visible: true,
          label: "正在执行 · 搜索项目",
          detail: "已检查 3 个模块",
          expanded,
          onToggleExpanded: () => { expanded = !expanded; },
          viewportWidth: 390,
          viewportHeight: 680,
          reservedRects: [{ x: 0, y: 0, width: 390, height: 84 }],
          palette: pal,
          reducedMotion: true,
        });
      const floatCollapsed = renderFloating();
      const container = findNodes(floatCollapsed, (n) => n.props.testID === "floating-live-status-pill-container")[0]!;
      assert.ok((flattenStyle(container.props.style).top as number) >= 92, "must clear 84pt header by >=8pt");
      const floatBtn = findNodes(floatCollapsed, (n) => n.props.testID === "floating-live-status-pill")[0]!;
      assert.equal(flattenStyle(floatBtn.props.style).height, 32);
      assert.equal(flattenStyle(floatBtn.props.style).paddingHorizontal, 12);
      const chev0 = findNodes(floatCollapsed, (n) => n.props.testID === "floating-live-status-pill-chevron")[0]!;
      assert.deepEqual(flattenStyle(chev0.props.style).transform, [{ rotate: "0deg" }]);

      (floatBtn.props.onPress as () => void)();
      const floatExpanded = renderFloating();
      const chev90 = findNodes(floatExpanded, (n) => n.props.testID === "floating-live-status-pill-chevron")[0]!;
      assert.deepEqual(flattenStyle(chev90.props.style).transform, [{ rotate: "90deg" }]);
      assert.ok(collectText(floatExpanded).includes("已检查 3 个模块"));

      // FeatheredStreamText: burst >100 chars splits solid + tail spans, settled renders exact full text
      host.reset();
      const longMsg = "高密度流式测试段落".repeat(18);
      const streamTree = host.render(elements.FeatheredStreamText, { text: longMsg, streaming: true, reducedMotion: false, palette: pal });
      assert.equal(collectText(streamTree), longMsg);
      const tailSpans = findNodes(streamTree, (n) => String(n.props.testID ?? "").startsWith("feathered-stream-text-tail-"));
      assert.ok(tailSpans.length >= 2);
      const settledTree = host.render(elements.FeatheredStreamText, { text: longMsg, streaming: false, reducedMotion: false, palette: pal });
      assert.equal(findNodes(settledTree, (n) => String(n.props.testID ?? "").startsWith("feathered-stream-text-tail-")).length, 0);
      assert.equal(collectText(settledTree), longMsg);

      // DualLayerLivingAvatar: ZERO outer ring, retains established until incoming Image onLoad fires
      host.reset();
      rtState.timingCalls = [];
      let avatarTree = host.render(elements.DualLayerLivingAvatar, { layerKey: "v1", size: 64, source: { uri: "a.webp" }, reducedMotion: false });
      const avatarBox = findNodes(avatarTree, (n) => n.props.testID === "dual-layer-living-avatar")[0]!;
      assert.equal(flattenStyle(avatarBox.props.style).borderWidth, 0);
      avatarTree = host.render(elements.DualLayerLivingAvatar, { layerKey: "v2", size: 64, source: { uri: "b.webp" }, reducedMotion: false });
      host.flushEffects();
      avatarTree = host.render(elements.DualLayerLivingAvatar, { layerKey: "v2", size: 64, source: { uri: "b.webp" }, reducedMotion: false });
      const incomingImg = findNodes(avatarTree, (n) => n.tag === "Image" && typeof n.props.onLoad === "function")[0]!;
      assert.ok(incomingImg, "incoming image must mount while retaining established layer");
      assert.equal(rtState.timingCalls.length, 0, "must wait for onLoad before crossfading");
      (incomingImg.props.onLoad as () => void)();
      host.render(elements.DualLayerLivingAvatar, { layerKey: "v2", size: 64, source: { uri: "b.webp" }, reducedMotion: false });
      host.flushEffects();
      assert.ok(rtState.timingCalls.some((c) => c.duration === 300 && c.toValue === 1), "must crossfade over 300ms after onLoad");

      // TactilePressSurface: 0.95 / 0.90 / 0.85 scales and haptic honoring reducedMotion
      host.reset();
      rtState.hapticCalls = 0;
      let pressedCount = 0;
      for (const [variant, expectedScale] of [["card", 0.95], ["primary", 0.9], ["microIcon", 0.85]] as const) {
        const tTree = host.render(elements.TactilePressSurface, { variant, reducedMotion: false, onPress: () => { pressedCount += 1; } });
        const pr = findNodes(tTree, (n) => n.tag === "Pressable")[0]!;
        const pressedStyle = flattenStyle(pr.props.__pressedStyle);
        assert.deepEqual(pressedStyle.transform, [{ scale: expectedScale }]);
        (pr.props.onPress as () => void)();
      }
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(pressedCount, 3);
      assert.equal(rtState.hapticCalls, 3);

      // TactilePressSurface under reducedMotion keeps scale 1 and suppresses haptics
      rtState.hapticCalls = 0;
      const reducedTree = host.render(elements.TactilePressSurface, { variant: "primary" as const, reducedMotion: true, onPress: () => { pressedCount += 1; } });
      const reducedPr = findNodes(reducedTree, (n) => n.tag === "Pressable")[0]!;
      assert.deepEqual(flattenStyle(reducedPr.props.__pressedStyle).transform, [{ scale: 1 }]);
      (reducedPr.props.onPress as () => void)();
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(rtState.hapticCalls, 0);

      // SpringMessageActionBar: copy / retry / quote / dismiss
      host.reset();
      const fired: string[] = [];
      const barTree = host.render(elements.SpringMessageActionBar, {
        visible: true,
        palette: pal,
        reducedMotion: false,
        onCopy: () => fired.push("copy"),
        onRetry: () => fired.push("retry"),
        onQuote: () => fired.push("quote"),
        onDismiss: () => fired.push("dismiss"),
      });
      for (const key of ["copy", "retry", "quote"] as const) {
        const btn = findNodes(barTree, (n) => n.props.testID === `spring-message-action-bar-${key}`)[0]!;
        (btn.props.onPress as () => void)();
      }
      assert.ok(fired.includes("copy") && fired.includes("retry") && fired.includes("quote"));

      // ComposerSwipeDismissSurface: downward drag calls Keyboard.dismiss, sideways does not
      host.reset();
      rtState.keyboardDismissCalls = 0;
      const swipeTree = host.render(elements.ComposerSwipeDismissSurface, { testID: "swipe-wrap" });
      const swipeWrap = findNodes(swipeTree, (n) => n.props.testID === "swipe-wrap")[0]!;
      assert.equal((swipeWrap.props.onMoveShouldSetPanResponder as (e: unknown, g: { dx: number; dy: number; vy: number }) => boolean)(null, { dx: 40, dy: 10, vy: 0.2 }), false);
      assert.equal((swipeWrap.props.onMoveShouldSetPanResponder as (e: unknown, g: { dx: number; dy: number; vy: number }) => boolean)(null, { dx: 2, dy: 30, vy: 0.5 }), true);
      (swipeWrap.props.onPanResponderRelease as (e: unknown, g: { dx: number; dy: number; vy: number }) => void)(null, { dx: 2, dy: 30, vy: 0.5 });
      assert.equal(rtState.keyboardDismissCalls, 1);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Real Compiled Integration Tests: PhoneAssistantHero, ChatView, AssistantScreen
// ---------------------------------------------------------------------------

describe("T077-3: Real compiled integration renders for PhoneAssistantHero, ChatView & AssistantScreen", () => {
  test("PhoneAssistantHero renders DualLayerLivingAvatar with ZERO ugly outer halo ring", () => {
    resetRuntime();
    host.reset();
    host.setDark(false);
    const tree = host.render(PhoneAssistantHero as unknown as (p: Record<string, unknown>) => unknown, {
      name: "小羊",
      status: "在线",
      workspace: "工作空间",
      active: true,
      compact: false,
      renderCompanion: (size: number) => String(size),
    });
    const avatar = findNodes(tree, (n) => n.props.testID === "dual-layer-living-avatar")[0];
    assert.ok(avatar, "PhoneAssistantHero must render DualLayerLivingAvatar");
    assert.equal(flattenStyle(avatar.props.style).borderWidth, 0);
    const rings = findNodes(tree, (n) => {
      const st = flattenStyle(n.props.style);
      return Boolean(st.position === "absolute" && st.borderRadius && st.borderWidth);
    });
    assert.equal(rings.length, 0, "PhoneAssistantHero must have ZERO outer circular ring around avatar");
  });

  test("ChatView deduplicates simultaneous live indicators, resets stale 1h11m elapsed timer, and classifies manage_task accurately", () => {
    resetRuntime();
    host.reset();
    host.setDark(false);
    useSettings.setState({ textScale: 1, chatDisplayMode: "expanded", server: "https://pocket.example.com" });
    useLive.setState({
      link: "online",
      devices: { h1: { id: "h1", name: "MacBook", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 } },
      agents: { h1: [] },
    });
    usePending.setState({ byAgent: {} });

    const now = Date.now();
    const baseAgent: Agent = {
      key: "h1/a1",
      deviceId: "h1",
      source: "hc",
      localId: "a1",
      harness: "claude",
      name: "Worker",
      status: "working",
      statusSince: now - 71 * 60_000, // Stale 1h 11m timestamp from earlier turn!
      isShell: false,
      sessionKey: "sess-t077-1",
      updatedAt: now,
    };

    // Case A: Active reasoning tail after tools while working -> suppress bottom WorkingBadge (<= 1 active indicator!)
    const s1 = "sess-t077-1";
    rtState.queryData = {
      sessionKey: s1,
      events: [
        { kind: "user_message", id: "u1", session: s1, ts: now - 4_000, text: "检查后台任务状态" },
        { kind: "tool_call", id: "tc1", session: s1, ts: now - 3_000, call_id: "c1", name: "manage_task", input: { Action: "status", TaskId: "bg-1" } },
        { kind: "tool_result", id: "tr1", session: s1, ts: now - 2_000, call_id: "c1", output: "running", is_error: false },
        { kind: "tool_call", id: "tc2", session: s1, ts: now - 1_500, call_id: "c2", name: "manage_task", input: { Action: "send_input", TaskId: "bg-1", Input: "y\n" } },
        { kind: "tool_result", id: "tr2", session: s1, ts: now - 1_200, call_id: "c2", output: "sent", is_error: false },
        { kind: "tool_call", id: "tc3", session: s1, ts: now - 1_000, call_id: "c3", name: "manage_task", input: '{\\"Action\\": \\"kill\\", \\"TaskId\\": \\"bg-2\\"}' },
        { kind: "tool_result", id: "tr3", session: s1, ts: now - 800, call_id: "c3", output: "killed", is_error: false },
        { kind: "reasoning", id: "th1", session: s1, ts: now - 500, text: "正在汇总后台任务结果" },
      ],
    };

    const RenderChat = ChatView as unknown as (p: Record<string, unknown>) => unknown;
    const renderChatHydrated = (props: Record<string, unknown>) => {
      host.render(RenderChat, props);
      host.flushEffects();
      return host.render(RenderChat, props);
    };
    const liveTree = renderChatHydrated({ agent: baseAgent, active: true, bottomInset: 72 });
    const liveText = collectText(liveTree);
    assert.ok(liveText.includes("查看后台任务"), `manage_task status must render 查看后台任务, got: ${liveText}`);
    assert.ok(liveText.includes("向后台任务输入"), `manage_task send_input must render 向后台任务输入, got: ${liveText}`);
    assert.ok(liveText.includes("取消后台任务"), `manage_task escaped kill must render 取消后台任务, got: ${liveText}`);
    // Only 1 cancel label (for c3), NOT mislabeling c1 status!
    assert.equal(liveText.split("取消后台任务").length - 1, 1);
    assert.equal(liveText.includes("正在思考 ·"), false, "inline streaming thinking tail must suppress duplicate bottom WorkingBadge");

    // Case B: Brand-new user turn with stale 1h11m statusSince -> sole bottom WorkingBadge resets to 刚开始 (never 1 小时 11 分!)
    host.reset();
    rtState.queryData = {
      sessionKey: "sess-t077-2",
      events: [{ kind: "user_message", id: "u2", session: "sess-t077-2", ts: now - 500, text: "新的一轮对话" }],
    };
    const freshTree = renderChatHydrated({
      agent: { ...baseAgent, sessionKey: "sess-t077-2", statusSince: now - 71 * 60_000 },
      active: true,
      bottomInset: 72,
    });
    const freshText = collectText(freshTree);
    assert.ok(freshText.includes("正在思考 · 刚开始"), `new turn must reset elapsed to 刚开始, got: ${freshText}`);
    assert.equal(freshText.includes("小时"), false, "new turn must NEVER inherit stale 1h 11m elapsed duration");

    // Case C: Awaiting reply after send (idle agent, pending sent message) renders CalmWaitingBubble
    host.reset();
    usePending.setState({
      byAgent: {
        "h1/a1": [{ id: "p1", text: "你好", ts: now - 1_000, sentAt: now - 900, state: "sent" }],
      },
    });
    rtState.queryData = { sessionKey: "sess-t077-3", events: [] };
    const waitTree = renderChatHydrated({
      agent: { ...baseAgent, status: "idle", sessionKey: "sess-t077-3" },
      active: true,
      bottomInset: 72,
    });
    assert.equal(findNodes(waitTree, (n) => n.props.testID === "calm-waiting-bubble").length, 1);
    host.reset();
  });

  test("AssistantScreen renders CalmWaitingBubble when awaiting first token, FloatingLiveStatusPill on scroll-up, and SpringMessageActionBar on long-press", () => {
    resetRuntime();
    host.reset();
    host.setDark(false);
    const now = Date.now();
    useSettings.setState({ server: "mock://demo", mobileUiV3: false, textScale: 1, assistantCustomName: "小羊" });
    useAssistantDraft.setState({ draft: "", pictures: [] });
    useLive.setState({
      link: "online",
      devices: { h1: { id: "h1", name: "MacBook", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 } },
      agents: { h1: [] },
    });

    // 1. Awaiting first token on active assistant bubble -> CalmWaitingBubble renders with ZERO duplicate ActivityIndicator
    const pendingItems: AssistantItem[] = [
      { id: "u1", ts: now - 3_000, role: "user", text: "整理今日进展", via: "text" },
      { id: "a1", ts: now - 1_000, role: "assistant", text: "", via: "text", streaming: true },
    ];
    useAssistant.setState({ items: pendingItems, busy: true, busyLabel: "正在分析", ready: true, loaded: true, error: null, reminders: [], teaHouseEnabled: false });

    const waitTree = host.render(AssistantScreen as unknown as (p: Record<string, unknown>) => unknown, {});
    assert.equal(findNodes(waitTree, (n) => n.props.testID === "calm-waiting-bubble").length, 1);
    assert.equal(findNodes(waitTree, (n) => n.tag === "ActivityIndicator").length, 0, "CalmWaitingBubble must be the sole waiting indicator");
    assert.equal(findNodes(waitTree, (n) => n.props.testID === "mobile-assistant-thinking-orb").length, 0, "must not duplicate standalone bottom thinking bar");

    // 2. Scrolling up during busy turn shows FloatingLiveStatusPill avoiding the 到最新 jump button
    const flatList = findNodes(waitTree, (n) => n.tag === "FlatList")[0]!;
    (flatList.props.onLayout as (ev: { nativeEvent: { layout: { height: number } } }) => void)({ nativeEvent: { layout: { height: 640 } } });
    (flatList.props.onContentSizeChange as (w: number, h: number) => void)(390, 2200);
    (flatList.props.onScrollBeginDrag as () => void)();
    (flatList.props.onScroll as (ev: { nativeEvent: { contentOffset: { y: number }; contentSize: { height: number }; layoutMeasurement: { height: number } } }) => void)({
      nativeEvent: { contentOffset: { y: 380 }, contentSize: { height: 2200 }, layoutMeasurement: { height: 640 } },
    });
    const scrolledTree = host.render(AssistantScreen as unknown as (p: Record<string, unknown>) => unknown, {});
    const floatingPill = findNodes(scrolledTree, (n) => n.props.testID === "floating-live-status-pill")[0];
    assert.ok(floatingPill, "scrolled-up busy assistant screen must surface FloatingLiveStatusPill");

    // 3. Long-pressing a settled assistant bubble opens SpringMessageActionBar & tapping 引用 prefills draft
    host.reset();
    useAssistant.setState({
      items: [
        { id: "u2", ts: now - 5_000, role: "user", text: "你好", via: "text" },
        { id: "a2", ts: now - 2_000, role: "assistant", text: "已完成全部检查与发布前校验。", via: "text" },
      ],
      busy: false,
      busyLabel: null,
      ready: true,
      loaded: true,
      error: null,
      reminders: [],
      teaHouseEnabled: false,
    });
    const settledTree = host.render(AssistantScreen as unknown as (p: Record<string, unknown>) => unknown, {});
    const longPressable = findNodes(settledTree, (n) => n.tag === "Pressable" && typeof n.props.onLongPress === "function")[0]!;
    assert.ok(longPressable, "settled assistant reply must support long-press quick actions");
    (longPressable.props.onLongPress as () => void)();
    const withActions = host.render(AssistantScreen as unknown as (p: Record<string, unknown>) => unknown, {});
    const quoteBtn = findNodes(withActions, (n) => n.props.testID === "spring-message-action-bar-quote")[0]!;
    assert.ok(quoteBtn, "SpringMessageActionBar must reveal 引用 action on long-press");
    (quoteBtn.props.onPress as () => void)();
    assert.ok(useAssistantDraft.getState().draft.includes("已完成全部检查与发布前校验"));
  });
});
