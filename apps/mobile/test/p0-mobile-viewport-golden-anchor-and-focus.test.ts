/**
 * Permanent P0 regression & real-browser geometry suite for Track 8 (`IMG_0377.jpg` fix):
 * Mobile Natural Bottom-Anchored ChatUI Flow + Compact Tool Row JSON Hygiene + Unified Live Footer.
 *
 * 1. Pure state machine unit, adversarial & 200-trial seeded PBT (`chatViewportAnchor.ts`).
 * 2. Compact tool trace formatting & zero raw JSON leakage (`mobileCompanion.ts`).
 * 3. Line-by-line real RN `FlatList`/`FlashList` prop, drag-yield, 「到最新」 capsule,
 *    send-blur keyboard dismissal, unified live footer & protected-contract verification
 *    across `(tabs)/index.tsx`, `components/chat.tsx`, and `components/detail.tsx`.
 * 4. Real Headless Chrome `390x844` Light & Dark DOM geometry acceptance test loading the
 *    live production `chatViewportAnchor.ts` and `mobileCompanion.ts` modules over localhost
 *    HTTP + CDP (`--mute-audio`, full exit drain, retried temp-profile cleanup, 0 `ENOTEMPTY`).
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { AssistantItem } from "@herdr-pocket/protocol";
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
  nodeChildProcess,
  nodeFs,
  nodeHttp,
  nodeOs,
  nodePath,
  readMobileModuleAsJs,
  type NodeChildProcLike,
} from "./_tsxRenderHelper.mjs";

import {
  MOBILE_CHAT_BOTTOM_OFFSET_THRESHOLD_PX,
  MOBILE_CHAT_JUMP_LATEST_SHOW_OFFSET_PX,
  MOBILE_CHAT_MAX_BOTTOM_PAD_PX,
  MOBILE_CHAT_SCROLL_OVERFLOW_EPSILON_PX,
  createChatScrollDragProps,
  createChatScrollFlowState,
  reduceChatMomentumBegin,
  reduceChatScrollBeginDrag,
  reduceChatScrollEndDrag,
  reduceChatScrollMetrics,
  reduceChatVisibilityHidden,
  resolveJumpToLatestAction,
  resolveSendScrollAction,
  shouldAutoFollowOnContentGrowth,
} from "../src/lib/chatViewportAnchor.ts";
import {
  MOBILE_TOOL_COMPACT_PREVIEW_MAX_CHARS,
  buildMobileInterleavedTraceTimeline,
  formatMobileToolCompactPreview,
  resolveMobileExecLivePresentation,
  sanitizeMobileToolCompactTitle,
  type MobileTraceStepInput,
} from "../src/lib/mobileCompanion.ts";

const { spawn, spawnSync } = nodeChildProcess;
const fs = nodeFs;
const { createServer } = nodeHttp;
const { tmpdir } = nodeOs;
const path = nodePath;
type NodeChildProc = NodeChildProcLike;

const textDecoder = new TextDecoder();

const HOST_KEY = "__HP_MOBILE_T8_FLOW_HOST__";
const WARM_KEY = "__HP_MOBILE_T8_FLOW_WARM__";
const host = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;
(globalThis as Record<string, unknown>)[WARM_KEY] = new Map<string, string>();
let blurCount = 0;
let focusCount = 0;
let keyboardDismissCount = 0;
(globalThis as Record<string, unknown>).__HP_MOBILE_T8_BLUR__ = () => {
  blurCount += 1;
};
(globalThis as Record<string, unknown>).__HP_MOBILE_T8_FOCUS__ = () => {
  focusCount += 1;
};
(globalThis as Record<string, unknown>).__HP_MOBILE_T8_KB_DISMISS__ = () => {
  keyboardDismissCount += 1;
};

installMobileTsxHooks({
  namespace: "hp-t8-flow",
  resolveOverride(specifier) {
    if (specifier.endsWith("modules/pocket-native")) {
      return { url: "virtual-hp-t8-flow:pocket-native", shortCircuit: true };
    }
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "pocket-native": "export const PocketNative = null; export const PocketAnimatedImageView = null;",
    "@react-native-async-storage/async-storage": `
      export default {
        async getItem(k) { return globalThis.${WARM_KEY}.get(k) ?? null; },
        async setItem(k, v) { globalThis.${WARM_KEY}.set(k, v); },
        async removeItem(k) { globalThis.${WARM_KEY}.delete(k); },
      };
    `,
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const ScrollView = makeHost("ScrollView");
      export const Pressable = makeHost("Pressable");
      export const RefreshControl = makeHost("RefreshControl");
      export function TextInput(props) {
        if (props?.ref && typeof props.ref === "object") {
          props.ref.current = {
            blur: () => globalThis.__HP_MOBILE_T8_BLUR__(),
            focus: () => globalThis.__HP_MOBILE_T8_FOCUS__(),
          };
        }
        return createElement("TextInput", props, props?.children);
      }
      export const Image = makeHost("Image");
      export const ActivityIndicator = makeHost("ActivityIndicator");
      export function FlatList(props) {
        if (props?.ref && typeof props.ref === "object") {
          props.ref.current = { scrollToOffset() {} };
        }
        const header = typeof props.ListHeaderComponent === "function" ? props.ListHeaderComponent() : props.ListHeaderComponent;
        const rows = Array.isArray(props.data) && typeof props.renderItem === "function"
          ? props.data.map((item, index) => props.renderItem({ item, index, separators: {} }))
          : [];
        return createElement("FlatList", props, [header, ...rows]);
      }
      export const Animated = {
        View: makeHost("AnimatedView"),
        Text: makeHost("AnimatedText"),
        Value: class { constructor(v) { this._v = v; } interpolate() { return 0; } setValue(v) { this._v = v; } },
        timing: () => ({ start(cb) { cb?.({ finished: true }); }, stop() {} }),
        loop: () => ({ start() {}, stop() {} }),
        sequence: () => ({ start() {}, stop() {} }),
        parallel: () => ({ start() {}, stop() {} }),
        spring: () => ({ start() {}, stop() {} }),
      };
      export const Easing = { inOut: (x) => x, ease: (t) => t, linear: (t) => t, bezier: () => (t) => t };
      export const Keyboard = { dismiss() { globalThis.__HP_MOBILE_T8_KB_DISMISS__(); }, addListener() { return { remove() {} }; } };
      export const Platform = { OS: "ios", Version: 18, select: (m) => m.ios ?? m.default, constants: {} };
      export const AppState = { currentState: "active", addEventListener() { return { remove() {} }; } };
      export const AccessibilityInfo = { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) };
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s, flatten: (s) => s };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
      export function useWindowDimensions() { return { width: 390, height: 844, scale: 3, fontScale: 1 }; }
      export const Linking = { openURL: async () => true, canOpenURL: async () => true };
      export const PermissionsAndroid = { PERMISSIONS: { RECORD_AUDIO: "RECORD_AUDIO" }, RESULTS: { GRANTED: "granted" }, request: async () => "granted" };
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
    "expo-clipboard": `export async function setStringAsync() {} export async function getStringAsync() { return ""; }`,
    "expo-haptics": `export async function selectionAsync() {} export async function impactAsync() {}`,
    "expo-linking": `export function openURL() { return Promise.resolve(true); } export function addEventListener() { return { remove() {} }; } export async function getInitialURL() { return null; }`,
    "expo-constants": `export default { expoConfig: { version: "0.3.46-beta.2" }, nativeAppVersion: "0.3.46-beta.2" };`,
    "expo-secure-store": `export async function getItemAsync() { return "mobile-t8-token"; } export async function setItemAsync() {} export async function deleteItemAsync() {}`,
    "expo-crypto": `export async function getRandomBytesAsync(n) { return new Uint8Array(n); } export async function digestStringAsync() { return "0".repeat(64); } export const CryptoDigestAlgorithm = { SHA256: "SHA-256" };`,
    expo: `export function requireOptionalNativeModule() { return null; } export function requireNativeView() { return null; }`,
    "expo-router": `
      export const router = { push() {}, replace() {}, back() {}, canGoBack() { return false; } };
      export function useFocusEffect() {}
      export function useIsFocused() { return true; }
      export function useLocalSearchParams() { return {}; }
    `,
    "react-native-reanimated": `
      import { createElement } from "react";
      export const FadeIn = { duration: () => ({}) };
      export const Easing = { bezier: () => (t) => t };
      export default { View: (props) => createElement("ReanimatedView", props, props?.children) };
    `,
    "../../components/ui": `
      import { createElement } from "react";
      export function Card(props) { return createElement("Card", props, props?.children); }
      export function HarnessAvatar(props) { return createElement("HarnessAvatar", props); }
      export function IconTile(props) { return createElement("IconTile", props); }
      export function PageBackground(props) { return createElement("PageBackground", props, props?.children); }
      export function PocketToast(props) { return props?.visible ? createElement("PocketToast", props, props?.message) : null; }
      export function SendPill(props) { return createElement("SendPill", props); }
    `,
    "../../components/MobileLightboxModal": `
      import { createElement } from "react";
      export function MobileLightboxModal(props) { return createElement("MobileLightboxModal", props); }
    `,
    "../../components/icons": `
      import { createElement } from "react";
      export function CuteIcon(props) { return createElement("CuteIcon", props); }
    `,
    "../../components/MobileLivingCompanion": `
      import { createElement } from "react";
      export function CompanionPickerSheet() { return null; }
      export function MobileLivingCompanion(props) { return createElement("MobileLivingCompanion", props); }
    `,
    "../../components/MobileCalendarTab": `
      import { createElement } from "react";
      export function MobileCalendarTab(props) { return createElement("MobileCalendarTab", props); }
    `,
    "../../components/MobileTeaHouseView": `
      import { createElement } from "react";
      export function MobileTeaHouseView(props) { return createElement("MobileTeaHouseView", props); }
    `,
    "../../components/agents": `export function openAgent() {}`,
    "../../components/chat": `export function mdStyles() { return {}; }`,
    "../../components/md": `
      import { createElement } from "react";
      export function Md(props) { return createElement("Md", props, props?.children); }
    `,
    "../../components/MobileTextSelectModal": `export function MobileTextSelectModal() { return null; }`,
    "../../components/CallScreen": `export function CallBar() { return null; } export function CallScreen() { return null; }`,
    "../../components/notice": `
      import { createElement } from "react";
      export function AgentLink(props) { return createElement("AgentLink", props); }
      export function MobileInlineExtras(props) { return createElement("MobileInlineExtras", props); }
      export function NoticeBubble(props) { return createElement("NoticeBubble", props); }
      export function NoticeIcon(props) { return createElement("NoticeIcon", props); }
      export function noticeLook() { return { bg: "#fff", border: "#eee", fg: "#111" }; }
    `,
    "../../components/reminders": `export function RemindersSheet() { return null; }`,
    "../../components/PocketKeyboardAvoidingView": `
      import { createElement } from "react";
      export function PocketKeyboardAvoidingView(props) { return createElement("PocketKeyboardAvoidingView", props, props?.children); }
    `,
    "../../components/pocket": `
      import { createElement } from "react";
      export function PocketButton(props) { return createElement("PocketButton", props, props?.children); }
    `,
    "../../lib/voice": `
      export function dismissCallMessage() {}
      export async function startCall() {}
      export function useVoice(sel) {
        const s = { phase: "idle", error: null, message: null, transcript: "", reply: "" };
        return sel ? sel(s) : s;
      }
    `,
    "../../lib/teaHouse": `
      export function useTeaHouse(sel) {
        const s = { totalUnread: 0, enabled: false };
        return sel ? sel(s) : s;
      }
    `,
    "../../lib/relay": `export async function pingNow() {}`,
    "../../lib/attach": `export function canPickImages() { return true; } export async function pickImages() { return []; }`,
    "../../lib/useKeyboardState": `
      export function bumpKeyboardShowSeq() {}
      export function useKeyboardState() { return { visible: false, height: 0, showSeq: 0 }; }
    `,
    "../../theme/theme": `
      import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}";
      export function usePalette() { return makePalette(globalThis.${HOST_KEY}.isDark()); }
    `,
  },
});

const { useSettings } = await import("../src/lib/store.ts");
const { useAssistant, useAssistantDraft } = await import("../src/lib/assistant.ts");
const { space } = await import("../src/theme/tokens.ts");
const { default: AssistantScreen } = await import("../src/app/(tabs)/index.tsx");

function decodeBase64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function makeSeededPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function findSystemChrome(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter((x): x is string => Boolean(x));
  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 1. Natural Bottom-Anchored Chat Flow State Machine (Unit + Adversarial + PBT)
// ---------------------------------------------------------------------------

describe("P0 Mobile Natural ChatUI Flow: chatViewportAnchor scroll state machine", () => {
  test("named thresholds are bounded, initial state sticks to bottom with zero giant spacer, and adversarial metrics sanitize safely", () => {
    assert.ok(MOBILE_CHAT_BOTTOM_OFFSET_THRESHOLD_PX > 0 && MOBILE_CHAT_BOTTOM_OFFSET_THRESHOLD_PX <= 64);
    assert.ok(MOBILE_CHAT_JUMP_LATEST_SHOW_OFFSET_PX > MOBILE_CHAT_BOTTOM_OFFSET_THRESHOLD_PX);
    assert.ok(MOBILE_CHAT_SCROLL_OVERFLOW_EPSILON_PX > 0 && MOBILE_CHAT_SCROLL_OVERFLOW_EPSILON_PX <= 48);
    assert.ok(MOBILE_CHAT_MAX_BOTTOM_PAD_PX > 0 && MOBILE_CHAT_MAX_BOTTOM_PAD_PX <= 16);

    const init = createChatScrollFlowState();
    assert.equal(init.stickToBottom, true);
    assert.equal(init.dragging, false);
    assert.equal(init.scrollOffsetY, 0);
    assert.equal(init.showJumpToLatest, false);
    assert.equal(shouldAutoFollowOnContentGrowth(init), false, "at offset 0 inverted list needs 0 programmatic scroll");

    // Adversarial NaN / Infinity / negative values must never poison state
    const bad = reduceChatScrollMetrics(init, {
      offsetY: Number.NaN,
      contentHeight: -999,
      viewportHeight: Number.POSITIVE_INFINITY,
    });
    assert.equal(bad.scrollOffsetY, 0);
    assert.equal(bad.contentHeight, 0);
    assert.equal(bad.viewportHeight, 0);
    assert.equal(bad.showJumpToLatest, false);
  });

  test("send while already at bottom executes 0 scroll jump; send while reading older history glides smoothly back to offset 0", () => {
    // A. Already at bottom -> 0 jump
    let state = createChatScrollFlowState();
    state = reduceChatScrollMetrics(state, { offsetY: 0, contentHeight: 2400, viewportHeight: 680 });
    const atBottomSend = resolveSendScrollAction(state);
    assert.equal(atBottomSend.shouldScrollToBottom, false, "already at bottom must NOT call scrollToOffset (0 jump)");
    assert.equal(atBottomSend.animated, false);
    assert.equal(atBottomSend.nextState.stickToBottom, true);
    assert.equal(atBottomSend.nextState.showJumpToLatest, false);

    // B. Scrolled up reading older history -> show 「到最新」, then send smoothly returns animated:true
    state = reduceChatScrollBeginDrag(state);
    assert.equal(state.stickToBottom, false, "touch-down must immediately yield auto-follow");
    assert.equal(state.dragging, true);

    state = reduceChatScrollMetrics(state, { offsetY: 420, contentHeight: 2400, viewportHeight: 680 });
    state = reduceChatScrollEndDrag(state, { offsetY: 420, contentHeight: 2400, viewportHeight: 680 });
    assert.equal(state.dragging, false);
    assert.equal(state.stickToBottom, false);
    assert.equal(state.showJumpToLatest, true, "scrolling up past threshold on overflowing list must show 到最新 capsule");

    const awaySend = resolveSendScrollAction(state);
    assert.equal(awaySend.shouldScrollToBottom, true, "sending while away from bottom must return to newest");
    assert.equal(awaySend.animated, true, "returning to bottom on send must be gently animated");
    assert.equal(awaySend.nextState.stickToBottom, true);
    assert.equal(awaySend.nextState.showJumpToLatest, false);
  });

  test("drag yield never hijacks scroll across 100 streaming content growths, short threads never flicker 到最新, and JumpToLatest restores bottom", () => {
    // Short thread (content fits viewport): rubber-band overscroll must NOT flicker 到最新
    let shortState = createChatScrollFlowState();
    shortState = reduceChatScrollBeginDrag(shortState);
    shortState = reduceChatScrollMetrics(shortState, {
      offsetY: MOBILE_CHAT_JUMP_LATEST_SHOW_OFFSET_PX + 20,
      contentHeight: 320,
      viewportHeight: 680,
    });
    assert.equal(shortState.showJumpToLatest, false, "non-overflowing short conversation must not show 到最新 capsule");

    // Overflowing thread: manual drag immediately yields and 100 streaming growths never hijack scroll
    let longState = createChatScrollFlowState();
    longState = reduceChatScrollMetrics(longState, { offsetY: 0, contentHeight: 3200, viewportHeight: 680 });

    let dragStarted = false;
    let momentumStarted = false;
    let dragEnded = false;
    const dragProps = createChatScrollDragProps<{ y: number }>({
      onBeginDrag: () => {
        dragStarted = true;
        longState = reduceChatScrollBeginDrag(longState);
      },
      onMomentumBegin: () => {
        momentumStarted = true;
        longState = reduceChatMomentumBegin(longState);
      },
      onEndDrag: (ev) => {
        dragEnded = true;
        longState = reduceChatScrollEndDrag(longState, { offsetY: ev.y });
      },
      onMomentumEnd: (ev) => {
        longState = reduceChatScrollEndDrag(longState, { offsetY: ev.y });
      },
    });

    dragProps.onScrollBeginDrag();
    assert.equal(dragStarted, true);
    assert.equal(longState.stickToBottom, false);
    dragProps.onMomentumScrollBegin?.();
    assert.equal(momentumStarted, true);
    dragProps.onScrollEndDrag?.({ y: 540 });
    assert.equal(dragEnded, true);
    assert.equal(longState.dragging, false);
    assert.equal(longState.stickToBottom, false);
    assert.equal(longState.showJumpToLatest, true);

    for (let chunk = 1; chunk <= 100; chunk += 1) {
      longState = reduceChatScrollMetrics(longState, {
        offsetY: longState.scrollOffsetY,
        contentHeight: 3200 + chunk * 28,
      });
      assert.equal(longState.stickToBottom, false, `chunk ${chunk}: streaming must NEVER hijack stickToBottom`);
      assert.equal(shouldAutoFollowOnContentGrowth(longState), false, `chunk ${chunk}: must NEVER auto-scroll away from user`);
      assert.equal(longState.showJumpToLatest, true, `chunk ${chunk}: 到最新 capsule must remain available`);
    }

    // One-tap 「到最新」 capsule cleanly restores bottom auto-follow
    const jump = resolveJumpToLatestAction(longState);
    assert.equal(jump.offset, 0);
    assert.equal(jump.animated, true);
    assert.equal(jump.nextState.stickToBottom, true);
    assert.equal(jump.nextState.dragging, false);
    assert.equal(jump.nextState.showJumpToLatest, false);

    // Slight sub-threshold displacement while stuck to bottom settles cleanly on growth
    const displaced = reduceChatScrollMetrics(jump.nextState, { offsetY: 18, contentHeight: 6100, viewportHeight: 680 });
    assert.equal(displaced.stickToBottom, true);
    assert.equal(displaced.scrollingToBottom, false);
    assert.equal(shouldAutoFollowOnContentGrowth(displaced), true);
  });

  test("[P1-1 & P2-2] animated glide back to bottom (710 -> 400 -> 120 -> 0) never flickers 到最新 or teleports on content growth, and hidden layout (height=0) never poisons state", () => {
    // 1. Scrolled up at 800px on overflowing conversation
    let state = createChatScrollFlowState();
    state = reduceChatScrollBeginDrag(state);
    state = reduceChatScrollMetrics(state, { offsetY: 800, contentHeight: 3600, viewportHeight: 680 });
    state = reduceChatScrollEndDrag(state, { offsetY: 800, contentHeight: 3600, viewportHeight: 680 });
    assert.equal(state.showJumpToLatest, true);
    assert.equal(state.scrollingToBottom, false);

    // 2. Tap 「到最新」 -> launches smooth animated glide
    const jump = resolveJumpToLatestAction(state);
    state = jump.nextState;
    assert.equal(jump.offset, 0);
    assert.equal(jump.animated, true);
    assert.equal(state.scrollingToBottom, true);
    assert.equal(state.showJumpToLatest, false);

    // 3. Intermediate scroll frames (710 -> 400 -> 120) interleaved with streaming content growth
    for (const [idx, midOffset] of [710, 400, 120].entries()) {
      state = reduceChatScrollMetrics(state, { offsetY: midOffset, contentHeight: 3600 + (idx + 1) * 44, viewportHeight: 680 });
      assert.equal(state.scrollingToBottom, true, `offset ${midOffset}: glide must remain active`);
      assert.equal(state.showJumpToLatest, false, `offset ${midOffset}: 到最新 capsule must NOT flicker mid-glide`);
      assert.equal(
        shouldAutoFollowOnContentGrowth(state),
        false,
        `offset ${midOffset}: onContentSizeChange must NOT abort animated glide with animated:false teleport`,
      );
    }

    // 4. Arrival within bottom threshold clears scrollingToBottom cleanly
    state = reduceChatScrollMetrics(state, { offsetY: 0, contentHeight: 3780, viewportHeight: 680 });
    assert.equal(state.scrollingToBottom, false);
    assert.equal(state.stickToBottom, true);
    assert.equal(state.showJumpToLatest, false);

    // 5. Same invariant when sending while scrolled away at 760px, plus user touch-cancel mid-glide
    state = reduceChatScrollBeginDrag(state);
    state = reduceChatScrollMetrics(state, { offsetY: 760, contentHeight: 3780, viewportHeight: 680 });
    state = reduceChatScrollEndDrag(state, { offsetY: 760, contentHeight: 3780, viewportHeight: 680 });
    const awaySend = resolveSendScrollAction(state);
    assert.equal(awaySend.shouldScrollToBottom, true);
    assert.equal(awaySend.animated, true);
    state = awaySend.nextState;
    assert.equal(state.scrollingToBottom, true);
    state = reduceChatScrollMetrics(state, { offsetY: 520, contentHeight: 3820, viewportHeight: 680 });
    assert.equal(state.showJumpToLatest, false);
    assert.equal(shouldAutoFollowOnContentGrowth(state), false);

    // Mid-glide user drag immediately cancels glide and restores drag ownership
    state = reduceChatScrollBeginDrag(state);
    assert.equal(state.scrollingToBottom, false);
    assert.equal(state.dragging, true);
    assert.equal(state.stickToBottom, false);

    // 6. [P2-2] Tab hide (`chatVisible=false`) clears stranded dragging flag; `display:none` layout (`height=0`) preserves viewportHeight
    let hiddenShort = createChatScrollFlowState();
    hiddenShort = reduceChatScrollMetrics(hiddenShort, { offsetY: 0, contentHeight: 320, viewportHeight: 680 });
    hiddenShort = reduceChatScrollBeginDrag(hiddenShort);
    assert.equal(hiddenShort.dragging, true);
    hiddenShort = reduceChatScrollMetrics(hiddenShort, { offsetY: 88, contentHeight: 320, viewportHeight: 0 });
    assert.equal(hiddenShort.viewportHeight, 680, "non-positive hidden layout height must NOT overwrite positive viewportHeight");
    assert.equal(hiddenShort.showJumpToLatest, false, "short thread must still hide 到最新 after ignored height=0 layout");
    hiddenShort = reduceChatVisibilityHidden(hiddenShort);
    assert.equal(hiddenShort.dragging, false, "tab blur must clear stranded dragging flag");
    assert.equal(hiddenShort.scrollingToBottom, false);

    // 7. shouldAutoFollowOnContentGrowth NEVER fires beyond MOBILE_CHAT_BOTTOM_OFFSET_THRESHOLD_PX
    const farStuck = {
      ...createChatScrollFlowState(),
      stickToBottom: true,
      dragging: false,
      scrollingToBottom: false,
      scrollOffsetY: MOBILE_CHAT_BOTTOM_OFFSET_THRESHOLD_PX + 1,
    };
    assert.equal(shouldAutoFollowOnContentGrowth(farStuck), false, "must never hard-teleport across large offset");
  });

  test("seeded 200-trial PBT enforces universal drag-yield, jump-capsule, and send-scroll invariants", () => {
    const rand = makeSeededPrng(0x20260846);
    for (let trial = 0; trial < 200; trial += 1) {
      let state = createChatScrollFlowState();
      const vpH = Math.round(420 + rand() * 520);
      const overflow = rand() > 0.25;
      const contentH = overflow
        ? vpH + MOBILE_CHAT_SCROLL_OVERFLOW_EPSILON_PX + Math.round(40 + rand() * 4000)
        : Math.max(80, vpH - Math.round(rand() * 200));
      const offsetY = Math.round(rand() * 1400);

      state = reduceChatScrollBeginDrag(state);
      assert.equal(state.stickToBottom, false);
      state = reduceChatScrollMetrics(state, { offsetY, contentHeight: contentH, viewportHeight: vpH });
      state = reduceChatScrollEndDrag(state, { offsetY, contentHeight: contentH, viewportHeight: vpH });

      const expectedAtBottom = offsetY <= MOBILE_CHAT_BOTTOM_OFFSET_THRESHOLD_PX;
      assert.equal(state.stickToBottom, expectedAtBottom);
      assert.equal(state.dragging, false);
      const expectedShowJump =
        !expectedAtBottom &&
        overflow &&
        offsetY >= MOBILE_CHAT_JUMP_LATEST_SHOW_OFFSET_PX;
      assert.equal(state.showJumpToLatest, expectedShowJump);

      if (!expectedAtBottom) {
        assert.equal(shouldAutoFollowOnContentGrowth(state), false);
      }

      const sendAction = resolveSendScrollAction(state);
      assert.equal(sendAction.shouldScrollToBottom, !expectedAtBottom);
      assert.equal(sendAction.animated, !expectedAtBottom);
      assert.equal(sendAction.nextState.stickToBottom, true);
      assert.equal(sendAction.nextState.showJumpToLatest, false);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Compact Tool Row Hygiene: Zero Raw `· 参数: {"...` JSON Noise (`IMG_0377`)
// ---------------------------------------------------------------------------

describe("P0 Mobile Tool Trace Hygiene: zero raw JSON parameters on compact rows, full details preserved on expand", () => {
  test("strips raw Relay `参数: {...}` JSON and noisy URL dumps on compact rows while preserving fullText for tap-to-expand", () => {
    assert.ok(MOBILE_TOOL_COMPACT_PREVIEW_MAX_CHARS >= 32 && MOBILE_TOOL_COMPACT_PREVIEW_MAX_CHARS <= 64);

    // Exact IMG_0377.jpg Relay tool trace steps
    const img0377Steps: MobileTraceStepInput[] = [
      {
        id: "t1",
        title: "搜索了「site:linux.do/c/news/34 」",
        kind: "search",
        status: "done",
        detail:
          '参数: {"query":"site:linux.do/c/news/34","limit":10}\n结果: 搜索源：tavily | 关键词：site:linux.do/c/news/34 1. Linux.do 前沿快讯 URL: https://linux.do/t/topic/1',
      },
      {
        id: "t2",
        title: '搜索了「site:linux.do "前沿快讯" ("D」',
        kind: "search",
        status: "done",
        detail: '参数: {"query":"site:linux.do \\"前沿快讯\\" (\\"D\\")"}',
      },
      {
        id: "t3",
        title: "查阅了公开网页",
        kind: "browser",
        status: "done",
        detail: '参数: {"url":"https://linux.do/t/topic/99"}\n结果: URL: https://linux.do/t/topic/99 HTTP 200 --- 页面正文',
      },
      {
        id: "t4",
        title: "添加日历提醒",
        kind: "schedule",
        status: "done",
        detail: '参数: {"title":"明早10点发版","time":"10:00"}\n结果: 已添加日历提醒',
      },
      {
        id: "t5",
        title: "联网搜索 · 最新发布",
        kind: "search",
        status: "done",
        detail: "找到 3 条结果",
      },
      {
        id: "t6",
        title: '搜索了「linux.do 前沿快讯」 · 参数: {"query":"linux.do 前沿快讯"}',
        kind: "search",
        status: "done",
        detail: '结果: {"ok":true,"hits":[{"title":"a"}]}',
      },
    ];

    const timeline = buildMobileInterleavedTraceTimeline({
      steps: [],
      traceSteps: img0377Steps,
      isTurnActive: true,
    });

    assert.equal(timeline.entries.length, 6);

    // Check EVERY compact row for ZERO raw parameter/JSON leakage while preserving full expandable detail
    for (const entry of timeline.entries) {
      const compactLine = entry.preview ? `${entry.title} · ${entry.preview}` : entry.title;
      assert.equal(compactLine.includes("参数:"), false, `compact line must NOT leak 参数:: ${compactLine}`);
      assert.equal(compactLine.includes('{"'), false, `compact line must NOT leak raw JSON: ${compactLine}`);
      assert.equal(compactLine.includes('"query"'), false, `compact line must NOT leak JSON keys: ${compactLine}`);
      assert.equal(entry.expandable, true, `entry ${entry.id} must remain expandable for full parameter/result inspection`);
      assert.ok(entry.fullText.length > 0, `entry ${entry.id} must preserve fullText`);
    }

    // Specific expected outputs
    assert.equal(timeline.entries[0]?.title, "搜索了「site:linux.do/c/news/34」", "must trim stray space before 」");
    assert.equal(timeline.entries[0]?.preview, "", "noisy tavily/URL search dump must stay inside expandable fullText");
    assert.ok(timeline.entries[0]?.fullText.includes('参数: {"query":"site:linux.do/c/news/34"'), "fullText keeps raw args");

    assert.equal(timeline.entries[1]?.preview, "");
    assert.equal(timeline.entries[2]?.preview, "");
    assert.equal(timeline.entries[3]?.preview, "已添加日历提醒", "clean concise result prose still surfaces cleanly");
    assert.equal(timeline.entries[4]?.preview, "找到 3 条结果", "clean direct summary detail preserved");
    assert.equal(timeline.entries[5]?.title, "搜索了「linux.do 前沿快讯」", "inline · 参数: suffix stripped from title");
    assert.equal(timeline.entries[5]?.preview, "", "JSON object inside 结果: suppressed from compact row");

    // Direct helper edge cases
    assert.equal(formatMobileToolCompactPreview('{"a":1,"b":2}'), "");
    assert.equal(formatMobileToolCompactPreview('[{"id":1}]'), "");
    assert.equal(formatMobileToolCompactPreview("出错：请求超时"), "出错：请求超时");
    assert.equal(sanitizeMobileToolCompactTitle("搜索了「推特新闻」"), "搜索了「推特新闻」");

    // [P1-3] Multiline pretty-printed JSON with Chinese keys, array items, closing braces, and truncated blocks
    const multilinePrettyParamsOnly = [
      "参数: {",
      '  "cmd": "pnpm test",',
      '  "查询": "测试",',
      '  "tags": [',
      '    "v1",',
      '    "v2"',
      "  ]",
      "}",
    ].join("\n");
    assert.equal(formatMobileToolCompactPreview(multilinePrettyParamsOnly, "运行命令"), "");

    const multilinePrettyParamsWithHumanResult = `${multilinePrettyParamsOnly}\n结果: 已更新 3 条记录`;
    assert.equal(formatMobileToolCompactPreview(multilinePrettyParamsWithHumanResult, "运行命令"), "已更新 3 条记录");

    const multilinePrettyJsonResult = [
      "结果: {",
      '  "状态": "成功",',
      '  "版本": [',
      '    "v1"',
      "  ]",
      "}",
    ].join("\n");
    assert.equal(formatMobileToolCompactPreview(multilinePrettyJsonResult, "查询接口"), "");

    // Orphan JSON lines (e.g. clipped middle/tail fragments) must also be rejected
    assert.equal(formatMobileToolCompactPreview("}"), "");
    assert.equal(formatMobileToolCompactPreview("],"), "");
    assert.equal(formatMobileToolCompactPreview('"查询": "测试",'), "");
    assert.equal(formatMobileToolCompactPreview('"v1"'), "");
    assert.equal(formatMobileToolCompactPreview("42,"), "");

    // Truncated multiline params followed by explicit `结果:` still surfaces clean human result
    const truncatedParamsThenResult = '参数: {\n  "查询": "超长截断内容…\n结果: 校验全部通过';
    assert.equal(formatMobileToolCompactPreview(truncatedParamsThenResult, "运行检查"), "校验全部通过");

    // [P2-1] Space-separated `参数:` and array payloads in tool titles leave zero trailing `参数:` or `[`
    assert.equal(sanitizeMobileToolCompactTitle('搜索了「新闻」 参数: {"query":"x"}'), "搜索了「新闻」");
    assert.equal(sanitizeMobileToolCompactTitle('调用接口 [{"id":1}]'), "调用接口");
    assert.equal(sanitizeMobileToolCompactTitle('执行查询 {"查询":"测试"}'), "执行查询");
  });

  test("[P1-2] resolveMobileExecLivePresentation guarantees <= 1 live thinking row and <= 1 spinner across all 6 live/settled states", () => {
    // 1. 4 done tools + 1 running thinking (open): elapsed goes inline on running thinking row, footer hidden (1 spinner total!)
    const runningThinkingOpen = resolveMobileExecLivePresentation({
      isLive: true,
      open: true,
      settledCollapsed: false,
      hasRunningThinking: true,
      hasRunningTool: false,
    });
    assert.deepEqual(runningThinkingOpen, {
      inlineElapsedOnRunningThinking: true,
      showFooter: false,
      footerUsesSpinner: false,
    });

    // 2. 4 done tools + 1 running thinking (user collapsed): footer shows single spinner + elapsed
    const runningThinkingCollapsed = resolveMobileExecLivePresentation({
      isLive: true,
      open: false,
      settledCollapsed: false,
      hasRunningThinking: true,
      hasRunningTool: false,
    });
    assert.deepEqual(runningThinkingCollapsed, {
      inlineElapsedOnRunningThinking: false,
      showFooter: true,
      footerUsesSpinner: true,
    });

    // 3. Running tool (open): tool row owns the single spinner, footer uses static wrench-outline (0 dual spinners!)
    const runningToolOpen = resolveMobileExecLivePresentation({
      isLive: true,
      open: true,
      settledCollapsed: false,
      hasRunningThinking: false,
      hasRunningTool: true,
    });
    assert.deepEqual(runningToolOpen, {
      inlineElapsedOnRunningThinking: false,
      showFooter: true,
      footerUsesSpinner: false,
    });

    // 4. Inter-step planning gap (no running tool, no running thinking): footer shows single spinner + unified status/elapsed
    const interStepGap = resolveMobileExecLivePresentation({
      isLive: true,
      open: true,
      settledCollapsed: false,
      hasRunningThinking: false,
      hasRunningTool: false,
    });
    assert.deepEqual(interStepGap, {
      inlineElapsedOnRunningThinking: false,
      showFooter: true,
      footerUsesSpinner: true,
    });

    // 5. Settled expanded & collapsed: 0 spinners
    assert.deepEqual(
      resolveMobileExecLivePresentation({
        isLive: false,
        open: true,
        settledCollapsed: false,
        hasRunningThinking: false,
        hasRunningTool: false,
      }),
      { inlineElapsedOnRunningThinking: false, showFooter: true, footerUsesSpinner: false },
    );
    assert.deepEqual(
      resolveMobileExecLivePresentation({
        isLive: false,
        open: false,
        settledCollapsed: true,
        hasRunningThinking: false,
        hasRunningTool: false,
      }),
      { inlineElapsedOnRunningThinking: false, showFooter: false, footerUsesSpinner: false },
    );
  });

  test("seeded 100-trial PBT guarantees zero raw JSON/params leak on compact tool rows across adversarial payloads", () => {
    const rand = makeSeededPrng(0x20260377);
    const paramPrefixes = ["参数:", "参数：", "入参:", "params:", "args:", "input:"];
    const noisyPayloads = [
      '{"query":"site:example.com","limit":10}',
      '{"url":"https://pocket.example.com/a","selector":".btn"}',
      '[{"id":"x","ok":true}]',
      '{"nested":{"deep":[1,2,3]}}',
    ];
    for (let i = 0; i < 100; i += 1) {
      const prefix = paramPrefixes[Math.floor(rand() * paramPrefixes.length)]!;
      const payload = noisyPayloads[Math.floor(rand() * noisyPayloads.length)]!;
      const cleanResult = rand() > 0.5 ? "结果: 已完成检查" : `结果: ${payload}`;
      const detail = `${prefix} ${payload}\n${cleanResult}`;
      const preview = formatMobileToolCompactPreview(detail, "执行检查");
      assert.equal(preview.includes("参数:"), false);
      assert.equal(preview.includes('{"'), false);
      assert.equal(preview.includes('[{"'), false);
      if (cleanResult.includes("已完成检查")) {
        assert.equal(preview, "已完成检查");
      } else {
        assert.equal(preview, "");
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Real Compiled <AssistantScreen /> RN FlatList Props, Drag-Yield, Send-Blur & Clean Tool Trace
// ---------------------------------------------------------------------------

describe("P0 Mobile Natural ChatUI Flow: real compiled <AssistantScreen /> FlatList, Composer & AssistantExecChain", () => {
  test("real rendered <AssistantScreen /> configures inverted FlatList with 0 bottom spacer & disabled MVCP, shows 到最新 on drag, blurs input on send, and renders clean compact tool rows + 1 live spinner", () => {
    const now = Date.now();
    const traceItem: AssistantItem = {
      id: "a-flow-live",
      ts: now - 5_000,
      role: "assistant",
      text: "",
      via: "text",
      thinking: "正在整理前沿快讯重点…",
      traceSteps: [
        {
          id: "st-1",
          title: "搜索了「site:linux.do/c/news/34 」",
          kind: "search",
          status: "done",
          detail: '参数: {"query":"site:linux.do/c/news/34","limit":10}\n结果: 搜索源：tavily | URL: https://linux.do/t/1',
        },
        {
          id: "st-2",
          title: "添加日历提醒",
          kind: "schedule",
          status: "done",
          detail: '参数: {"title":"明早10点发版"}\n结果: 已添加日历提醒',
        },
      ],
    };

    useSettings.setState({ server: "mock://demo", deviceId: "mobile-t8-render", textScale: 1 });
    useAssistantDraft.setState({ draft: "继续汇报进展", pictures: [] });
    useAssistant.setState({
      items: [
        { id: "u-flow-1", ts: now - 10_000, role: "user", text: "给我今天的新闻", via: "text" },
        traceItem,
      ],
      reminders: [],
      busy: true,
      busyLabel: "深度思考中",
      ready: true,
      loaded: true,
      error: null,
      teaHouseEnabled: false,
    });

    host.reset();
    host.setDark(false);
    blurCount = 0;
    focusCount = 0;
    keyboardDismissCount = 0;

    // 1. Real FlatList props: inverted=true, MVCP=undefined, compact paddingVertical, 0 giant spacer
    const tree = host.render(AssistantScreen);
    const flatList = findNodes(tree, (n) => n.tag === "FlatList")[0];
    assert.ok(flatList, "AssistantScreen must render real RN FlatList");
    assert.equal(flatList.props.inverted, true, "FlatList must remain inverted");
    assert.equal(
      flatList.props.maintainVisibleContentPosition,
      undefined,
      "FlatList maintainVisibleContentPosition must be undefined so native MVCP never fights scrollToOffset(0)",
    );
    const contentStyle = flattenStyle(flatList.props.contentContainerStyle);
    assert.equal(contentStyle.paddingVertical, space.md, "FlatList contentContainerStyle must use compact space.md padding");
    assert.equal(flatList.props.ListHeaderComponent, undefined, "ListHeaderComponent must contain 0 giant spacer when inline exec chain is live");
    assert.equal(typeof flatList.props.onScrollBeginDrag, "function", "scrollDragProps must wire onScrollBeginDrag");
    assert.equal(typeof flatList.props.onScrollEndDrag, "function", "scrollDragProps must wire onScrollEndDrag");

    // 2. Real drag + scroll upward on overflowing viewport reveals 「到最新」 capsule; tapping it hides capsule cleanly
    assert.equal(
      findNodes(tree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "到最新").length,
      0,
      "到最新 capsule must be hidden at offset 0",
    );
    (flatList.props.onLayout as (ev: { nativeEvent: { layout: { height: number } } }) => void)({
      nativeEvent: { layout: { height: 680 } },
    });
    (flatList.props.onContentSizeChange as (w: number, h: number) => void)(390, 2600);
    (flatList.props.onScrollBeginDrag as () => void)();
    (flatList.props.onScroll as (ev: { nativeEvent: { contentOffset: { y: number }; contentSize: { height: number }; layoutMeasurement: { height: number } } }) => void)({
      nativeEvent: { contentOffset: { y: 420 }, contentSize: { height: 2600 }, layoutMeasurement: { height: 680 } },
    });
    (flatList.props.onScrollEndDrag as (ev: { nativeEvent: { contentOffset: { y: number }; contentSize: { height: number }; layoutMeasurement: { height: number } } }) => void)({
      nativeEvent: { contentOffset: { y: 420 }, contentSize: { height: 2600 }, layoutMeasurement: { height: 680 } },
    });

    const scrolledTree = host.render(AssistantScreen);
    const jumpBtn = findNodes(scrolledTree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "到最新")[0];
    assert.ok(jumpBtn && typeof jumpBtn.props.onPress === "function", "Scrolling up on overflowing list must render 到最新 capsule");
    (jumpBtn.props.onPress as () => void)();
    const afterJumpTree = host.render(AssistantScreen);
    assert.equal(
      findNodes(afterJumpTree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "到最新").length,
      0,
      "Tapping 到最新 must immediately hide the capsule",
    );

    // 3. Real Composer blur-on-send without Keyboard.dismiss or re-focus
    const textInput = findNodes(tree, (n) => n.tag === "TextInput")[0];
    assert.ok(textInput, "Composer must render real TextInput");
    assert.equal(textInput.props.blurOnSubmit, false, "Composer TextInput must preserve blurOnSubmit={false}");
    const sendPill = findNodes(tree, (n) => n.tag === "SendPill")[0];
    assert.ok(sendPill && typeof sendPill.props.onPress === "function");
    (sendPill.props.onPress as () => void)();
    assert.equal(blurCount, 1, "Pressing SendPill must blur composer TextInput once");
    assert.equal(focusCount, 0, "Pressing SendPill must NOT call focus()");
    assert.equal(keyboardDismissCount, 0, "Pressing SendPill must NOT call Keyboard.dismiss()");

    // 4. Real rendered AssistantExecChain: 0 raw JSON params on compact rows, 0 stacked duplicate thinking rows, <= 1 live spinner
    const renderedText = collectText(tree);
    assert.equal(renderedText.includes("参数:"), false, "Compact rendered tool rows must NEVER leak raw 参数:");
    assert.equal(renderedText.includes('{"query"'), false, "Compact rendered tool rows must NEVER leak raw JSON");
    assert.ok(renderedText.includes("搜索了「site:linux.do/c/news/34」"), "Sanitized tool title must be visible");
    assert.ok(renderedText.includes("已添加日历提醒"), "Clean concise result summary must be visible");
    assert.equal(renderedText.includes("思考中… · "), false, "Must NOT render duplicate stacked thinking row");
    const spinners = findNodes(tree, (n) => n.tag === "ActivityIndicator");
    assert.ok(spinners.length <= 1, `Live exec chain must render at most 1 spinner, got ${spinners.length}`);
  });
});

// ---------------------------------------------------------------------------
// 4. Real Headless Chrome 390x844 Light & Dark Inverted ChatUI Acceptance Test
// ---------------------------------------------------------------------------

describe("P0 Mobile Natural ChatUI Flow: Real Headless Chrome 390x844 Light & Dark acceptance", () => {
  test("verifies IMG_0377 fix (<=16px bottom gap, 0 top clipping, 0 raw JSON, 1 unified live footer, drag yield, 到最新, blur keyboard, Light+Dark)", async (t) => {
    const chromeBin = findSystemChrome();
    if (!chromeBin) {
      t.skip("No system Chrome/Chromium binary found on this runner");
      return;
    }

    const shotDir = process.env.HERDR_VERIFY_SCREENSHOT_DIR?.trim() || "";
    if (shotDir) fs.mkdirSync(shotDir, { recursive: true });

    const profileDir = fs.mkdtempSync(path.join(tmpdir(), "hp-mobile-natural-flow-"));
    t.after(() => {
      if (fs.existsSync(profileDir)) {
        fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
      }
    });

    // Serve ACTUAL production TypeScript modules stripped directly to browser-native ESM JS
    const flowJsModule = readMobileModuleAsJs("src/lib/chatViewportAnchor.ts");
    const companionJsModule = readMobileModuleAsJs("src/lib/mobileCompanion.ts");

    const harnessHtml = `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no" />
<title>Herdr Pocket Mobile Natural ChatUI Flow Acceptance</title>
<style>
  :root {
    --page: #ffffff;
    --surface: #ffffff;
    --surface2: #f4f4f6;
    --ink: #111214;
    --muted: #686d78;
    --faint: #8e94a0;
    --divider: #e4e5ea;
    --primary: #18181b;
    --on-primary: #ffffff;
  }
  html[data-theme="dark"] {
    --page: #0e0f12;
    --surface: #16171c;
    --surface2: #1f2027;
    --ink: #f4f5f8;
    --muted: #9a9fab;
    --faint: #757b88;
    --divider: #2a2b34;
    --primary: #f4f5f8;
    --on-primary: #0e0f12;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 390px;
    height: 844px;
    overflow: hidden;
    background: var(--page);
    color: var(--ink);
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
    font-size: 15px;
    line-height: 1.45;
  }
  #app {
    display: flex;
    flex-direction: column;
    width: 390px;
    height: 844px;
    overflow: hidden;
  }
  #header {
    flex: 0 0 auto;
    height: 92px;
    padding: 36px 16px 8px;
    border-bottom: 1px solid var(--divider);
    display: flex;
    align-items: center;
    justify-content: space-between;
    background: var(--page);
  }
  #header-title { font-weight: 700; font-size: 16px; }
  #header-mode { font-size: 12px; color: var(--muted); }
  #chat-wrap {
    flex: 1 1 auto;
    min-height: 0;
    position: relative;
    display: flex;
    flex-direction: column;
  }
  /* Mirrors RN FlatList inverted + paddingVertical: space.md (12px), ZERO bottom spacer */
  #chat-viewport {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding: 12px 16px;
    display: flex;
    flex-direction: column-reverse;
  }
  #messages {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .row-user {
    align-self: flex-end;
    max-width: 85%;
    background: var(--surface2);
    border: 1px solid var(--divider);
    border-radius: 18px 18px 6px 18px;
    padding: 9px 14px;
    color: var(--ink);
    word-break: break-word;
  }
  .row-assistant {
    align-self: stretch;
    display: flex;
    flex-direction: column;
    gap: 6px;
    color: var(--ink);
    word-break: break-word;
  }
  .trace-box {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .trace-header {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--ink);
  }
  .trace-list {
    margin-left: 4px;
    padding-left: 10px;
    border-left: 1.5px solid var(--divider);
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .trace-row-btn {
    border: 0;
    background: transparent;
    color: var(--muted);
    font-size: 12px;
    line-height: 17px;
    text-align: left;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    cursor: pointer;
    width: 100%;
    padding: 0;
  }
  .trace-row-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex: 1 1 auto;
    min-width: 0;
  }
  .trace-full {
    margin-left: 14px;
    padding-left: 8px;
    border-left: 1.5px solid var(--divider);
    color: var(--faint);
    font-size: 11.5px;
    line-height: 16px;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .trace-footer {
    font-size: 12px;
    color: var(--muted);
    font-weight: 600;
    padding-left: 2px;
  }
  .reply-body p { margin-bottom: 6px; }
  .reply-body p:last-child { margin-bottom: 0; }
  #jump-latest-btn {
    position: absolute;
    right: 16px;
    bottom: 8px;
    height: 32px;
    padding: 0 12px;
    border-radius: 999px;
    border: 1px solid var(--divider);
    background: var(--surface);
    color: var(--ink);
    font-size: 12.5px;
    font-weight: 600;
    display: none;
    align-items: center;
    gap: 4px;
    cursor: pointer;
    box-shadow: 0 2px 8px rgba(0,0,0,0.08);
  }
  #composer {
    flex: 0 0 auto;
    margin: 8px 14px 12px;
    padding: 6px 6px 6px 14px;
    border: 1px solid var(--divider);
    border-radius: 24px;
    background: var(--surface);
    display: flex;
    align-items: center;
    gap: 8px;
  }
  #composer-input {
    flex: 1 1 auto;
    min-width: 0;
    border: 0;
    outline: none;
    background: transparent;
    color: var(--ink);
    font-size: 15px;
    padding: 8px 0;
  }
  #send-btn {
    flex: 0 0 auto;
    height: 36px;
    padding: 0 14px;
    border: 0;
    border-radius: 18px;
    background: var(--primary);
    color: var(--on-primary);
    font-weight: 600;
    font-size: 13.5px;
    cursor: pointer;
  }
  #soft-keyboard {
    flex: 0 0 auto;
    height: 0px;
    background: var(--surface2);
    border-top: 0px solid var(--divider);
    display: none;
    align-items: center;
    justify-content: center;
    color: var(--muted);
    font-size: 12px;
  }
