/**
 * Behavioral regression suite for clean borderless MobileLivingCompanion &
 * MobileAssistantThinkingOrb (v0.3.46-beta.19):
 * 1. Zero outer halo/aura animated views, zero pulsing border rings, zero Animated.loop / spring frame shift.
 * 2. Constant size×size circular frame across idle -> busy -> idle; ONLY one-shot 120–160ms internal image fade-in.
 * 3. Instant 0ms transitions & zero animations/timers under reduced-motion, offscreen blur, or background AppState.
 * 4. Real compiled <AssistantScreen /> across Classic & V3 Experimental, Light & Dark, 1.0× & 1.6×:
 *    single factual status phrase on stable baseline (zero duplicate header busy text, zero breathing opacity),
 *    preserved tap entry, static first frame, and intact HarnessAvatar corner badges.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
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

const HOST_KEY = "__HP_B19_CLEAN_COMP_HOST__";
const STATE_KEY = "__HP_B19_CLEAN_COMP_STATE__";

const host = createInteractiveReactHost();
const rtState = {
  appState: "active" as "active" | "background",
  focused: true,
  reducedMotion: false,
  deferredSnapshot: null as null | { promise: Promise<boolean>; resolve: (v: boolean) => void },
  a11yCallOrder: [] as string[],
  loopCalls: 0,
  springCalls: 0,
  timingCalls: [] as Array<{ toValue: number; duration: number; useNativeDriver?: boolean }>,
  appListeners: new Set<(s: "active" | "background") => void>(),
  motionListeners: new Set<(v: boolean) => void>(),
};

const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[STATE_KEY] = rtState;

const NS = "hp-b19-clean-companion";

installMobileTsxHooks({
  namespace: NS,
  resolveOverride(specifier) {
    if (specifier.endsWith("modules/pocket-native")) return { url: `virtual-${NS}:pocket-native`, shortCircuit: true };
    if (specifier.endsWith("/theme/theme") || specifier === "../theme/theme" || specifier === "../../theme/theme") {
      return { url: `virtual-${NS}:theme-hook`, shortCircuit: true };
    }
    if (specifier.endsWith("/components/LiveDynamicAvatar") || specifier === "./LiveDynamicAvatar") {
      return { url: `virtual-${NS}:LiveDynamicAvatar`, shortCircuit: true };
    }
    if (specifier.endsWith("/components/LiveAvatarDiySheet") || specifier === "./LiveAvatarDiySheet") {
      return { url: `virtual-${NS}:LiveAvatarDiySheet`, shortCircuit: true };
    }
    if (specifier.endsWith("/components/pocket") || specifier === "./pocket" || specifier === "../pocket" || specifier === "../../components/pocket") {
      return { url: `virtual-${NS}:pocket`, shortCircuit: true };
    }
    if (specifier.endsWith("/components/ui") || specifier === "../ui" || specifier === "../../components/ui") {
      return { url: `virtual-${NS}:ui`, shortCircuit: true };
    }
    if (specifier.endsWith("/components/CallScreen") || specifier === "../../components/CallScreen") {
      return { url: `virtual-${NS}:CallScreen`, shortCircuit: true };
    }
    if (specifier.endsWith("/components/MobileLightboxModal") || specifier === "../../components/MobileLightboxModal") {
      return { url: `virtual-${NS}:LightboxModal`, shortCircuit: true };
    }
    if (specifier.endsWith("/components/icons") || specifier === "../../components/icons" || specifier === "../icons") {
      return { url: `virtual-${NS}:icons`, shortCircuit: true };
    }
    if (specifier.endsWith("/components/MobileCalendarTab") || specifier === "../../components/MobileCalendarTab") {
      return { url: `virtual-${NS}:CalendarTab`, shortCircuit: true };
    }
    if (specifier.endsWith("/components/agents") || specifier === "../../components/agents") {
      return { url: `virtual-${NS}:agents`, shortCircuit: true };
    }
    if (specifier.endsWith("/components/chat") || specifier === "../../components/chat") {
      return { url: `virtual-${NS}:chat`, shortCircuit: true };
    }
    if (specifier.endsWith("/components/md") || specifier === "../../components/md") {
      return { url: `virtual-${NS}:md`, shortCircuit: true };
    }
    if (specifier.endsWith("/components/MobileTextSelectModal") || specifier === "../../components/MobileTextSelectModal") {
      return { url: `virtual-${NS}:TextSelectModal`, shortCircuit: true };
    }
    if (specifier.endsWith("/components/notice") || specifier === "../../components/notice") {
      return { url: `virtual-${NS}:notice`, shortCircuit: true };
    }
    if (specifier.endsWith("/components/MobileConnectorSetupCard") || specifier === "../../components/MobileConnectorSetupCard") {
      return { url: `virtual-${NS}:ConnectorSetupCard`, shortCircuit: true };
    }
    if (specifier.endsWith("/components/MobileChannelOriginMicro") || specifier === "../../components/MobileChannelOriginMicro") {
      return { url: `virtual-${NS}:ChannelOriginMicro`, shortCircuit: true };
    }
    if (specifier.endsWith("/components/reminders") || specifier === "../../components/reminders") {
      return { url: `virtual-${NS}:reminders`, shortCircuit: true };
    }
    if (specifier.endsWith("/components/MobilePluginSetupCard") || specifier === "../../components/MobilePluginSetupCard") {
      return { url: `virtual-${NS}:PluginSetupCard`, shortCircuit: true };
    }
    if (specifier.endsWith("/components/MobileProjectBotProxyCard") || specifier === "../../components/MobileProjectBotProxyCard") {
      return { url: `virtual-${NS}:ProjectBotProxyCard`, shortCircuit: true };
    }
    if (specifier.endsWith("/components/MobileQuietBackgroundNoticeGroup") || specifier === "../../components/MobileQuietBackgroundNoticeGroup") {
      return { url: `virtual-${NS}:QuietGroup`, shortCircuit: true };
    }
    if (specifier.endsWith("/components/MobileAssistantMediaAttachments") || specifier === "../../components/MobileAssistantMediaAttachments") {
      return { url: `virtual-${NS}:MediaAtt`, shortCircuit: true };
    }
    if (specifier.endsWith("/components/PocketKeyboardAvoidingView") || specifier === "../../components/PocketKeyboardAvoidingView") {
      return { url: `virtual-${NS}:KAV`, shortCircuit: true };
    }
    if (specifier.endsWith("/components/MobileTeaHouseView") || specifier === "../../components/MobileTeaHouseView") {
      return { url: `virtual-${NS}:TeaHouse`, shortCircuit: true };
    }
    if (specifier.endsWith("/lib/useKeyboardState") || specifier === "../lib/useKeyboardState" || specifier === "../../lib/useKeyboardState") {
      return { url: `virtual-${NS}:useKeyboardState`, shortCircuit: true };
    }
    if (specifier.endsWith("/lib/relay") || specifier === "../../lib/relay") {
      return { url: `virtual-${NS}:relay`, shortCircuit: true };
    }
    if (specifier.endsWith("/lib/call") || specifier === "../../lib/call") {
      return { url: `virtual-${NS}:call`, shortCircuit: true };
    }
    if (specifier.endsWith("/lib/voice") || specifier === "../../lib/voice") {
      return { url: `virtual-${NS}:voice`, shortCircuit: true };
    }
    if (specifier.endsWith("/lib/teaHouse") || specifier === "../../lib/teaHouse") {
      return { url: `virtual-${NS}:teaHouse`, shortCircuit: true };
    }
    if (specifier.endsWith("/lib/attach") || specifier === "../../lib/attach") {
      return { url: `virtual-${NS}:attach`, shortCircuit: true };
    }
    if (specifier.endsWith("/lib/assistantConfig") || specifier === "../../lib/assistantConfig") {
      return { url: `virtual-${NS}:assistantConfig`, shortCircuit: true };
    }
    if (specifier.endsWith("/lib/liveAvatarPresets") || specifier === "../lib/liveAvatarPresets" || specifier === "../../lib/liveAvatarPresets") {
      return { url: `virtual-${NS}:liveAvatarPresets`, shortCircuit: true };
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
      const makeHost = (tag) => function Host(props) {
        const children = typeof props?.children === "function" ? props.children({}) : props?.children;
        return createElement(tag, props, children);
      };
      export const View = makeHost("View");
      export const ScrollView = makeHost("ScrollView");
      export function FlatList(props) {
        const items = Array.isArray(props.data) ? props.data : [];
        const rendered = items.map((item, index) => props.renderItem ? props.renderItem({ item, index }) : null);
        return createElement("FlatList", props, props.ListHeaderComponent || null, ...rendered, props.ListFooterComponent || null);
      }
      export const Pressable = makeHost("Pressable");
      export const RefreshControl = makeHost("RefreshControl");
      export const TextInput = makeHost("TextInput");
      export const Text = makeHost("Text");
      export const Image = Object.assign(makeHost("Image"), { resolveAssetSource: (s) => (s && s.uri ? s : { uri: "asset://stub" }) });
      export const ActivityIndicator = makeHost("ActivityIndicator");
      export const Keyboard = { dismiss() {}, addListener() { return { remove() {} }; } };
      export const Linking = { openURL: async () => true, canOpenURL: async () => true };
      export const PermissionsAndroid = { PERMISSIONS: { RECORD_AUDIO: "RECORD_AUDIO" }, RESULTS: { GRANTED: "granted" }, request: async () => "granted" };
      export const Platform = { OS: "android", Version: 34, select: (m) => m.android ?? m.default, constants: {} };
      export const AppState = {
        get currentState() { return globalThis.${STATE_KEY}.appState; },
        addEventListener(_ev, cb) {
          globalThis.${STATE_KEY}.appListeners.add(cb);
          return { remove() { globalThis.${STATE_KEY}.appListeners.delete(cb); } };
        },
      };
      export const AccessibilityInfo = {
        isReduceMotionEnabled() {
          globalThis.${STATE_KEY}.a11yCallOrder.push("snapshot");
          if (globalThis.${STATE_KEY}.deferredSnapshot) return globalThis.${STATE_KEY}.deferredSnapshot.promise;
          return Promise.resolve(globalThis.${STATE_KEY}.reducedMotion);
        },
        addEventListener(_ev, cb) {
          globalThis.${STATE_KEY}.a11yCallOrder.push("subscribe");
          globalThis.${STATE_KEY}.motionListeners.add(cb);
          return { remove() { globalThis.${STATE_KEY}.motionListeners.delete(cb); } };
        },
      };
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s, flatten: (s) => (Array.isArray(s) ? Object.assign({}, ...s.filter(Boolean)) : s || {}) };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
      export function useWindowDimensions() { return { width: 390, height: 844 }; }
      export const Easing = { cubic: (t) => t, sin: (t) => t, out: (fn) => fn, inOut: (fn) => fn };
      class Value {
        constructor(v) { this._v = v; }
        setValue(v) { this._v = v; }
        stopAnimation() {}
      }
      export const Animated = {
        Value,
        View: makeHost("AnimatedView"),
        Text: makeHost("AnimatedText"),
        loop() {
          globalThis.${STATE_KEY}.loopCalls += 1;
          return { start() {}, stop() {} };
        },
        spring() {
          globalThis.${STATE_KEY}.springCalls += 1;
          return { start() {}, stop() {} };
        },
        timing(val, cfg) {
          globalThis.${STATE_KEY}.timingCalls.push({ toValue: cfg.toValue, duration: cfg.duration, useNativeDriver: cfg.useNativeDriver });
          return { start() { val.setValue(cfg.toValue); }, stop() {} };
        },
        sequence() { return { start() {}, stop() {} }; },
        parallel() { return { start() {}, stop() {} }; },
        multiply(a) { return a; },
      };
    `,
    "react-native-paper": `import { createElement } from "react"; export function Text(props) { return createElement("Text", props, props?.children); }`,
    "react-native-safe-area-context": `export function useSafeAreaInsets() { return { top: 47, bottom: 34, left: 0, right: 0 }; }`,
    "@expo/vector-icons": `import { createElement } from "react"; export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }`,
    "@shopify/flash-list": `import { createElement } from "react"; export function FlashList(props) { return createElement("FlashList", props, props.ListHeaderComponent || null); }`,
    "expo-clipboard": `export async function setStringAsync() {}`,
    "expo-haptics": `export async function selectionAsync() {}`,
    "expo-linking": `export async function openURL() { return true; } export async function getInitialURL() { return null; } export function addEventListener() { return { remove() {} }; }`,
    "expo-image-picker": `export async function launchImageLibraryAsync() { return { canceled: true }; }`,
    "expo-document-picker": `export async function getDocumentAsync() { return { canceled: true }; }`,
    "expo-linear-gradient": `import { createElement } from "react"; export function LinearGradient(props) { return createElement("LinearGradient", props, props.children); }`,
    "expo-crypto": `export async function getRandomBytesAsync(n) { return new Uint8Array(n); } export async function digestStringAsync() { return "0".repeat(64); } export const CryptoDigestAlgorithm = { SHA256: "SHA-256" };`,
    expo: `export function requireOptionalNativeModule() { return null; } export function requireNativeView() { return null; }`,
    "expo-router": `
      export const router = { push() {}, replace() {}, back() {}, navigate() {}, canGoBack() { return true; }, setParams() {} };
      export function useFocusEffect() {}
      export function useIsFocused() { return globalThis.${STATE_KEY}.focused; }
      export function useLocalSearchParams() { return {}; }
    `,
    "react-native-reanimated": `
      import { createElement } from "react";
      const AnimatedView = (props) => createElement("ReanimatedView", props, props?.children);
      export default { View: AnimatedView };
      export const FadeIn = { duration: (ms) => ({ __kind: "FadeIn", duration: ms }) };
      export const Easing = { bezier: () => (t) => t };
      export function makeMutable(v) { return { value: v }; }
      export function withTiming(v) { return v; }
    `,
    "@react-native-async-storage/async-storage": `export default { async getItem() { return null; }, async setItem() {}, async removeItem() {} };`,
    "expo-secure-store": `export async function getItemAsync() { return null; } export async function setItemAsync() {} export async function deleteItemAsync() {}`,
    "expo-constants": `export default { expoConfig: { version: "0.3.46-beta.19" }, nativeAppVersion: "0.3.46-beta.19" };`,
    "theme-hook": `import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}"; export function usePalette() { return makePalette(globalThis.${HOST_KEY}.isDark()); }`,
    LiveDynamicAvatar: `import { createElement } from "react"; export function LiveDynamicAvatar(props) { return createElement("LiveDynamicAvatar", props); }`,
    LiveAvatarDiySheet: `export function LiveAvatarDiySheet() { return null; } export function LiveAvatarPickerSection() { return null; }`,
    pocket: `
      import { createElement } from "react";
      export function PocketSheet(props) { return props.visible ? createElement("PocketSheet", props, props.children) : null; }
      export function PocketDialog(props) { return props.visible ? createElement("PocketDialog", props, props.children) : null; }
      export function PocketButton(props) { return createElement("PocketButton", props, props.children); }
      export function PocketActionSheet(props) { return null; }
      export function PocketSpinner() { return null; }
      export function PocketSearch(props) { return createElement("PocketSearch", props); }
    `,
    ui: `
      import { createElement } from "react";
      export function Card(props) { return createElement("Card", props, props.children); }
      export function IconTile(props) { return createElement("IconTile", props); }
      export function PageBackground(props) { return createElement("PageBackground", props, props.children); }
      export function PocketToast(props) { return props.visible ? createElement("PocketToast", props, props.message) : null; }
      export function HarnessAvatar(props) { return createElement("HarnessAvatar", props); }
      export function SendPill(props) { return createElement("SendPill", props, props.children); }
    `,
    CallScreen: `export function CallBar() { return null; } export function CallScreen() { return null; }`,
    LightboxModal: `export function MobileLightboxModal() { return null; }`,
    icons: `import { createElement } from "react"; export function CuteIcon(props) { return createElement("CuteIcon", props); }`,
    CalendarTab: `export function MobileCalendarTab() { return null; }`,
    agents: `export function openAgent() {}`,
    chat: `export function mdStyles() { return {}; }`,
    md: `import { createElement } from "react"; export function Md(props) { return createElement("Md", props, props.children); }`,
    TextSelectModal: `export function MobileTextSelectModal() { return null; }`,
    notice: `export function AgentLink() { return null; } export function MobileInlineExtras() { return null; } export function NoticeBubble() { return null; } export function NoticeIcon() { return null; } export function noticeLook() { return {}; }`,
    ConnectorSetupCard: `export function MobileConnectorSetupCard() { return null; }`,
    ChannelOriginMicro: `export function MobileChannelOriginMicro() { return null; }`,
    reminders: `export function RemindersSheet() { return null; }`,
    PluginSetupCard: `export function MobilePluginSetupCard() { return null; } export function readMobilePluginSetupCard() { return null; }`,
    ProjectBotProxyCard: `export function MobileInlineProjectProxyReceipt() { return null; } export function MobileProjectOverviewStrip() { return null; }`,
    QuietGroup: `export function MobileQuietBackgroundNoticeGroup() { return null; }`,
    MediaAtt: `export function MobileAssistantMediaAttachments() { return null; }`,
    KAV: `import { createElement } from "react"; export function PocketKeyboardAvoidingView(props) { return createElement("PocketKeyboardAvoidingView", props, props.children); }`,
    TeaHouse: `export function MobileTeaHouseView() { return null; }`,
    useKeyboardState: `export function useKeyboardState() { return { keyboardOpen: false, keyboardHeight: 0, keyboardScreenY: 0, showSeq: 0, animationDuration: 0 }; } export function bumpKeyboardShowSeq() {}`,
    relay: `export async function call() { return { ok: true }; } export function pingNow() {}`,
    call: `export function useCall(sel) { const s = { status: "idle", open: false, muted: false, message: null }; return sel ? sel(s) : s; } export async function startCall() {} export function foldCall() {} export function dismissCallMessage() {}`,
    voice: `export function useVoice(sel) { const s = { phase: "idle", error: null }; return sel ? sel(s) : s; } export function useCall(sel) { const s = { state: "idle", open: false, muted: false, notice: null }; return sel ? sel(s) : s; } export function useVoiceCall(sel) { const s = { state: "idle", open: false, muted: false, message: null }; return sel ? sel(s) : s; } export async function startVoiceCall() {} export function foldCall() {} export function dismissCallMessage() {} export function startCall() {} export function hangupVoiceCall() {} export function setVoiceMuted() {} export function setCallOpen() {}`,
    teaHouse: `export function useTeaHouse(sel) { const s = { unreadCount: 0, threads: [] }; return sel ? sel(s) : s; }`,
    attach: `export function canPickImages() { return true; } export async function pickImages() { return []; }`,
    assistantConfig: `export function useAssistantConfig(sel) { const s = { config: null, loading: false }; return sel ? sel(s) : s; } export async function loadAssistantConfig() {}`,
    liveAvatarPresets: `export const MOBILE_LIVE_AVATAR_ASSETS = {}; export const MOBILE_LIVE_AVATAR_PRESET_LIST = []; export function resolveMobileLiveAvatarPreset() { return { previewAsset: "" }; }`,
  },
});

const { createElement } = await import("react");
const companionMod = await import("../src/components/MobileLivingCompanion.tsx");
const mobileCompanionLib = await import("../src/lib/mobileCompanion.ts");
const pocketMotionMod = await import("../src/theme/pocketMotion.ts");
const assistantMod = await import("../src/lib/assistant.ts");
const storeMod = await import("../src/lib/store.ts");
const sessionRowMod = await import("../src/components/MobileSessionRow.tsx");
const { makePalette } = await import("../src/theme/tokens.ts");
const AssistantScreenMod = await import("../src/app/(tabs)/index.tsx");

function createDeferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
}

function resetRuntimeState() {
  rtState.appState = "active";
  rtState.focused = true;
  rtState.reducedMotion = false;
  rtState.deferredSnapshot = null;
  rtState.a11yCallOrder.length = 0;
  rtState.loopCalls = 0;
  rtState.springCalls = 0;
  rtState.timingCalls.length = 0;
  rtState.appListeners.clear();
  rtState.motionListeners.clear();
}

describe("v0.3.46-beta.19 Clean Mobile Companion & Thinking Indicator", () => {
  test("1. MobileLivingCompanion: zero outer halo/border/loops, constant size×size frame, one-shot 140ms internal fade-in, instant under reduced-motion/blur/bg", async () => {
    const RenderCompanion = companionMod.MobileLivingCompanion as unknown as (props: Record<string, unknown>) => unknown;

    for (const dark of [false, true]) {
      resetRuntimeState();
      host.reset();
      host.setDark(dark);

      let tapped = 0;
      const onPress = () => { tapped += 1; };

      // Idle render -> flush effects + microtask so OS reducedMotion=false is confirmed (unknown starts static!)
      const idleTree = host.render(RenderCompanion, {
        mood: "idle",
        busy: false,
        pauseWhenIdle: false,
        size: 46,
        onPress,
      });
      host.flushEffects();
      await flushMicrotasks();
      host.render(RenderCompanion, {
        mood: "idle",
        busy: false,
        pauseWhenIdle: false,
        size: 46,
        onPress,
      });
      host.flushEffects();
      assert.deepEqual(rtState.a11yCallOrder.slice(0, 2), ["subscribe", "snapshot"], "must subscribe to reduceMotionChanged BEFORE reading async snapshot");

      const frameIdle = findNodes(idleTree, (n) => n.props.testID === "mobile-living-companion-frame")[0];
      assert.ok(frameIdle, "must render constant mobile-living-companion-frame");
      const sIdle = frameIdle.props.style as Record<string, unknown>;
      assert.equal(sIdle.width, 46);
      assert.equal(sIdle.height, 46);
      assert.equal(sIdle.borderRadius, 23);
      assert.equal(sIdle.borderWidth, undefined, "must have ZERO outer border ring");
      assert.equal(rtState.loopCalls, 0, "must have ZERO Animated.loop calls");
      assert.equal(rtState.springCalls, 0, "must have ZERO Animated.spring frame bounces");
      assert.equal(rtState.timingCalls.length, 0, "initial mount should not unnecessarily fade");

      // Zero outer size+6 pulsing halo views
      const outerHalos = findNodes(idleTree, (n) => {
        const st = n.props.style as Record<string, unknown> | undefined;
        return Boolean(st && st.position === "absolute" && Number(st.width) > 46);
      });
      assert.equal(outerHalos.length, 0, "must NOT render any outer halo/ring Animated.View");

      // Press entry & a11y preserved
      const btn = findNodes(idleTree, (n) => n.tag === "Pressable" && n.props.accessibilityRole === "button")[0];
      assert.ok(btn && String(btn.props.accessibilityLabel).includes("小羊"));
      (btn.props.onPress as () => void)();
      assert.equal(tapped, 1);

      // Transition idle -> busy -> idle triggers ONLY one-shot 140ms internal opacity timing (120..160ms)
      const busyTree = host.render(RenderCompanion, {
        mood: "thinking",
        busy: true,
        pauseWhenIdle: false,
        size: 46,
        onPress,
      });
      host.flushEffects();
      const frameBusy = findNodes(busyTree, (n) => n.props.testID === "mobile-living-companion-frame")[0];
      assert.ok(frameBusy);
      const sBusy = frameBusy.props.style as Record<string, unknown>;
      assert.equal(sBusy.width, 46, "frame width must stay constant on busy");
      assert.equal(sBusy.height, 46, "frame height must stay constant on busy");
      assert.equal(sBusy.borderWidth, undefined, "busy state must NOT add a border ring");
      assert.equal(rtState.loopCalls, 0);
      assert.equal(rtState.timingCalls.length, 1);
      assert.ok(
        rtState.timingCalls[0]!.duration >= 120 && rtState.timingCalls[0]!.duration <= 160,
        `internal fade duration must be 120..160ms, got ${rtState.timingCalls[0]!.duration}`,
      );
      assert.equal(rtState.timingCalls[0]!.useNativeDriver, true);

      // Busy -> idle triggers second one-shot 140ms fade, still 0 loops
      host.render(RenderCompanion, { mood: "idle", busy: false, pauseWhenIdle: false, size: 46, onPress });
      host.flushEffects();
      assert.equal(rtState.loopCalls, 0);
      assert.equal(rtState.timingCalls.length, 2);

      // Reduced-motion, offscreen blur, and background AppState: ZERO new timing animations & static poster preserved
      for (const mode of ["reduced", "blurred", "background"] as const) {
        resetRuntimeState();
        if (mode === "reduced") rtState.reducedMotion = true;
        if (mode === "blurred") rtState.focused = false;
        if (mode === "background") rtState.appState = "background";
        host.reset();
        host.setDark(dark);
        const t1 = host.render(RenderCompanion, { mood: "idle", busy: false, pauseWhenIdle: false, size: 46 });
        host.flushEffects();
        await flushMicrotasks();
        const t2 = host.render(RenderCompanion, { mood: "thinking", busy: true, pauseWhenIdle: false, size: 46 });
        host.flushEffects();
        assert.equal(rtState.loopCalls, 0, `${mode}: zero loops`);
        assert.equal(rtState.timingCalls.length, 0, `${mode}: zero fade animations (instant swap)`);
        const img = findNodes(t2, (n) => n.tag === "Image")[0];
        assert.ok(img, `${mode}: static first-frame Image must remain rendered`);
        assert.equal(img.props.fadeDuration, 0, `${mode}: Image keeps zero Android crossfade flash`);
        assert.equal(
          mobileCompanionLib.shouldPlayCompanionMotion({
            appActive: mode !== "background",
            screenFocused: mode !== "blurred",
            reducedMotion: mode === "reduced",
            hasMotionClip: true,
            mood: "thinking",
            busy: true,
            isTyping: false,
            isScrolling: false,
            pauseWhenIdle: false,
          }),
          false,
          `${mode}: companion motion MUST strictly pause and show static first frame`,
        );
        assert.ok(t1.length > 0);
      }
      host.reset();
    }
  });

  test("1b. Reduced-motion race & focus/background recovery: unknown stays static, live true discards late deferred false, blur->focus/bg->fg recovery NEVER replays fade", async () => {
    const RenderCompanion = companionMod.MobileLivingCompanion as unknown as (props: Record<string, unknown>) => unknown;
    const RenderScreen = AssistantScreenMod.default as unknown as (props: Record<string, unknown>) => unknown;

    // A. Pure single-source observer contract: subscribe first, live true discards late deferred false
    const deferredPure = createDeferred<boolean>();
    const order: string[] = [];
    const seen: Array<boolean | null> = [];
    let liveCb: ((v: boolean) => void) | null = null;
    let removed = 0;
    const unsub = pocketMotionMod.subscribeReducedMotion(
      {
        addEventListener(_ev, cb) {
          order.push("subscribe");
          liveCb = cb;
          return { remove() { removed += 1; } };
        },
        isReduceMotionEnabled() {
          order.push("snapshot");
          return deferredPure.promise;
        },
      },
      (v) => seen.push(v),
    );
    assert.deepEqual(order, ["subscribe", "snapshot"]);
    assert.deepEqual(seen, [], "unknown state emits nothing before live event or snapshot");
    liveCb!(true);
    assert.deepEqual(seen, [true]);
    deferredPure.resolve(false);
    await flushMicrotasks();
    assert.deepEqual(seen, [true], "late stale snapshot=false MUST NOT overwrite earlier live reduceMotionChanged(true)");
    unsub();
    assert.equal(removed, 1);

    // B. Real rendered MobileLivingCompanion + AssistantScreen: unknown stays static, live true beats late deferred false
    resetRuntimeState();
    host.reset();
    host.setDark(true);
    const deferredUi = createDeferred<boolean>();
    rtState.deferredSnapshot = deferredUi;

    host.render(RenderCompanion, { mood: "idle", busy: false, pauseWhenIdle: false, size: 46 });
    host.flushEffects();
    // Still unknown -> busy transition MUST stay static (0 fade animations)
    host.render(RenderCompanion, { mood: "thinking", busy: true, pauseWhenIdle: false, size: 46 });
    host.flushEffects();
    assert.equal(rtState.timingCalls.length, 0, "unknown reducedMotion must stay static");

    // Live reduceMotionChanged(true) arrives BEFORE deferred snapshot resolves false
    for (const cb of rtState.motionListeners) cb(true);
    deferredUi.resolve(false);
    await flushMicrotasks();

    // Subsequent transitions MUST remain static (stale false was discarded!)
    host.render(RenderCompanion, { mood: "idle", busy: false, pauseWhenIdle: false, size: 46 });
    host.flushEffects();
    host.render(RenderCompanion, { mood: "thinking", busy: true, pauseWhenIdle: false, size: 46 });
    host.flushEffects();
    assert.equal(rtState.timingCalls.length, 0, "late deferred false must NOT re-enable animations after live true");
    host.reset();

    // C. Blur -> focus AND background -> foreground recovery MUST NOT replay fade when playMotion toggles
    resetRuntimeState();
    host.reset();
    host.setDark(false);
    host.render(RenderCompanion, { mood: "idle", busy: false, pauseWhenIdle: false, size: 46 });
    host.flushEffects();
    await flushMicrotasks();
    host.render(RenderCompanion, { mood: "idle", busy: false, pauseWhenIdle: false, size: 46 });
    host.flushEffects();
    assert.equal(rtState.timingCalls.length, 0, "confirming reducedMotion=false must not spuriously fade");

    // Blur -> Refocus (playMotion flips true -> false -> true while character/mood/busy stay unchanged)
    rtState.focused = false;
    host.render(RenderCompanion, { mood: "idle", busy: false, pauseWhenIdle: false, size: 46 });
    host.flushEffects();
    rtState.focused = true;
    host.render(RenderCompanion, { mood: "idle", busy: false, pauseWhenIdle: false, size: 46 });
    host.flushEffects();
    assert.equal(rtState.timingCalls.length, 0, "unfocus -> refocus recovery must NOT trigger reverse fade");

    // Background -> Foreground recovery
    rtState.appState = "background";
    for (const cb of rtState.appListeners) cb("background");
    host.render(RenderCompanion, { mood: "idle", busy: false, pauseWhenIdle: false, size: 46 });
    host.flushEffects();
    rtState.appState = "active";
    for (const cb of rtState.appListeners) cb("active");
    host.render(RenderCompanion, { mood: "idle", busy: false, pauseWhenIdle: false, size: 46 });
    host.flushEffects();
    assert.equal(rtState.timingCalls.length, 0, "background -> active recovery must NOT trigger reverse fade");

    // Genuine idle -> busy transition after recovery still fades cleanly once (140ms)
    host.render(RenderCompanion, { mood: "thinking", busy: true, pauseWhenIdle: false, size: 46 });
    host.flushEffects();
    assert.equal(rtState.timingCalls.length, 1);
    host.reset();

    // D. MobileAssistantThinkingOrb first mount while unfocused or background NEVER enters with FadeIn even after refocus
    try {
      for (const mode of ["blurred", "background"] as const) {
        resetRuntimeState();
        host.reset();
        host.setDark(true);
        storeMod.useSettings.setState({ mobileUiV3: true, textScale: 1.0, server: "https://pocket.example.com", assistantCustomName: "小羊" });
        storeMod.useLive.setState({
          link: "online",
          devices: { h1: { id: "h1", name: "MacBook", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 } },
          agents: { h1: [] },
        });
        // First confirm reducedMotion=false while idle so reducedMotion itself is false
        assistantMod.useAssistant.setState({ loaded: true, busy: false, busyLabel: null, error: null, items: [{ id: "u1", role: "user", text: "hi", ts: 1000 }] });
        host.render(RenderScreen, {});
        host.flushEffects();
        await flushMicrotasks();

        // Now move offscreen / background BEFORE ThinkingOrb first mounts
        if (mode === "blurred") rtState.focused = false;
        if (mode === "background") {
          rtState.appState = "background";
          for (const cb of rtState.appListeners) cb("background");
        }
        assistantMod.useAssistant.setState({ busy: true, busyLabel: "正在思考" });
        const hiddenTree = host.render(RenderScreen, {});
        host.flushEffects();
        const hiddenOrb = findNodes(hiddenTree, (n) => n.props.testID === "mobile-assistant-thinking-orb")[0];
        assert.ok(hiddenOrb);
        assert.equal(hiddenOrb.tag, "View", `${mode}: ThinkingOrb first mount while offscreen/background must NOT enter with Reanimated FadeIn`);

        // Returning to focus/foreground must keep plain View without replaying FadeIn
        rtState.focused = true;
        rtState.appState = "active";
        for (const cb of rtState.appListeners) cb("active");
        const resumedTree = host.render(RenderScreen, {});
        const resumedOrb = findNodes(resumedTree, (n) => n.props.testID === "mobile-assistant-thinking-orb")[0];
        assert.ok(resumedOrb);
        assert.equal(resumedOrb.tag, "View", `${mode}: returning to focus/foreground must NOT swap to Animated.View/replay FadeIn`);
        host.reset();
      }
    } finally {
      host.reset();
      storeMod.useSettings.setState({ mobileUiV3: false, textScale: 1.0 });
      assistantMod.useAssistant.setState({ loaded: false, busy: false, busyLabel: null, items: [] });
    }
  });

  test("1c. ThinkingOrb elapsed anchor preserves startedAt across offscreen/background (13s + 21s -> 34s -> 35s), never regresses, resets on phrase change & new turn", async () => {
    const RenderScreen = AssistantScreenMod.default as unknown as (props: Record<string, unknown>) => unknown;
    const nativeNow = Date.now;
    const nativeSet = globalThis.setInterval;
    const nativeClear = globalThis.clearInterval;
    let fakeNow = nativeNow();
    let nextTimerId = 0;
    const activeClocks = new Map<number, () => void>();
    Date.now = () => fakeNow;
    globalThis.setInterval = ((cb: () => void, ms?: number) => {
      if (ms === 1000) {
        const id = ++nextTimerId;
        activeClocks.set(id, cb);
        return id;
      }
      return nativeSet(cb, ms);
    }) as unknown as typeof setInterval;
    globalThis.clearInterval = ((id: number) => {
      if (!activeClocks.delete(id)) nativeClear(id);
    }) as unknown as typeof clearInterval;

    try {
      for (const mobileUiV3 of [true, false]) {
        for (const mode of ["blur", "bg"] as const) {
          host.reset();
          resetRuntimeState();
          host.setDark(false);
          activeClocks.clear();
          storeMod.useSettings.setState({
            mobileUiV3,
            textScale: 1,
            server: "https://pocket.example.com",
            assistantCustomName: "小羊",
          });
          storeMod.useLive.setState({
            link: "online",
            devices: { h1: { id: "h1", name: "MacBook", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 } },
            agents: { h1: [] },
          });
          assistantMod.useAssistant.setState({
            loaded: true,
            busy: true,
            busyLabel: "正在读取项目",
            error: null,
            items: [{ id: "u1", role: "user", text: "查看项目", ts: fakeNow }],
          });

          const renderElapsed = () => {
            const tree = host.render(RenderScreen, {});
            host.flushEffects();
            const n = findNodes(tree, (x) => x.props.testID === "mobile-assistant-thinking-elapsed")[0];
            return n ? collectText([n]) : "--";
          };
          const advance = (sec: number) => {
            fakeNow += sec * 1000;
            for (const cb of [...activeClocks.values()]) cb();
            return renderElapsed();
          };
          const setVisible = (active: boolean) => {
            if (mode === "blur") {
              rtState.focused = active;
            } else {
              rtState.appState = active ? "active" : "background";
              for (const cb of rtState.appListeners) cb(rtState.appState);
            }
            return renderElapsed();
          };

          assert.equal(renderElapsed(), "--");
          await flushMicrotasks();
          assert.equal(advance(13), "13s", `v3=${mobileUiV3} ${mode}: 13s before hiding`);

          // Hide (blur or background): zero running 1s timers, origin stays preserved
          setVisible(false);
          assert.equal(activeClocks.size, 0, `v3=${mobileUiV3} ${mode}: zero active timers while hidden`);

          // 21s pass while hidden -> return settles immediately at 34s, first tick at 35s
          advance(21);
          assert.equal(setVisible(true), "34s", `v3=${mobileUiV3} ${mode}: must settle immediately at 13+21=34s on return`);
          assert.equal(activeClocks.size, 1, `v3=${mobileUiV3} ${mode}: resumes single 1s interval on return`);
          assert.equal(advance(1), "35s", `v3=${mobileUiV3} ${mode}: first tick advances cleanly to 35s`);
          assert.equal(advance(4), "39s");

          // Clock jitter backwards must NEVER regress displayed elapsed seconds
          fakeNow -= 5000;
          for (const cb of [...activeClocks.values()]) cb();
          assert.equal(renderElapsed(), "39s", `v3=${mobileUiV3} ${mode}: wall-clock skew must never regress elapsed time`);
          fakeNow += 5000;

          // Changing phase resets startedAt cleanly
          assistantMod.useAssistant.setState({ busyLabel: "正在整理发布说明" });
          assert.equal(renderElapsed(), "--", `v3=${mobileUiV3} ${mode}: new phase resets elapsed below 3s threshold`);
          assert.equal(advance(3), "3s", `v3=${mobileUiV3} ${mode}: new phase counts from its own start`);

          // Finishing turn and starting a brand-new turn resets elapsed cleanly
          assistantMod.useAssistant.setState({ busy: false, busyLabel: null });
          renderElapsed();
          fakeNow += 10_000;
          assistantMod.useAssistant.setState({ busy: true, busyLabel: "正在读取项目" });
          assert.equal(renderElapsed(), "--", `v3=${mobileUiV3} ${mode}: new turn starts fresh at 0s`);
          assert.equal(advance(4), "4s");
          host.reset();
        }
      }
    } finally {
      host.reset();
      Date.now = nativeNow;
      globalThis.setInterval = nativeSet;
      globalThis.clearInterval = nativeClear;
      storeMod.useSettings.setState({ mobileUiV3: false, textScale: 1.0 });
      assistantMod.useAssistant.setState({ loaded: false, busy: false, busyLabel: null, items: [] });
    }
  });

  test("2. Real <AssistantScreen /> (Classic & V3, Light & Dark, 1.0x & 1.6x): zero thinking aura ring, single real status phrase on stable baseline, zero offscreen/bg timers, preserved tool corner badge", () => {
    const RenderScreen = AssistantScreenMod.default as unknown as (props: Record<string, unknown>) => unknown;
    try {
      for (const mobileUiV3 of [false, true]) {
        for (const dark of [false, true]) {
          for (const textScale of [1.0, 1.6]) {
            resetRuntimeState();
            host.reset();
            host.setDark(dark);

            storeMod.useSettings.setState({ mobileUiV3, textScale, server: "https://pocket.example.com", assistantCustomName: "小羊" });
            storeMod.useLive.setState({
              link: "online",
              devices: { h1: { id: "h1", name: "MacBook", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 } },
              agents: { h1: [] },
            });
            assistantMod.useAssistant.setState({
              loaded: true,
              busy: true,
              busyLabel: "正在读取项目",
              error: null,
              items: [{ id: "u1", role: "user", text: "帮我看一下状态", ts: 1000 }],
            });

            const tree = host.render(RenderScreen, {});
            host.flushEffects();

            assert.equal(rtState.loopCalls, 0, `v3=${mobileUiV3} dark=${dark}: zero Animated.loop rings`);

            const orb = findNodes(tree, (n) => n.props.testID === "mobile-assistant-thinking-orb")[0];
            assert.ok(orb, `v3=${mobileUiV3} dark=${dark}: must render MobileAssistantThinkingOrb while busy`);
            assert.equal(orb.props.accessibilityLiveRegion, "polite");
            assert.equal(orb.props.accessibilityLabel, "小羊正在读取项目");

            // Zero outer pulsing aura background circle inside thinking orb
            const auraCircles = findNodes([orb], (n) => {
              const st = n.props.style as Record<string, unknown> | undefined;
              return Boolean(st && st.position === "absolute" && st.borderRadius);
            });
            assert.equal(auraCircles.length, 0, "MobileAssistantThinkingOrb must have ZERO outer aura circle");

            const label = findNodes([orb], (n) => n.props.testID === "mobile-assistant-thinking-label")[0];
            assert.ok(label);
            assert.equal(collectText([label]), "正在读取项目");
            const labelStyle = label.props.style as Record<string, unknown>;
            assert.equal(labelStyle.lineHeight, 20, "status text keeps constant 20pt baseline");
            assert.equal(labelStyle.opacity, undefined, "status text must NOT run opacity breathing");

            // Strictly ONE copy of the busy status phrase across the entire screen (no duplicate header status when V3 busy)
            const fullText = collectText(tree);
            const occurrences = fullText.split("正在读取项目").length - 1;
            assert.equal(occurrences, 1, `v3=${mobileUiV3} dark=${dark}: expected exactly 1 busy status phrase on screen, found ${occurrences}`);

            // Phrase change keeps exact same baseline & outer minHeight (zero layout shift)
            assistantMod.useAssistant.setState({ busyLabel: "正在整理发布说明" });
            const nextTree = host.render(RenderScreen, {});
            const nextOrb = findNodes(nextTree, (n) => n.props.testID === "mobile-assistant-thinking-orb")[0];
            const nextLabel = findNodes([nextOrb!], (n) => n.props.testID === "mobile-assistant-thinking-label")[0];
            assert.equal((nextOrb!.props.style as Record<string, unknown>).minHeight, (orb.props.style as Record<string, unknown>).minHeight);
            assert.equal((nextLabel!.props.style as Record<string, unknown>).lineHeight, 20);
            assert.equal(collectText([nextLabel!]), "正在整理发布说明");

            // Streaming finish -> idle removes thinking orb cleanly with zero lingering loops
            assistantMod.useAssistant.setState({
              busy: false,
              busyLabel: null,
              items: [
                { id: "u1", role: "user", text: "帮我看一下状态", ts: 1000 },
                { id: "a1", role: "assistant", text: "已检查完毕。", ts: 2000 },
              ],
            });
            const idleTree = host.render(RenderScreen, {});
            assert.equal(findNodes(idleTree, (n) => n.props.testID === "mobile-assistant-thinking-orb").length, 0);
            assert.equal(rtState.loopCalls, 0);
            host.reset();
          }
        }
      }

      // Offscreen / background / reduced-motion: zero elapsed interval timers & zero Reanimated entering when reduced-motion
      const origSetInterval = globalThis.setInterval;
      let intervalCount = 0;
      (globalThis as { setInterval: typeof setInterval }).setInterval = ((...args: Parameters<typeof setInterval>) => {
        intervalCount += 1;
        return origSetInterval(...args);
      }) as typeof setInterval;
      try {
        for (const mode of ["blurred", "background", "reduced"] as const) {
          resetRuntimeState();
          host.reset();
          host.setDark(true);
          if (mode === "blurred") rtState.focused = false;
          if (mode === "background") rtState.appState = "background";
          if (mode === "reduced") rtState.reducedMotion = true;
          intervalCount = 0;
          storeMod.useSettings.setState({ mobileUiV3: true, textScale: 1.0, server: "https://pocket.example.com", assistantCustomName: "小羊" });
          assistantMod.useAssistant.setState({
            loaded: true,
            busy: true,
            busyLabel: "正在思考",
            error: null,
            items: [{ id: "u1", role: "user", text: "hi", ts: 1000 }],
          });
          let tree = host.render(RenderScreen, {});
          host.flushEffects();
          if (mode === "reduced") {
            for (const cb of rtState.motionListeners) cb(true);
            tree = host.render(RenderScreen, {});
            const orb = findNodes(tree, (n) => n.props.testID === "mobile-assistant-thinking-orb")[0];
            assert.ok(orb);
            assert.equal(orb.tag, "View", "reduced-motion must render plain View with zero Reanimated entering fade");
          } else {
            assert.equal(intervalCount, 0, `${mode}: offscreen/background must NOT schedule elapsed setInterval`);
          }
          host.reset();
        }
      } finally {
        globalThis.setInterval = origSetInterval;
      }

      // Confirm HarnessAvatar corner status badge in MobileSessionRow was NOT removed
      const RenderRow = sessionRowMod.MobileSessionRow as unknown as (props: Record<string, unknown>) => unknown;
      host.reset();
      host.setDark(false);
      const rowTree = host.render(RenderRow, {
        agent: { key: "h1/a1", deviceId: "h1", source: "hc", localId: "a1", harness: "claude", status: "working", isShell: false, updatedAt: 1000 },
        online: true,
        palette: makePalette(false),
        avatar: createElement("HarnessAvatar", { harness: "claude", size: 34 }),
        onPress: () => {},
      });
      assert.equal(findNodes(rowTree, (n) => n.tag === "HarnessAvatar").length, 1);
      const cornerDots = findNodes(rowTree, (n) => {
        const raw = n.props.style;
        const st = (Array.isArray(raw) ? Object.assign({}, ...raw.filter(Boolean)) : raw) as Record<string, unknown> | undefined;
        return Boolean(st && st.position === "absolute" && st.width === 10 && st.height === 10);
      });
      assert.equal(cornerDots.length, 1, "tool corner status badge on HarnessAvatar must remain intact");
    } finally {
      host.reset();
      storeMod.useSettings.setState({ mobileUiV3: false, textScale: 1.0 });
      assistantMod.useAssistant.setState({ loaded: false, busy: false, busyLabel: null, items: [] });
    }
  });
});