</style>
</head>
<body>
<div id="app">
  <header id="header">
    <span id="header-title">助理</span>
    <span id="header-mode">natural-bottom-flow</span>
  </header>
  <div id="chat-wrap">
    <main id="chat-viewport">
      <div id="messages"></div>
    </main>
    <button id="jump-latest-btn" type="button" aria-label="到最新">↓ 到最新</button>
  </div>
  <div id="composer">
    <input id="composer-input" type="text" placeholder="和小羊说点什么…" />
    <button id="send-btn" type="button">发送</button>
  </div>
  <div id="soft-keyboard"></div>
</div>
<script type="module">
  import {
    createChatScrollFlowState,
    reduceChatScrollBeginDrag,
    reduceChatScrollEndDrag,
    reduceChatScrollMetrics,
    resolveJumpToLatestAction,
    resolveSendScrollAction,
    shouldAutoFollowOnContentGrowth,
  } from "/chatViewportAnchor.js";
  import {
    DEFAULT_MOBILE_LIVE_PLANNING_LABEL,
    buildMobileInterleavedTraceTimeline,
    formatMobileExecStepsSummary,
    formatMobileLiveElapsed,
    formatMobileToolCompactPreview,
    normalizeMobileLivePhaseLabel,
    resolveMobileExecLivePresentation,
  } from "/mobileCompanion.js";

  const KEYBOARD_OPEN_HEIGHT_PX = 290;
  const viewportEl = document.getElementById("chat-viewport");
  const messagesEl = document.getElementById("messages");
  const jumpBtn = document.getElementById("jump-latest-btn");
  const inputEl = document.getElementById("composer-input");
  const sendBtn = document.getElementById("send-btn");
  const keyboardEl = document.getElementById("soft-keyboard");

  let items = [];
  let expandedIds = new Set();
  let scrollFlow = createChatScrollFlowState();
  let lastSendAction = null;

  function getInvertedOffsetY() {
    // In flex-direction: column-reverse, scrollTop is 0 at visual bottom and becomes negative when scrolling up.
    return Math.max(0, Math.round(Math.abs(viewportEl.scrollTop)));
  }

  function setInvertedOffsetY(offsetY) {
    viewportEl.scrollTop = offsetY <= 0 ? 0 : -offsetY;
  }

  function syncFlowUI(next) {
    scrollFlow = next;
    jumpBtn.style.display = scrollFlow.showJumpToLatest ? "inline-flex" : "none";
  }

  function syncMetricsFromDom() {
    syncFlowUI(
      reduceChatScrollMetrics(scrollFlow, {
        offsetY: getInvertedOffsetY(),
        contentHeight: viewportEl.scrollHeight,
        viewportHeight: viewportEl.clientHeight,
      }),
    );
  }

  function setKeyboardOpen(open) {
    keyboardEl.style.display = open ? "flex" : "none";
    keyboardEl.style.borderTopWidth = open ? "1px" : "0px";
    keyboardEl.style.height = open ? KEYBOARD_OPEN_HEIGHT_PX + "px" : "0px";
    keyboardEl.textContent = open ? "软键盘展开中" : "";
    syncMetricsFromDom();
  }

  function renderMessages() {
    messagesEl.innerHTML = "";
    for (const it of items) {
      const row = document.createElement("div");
      row.setAttribute("data-id", it.id);
      if (it.role === "user") {
        row.className = "row-user";
        row.textContent = it.text;
        messagesEl.appendChild(row);
        continue;
      }
      row.className = "row-assistant";
      if (it.traceSteps && it.traceSteps.length > 0) {
        const timeline = buildMobileInterleavedTraceTimeline({
          steps: [],
          traceSteps: it.traceSteps,
          isTurnActive: Boolean(it.streaming),
        });
        const isLive = Boolean(timeline.runningToolTitle || timeline.hasRunningThinking || it.streaming);
        const planningLabel = normalizeMobileLivePhaseLabel(it.busyLabel, DEFAULT_MOBILE_LIVE_PLANNING_LABEL);
        const summary = formatMobileExecStepsSummary(timeline.toolLabels, {
          isTurnActive: Boolean(it.streaming),
          runningTitle: timeline.runningToolTitle,
          busyLabel: it.busyLabel,
          totalCount: timeline.toolCount,
        });
        const traceBox = document.createElement("div");
        traceBox.className = "trace-box";
        const hdr = document.createElement("div");
        hdr.className = "trace-header";
        hdr.textContent = summary;
        traceBox.appendChild(hdr);

        const list = document.createElement("div");
        list.className = "trace-list";
        const livePres = resolveMobileExecLivePresentation({
          isLive,
          open: true,
          settledCollapsed: false,
          hasRunningThinking: timeline.hasRunningThinking,
          hasRunningTool: Boolean(timeline.runningToolTitle),
        });
        for (const entry of timeline.entries) {
          const itemWrap = document.createElement("div");
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "trace-row-btn";
          btn.setAttribute("data-trace-id", entry.id);
          if (entry.status === "running") {
            const sp = document.createElement("span");
            sp.className = "live-spinner";
            sp.textContent = "◌";
            btn.appendChild(sp);
          }
          const span = document.createElement("span");
          span.className = "trace-row-text";
          if (entry.kind === "thinking") {
            span.textContent = entry.preview ? entry.title + " · " + entry.preview : entry.title;
          } else {
            const cleanPreview = formatMobileToolCompactPreview(entry.preview, entry.title);
            span.textContent = cleanPreview ? entry.title + " · " + cleanPreview : entry.title;
          }
          btn.appendChild(span);
          if (entry.kind === "thinking" && entry.status === "running" && livePres.inlineElapsedOnRunningThinking) {
            const elp = document.createElement("span");
            elp.className = "trace-inline-elapsed";
            elp.textContent = formatMobileLiveElapsed(it.elapsedMs ?? 40000);
            btn.appendChild(elp);
          }
          if (entry.expandable) {
            const chev = document.createElement("span");
            chev.textContent = expandedIds.has(entry.id) ? "▾" : "›";
            btn.appendChild(chev);
            btn.addEventListener("click", () => {
              if (expandedIds.has(entry.id)) expandedIds.delete(entry.id);
              else expandedIds.add(entry.id);
              renderMessages();
            });
          }
          itemWrap.appendChild(btn);
          if (expandedIds.has(entry.id) && entry.fullText) {
            const full = document.createElement("div");
            full.className = "trace-full";
            full.setAttribute("data-trace-full", entry.id);
            full.textContent = entry.fullText;
            itemWrap.appendChild(full);
          }
          list.appendChild(itemWrap);
        }
        traceBox.appendChild(list);

        // Single unified live footer governed by resolveMobileExecLivePresentation (<= 1 spinner & <= 1 thinking row)
        if (livePres.showFooter) {
          const footer = document.createElement("div");
          footer.className = "trace-footer";
          if (livePres.footerUsesSpinner) {
            const sp = document.createElement("span");
            sp.className = "live-spinner";
            sp.textContent = "◌";
            footer.appendChild(sp);
          }
          const ft = document.createElement("span");
          if (isLive) {
            const prefix = timeline.runningToolTitle
              ? "调用工具中，用时 "
              : timeline.showTailPlanning && planningLabel !== DEFAULT_MOBILE_LIVE_PLANNING_LABEL
                ? planningLabel.replace(/[…\\.]+$/, "") + " · 用时 "
                : "深度推演中，用时 ";
            ft.textContent = prefix + formatMobileLiveElapsed(it.elapsedMs ?? 40000) + " …";
          } else {
            ft.textContent = "已完成，共 " + timeline.entries.length + " 步";
          }
          footer.appendChild(ft);
          traceBox.appendChild(footer);
        }
        row.appendChild(traceBox);
      }

      if (it.paragraphs && it.paragraphs.length > 0) {
        const body = document.createElement("div");
        body.className = "reply-body";
        for (const para of it.paragraphs) {
          const p = document.createElement("p");
          p.textContent = para;
          body.appendChild(p);
        }
        row.appendChild(body);
      }
      messagesEl.appendChild(row);
    }

    syncMetricsFromDom();
    if (shouldAutoFollowOnContentGrowth(scrollFlow)) {
      setInvertedOffsetY(0);
      syncMetricsFromDom();
    }
  }

  function handleSend() {
    const text = inputEl.value.trim();
    if (!text) return;
    inputEl.value = "";
    inputEl.blur();
    setKeyboardOpen(false);
    items.push({ id: "u-" + (items.length + 1), role: "user", text });
    const action = resolveSendScrollAction(scrollFlow);
    lastSendAction = { shouldScrollToBottom: action.shouldScrollToBottom, animated: action.animated };
    syncFlowUI(action.nextState);
    if (action.shouldScrollToBottom) {
      setInvertedOffsetY(0);
    }
    renderMessages();
  }

  sendBtn.addEventListener("click", handleSend);
  jumpBtn.addEventListener("click", () => {
    const action = resolveJumpToLatestAction(scrollFlow);
    syncFlowUI(action.nextState);
    setInvertedOffsetY(action.offset);
    syncMetricsFromDom();
  });

  window.__harness = {
    setTheme(theme) {
      document.documentElement.dataset.theme = theme;
    },
    resetThread(historyCount, keyboardInitiallyOpen) {
      items = [];
      expandedIds = new Set();
      lastSendAction = null;
      syncFlowUI(createChatScrollFlowState());
      setKeyboardOpen(Boolean(keyboardInitiallyOpen));
      for (let i = 1; i <= historyCount; i += 1) {
        items.push({ id: "h-u-" + i, role: "user", text: "历史提问 #" + i + "：帮我看下今天的热门动态。" });
        items.push({ id: "h-a-" + i, role: "assistant", paragraphs: ["历史回复 #" + i + "：已经整理好最新进展，随时继续。"] });
      }
      setInvertedOffsetY(0);
      renderMessages();
    },
    sendPrompt(text) {
      inputEl.focus();
      inputEl.value = text;
      sendBtn.click();
    },
    attachLiveImg0377Trace(busyLabel, elapsedMs) {
      items.push({
        id: "a-live-" + (items.length + 1),
        role: "assistant",
        streaming: true,
        busyLabel,
        elapsedMs,
        traceSteps: [
          {
            id: "s1",
            title: "搜索了「site:linux.do/c/news/34 」",
            kind: "search",
            status: "done",
            detail: '参数: {"query":"site:linux.do/c/news/34","limit":10}\\n结果: 搜索源：tavily | 关键词：site:linux.do/c/news/34',
          },
          {
            id: "s2",
            title: '搜索了「site:linux.do "前沿快讯" ("D」',
            kind: "search",
            status: "done",
            detail: '参数: {"query":"site:linux.do \\"前沿快讯\\" (\\"D\\")"}',
          },
          {
            id: "s3",
            title: '搜索了「site:linux.do "前沿快讯" "De」',
            kind: "search",
            status: "done",
            detail: '参数: {"query":"site:linux.do \\"前沿快讯\\" \\"De\\""}',
          },
          {
            id: "s4",
            title: '搜索了「site:linux.do/t/topic "C」',
            kind: "search",
            status: "done",
            detail: '参数: {"query":"site:linux.do/t/topic \\"C\\""}\\n结果: 已汇总 4 条候选帖子',
          },
        ],
        paragraphs: [],
      });
      renderMessages();
    },
    appendAssistantParagraph(chunkText) {
      let tail = items[items.length - 1];
      if (!tail || tail.role !== "assistant") {
        tail = { id: "a-" + (items.length + 1), role: "assistant", streaming: true, paragraphs: [] };
        items.push(tail);
        renderMessages();
      }
      tail.paragraphs = [...(tail.paragraphs || []), chunkText];
      const tailRow = messagesEl.lastElementChild;
      if (tailRow && tailRow.getAttribute("data-id") === tail.id) {
        let body = tailRow.querySelector(".reply-body");
        if (!body) {
          body = document.createElement("div");
          body.className = "reply-body";
          tailRow.appendChild(body);
        }
        const p = document.createElement("p");
        p.textContent = chunkText;
        body.appendChild(p);
        syncMetricsFromDom();
        if (shouldAutoFollowOnContentGrowth(scrollFlow)) {
          setInvertedOffsetY(0);
          syncMetricsFromDom();
        }
      } else {
        renderMessages();
      }
    },
    captureVisibleHistoryRow() {
      const vpRect = viewportEl.getBoundingClientRect();
      for (const el of Array.from(messagesEl.children)) {
        const id = el.getAttribute("data-id") || "";
        if (!id.startsWith("h-")) continue;
        const r = el.getBoundingClientRect();
        if (r.top >= vpRect.top + 8 && r.bottom <= vpRect.bottom - 8) {
          return { id, top: r.top };
        }
      }
      return null;
    },
    getRowTopById(id) {
      const el = messagesEl.querySelector('[data-id="' + id + '"]');
      return el ? el.getBoundingClientRect().top : null;
    },
    dragUpBy(offsetPx) {
      syncFlowUI(reduceChatScrollBeginDrag(scrollFlow));
      setInvertedOffsetY(offsetPx);
      const next = reduceChatScrollMetrics(scrollFlow, {
        offsetY: getInvertedOffsetY(),
        contentHeight: viewportEl.scrollHeight,
        viewportHeight: viewportEl.clientHeight,
      });
      syncFlowUI(
        reduceChatScrollEndDrag(next, {
          offsetY: getInvertedOffsetY(),
          contentHeight: viewportEl.scrollHeight,
          viewportHeight: viewportEl.clientHeight,
        }),
      );
      return getInvertedOffsetY();
    },
    attachRunningThinkingAfterToolsTrace(elapsedMs) {
      items.push({
        id: "a-think-" + (items.length + 1),
        role: "assistant",
        streaming: true,
        busyLabel: "正在思考…",
        elapsedMs,
        traceSteps: [
          { id: "d1", title: "搜索了「linux.do 前沿快讯」", kind: "search", status: "done", detail: '参数: {\\n  "查询": "前沿快讯"\\n}' },
          { id: "d2", title: "读取帖子正文", kind: "browser", status: "done", detail: '参数: {\\n  "tags": [\\n    "v1"\\n  ]\\n}' },
          { id: "d3", title: "对比发布时间", kind: "read", status: "done" },
          { id: "d4", title: "校验链接可达", kind: "browser", status: "done" },
          { id: "th_live", title: "思考过程", kind: "thinking", status: "running", detail: "正在综合 4 条帖子提炼要点", content: "正在综合 4 条帖子提炼要点" },
        ],
        paragraphs: [],
      });
      renderMessages();
    },
    startGlideOnly() {
      const action = resolveJumpToLatestAction(scrollFlow);
      syncFlowUI(action.nextState);
      return scrollFlow.scrollingToBottom;
    },
    simulateGlideStep(midOffset) {
      setInvertedOffsetY(midOffset);
      syncMetricsFromDom();
      return {
        jumpVisible: getComputedStyle(jumpBtn).display !== "none",
        scrollingToBottom: scrollFlow.scrollingToBottom,
        wouldTeleport: shouldAutoFollowOnContentGrowth(scrollFlow),
      };
    },
    clickJumpLatest() {
      jumpBtn.click();
    },
    clickTraceRow(traceId) {
      const btn = document.querySelector('[data-trace-id="' + traceId + '"]');
      if (btn) btn.click();
    },
    hitTestCenter(selector) {
      const el = document.querySelector(selector);
      if (!el) return { found: false, hitSelf: false, rect: null };
      const r = el.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      return {
        found: true,
        hitSelf: Boolean(hit && (hit === el || el.contains(hit))),
        rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height },
      };
    },
    inspect() {
      const vpRect = viewportEl.getBoundingClientRect();
      const children = Array.from(messagesEl.children);
      const lastChild = children[children.length - 1] || null;
      const lastUser = [...children].reverse().find((el) => el.classList.contains("row-user")) || null;
      const lastChildRect = lastChild ? lastChild.getBoundingClientRect() : null;
      const lastUserRect = lastUser ? lastUser.getBoundingClientRect() : null;
      const traceRowTexts = Array.from(document.querySelectorAll(".trace-row-text")).map((el) => el.textContent || "");
      const traceFooters = Array.from(document.querySelectorAll(".trace-footer")).map((el) => el.textContent || "");
      const liveSpinnerCount = document.querySelectorAll(".live-spinner").length;
      const inlineElapsedTexts = Array.from(document.querySelectorAll(".trace-inline-elapsed")).map((el) => el.textContent || "");
      const expandedFull = Array.from(document.querySelectorAll(".trace-full")).map((el) => ({
        id: el.getAttribute("data-trace-full"),
        text: el.textContent || "",
      }));
      return {
        viewportRect: { left: vpRect.left, right: vpRect.right, top: vpRect.top, bottom: vpRect.bottom, height: vpRect.height },
        invertedOffsetY: getInvertedOffsetY(),
        bottomGapPx: lastChildRect ? Math.max(0, vpRect.bottom - lastChildRect.bottom) : 0,
        lastUserRect: lastUserRect
          ? { left: lastUserRect.left, right: lastUserRect.right, top: lastUserRect.top, bottom: lastUserRect.bottom }
          : null,
        lastChildRect: lastChildRect
          ? { left: lastChildRect.left, right: lastChildRect.right, top: lastChildRect.top, bottom: lastChildRect.bottom }
          : null,
        keyboardHeight: keyboardEl.getBoundingClientRect().height,
        activeElementId: document.activeElement?.id || "",
        scrollFlow,
        lastSendAction,
        jumpVisible: getComputedStyle(jumpBtn).display !== "none",
        traceRowTexts,
        traceFooters,
        liveSpinnerCount,
        inlineElapsedTexts,
        expandedFull,
      };
    },
  };
</script>
</body>
</html>`;

    const server = createServer((req, res) => {
      const pathname = (req.url || "/").split("?")[0] || "/";
      if (pathname === "/chatViewportAnchor.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" });
        res.end(flowJsModule);
        return;
      }
      if (pathname === "/mobileCompanion.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" });
        res.end(companionJsModule);
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(harnessHtml);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string", "HTTP server must bind an ephemeral TCP port");
    const baseUrl = `http://127.0.0.1:${addr.port}/`;

    const proc = spawn(
      chromeBin,
      [
        "--headless=new",
        "--disable-gpu",
        "--mute-audio",
        "--no-sandbox",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-background-timer-throttling",
        `--user-data-dir=${profileDir}`,
        "--remote-debugging-port=0",
        "--window-size=390,844",
        "about:blank",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    proc.stdout?.resume?.();

    const exitPromise = new Promise<void>((resolve) => {
      if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
      proc.once("exit", () => resolve());
    });

    let ws: WebSocket | null = null;
    const pending = new Map<
      number,
      { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
    >();
    const rejectAllPending = (reason: string) => {
      for (const [id, entry] of pending) {
        clearTimeout(entry.timer);
        pending.delete(id);
        entry.reject(new Error(reason));
      }
    };

    try {
      const wsUrl = await new Promise<string>((resolveReady, rejectReady) => {
        const timer = setTimeout(() => rejectReady(new Error("Chrome DevTools WS did not start within 10s")), 10_000);
        let stderrBuf = "";
        proc.stderr?.on?.("data", (chunk: Uint8Array) => {
          stderrBuf += textDecoder.decode(chunk, { stream: true });
          const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrBuf);
          if (m?.[1]) {
            clearTimeout(timer);
            resolveReady(m[1]);
          }
        });
        proc.once("exit", (code: number | null) => {
          clearTimeout(timer);
          rejectReady(new Error(`Chrome exited early (${String(code)}): ${stderrBuf.slice(0, 400)}`));
        });
      });

      const debugPort = Number(new URL(wsUrl).port);
      const targets = (await fetch(`http://127.0.0.1:${debugPort}/json/list`, {
        headers: { Connection: "close" },
        signal: AbortSignal.timeout(5_000),
      }).then((r) => r.json())) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
      const pageTarget = targets.find((x) => x.type === "page" && x.webSocketDebuggerUrl);
      assert.ok(pageTarget?.webSocketDebuggerUrl, "CDP page target must exist");

      ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("CDP WebSocket open timed out")), 5_000);
        ws!.addEventListener("open", () => {
          clearTimeout(timer);
          resolve();
        });
        ws!.addEventListener("error", () => {
          clearTimeout(timer);
          reject(new Error("CDP WebSocket open failed"));
        });
      });

      let cdpId = 0;
      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];
      ws.addEventListener("close", () => rejectAllPending("CDP WebSocket closed unexpectedly"));
      ws.addEventListener("message", (evt) => {
        const raw = typeof evt.data === "string" ? evt.data : String(evt.data);
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          return;
        }
        if (typeof msg.id === "number") {
          const p = pending.get(msg.id);
          if (p) {
            clearTimeout(p.timer);
            pending.delete(msg.id);
            const errObj = msg.error as { message?: string } | undefined;
            if (errObj) p.reject(new Error(errObj.message || "CDP error"));
            else p.resolve(msg.result);
          }
          return;
        }
        if (msg.method === "Runtime.exceptionThrown") {
          const params = msg.params as { exceptionDetails?: { exception?: { description?: string } } } | undefined;
          pageErrors.push(String(params?.exceptionDetails?.exception?.description || "uncaught exception"));
        } else if (msg.method === "Runtime.consoleAPICalled") {
          const params = msg.params as { type?: string; args?: Array<{ value?: unknown; description?: string }> } | undefined;
          if (params?.type === "error") {
            consoleErrors.push(
              (params.args ?? []).map((a) => String(a.value ?? a.description ?? "")).join(" "),
            );
          }
        }
      });

      const cdp = (method: string, params: Record<string, unknown> = {}, timeoutMs = 10_000) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const id = ++cdpId;
          const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(`CDP timeout: ${method}`));
          }, timeoutMs);
          pending.set(id, {
            resolve: (v) => resolve((v ?? {}) as Record<string, unknown>),
            reject,
            timer,
          });
          ws!.send(JSON.stringify({ id, method, params }));
        });

      const evalVal = async <T>(expression: string): Promise<T> => {
        const res = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
        if (res.exceptionDetails) {
          throw new Error(`Eval error: ${JSON.stringify(res.exceptionDetails)}`);
        }
        const result = res.result as { value?: T } | undefined;
        return result?.value as T;
      };

      const snap = async (filename: string) => {
        if (!shotDir) return;
        const shot = await cdp("Page.captureScreenshot", { format: "png" });
        if (typeof shot.data === "string") {
          fs.writeFileSync(path.join(shotDir, filename), decodeBase64ToBytes(shot.data));
        }
      };

      await cdp("Page.enable");
      await cdp("Runtime.enable");
      await cdp("Emulation.setDeviceMetricsOverride", {
        width: 390,
        height: 844,
        deviceScaleFactor: 2,
        mobile: true,
      });
      await cdp("Page.navigate", { url: baseUrl });

      const readyDeadline = Date.now() + 6_000;
      while (Date.now() < readyDeadline) {
        const ok = await evalVal<boolean>("Boolean(window.__harness)");
        if (ok) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(await evalVal<boolean>("Boolean(window.__harness)"), true, "Chrome harness must initialize");

      interface HitResult {
        found: boolean;
        hitSelf: boolean;
        rect: { left: number; right: number; top: number; bottom: number; width: number; height: number } | null;
      }
      interface InspectSnapshot {
        viewportRect: { left: number; right: number; top: number; bottom: number; height: number };
        invertedOffsetY: number;
        bottomGapPx: number;
        lastUserRect: { left: number; right: number; top: number; bottom: number } | null;
        lastChildRect: { left: number; right: number; top: number; bottom: number } | null;
        keyboardHeight: number;
        activeElementId: string;
        scrollFlow: {
          stickToBottom: boolean;
          dragging: boolean;
          scrollOffsetY: number;
          showJumpToLatest: boolean;
        };
        lastSendAction: { shouldScrollToBottom: boolean; animated: boolean } | null;
        jumpVisible: boolean;
        traceRowTexts: string[];
        traceFooters: string[];
        liveSpinnerCount: number;
        inlineElapsedTexts: string[];
        expandedFull: Array<{ id: string | null; text: string }>;
      }

      // A. Short 1-message thread (Light 390x844): natural bottom-anchored, <=16px bottom gap, blur dismisses keyboard
      await evalVal(`window.__harness.setTheme("light"); window.__harness.resetThread(1, true); window.__harness.sendPrompt("帮我查一下 linux.do 今天的前沿快讯"); window.__harness.attachLiveImg0377Trace("正在汇总结果…", 40000);`);
      const shortSnap = await evalVal<InspectSnapshot>("window.__harness.inspect()");
      assert.equal(shortSnap.keyboardHeight, 0, "sending must blur input and collapse soft keyboard");
      assert.notEqual(shortSnap.activeElementId, "composer-input");
      assert.equal(shortSnap.lastSendAction?.shouldScrollToBottom, false, "already at bottom must do 0 scroll jump");
      assert.ok(
        shortSnap.bottomGapPx <= MOBILE_CHAT_MAX_BOTTOM_PAD_PX,
        `short thread bottom gap must be <= ${MOBILE_CHAT_MAX_BOTTOM_PAD_PX}px (zero 500px white hole), got ${shortSnap.bottomGapPx}px`,
      );
      assert.ok(shortSnap.lastUserRect !== null && shortSnap.lastChildRect !== null);
      assert.ok(
        shortSnap.lastUserRect!.top >= shortSnap.viewportRect.top,
        `user bubble must NOT be pushed above top viewport edge (${shortSnap.lastUserRect!.top} < ${shortSnap.viewportRect.top})`,
      );
      assert.ok(shortSnap.lastChildRect!.bottom <= shortSnap.viewportRect.bottom);
      assert.equal(shortSnap.jumpVisible, false, "at bottom must hide 到最新 capsule");
      assert.equal(shortSnap.traceRowTexts.length, 4);
      for (const rowText of shortSnap.traceRowTexts) {
        assert.equal(rowText.includes("参数:"), false, `compact tool row leaked raw params: ${rowText}`);
        assert.equal(rowText.includes('{"'), false, `compact tool row leaked raw JSON: ${rowText}`);
      }
      assert.equal(shortSnap.traceFooters.length, 1, "must render exactly ONE unified live footer (no stacked double thinking lines)");
      assert.equal(shortSnap.traceFooters[0], "◌正在汇总结果 · 用时 40s …");
      assert.equal(shortSnap.liveSpinnerCount, 1, "must render strictly 1 live spinner");
      await snap("mobile-natural-flow-short-light.png");

      // [P1-2 & P1-3] Reasoning model: 4 done tools (with multiline pretty JSON) + 1 running thinking -> strictly 1 spinner & 0 duplicate footer!
      await evalVal(`window.__harness.resetThread(1, false); window.__harness.sendPrompt("汇总最新进展"); window.__harness.attachRunningThinkingAfterToolsTrace(40000);`);
      const runningThinkSnap = await evalVal<InspectSnapshot>("window.__harness.inspect()");
      assert.equal(runningThinkSnap.liveSpinnerCount, 1, "4 done tools + 1 running thinking must render strictly 1 spinner (zero dual spinners)");
      assert.equal(runningThinkSnap.traceFooters.length, 0, "must hide redundant bottom 深度推演中 footer when active thinking row is live");
      assert.deepEqual(runningThinkSnap.inlineElapsedTexts, ["40s"], "elapsed time must render inline on active thinking row");
      for (const rowText of runningThinkSnap.traceRowTexts) {
        assert.equal(rowText.includes('"查询"'), false);
        assert.equal(rowText.includes('"v1"'), false);
        assert.equal(rowText.includes("}"), false);
      }

      // Re-stage short IMG_0377 trace and tap first tool row -> verifies expandable fullText still reveals full params/result on demand
      await evalVal(`window.__harness.resetThread(1, true); window.__harness.sendPrompt("帮我查一下 linux.do 今天的前沿快讯"); window.__harness.attachLiveImg0377Trace("正在汇总结果…", 40000);`);
      await evalVal(`window.__harness.clickTraceRow("s1")`);
      const expandedSnap = await evalVal<InspectSnapshot>("window.__harness.inspect()");
      assert.equal(expandedSnap.expandedFull.length, 1);
      assert.ok(expandedSnap.expandedFull[0]!.text.includes('参数: {"query":"site:linux.do/c/news/34"'));

      // B. 100-message LONG history (exact IMG_0377 stress reproduction, Light 390x844)
      await evalVal(`window.__harness.resetThread(100, true); window.__harness.sendPrompt("帮我总结 linux.do 最新前沿快讯"); window.__harness.attachLiveImg0377Trace("正在汇总结果…", 40000);`);
      const longSnap = await evalVal<InspectSnapshot>("window.__harness.inspect()");
      assert.ok(
        longSnap.bottomGapPx <= MOBILE_CHAT_MAX_BOTTOM_PAD_PX,
        `100-msg thread bottom gap must be <= ${MOBILE_CHAT_MAX_BOTTOM_PAD_PX}px, got ${longSnap.bottomGapPx}px`,
      );
      assert.ok(
        longSnap.lastUserRect!.top >= longSnap.viewportRect.top && longSnap.lastUserRect!.bottom <= longSnap.viewportRect.bottom,
        "100-msg active user bubble must sit completely inside viewport right above live trace (zero top clipping)",
      );
      assert.ok(longSnap.lastChildRect!.bottom <= longSnap.viewportRect.bottom);
      await snap("mobile-natural-flow-long-light.png");

      // C. Manual upward drag -> immediate yield -> floating 到最新 capsule -> 0 scroll hijack across 10 streaming chunks -> 1-click return
      const draggedOffset = await evalVal<number>("window.__harness.dragUpBy(560)");
      assert.ok(draggedOffset >= 500);
      const awaySnap = await evalVal<InspectSnapshot>("window.__harness.inspect()");
      assert.equal(awaySnap.scrollFlow.stickToBottom, false);
      assert.equal(awaySnap.jumpVisible, true, "scrolled up on 100-msg history must show 到最新 capsule");
      const jumpHit = await evalVal<HitResult>(`window.__harness.hitTestCenter("#jump-latest-btn")`);
      assert.equal(jumpHit.found, true);
      assert.equal(jumpHit.hitSelf, true, "floating 到最新 capsule must pass elementFromPoint hit-test with 0 occlusion");
      assert.ok(jumpHit.rect && jumpHit.rect.left >= 0 && jumpHit.rect.right <= 390 && jumpHit.rect.top >= 0 && jumpHit.rect.bottom <= 844);

      const readingAnchor = await evalVal<{ id: string; top: number } | null>("window.__harness.captureVisibleHistoryRow()");
      assert.ok(readingAnchor, "must find a visible historical message row while scrolled up");

      for (let i = 1; i <= 10; i += 1) {
        await evalVal(`window.__harness.appendAssistantParagraph("流式输出第 ${i} 段内容，验证上滑读历史期间绝不抢滚。");`);
        const whileReading = await evalVal<InspectSnapshot>("window.__harness.inspect()");
        const rowTopNow = await evalVal<number | null>(`window.__harness.getRowTopById(${JSON.stringify(readingAnchor.id)})`);
        assert.equal(whileReading.scrollFlow.stickToBottom, false);
        assert.equal(whileReading.jumpVisible, true);
        assert.ok(
          whileReading.invertedOffsetY >= draggedOffset - 1,
          `chunk ${i}: scroll was hijacked back toward bottom (${draggedOffset} -> ${whileReading.invertedOffsetY})`,
        );
        assert.ok(
          rowTopNow !== null && Math.abs(rowTopNow - readingAnchor.top) <= 1,
          `chunk ${i}: visible historical row ${readingAnchor.id} drifted from ${readingAnchor.top} to ${rowTopNow}`,
        );
      }

      // [P1-1] Simulate animated glide back from 560 -> 400 -> 120 -> 0 with mid-glide content growth: 0 flicker, 0 teleport!
      assert.equal(await evalVal<boolean>("window.__harness.startGlideOnly()"), true);
      for (const midOffset of [400, 120]) {
        const glideStep = await evalVal<{ jumpVisible: boolean; scrollingToBottom: boolean; wouldTeleport: boolean }>(
          `window.__harness.simulateGlideStep(${midOffset})`,
        );
        assert.equal(glideStep.scrollingToBottom, true);
        assert.equal(glideStep.jumpVisible, false, `mid-glide ${midOffset}: 到最新 capsule must NOT flicker`);
        assert.equal(glideStep.wouldTeleport, false, `mid-glide ${midOffset}: content growth must NOT abort smooth glide`);
      }

      // Click floating 「到最新」 capsule -> glides back to bottom and hides capsule
      await evalVal("window.__harness.clickJumpLatest()");
      const returnedSnap = await evalVal<InspectSnapshot>("window.__harness.inspect()");
      assert.equal(returnedSnap.invertedOffsetY, 0);
      assert.equal(returnedSnap.scrollFlow.stickToBottom, true);
      assert.equal(returnedSnap.jumpVisible, false);

      // D. Dark theme + send while scrolled away from bottom -> smoothly returns to bottom (`animated: true`) + 0 clipping/occlusion
      await evalVal(`window.__harness.setTheme("dark"); window.__harness.dragUpBy(620);`);
      await evalVal(`window.__harness.sendPrompt("深色主题下从历史位置直接发送新问题"); window.__harness.attachLiveImg0377Trace("正在汇总结果…", 18000);`);
      const darkSnap = await evalVal<InspectSnapshot>("window.__harness.inspect()");
      assert.equal(darkSnap.lastSendAction?.shouldScrollToBottom, true, "sending while away from bottom must return to bottom");
      assert.equal(darkSnap.lastSendAction?.animated, true);
      assert.equal(darkSnap.invertedOffsetY, 0);
      assert.ok(darkSnap.bottomGapPx <= MOBILE_CHAT_MAX_BOTTOM_PAD_PX);
      assert.ok(darkSnap.lastUserRect!.top >= darkSnap.viewportRect.top);
      const sendHit = await evalVal<HitResult>(`window.__harness.hitTestCenter("#send-btn")`);
      assert.equal(sendHit.hitSelf, true, "send button must pass elementFromPoint hit-test with 0 occlusion");
      assert.ok(sendHit.rect && sendHit.rect.left >= 0 && sendHit.rect.right <= 390 && sendHit.rect.bottom <= 844);
      await snap("mobile-natural-flow-long-dark.png");

      // E. Zero console errors & zero uncaught page errors
      assert.deepEqual(pageErrors, [], `unexpected page errors: ${JSON.stringify(pageErrors)}`);
      assert.deepEqual(consoleErrors, [], `unexpected console errors: ${JSON.stringify(consoleErrors)}`);
    } finally {
      rejectAllPending("test teardown");
      try {
        ws?.close();
      } catch {
        // ignore close errors
      }
      try {
        server.closeAllConnections?.();
        server.close();
      } catch {
        // ignore close errors
      }
      proc.stdout?.removeAllListeners?.();
      proc.stdout?.destroy?.();
      proc.stderr?.removeAllListeners?.();
      proc.stderr?.destroy?.();
      if (proc.exitCode === null && proc.signalCode === null) {
        if (process.platform === "win32" && typeof proc.pid === "number") {
          try {
            spawnSync("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
          } catch {
            proc.kill("SIGKILL");
          }
        } else {
          try {
            proc.kill("SIGTERM");
          } catch {
            // already exited
          }
          await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 2_000))]);
          if (proc.exitCode === null && proc.signalCode === null) {
            try {
              proc.kill("SIGKILL");
            } catch {
              // already exited
            }
          }
        }
        await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 3_000))]);
      }
      proc.unref?.();
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    }
  });
});
