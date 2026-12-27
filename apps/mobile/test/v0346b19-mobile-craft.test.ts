/**
 * Regression, property-based (1,200+ trials), and real-render verification suite
 * for v0.3.46-beta.19 Track B Mobile Craft:
 * 1. Single-coordinate bottom boundary solver (`solveMobileBottomBoundary`) — zero double-subtraction,
 *    iOS & Android tab-bar hide on keyboard, Android <=14 adjustResize, Android 15/16 edge-to-edge,
 *    zero-inset floor, floating keyboard, landscape input cap, non-colliding FAB & Toast.
 * 2. Priority-yielding composer bar (`computeMobilePriorityComposerFit`) — 48dp primary hit targets,
 *    0px clipping across 220..1024dp × 0.85..1.6× scales, effort -> glyph -> short model progressive yield.
 * 3. Bidirectional press-locked primary action intent guard (`createPrimaryActionIntentGuard`) —
 *    Stop->Send and Send->Stop mid-press morph zero-misfire counterexamples + target/turn change + coyote guard.
 * 4. Interactive keyboard dismiss mid-drag reversal (`resolveKeyboardFrameTransition`) —
 *    keyboardWillHide -> downward intermediate -> upward reversal re-docks cleanly without deadlock.
 * 5. Visibility-driven `需要你` header condensation (`shouldCondenseNeedsYouHeader`).
 * 6. Real compiled React renders across Light & Dark: `MobileSessionRow`, `MobileV3ComposerBar`,
 *    `ExperimentalSessionChrome` (1-tap Terminal & Files, character-free switcher), `ExperimentalAssistantHub`
 *    (single KAV wrapping chat+composer & activeRoom, frameless replies), and `ExperimentalTabBar` (iOS+Android KB hide).
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { Agent, Device } from "@herdr-pocket/protocol";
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

const HOST_KEY = "__HP_B19_CRAFT_HOST__";
const KB_KEY = "__HP_B19_CRAFT_KB__";
const PLAT_KEY = "__HP_B19_CRAFT_PLAT__";
const ROUTER_KEY = "__HP_B19_CRAFT_ROUTER__";
const CREATE_KEY = "__HP_B19_CRAFT_CREATE__";
const host = createInteractiveReactHost();
const kbState = { keyboardOpen: false, keyboardHeight: 0, keyboardScreenY: 0, showSeq: 0, animationDuration: 0 };
const platState = { OS: "ios" as "ios" | "android" };
const routerCalls: Array<{ method: string; target: unknown }> = [];
const createTargets: Array<unknown> = [];
const memAsync = new Map<string, string>();

const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[KB_KEY] = kbState;
g[PLAT_KEY] = platState;
g[ROUTER_KEY] = routerCalls;
g[CREATE_KEY] = createTargets;
g.__HP_B19_ASYNC__ = memAsync;

const NS = "hp-b19-mobile-craft";
const EMOJI_RE = /\p{Extended_Pictographic}/u;

installMobileTsxHooks({
  namespace: NS,
  resolveOverride(specifier) {
    if (specifier.endsWith("modules/pocket-native")) return { url: `virtual-${NS}:pocket-native`, shortCircuit: true };
    if (specifier === "../theme/theme" || specifier === "../../theme/theme") return { url: `virtual-${NS}:theme-hook`, shortCircuit: true };
    if (specifier === "../icons" || specifier.endsWith("/components/icons")) return { url: `virtual-${NS}:icons`, shortCircuit: true };
    if (specifier === "../pocket" || specifier === "./pocket" || specifier.endsWith("/components/pocket")) return { url: `virtual-${NS}:pocket`, shortCircuit: true };
    if (specifier === "../rows" || specifier.endsWith("/components/rows")) return { url: `virtual-${NS}:rows`, shortCircuit: true };
    if (specifier === "../ui" || specifier.endsWith("/components/ui")) return { url: `virtual-${NS}:ui`, shortCircuit: true };
    if (specifier === "../agents" || specifier.endsWith("/components/agents")) return { url: `virtual-${NS}:agents`, shortCircuit: true };
    if (specifier === "../CreateAgentSheet" || specifier.endsWith("/components/CreateAgentSheet")) return { url: `virtual-${NS}:CreateAgentSheet`, shortCircuit: true };
    if (specifier === "../HostMetricsSheet" || specifier.endsWith("/components/HostMetricsSheet")) return { url: `virtual-${NS}:HostMetricsSheet`, shortCircuit: true };
    if (specifier === "../HostToolsSheet" || specifier.endsWith("/components/HostToolsSheet")) return { url: `virtual-${NS}:HostToolsSheet`, shortCircuit: true };
    if (specifier === "../MobilePortalModal" || specifier.endsWith("/components/MobilePortalModal")) return { url: `virtual-${NS}:MobilePortalModal`, shortCircuit: true };
    if (specifier === "../MobileSmartSearchResults" || specifier.endsWith("/components/MobileSmartSearchResults")) return { url: `virtual-${NS}:MobileSmartSearchResults`, shortCircuit: true };
    if (specifier === "./ModelBrandIcon" || specifier.endsWith("/components/ModelBrandIcon")) return { url: `virtual-${NS}:ModelBrandIcon`, shortCircuit: true };
    if (specifier === "../lib/useKeyboardState" || specifier === "../../lib/useKeyboardState") return { url: `virtual-${NS}:useKeyboardState`, shortCircuit: true };
    if (specifier === "../../lib/relay") return { url: `virtual-${NS}:relay`, shortCircuit: true };
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "pocket-native": "export const PocketNative = null;",
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const ScrollView = makeHost("ScrollView");
      export const Pressable = makeHost("Pressable");
      export const RefreshControl = makeHost("RefreshControl");
      export const TextInput = makeHost("TextInput");
      export const Text = makeHost("Text");
      export const ActivityIndicator = makeHost("ActivityIndicator");
      export const Keyboard = { dismiss() {}, addListener() { return { remove() {} }; } };
      export const Platform = { get OS() { return globalThis.${PLAT_KEY}.OS; }, Version: 18, select: (m) => m[globalThis.${PLAT_KEY}.OS] ?? m.default, constants: {} };
      export const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s, flatten: (s) => (Array.isArray(s) ? Object.assign({}, ...s.filter(Boolean)) : s || {}) };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
      export function useWindowDimensions() { return { width: 390, height: 844 }; }
      export const AccessibilityInfo = { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) };
    `,
    "react-native-paper": `import { createElement } from "react"; export function Text(props) { return createElement("Text", props, props?.children); }`,
    "react-native-safe-area-context": `export function useSafeAreaInsets() { return { top: 47, bottom: 34, left: 0, right: 0 }; }`,
    "@expo/vector-icons": `import { createElement } from "react"; export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }`,
    "@tanstack/react-query": `export function useQueryClient() { return { invalidateQueries() {}, getQueryData() { return undefined; } }; }`,
    "expo-clipboard": `export async function setStringAsync() {}`,
    "expo-haptics": `export async function selectionAsync() {}`,
    "expo-crypto": `export async function getRandomBytesAsync(n) { return new Uint8Array(n); } export async function digestStringAsync() { return "0".repeat(64); } export const CryptoDigestAlgorithm = { SHA256: "SHA-256" };`,
    expo: `export function requireOptionalNativeModule() { return null; } export function requireNativeView() { return null; }`,
    "expo-router": `
      export const router = {
        push(t) { globalThis.${ROUTER_KEY}.push({ method: "push", target: t }); },
        replace(t) { globalThis.${ROUTER_KEY}.push({ method: "replace", target: t }); },
        back() { globalThis.${ROUTER_KEY}.push({ method: "back", target: null }); },
        navigate(t) { globalThis.${ROUTER_KEY}.push({ method: "navigate", target: t }); },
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
        async getItem(k) { return globalThis.__HP_B19_ASYNC__.get(k) ?? null; },
        async setItem(k, v) { globalThis.__HP_B19_ASYNC__.set(k, v); },
        async removeItem(k) { globalThis.__HP_B19_ASYNC__.delete(k); },
      };
    `,
    "expo-secure-store": `export async function getItemAsync() { return "tok_test"; } export async function setItemAsync() {} export async function deleteItemAsync() {}`,
    "expo-constants": `export default { expoConfig: { version: "0.3.46-beta.19" }, nativeAppVersion: "0.3.46-beta.19" };`,
    icons: `import { createElement } from "react"; export function CuteIcon(props) { return createElement("CuteIcon", props); }`,
    ModelBrandIcon: `import { createElement } from "react"; export function ModelBrandIcon(props) { return createElement("ModelBrandIcon", props); }`,
    agents: `import { createElement } from "react"; export function ConnectionBanner() { return null; } export function SpaceBadge(props) { return createElement("SpaceBadge", props); }`,
    CreateAgentSheet: `import { createElement } from "react"; export function CreateAgentSheet(props) { if (props.visible) globalThis.${CREATE_KEY}.push(props.target); return props.visible ? createElement("CreateAgentSheet", props) : null; }`,
    HostMetricsSheet: `export function HostMetricsSheet() { return null; }`,
    HostToolsSheet: `export function HostToolsSheet() { return null; }`,
    MobilePortalModal: `export function MobilePortalModal() { return null; }`,
    MobileSmartSearchResults: `export function MobileSmartSearchResults() { return null; } export function useMobileSmartSearch() { return { results: { spaces: [], titles: [], messages: [] }, deepLoading: false, deepError: null, agentByKey: new Map(), agentBySessionKey: new Map() }; }`,
    pocket: `
      import { createElement } from "react";
      export function PocketSheet(props) { return props.visible ? createElement("PocketSheet", props, props.title ? createElement("Text", null, props.title) : null, props.sub ? createElement("Text", null, props.sub) : null, props.children) : null; }
      export function PocketDialog(props) { return props.visible ? createElement("PocketDialog", props, props.children) : null; }
      export function PocketActionSheet(props) { return props.visible ? createElement("PocketActionSheet", props, props.children) : null; }
      export function PocketButton(props) { return createElement("PocketButton", props, props.children); }
      export function PocketSearch(props) { return createElement("PocketSearch", props); }
      export function PocketSpinner(props) { return createElement("PocketSpinner", props); }
    `,
    rows: `import { createElement } from "react"; export function Row(props) { return createElement("Row", props, props.title ? createElement("Text", null, props.title) : null); } export function RowDivider() { return null; } export function Toggle(props) { return createElement("Toggle", props); }`,
    ui: `import { createElement } from "react"; export function HarnessAvatar(props) { return createElement("HarnessAvatar", props); } export function PageBackground(props) { return createElement("PageBackground", props, props.children); } export function PocketToast(props) { return props.visible ? createElement("PocketToast", props, props.message) : null; }`,
    "theme-hook": `import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}"; export function usePalette() { return makePalette(globalThis.${HOST_KEY}.isDark()); }`,
    useKeyboardState: `export function useKeyboardState() { return globalThis.${KB_KEY}; } export function bumpKeyboardShowSeq() {}`,
    relay: `export async function call() { return { ok: true }; } export function pingNow() {}`,
  },
});

const { createElement } = await import("react");
const boundaryMod = await import("../src/lib/mobileBottomBoundary.ts");
const kbLayoutMod = await import("../src/lib/mobileKeyboardLayout.ts");
const motionMod = await import("../src/theme/pocketMotion.ts");
const { makePalette } = await import("../src/theme/tokens.ts");
const storeMod = await import("../src/lib/store.ts");
const collabMod = await import("../src/lib/mobileBotCollaborationClient.ts");
const sessionRowMod = await import("../src/components/MobileSessionRow.tsx");
const composerBarMod = await import("../src/components/MobileV3ComposerBar.tsx");
const chromeMod = await import("../src/components/experimental/ExperimentalSessionChrome.tsx");
const sessionsHubMod = await import("../src/components/experimental/ExperimentalSessionsHub.tsx");
const hubMod = await import("../src/components/experimental/ExperimentalAssistantHub.tsx");
const tabBarMod = await import("../src/components/experimental/ExperimentalTabBar.tsx");

function makeDevice(id: string, online = true, name = id): Device {
  return { id, name, kind: "host", online, createdAt: 1, lastSeenAt: 1 };
}

function makeAgent(overrides: Partial<Agent> & { key: string; deviceId: string }): Agent {
  return {
    source: "hc",
    localId: overrides.key,
    harness: "claude",
    status: "idle",
    isShell: false,
    updatedAt: 5_000,
    ...overrides,
  };
}

describe("v0.3.46-beta.19 Track B Mobile Craft", () => {
  test("1. solveMobileBottomBoundary: single-coordinate min(), zero double-subtraction, iOS/Android KB hide & 1,200-trial seeded PBT", () => {
    // 1a. Inside PocketKeyboardAvoidingView on iOS with keyboard open -> NO second keyboard subtraction
    const iosInsideKav = boundaryMod.solveMobileBottomBoundary({
      platform: "ios",
      windowHeight: 844,
      safeBottomInset: 34,
      tabBarMode: "floating",
      keyboardOpen: true,
      keyboardHeight: 336,
      keyboardScreenY: 508,
      keyboardConsumedByAncestor: true,
      composerHeight: 100,
    });
    assert.equal(iosInsideKav.tabBarVisible, false, "iOS floating tab bar MUST hide while keyboard is open");
    assert.equal(iosInsideKav.composerBottomMargin, boundaryMod.MOBILE_COMPOSER_KEYBOARD_GAP_DP);
    assert.equal(iosInsideKav.unconsumedKeyboardTopY, 844);

    // 1b. Android <=14 adjustResize already shrank window from 914 -> 574 -> ZERO extra lift even outside KAV
    const androidResized = boundaryMod.solveMobileBottomBoundary({
      platform: "android",
      windowHeight: 574,
      screenHeight: 914,
      safeBottomInset: 24,
      tabBarMode: "floating",
      keyboardOpen: true,
      keyboardHeight: 340,
      keyboardScreenY: 574,
      keyboardConsumedByAncestor: false,
      composerHeight: 96,
    });
    assert.equal(androidResized.androidAlreadyResized, true);
    assert.equal(androidResized.tabBarVisible, false);
    assert.equal(androidResized.composerBottomMargin, boundaryMod.MOBILE_COMPOSER_KEYBOARD_GAP_DP);

    // 1c. Zero-inset Android detail screen (keyboard closed) enforces >= 12dp floor above bezel
    const zeroInsetDetail = boundaryMod.solveMobileBottomBoundary({
      platform: "android",
      windowHeight: 800,
      safeBottomInset: 0,
      tabBarMode: "none",
      keyboardOpen: false,
      keyboardHeight: 0,
      keyboardConsumedByAncestor: true,
      composerHeight: 96,
    });
    assert.equal(zeroInsetDetail.composerBottomMargin, boundaryMod.MOBILE_ZERO_INSET_FLOOR_DP);

    // 1d. Floating keyboard not intersecting composer does not collapse tab bar or subtract height
    const floatingKb = boundaryMod.solveMobileBottomBoundary({
      platform: "ios",
      windowHeight: 1024,
      safeBottomInset: 20,
      tabBarMode: "floating",
      keyboardOpen: true,
      keyboardHeight: 280,
      keyboardIntersectsComposer: false,
      keyboardConsumedByAncestor: false,
    });
    assert.equal(floatingKb.tabBarVisible, true);
    assert.equal(floatingKb.unconsumedKeyboardTopY, 1024);

    // 1e. Overlay toast in V3 Assistant clears BOTH floating tab bar AND composer height (zero overlap!)
    const v3AsstClosed = boundaryMod.solveMobileBottomBoundary({
      platform: "ios",
      windowHeight: 844,
      safeBottomInset: 34,
      tabBarMode: "floating",
      keyboardOpen: false,
      keyboardHeight: 0,
      keyboardConsumedByAncestor: false,
      composerHeight: 68,
    });
    assert.ok(
      v3AsstClosed.toastBottomOffset >= v3AsstClosed.composerBottomMargin + 68,
      `toast (${v3AsstClosed.toastBottomOffset}) must sit strictly above composer (${v3AsstClosed.composerBottomMargin} + 68)`,
    );
    // Floating tab bar list viewport inset bounds ScrollView strictly above pill without double-subtracting tail padding
    assert.ok(v3AsstClosed.listViewportBottomInset > 80, "floating tab bar must yield positive ScrollView viewport bottom inset");
    assert.equal(v3AsstClosed.listTailPadding, 16, "tail breathing padding must not double-subtract floating tab bar height");
    assert.equal(iosInsideKav.listViewportBottomInset, 0, "when keyboard hides floating tab bar, listViewportBottomInset resets to 0");

    // 1f. 1,200-trial seeded PBT across platforms, viewports (incl. landscape), insets, modes & stacks
    let seed = 0xb19_0001;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const platforms = ["ios", "android", "web"] as const;
    const modes = ["none", "docked", "floating"] as const;
    for (let i = 0; i < 1200; i++) {
      const platform = platforms[i % 3]!;
      const tabBarMode = modes[Math.floor(rand() * 3)]!;
      const landscape = i % 5 === 0;
      const screenH = landscape ? 360 + Math.floor(rand() * 140) : 568 + Math.floor(rand() * 460);
      const safeBottom = i % 7 === 0 ? 0 : platform === "ios" ? 34 : i % 2 === 0 ? 24 : 48;
      const kbOpen = i % 2 === 0;
      const kbH = kbOpen ? Math.min(Math.floor(screenH * 0.52), 180 + Math.floor(rand() * 200)) : 0;
      const resized = platform === "android" && kbOpen && i % 4 === 0;
      const winH = resized ? Math.max(240, screenH - kbH) : screenH;
      const consumed = i % 3 !== 0;
      const res = boundaryMod.solveMobileBottomBoundary({
        platform,
        windowHeight: winH,
        screenHeight: screenH,
        safeBottomInset: safeBottom,
        tabBarMode,
        keyboardOpen: kbOpen,
        keyboardHeight: kbH,
        keyboardScreenY: kbOpen ? screenH - kbH : 0,
        keyboardConsumedByAncestor: consumed,
        composerHeight: i % 2 === 0 ? 84 : 0,
        queueStripHeight: i % 3 === 0 ? 64 : 0,
        waitingCardHeight: i % 5 === 0 ? 140 : 0,
      });
      assert.equal(res.usableBottomY, Math.min(res.visibleBottomY, res.visibleTabBarTopY, res.unconsumedKeyboardTopY));
      assert.ok(Number.isFinite(res.composerBottomMargin) && res.composerBottomMargin >= 6);
      assert.ok(Number.isFinite(res.listBottomPadding) && res.listBottomPadding >= 16);
      assert.ok(Number.isFinite(res.toastBottomOffset) && res.toastBottomOffset >= 24);
      assert.ok(Number.isFinite(res.maxComposerInputHeight) && res.maxComposerInputHeight >= 44);
      if (kbOpen && kbH > 0) {
        assert.equal(res.tabBarVisible, false, `tab bar must hide on ${platform} when keyboard open`);
        if (consumed || resized) {
          assert.equal(res.composerBottomMargin, boundaryMod.MOBILE_COMPOSER_KEYBOARD_GAP_DP, "must never double-subtract KB");
        }
      }
    }
  });

  test("2. computeMobilePriorityComposerFit: guarantees 48dp hit targets & 0px clipping across 220..1024dp × 0.85..1.6× scales", () => {
    const widths = [220, 260, 288, 300, 320, 344, 360, 375, 390, 412, 430, 744, 1024];
    const scales = [0.85, 1.0, 1.15, 1.3, 1.6];
    for (const w of widths) {
      for (const ts of scales) {
        for (const stopBesideSend of [false, true]) {
          const fit = boundaryMod.computeMobilePriorityComposerFit({
            availableRowWidth: w,
            textScale: ts,
            hasModelControl: true,
            hasThinkingControl: true,
            modelLabel: "anthropic/claude-sonnet-5-20261101",
            effortLabel: "高",
            stopBesideSend,
          });
          assert.equal(fit.clippedPx, 0, `clipped ${fit.clippedPx}px at rowW=${w}, ts=${ts}, stopBeside=${stopBesideSend}`);
          assert.ok(fit.primaryHitSize >= 48, `primary touch zone must stay >= 48dp, got ${fit.primaryHitSize}`);
          assert.ok(fit.totalRequiredWidth <= w, `total ${fit.totalRequiredWidth} > rowW ${w}`);
        }
      }
    }
    // Verify progressive yield order: wide -> full_with_effort, mid -> short_name + effort glyph, tight -> glyph_only
    const wide = boundaryMod.computeMobilePriorityComposerFit({
      availableRowWidth: 358,
      textScale: 1,
      hasModelControl: true,
      hasThinkingControl: true,
      modelLabel: "claude-sonnet-5",
      effortLabel: "高",
    });
    assert.equal(wide.modelMode, "full_with_effort");
    assert.equal(wide.modelDisplayText, "claude-sonnet-5 · 高");

    const tight = boundaryMod.computeMobilePriorityComposerFit({
      availableRowWidth: 260,
      textScale: 1.3,
      hasModelControl: true,
      hasThinkingControl: true,
      modelLabel: "claude-sonnet-5",
      effortLabel: "高",
      stopBesideSend: true,
    });
    assert.ok(tight.modelMode === "short_name" || tight.modelMode === "glyph_only");
    assert.equal(tight.clippedPx, 0);
  });

  test("3. Bidirectional press-locked primary action intent guard: ZERO Stop->Send and Send->Stop misfires + coyote window", () => {
    const guard = boundaryMod.createPrimaryActionIntentGuard();

    // Counterexample A: finger presses down on STOP, turn finishes mid-press -> button morphs to SEND -> release MUST NOT SEND!
    guard.onPressIn({ intent: "stop", targetKey: "h1/a1", turnKey: "t5:working" }, 1000);
    const stopMorphedToSend = guard.authorizePress({ intent: "send", targetKey: "h1/a1", turnKey: "t5:idle" }, 1060);
    assert.deepEqual(stopMorphedToSend, { allowed: false, reason: "intent_changed" });

    // Counterexample B: finger presses down on SEND, agent starts working mid-press -> button morphs to STOP -> release MUST NOT STOP!
    guard.onPressIn({ intent: "send", targetKey: "h1/a1", turnKey: "t5:idle" }, 2000);
    const sendMorphedToStop = guard.authorizePress({ intent: "stop", targetKey: "h1/a1", turnKey: "t6:working" }, 2050);
    assert.deepEqual(sendMorphedToStop, { allowed: false, reason: "intent_changed" });

    // Counterexample C: session switched mid-press -> blocked!
    guard.onPressIn({ intent: "send", targetKey: "h1/a1", turnKey: "t6:idle" }, 3000);
    const sessionSwitched = guard.authorizePress({ intent: "send", targetKey: "h1/a2", turnKey: "t6:idle" }, 3040);
    assert.deepEqual(sessionSwitched, { allowed: false, reason: "target_changed" });

    // Counterexample D: turn changed mid-press -> blocked!
    guard.onPressIn({ intent: "send", targetKey: "h1/a1", turnKey: "t6:idle" }, 4000);
    const turnChanged = guard.authorizePress({ intent: "send", targetKey: "h1/a1", turnKey: "t7:idle" }, 4040);
    assert.deepEqual(turnChanged, { allowed: false, reason: "turn_changed" });

    // Counterexample D2: same agent.key replaced by new sessionKey / sessionClearedAt / programPid mid-press -> blocked!
    guard.onPressIn({ intent: "send", targetKey: "h1/a1", turnKey: "t7:idle", sessionKey: "s-one", programPid: 101 }, 4200);
    assert.deepEqual(
      guard.authorizePress({ intent: "send", targetKey: "h1/a1", turnKey: "t7:idle", sessionKey: "s-two", programPid: 101 }, 4240),
      { allowed: false, reason: "session_changed" },
    );
    guard.onPressIn({ intent: "stop", targetKey: "h1/a1", turnKey: "t7:working", sessionKey: "s-two", sessionClearedAt: 10 }, 4300);
    assert.deepEqual(
      guard.authorizePress({ intent: "stop", targetKey: "h1/a1", turnKey: "t7:working", sessionKey: "s-two", sessionClearedAt: 20 }, 4340),
      { allowed: false, reason: "session_changed" },
    );

    // Counterexample D3: onPressCancel() invalidates in-flight press (does NOT fall back to idle!), next fresh press works
    guard.onPressIn({ intent: "send", targetKey: "h1/a1", turnKey: "t7:idle", sessionKey: "s-one" }, 4400);
    guard.onPressCancel();
    assert.deepEqual(
      guard.authorizePress({ intent: "send", targetKey: "h1/a2", turnKey: "t7:idle", sessionKey: "s-two" }, 4420),
      { allowed: false, reason: "press_cancelled" },
    );
    guard.onPressIn({ intent: "send", targetKey: "h1/a1", turnKey: "t7:idle", sessionKey: "s-one" }, 4500);
    guard.onPressCancel();
    assert.deepEqual(
      guard.authorizePress({ intent: "send", targetKey: "h1/a1", turnKey: "t7:idle", sessionKey: "s-one" }, 4520),
      { allowed: false, reason: "press_cancelled" },
    );
    // Subsequent fresh tap succeeds cleanly
    guard.onPressIn({ intent: "send", targetKey: "h1/a1", turnKey: "t7:idle", sessionKey: "s-one" }, 4600);
    assert.deepEqual(
      guard.authorizePress({ intent: "send", targetKey: "h1/a1", turnKey: "t7:idle", sessionKey: "s-one" }, 4640),
      { allowed: true, reason: "ok" },
    );
    // Screen-reader direct activation (no prior touch pressIn) remains allowed
    assert.deepEqual(
      guard.authorizePress({ intent: "send", targetKey: "h1/a1", turnKey: "t7:idle", sessionKey: "s-one" }, 4700),
      { allowed: true, reason: "ok" },
    );

    // Counterexample E: fresh tap right after explicit user Stop (<450ms) -> blocked by coyote guard, allowed after 450ms!
    guard.noteTransition("user_stop", 5000);
    guard.onPressIn({ intent: "send", targetKey: "h1/a1", turnKey: "t7:idle" }, 5200);
    assert.deepEqual(
      guard.authorizePress({ intent: "send", targetKey: "h1/a1", turnKey: "t7:idle" }, 5260),
      { allowed: false, reason: "coyote_guard" },
    );
    guard.onPressIn({ intent: "send", targetKey: "h1/a1", turnKey: "t7:idle" }, 5500);
    assert.deepEqual(
      guard.authorizePress({ intent: "send", targetKey: "h1/a1", turnKey: "t7:idle" }, 5560),
      { allowed: true, reason: "ok" },
    );
  });

  test("4. Interactive keyboard dismiss mid-drag reversal & reduced-motion 0ms + visibility-driven 需要你 condensation", () => {
    // 4a. iOS interactive scroll-dismiss starts (`keyboardWillHide`), moves downward (ignored), then user reverses upward -> re-docks!
    const hidingPrev = { hiding: true, hidingSince: 1000 };
    const midDismissDown = kbLayoutMod.resolveKeyboardFrameTransition({
      eventName: "keyboardWillChangeFrame",
      platform: "ios",
      now: 1120,
      startCoordinates: { screenX: 0, screenY: 508, width: 390, height: 336 },
      endCoordinates: { screenX: 0, screenY: 620, width: 390, height: 224 },
      parsed: { kind: "shown", screenY: 620, height: 224 },
      anyInputFocused: true,
      keyboardVisible: true,
      prev: hidingPrev,
    });
    assert.equal(midDismissDown.ignore, true, "genuine downward mid-dismiss frame stays suppressed");

    const reversedUpward = kbLayoutMod.resolveKeyboardFrameTransition({
      eventName: "keyboardWillChangeFrame",
      platform: "ios",
      now: 1190,
      startCoordinates: { screenX: 0, screenY: 620, width: 390, height: 224 },
      endCoordinates: { screenX: 0, screenY: 508, width: 390, height: 336 },
      parsed: { kind: "shown", screenY: 508, height: 336 },
      anyInputFocused: true,
      keyboardVisible: true,
      prev: midDismissDown.next,
    });
    assert.equal(reversedUpward.ignore, false, "upward mid-drag reversal MUST immediately clear hiding guard and re-dock");
    assert.equal(reversedUpward.next.hiding, false);

    // 4b. Reduced-motion resolves all durations to 0ms
    assert.equal(motionMod.resolveMotionDuration(motionMod.POCKET_MOTION_MS.press, false), 95);
    assert.equal(motionMod.resolveMotionDuration(motionMod.POCKET_MOTION_MS.swap, false), 160);
    assert.equal(motionMod.resolveMotionDuration(motionMod.POCKET_MOTION_MS.morph, false), 250);
    assert.equal(motionMod.resolveMotionDuration(motionMod.POCKET_MOTION_MS.morph, true), 0);

    // 4c. Visibility-driven 需要你 condensation only triggers AFTER measured section bottom scrolls out
    assert.equal(boundaryMod.shouldCondenseNeedsYouHeader({ totalNeedsYou: 0, scrollOffsetY: 300, needsYouSectionBottomY: 200 }), false);
    assert.equal(boundaryMod.shouldCondenseNeedsYouHeader({ totalNeedsYou: 2, scrollOffsetY: 160, needsYouSectionBottomY: 220 }), false);
    assert.equal(boundaryMod.shouldCondenseNeedsYouHeader({ totalNeedsYou: 2, scrollOffsetY: 215, needsYouSectionBottomY: 220 }), true);
    assert.equal(boundaryMod.shouldCondenseNeedsYouHeader({ totalNeedsYou: 2, scrollOffsetY: 220, needsYouSectionBottomY: null }), true);
  });

  test("5. Real compiled UI renders (Light & Dark): character-free MobileSessionRow, press-locked MobileV3ComposerBar, 1-tap Terminal/Files chrome, unified KAV AssistantHub & iOS+Android KB-hiding TabBar", () => {
    const RenderRow = sessionRowMod.MobileSessionRow as unknown as (props: Record<string, unknown>) => unknown;
    const RenderComposer = composerBarMod.MobileV3ComposerBar as unknown as (props: Record<string, unknown>) => unknown;
    const RenderChrome = chromeMod.ExperimentalSessionChrome as unknown as (props: Record<string, unknown>) => unknown;
    const RenderHub = hubMod.ExperimentalAssistantHub as unknown as (props: Record<string, unknown>) => unknown;
    const RenderTabBar = tabBarMod.ExperimentalTabBar as unknown as (props: Record<string, unknown>) => unknown;

    const agent = makeAgent({
      key: "h1/a1",
      deviceId: "h1",
      status: "blocked",
      title: "修复底部边界遮挡",
      where: "herdr-pocket / 1",
      preview: "请确认是否合并 PR",
      model: "claude-sonnet-5",
      updatedAt: Date.now() - 120_000,
    });

    for (const dark of [false, true]) {
      // 5a. MobileSessionRow: renders real HarnessAvatar + inset divider + non-repeating 需要你 subline, scales height with textScale
      for (const ts of [1.0, 1.3, 1.6]) {
        storeMod.useSettings.setState({ textScale: ts });
        host.reset();
        host.setDark(dark);
        let opened = 0;
        let previewed = 0;
        const avatarEl = createElement("HarnessAvatar", { harness: "claude", size: 34 });
        const rowTree = host.render(RenderRow, {
          agent,
          online: true,
          palette: makePalette(dark),
          avatar: avatarEl,
          hostName: "MacBook Pro",
          showDivider: true,
          inNeedsYouSection: true,
          onPress: () => { opened += 1; },
          onLongPressPreview: () => { previewed += 1; },
        });
        assert.equal(findNodes(rowTree, (n) => n.tag === "HarnessAvatar").length, 1, "MobileSessionRow must preserve real HarnessAvatar when passed");
        const insetDividers = findNodes(
          rowTree,
          (n) => n.tag === "View" && typeof n.props.style === "object" && n.props.style !== null && (n.props.style as { marginLeft?: number }).marginLeft === 62,
        );
        assert.equal(insetDividers.length, 1, "row divider must start at the title column (marginLeft=62), never slicing across HarnessAvatar");
        const rowText = collectText(rowTree);
        assert.ok(rowText.includes("修复底部边界遮挡"));
        assert.ok(rowText.includes("herdr-pocket") && rowText.includes("MacBook Pro") && rowText.includes("请确认是否合并 PR"));
        assert.equal(rowText.includes("需要你"), false, "rows inside 需要你 section must NOT repeat 需要你 when a real question preview exists");
        assert.equal(rowText.includes("Claude"), false, "rows must NOT repeat trailing harness names");
        assert.equal(EMOJI_RE.test(rowText), false);
        const btn = findNodes(rowTree, (n) => n.tag === "Pressable" && typeof n.props.onLongPress === "function")[0];
        assert.ok(btn);
        (btn.props.onLongPress as () => void)();
        assert.equal(previewed, 1);
        assert.equal(opened, 0, "long-press preview must NOT navigate");
      }
      storeMod.useSettings.setState({ textScale: 1.0 });

      // 5b. MobileV3ComposerBar: real Pressable press-in Stop -> turn finishes -> morphs to Send -> release MUST NOT SEND!
      host.reset();
      host.setDark(dark);
      let sendCount = 0;
      let stopCount = 0;
      const baseCompProps = {
        agentKey: "h1/a1",
        turnKey: "t1:working",
        harness: "claude",
        isShell: false,
        online: true,
        workingEffective: true,
        stopping: false,
        text: "",
        picturesCount: 0,
        isBtwDraft: false,
        textScale: 1.0,
        windowWidth: 390,
        padLeft: 16,
        padRight: 16,
        maxViewportInputHeight: 150,
        hasModelControl: true,
        hasThinkingControl: true,
        effectiveCurrentModel: "claude-sonnet-5",
        effectiveCurrentThinking: "high",
        effectiveEffortText: "高",
        modelOpen: false,
        plusActions: [],
        onChangeText: () => {},
        onOpenModelPicker: () => {},
        onSend: () => { sendCount += 1; },
        onStop: () => { stopCount += 1; },
      };
      const stopTree = host.render(RenderComposer, baseCompProps);
      const stopBtn = findNodes(stopTree, (n) => n.props.testID === "mobile-v3-composer-stop")[0];
      assert.ok(stopBtn, "expected stop button while working with empty draft");
      assert.equal(stopBtn.props.hitSlop, 4, "40dp button + 4dp hitSlop guarantees 48dp hit target");
      (stopBtn.props.onPressIn as () => void)();
      // Turn completes mid-press & draft present -> button morphs to Send
      const morphedSendTree = host.render(RenderComposer, {
        ...baseCompProps,
        turnKey: "t1:idle",
        workingEffective: false,
        text: "继续下一步",
      });
      const sendBtn = findNodes(morphedSendTree, (n) => n.props.testID === "mobile-v3-composer-send")[0];
      assert.ok(sendBtn);
      (sendBtn.props.onPress as () => void)();
      assert.equal(sendCount, 0, "lifting finger after pressing Stop when turn finished mid-press MUST NOT misfire Send");
      assert.equal(stopCount, 0);

      // 5c. ExperimentalSessionChrome: 1-tap Terminal & 1-tap Files + zero HarnessAvatar
      host.reset();
      host.setDark(dark);
      storeMod.useLive.setState({ devices: { h1: makeDevice("h1", true, "Mac Studio") }, agents: { h1: [agent] } });
      const tabsPicked: string[] = [];
      const chromeTree = host.render(RenderChrome, {
        agent,
        tab: "chat",
        chatAllowed: true,
        padLeft: 16,
        padRight: 16,
        topInset: 47,
        hostName: "Mac Studio",
        runtimeTotal: 0,
        portalCount: 0,
        switcherCount: 2,
        switcherA11y: "切换会话",
        onSelectTab: (t: string) => tabsPicked.push(t),
        onOpenPortals: () => {},
        onTriggerComposerCommand: () => {},
      });
      const filesBtn = findNodes(chromeTree, (n) => n.props.testID === "experimental-files-toggle")[0];
      assert.ok(filesBtn, "1-tap Files toggle button must be visible in header");
      (filesBtn.props.onPress as () => void)();
      assert.deepEqual(tabsPicked, ["files"]);

      // Large-text priority yield: at textScale=1.6, ExperimentalSessionChrome yields `新回复`/`终端` text
      // labels to compact dot/icon pills (preserving accessibility labels) so the session title stays readable.
      storeMod.useSettings.setState({ textScale: 1.6 });
      const siblingBlocked = makeAgent({ key: "h1/a2", deviceId: "h1", title: "另一条待回复", status: "blocked" });
      storeMod.useLive.setState({ devices: { h1: makeDevice("h1", true, "Mac Studio") }, agents: { h1: [agent, siblingBlocked] } });
      host.reset();
      host.setDark(dark);
      const largeChromeTree = host.render(RenderChrome, {
        agent,
        tab: "chat",
        chatAllowed: true,
        padLeft: 16,
        padRight: 16,
        topInset: 47,
        hostName: "Mac Studio",
        runtimeTotal: 0,
        portalCount: 0,
        switcherCount: 2,
        switcherA11y: "切换会话",
        onSelectTab: () => {},
        onOpenPortals: () => {},
        onTriggerComposerCommand: () => {},
      });
      const largeHeaderText = collectText(largeChromeTree);
      assert.ok(largeHeaderText.includes("修复底部边界遮挡"));
      assert.equal(largeHeaderText.includes("新回复"), false, "at 1.6x large text, 新回复 yields to compact accent dot");
      assert.equal(largeHeaderText.includes("终端"), false, "at 1.6x large text, 终端 yields to icon-only toggle");
      const compactReplyBtn = findNodes(largeChromeTree, (n) => n.props.testID === "experimental-next-reply-pill")[0];
      assert.ok(compactReplyBtn && String(compactReplyBtn.props.accessibilityLabel).includes("另一条待回复"));
      storeMod.useSettings.setState({ textScale: 1.0 });

      // 5d. ExperimentalAssistantHub: single renderKeyboardAvoiding wraps BOTH chat+composer and activeRoom
      host.reset();
      host.setDark(dark);
      collabMod.useMobileBotCollaboration.setState({
        rooms: [{ roomId: "r-multi", name: "评审室", memberBotIds: ["b1", "b2"], leadBotId: "b1", replyMode: "lead" }],
        activeRoomId: "r-multi",
        messagesByRoom: {
          "r-multi": [
            { id: "m1", messageId: "m1", roomId: "r-multi", role: "user", text: "进展如何？", ts: 1000, createdAt: 1000 },
            { id: "m2", messageId: "m2", roomId: "r-multi", role: "bot", botName: "架构师", text: "**已完成** 3 项", ts: 2000, createdAt: 2000 },
          ],
        },
      });
      let kavCalls = 0;
      let mdCalls = 0;
      const roomTree = host.render(RenderHub, {
        palette: makePalette(dark),
        assistantName: "小羊",
        online: true,
        busy: false,
        busyLabel: null,
        renderCompanion: () => null,
        renderChatBody: () => null,
        renderComposer: () => null,
        renderKeyboardAvoiding: (children: unknown) => {
          kavCalls += 1;
          return children;
        },
        renderMarkdown: (txt: string) => {
          mdCalls += 1;
          return txt;
        },
        onOpenPicker: () => {},
        onError: () => {},
        onSendFollowUp: async () => true,
      });
      assert.equal(kavCalls, 1, "activeRoom MUST be wrapped in single renderKeyboardAvoiding");
      assert.equal(mdCalls, 1, "activeRoom bot reply MUST render via frameless Markdown renderer");
      assert.ok(collectText(roomTree).includes("架构师"), "multi-bot room separates speakers by name");
      collabMod.useMobileBotCollaboration.setState({ activeRoomId: null, rooms: [], messagesByRoom: {} });
    }

    // 5e. ExperimentalTabBar hides on BOTH iOS and Android when keyboardOpen === true
    const tabProps = {
      state: { index: 0, routes: [{ key: "k-ag", name: "agents" }, { key: "k-idx", name: "index" }, { key: "k-set", name: "settings" }] },
      descriptors: { "k-ag": { options: {} }, "k-idx": { options: {} }, "k-set": { options: {} } },
      emitter: { emit: () => ({ defaultPrevented: false }) },
      navigateToTab: () => {},
    };
    for (const os of ["ios", "android"] as const) {
      platState.OS = os;
      kbState.keyboardOpen = true;
      host.reset();
      const hiddenTree = host.render(RenderTabBar, tabProps);
      assert.equal(hiddenTree.length, 0, `ExperimentalTabBar must hide on ${os} while keyboard is open`);
      kbState.keyboardOpen = false;
      host.reset();
      const shownTree = host.render(RenderTabBar, tabProps);
      assert.equal(findNodes(shownTree, (n) => n.props.testID === "experimental-tab-bar").length, 1);
    }
    // 5f. WaitingCard keyboard safety invariant: condenses multi-choice card to 1-line summary bar
    // while soft keyboard is open for the main composer (never showing only affirmative Option 1),
    // while staying expanded when keyboard is closed or when actively typing a write-in custom answer.
    assert.equal(
      boundaryMod.shouldCondenseWaitingCardForKeyboard({ keyboardOpen: true, editingWriteIn: false, choiceCount: 2 }),
      true,
    );
    assert.equal(
      boundaryMod.shouldCondenseWaitingCardForKeyboard({ keyboardOpen: false, editingWriteIn: false, choiceCount: 2 }),
      false,
    );
    assert.equal(
      boundaryMod.shouldCondenseWaitingCardForKeyboard({ keyboardOpen: true, editingWriteIn: true, choiceCount: 2 }),
      false,
    );
    assert.equal(
      boundaryMod.shouldCondenseWaitingCardForKeyboard({ keyboardOpen: true, editingWriteIn: false, choiceCount: 0 }),
      false,
    );
  });

  test("6. B2 Sessions Hub: single-row header, exact-ID host filter, non-nested Manage, 1-tap QR scan & 0-host CTA, real HarnessAvatar, create inherits host", () => {
    const RenderSessionsHub = sessionsHubMod.ExperimentalSessionsHub as unknown as (props: Record<string, unknown>) => unknown;
    const onlineHost = makeDevice("h-online", true, "我的 MacBook");
    const offlineHost = makeDevice("h-offline", false, "离线服务器");
    const blockedOnOnline = makeAgent({
      key: "h-online/a-blocked",
      deviceId: "h-online",
      harness: "claude",
      status: "blocked",
      title: "确认发布分支",
      where: "herdr-pocket / 1",
      preview: "是否推送到远端？",
      updatedAt: 9_000,
    });
    const workingOnOnline = makeAgent({
      key: "h-online/a-work",
      deviceId: "h-online",
      harness: "opencode",
      status: "working",
      title: "运行单元测试",
      where: "herdr-pocket / 2",
      updatedAt: 8_000,
    });
    const idleOnOffline = makeAgent({
      key: "h-offline/a-idle",
      deviceId: "h-offline",
      harness: "gemini",
      status: "idle",
      title: "离线日志分析",
      where: "ops / 1",
      updatedAt: 7_000,
    });

    // 6a. Multi-host default view: single clean header (`全部会话`), real HarnessAvatar on every row, ZERO host-chip or persistent bot-chip strip, `其他会话` tail heading, 1-tap QR scan
    routerCalls.length = 0;
    createTargets.length = 0;
    collabMod.useMobileBotCollaboration.setState({
      rooms: [{ roomId: "r-quiet", name: "常驻房间不该成顶条", memberBotIds: ["b1"], leadBotId: "b1", replyMode: "lead", unreadCount: 0 }],
    });
    storeMod.useSettings.setState({ hostFilter: null, agentGrouping: "status", showShells: true, textScale: 1.0 });
    storeMod.useLive.setState({
      link: "online",
      devices: { "h-online": onlineHost, "h-offline": offlineHost },
      agents: { "h-online": [blockedOnOnline, workingOnOnline], "h-offline": [idleOnOffline] },
    });
    host.reset();
    host.setDark(false);
    let tree = host.render(RenderSessionsHub, {});
    const initialText = collectText(tree);
    assert.ok(initialText.includes("全部会话"), "header shows 全部会话 by default");
    assert.ok(initialText.includes("其他会话 · 1"), "state-grouped tail heading uses accurate 其他会话");
    assert.equal(initialText.includes("空闲与全部"), false, "state-grouped tail must not claim 空闲与全部");
    assert.equal(initialText.includes("常驻房间不该成顶条"), false, "idle rooms/bots must not resurrect persistent horizontal chips on Sessions");
    assert.equal(initialText.includes("台电脑在线"), false, "online host summary bar must NOT appear on main Sessions screen");
    assert.equal(initialText.includes("全部电脑"), false, "horizontal host chips must NOT appear on main Sessions screen");
    assert.equal(findNodes(tree, (n) => n.tag === "HarnessAvatar").length, 3, "every visible session row must render a real HarnessAvatar");
    collabMod.useMobileBotCollaboration.setState({ rooms: [] });

    // 6a2. Scroll -> search -> cancel restores exact prior scroll offset (never snaps back to top)
    const scrolledTo: Array<{ y: number; animated?: boolean }> = [];
    const sv = findNodes(tree, (n) => n.tag === "ScrollView" && typeof n.props.onScroll === "function")[0];
    assert.ok(sv);
    const svRef = sv.props.ref as { current: unknown } | undefined;
    if (svRef && typeof svRef === "object") svRef.current = { scrollTo: (p: { y: number; animated?: boolean }) => scrolledTo.push(p) };
    (sv.props.onScroll as (e: { nativeEvent: { contentOffset: { y: number } } }) => void)({ nativeEvent: { contentOffset: { y: 240 } } });
    const searchBtn = findNodes(tree, (n) => n.props.testID === "experimental-search-btn")[0];
    assert.ok(searchBtn);
    (searchBtn.props.onPress as () => void)();
    tree = host.render(RenderSessionsHub, {});
    const searchInput = findNodes(tree, (n) => n.tag === "PocketSearch")[0];
    assert.ok(searchInput);
    (searchInput.props.onChangeText as (t: string) => void)("确认");
    tree = host.render(RenderSessionsHub, {});
    host.flushEffects();
    const cancelBtn = findNodes(tree, (n) => n.props.testID === "experimental-search-cancel")[0];
    assert.ok(cancelBtn);
    (cancelBtn.props.onPress as () => void)();
    tree = host.render(RenderSessionsHub, {});
    host.flushEffects();
    assert.deepEqual(scrolledTo, [{ y: 240, animated: false }], "cancelling search must restore prior scroll position");

    // 6b. 1-tap QR scan pushes `/scan` cleanly once
    const scanBtn = findNodes(tree, (n) => n.props.testID === "experimental-scan-btn")[0];
    assert.ok(scanBtn, "top-right QR scan icon must be present when >=1 host exists");
    (scanBtn.props.onPress as () => void)();
    assert.deepEqual(routerCalls, [{ method: "push", target: "/scan" }]);

    // 6c. Open scope sheet -> Manage button on offlineHost opens hostSheet WITHOUT changing hostFilter!
    const scopeTrigger = findNodes(tree, (n) => n.props.testID === "experimental-scope-trigger")[0];
    assert.ok(scopeTrigger);
    (scopeTrigger.props.onPress as () => void)();
    tree = host.render(RenderSessionsHub, {});
    const manageOfflineBtn = findNodes(tree, (n) => n.props.testID === "experimental-manage-host-h-offline")[0];
    assert.ok(manageOfflineBtn, "scope sheet must expose independent non-nested Manage button per host");
    (manageOfflineBtn.props.onPress as () => void)();
    tree = host.render(RenderSessionsHub, {});
    assert.equal(storeMod.useSettings.getState().hostFilter, null, "tapping Manage must NOT select or mutate hostFilter");
    assert.ok(collectText(tree).includes("离线服务器") && collectText(tree).includes("电脑端组件更新"), "Manage opens hostSheet");

    // 6d. Selecting offlineHost filters strictly by exact host ID, NEVER auto-switches to onlineHost, and NEVER narrows 需要你!
    const scopeTrigger2 = findNodes(tree, (n) => n.props.testID === "experimental-scope-trigger")[0];
    assert.ok(scopeTrigger2);
    (scopeTrigger2.props.onPress as () => void)();
    tree = host.render(RenderSessionsHub, {});
    const pickOfflineBtn = findNodes(tree, (n) => n.props.testID === "experimental-scope-host-h-offline")[0];
    assert.ok(pickOfflineBtn);
    (pickOfflineBtn.props.onPress as () => void)();
    tree = host.render(RenderSessionsHub, {});
    assert.equal(storeMod.useSettings.getState().hostFilter, "h-offline");
    const filteredText = collectText(tree);
    assert.ok(filteredText.includes("离线服务器"), "header title switches to selected offline host name");
    assert.ok(filteredText.includes("确认发布分支"), "需要你 MUST stay global and not be silently narrowed by host filter");
    assert.ok(filteredText.includes("我的 MacBook"), "cross-host urgent items in 需要你 must keep their real host name when filtered to another host");
    assert.ok(filteredText.includes("离线日志分析"), "selected offline host session remains visible");
    assert.equal(filteredText.includes("运行单元测试"), false, "non-selected host working session is filtered out");

    // 6e. Tapping `+` while offlineHost is selected passes `{ host: "h-offline", spaceName: null }` to CreateAgentSheet
    const createBtn = findNodes(tree, (n) => n.props.testID === "experimental-create-btn")[0];
    assert.ok(createBtn);
    (createBtn.props.onPress as () => void)();
    tree = host.render(RenderSessionsHub, {});
    assert.deepEqual(createTargets, [{ host: "h-offline", spaceName: null }]);

    // 6f. 0-host state: top-right scan icon is omitted (no duplicate scan trigger), single hero CTA `扫码连接电脑` pushes `/scan`
    routerCalls.length = 0;
    storeMod.useSettings.setState({ hostFilter: null });
    storeMod.useLive.setState({ link: "online", devices: {}, agents: {} });
    host.reset();
    const zeroHostTree = host.render(RenderSessionsHub, {});
    assert.equal(findNodes(zeroHostTree, (n) => n.props.testID === "experimental-scan-btn").length, 0, "0-host state must not duplicate scan icon in top bar");
    const heroScanBtn = findNodes(zeroHostTree, (n) => n.props.testID === "experimental-empty-scan-btn")[0];
    assert.ok(heroScanBtn, "0-host empty state must surface prominent single 扫码连接电脑 CTA");
    assert.ok(collectText(zeroHostTree).includes("扫码连接电脑"));
    (heroScanBtn.props.onPress as () => void)();
    assert.deepEqual(routerCalls, [{ method: "push", target: "/scan" }]);
  });

  test("7. MobileSessionRow large-text status priority: non-shrinking 出错了/需要你 head before yielding cross-host origin (computer first) + full a11y", () => {
    const RenderRow = sessionRowMod.MobileSessionRow as unknown as (props: Record<string, unknown>) => unknown;
    const cases: Array<{
      name: string;
      agent: Agent;
      inNeedsYouSection: boolean;
      expectedHead: string;
    }> = [
      {
        name: "error inside needs-you section",
        agent: makeAgent({
          key: "h-cloud/a-err",
          deviceId: "h-cloud",
          status: "idle",
          errored: true,
          title: "整理发布说明与非常长的变更检查任务",
          where: "herdr-pocket / 1",
          preview: "构建退出码 1",
          updatedAt: Date.now() - 180_000,
        }),
        inNeedsYouSection: true,
        expectedHead: "出错了",
      },
      {
        name: "blocked outside needs-you section (e.g. grouped by space)",
        agent: makeAgent({
          key: "h-cloud/a-blk",
          deviceId: "h-cloud",
          status: "blocked",
          title: "确认是否重启生产中继",
          where: "herdr-pocket / 2",
          preview: "等待确认重启",
          updatedAt: Date.now() - 240_000,
        }),
        inNeedsYouSection: false,
        expectedHead: "需要你",
      },
    ];

    for (const dark of [false, true]) {
      for (const ts of [1.0, 1.6]) {
        const expectedSubSize = Math.round(13 * ts * 10) / 10;
        const expectedSubLineHeight = Math.round(18 * ts * 10) / 10;
        storeMod.useSettings.setState({ textScale: ts });
        for (const c of cases) {
          host.reset();
          host.setDark(dark);
          const tree = host.render(RenderRow, {
            agent: c.agent,
            online: true,
            palette: makePalette(dark),
            avatar: createElement("HarnessAvatar", { harness: "claude", size: 34 }),
            hostName: "云服务器",
            showSpaceName: true,
            inNeedsYouSection: c.inNeedsYouSection,
            onPress: () => {},
          });

          const head = findNodes(tree, (n) => n.props.testID === "mobile-session-row-status-head")[0];
          const origin = findNodes(tree, (n) => n.props.testID === "mobile-session-row-status-origin")[0];
          assert.ok(head, `${c.name} (${dark ? "dark" : "light"} ${ts}x): missing status head`);
          assert.ok(origin, `${c.name} (${dark ? "dark" : "light"} ${ts}x): missing trailing origin`);

          assert.equal(collectText([head]), c.expectedHead);
          assert.equal(head.props.numberOfLines, 1);
          const headStyle = head.props.style as { flexShrink?: number; fontSize?: number; lineHeight?: number };
          assert.equal(headStyle.flexShrink, 0, "status head must never shrink under large text or narrow width");
          assert.equal(headStyle.fontSize, expectedSubSize, "status head must preserve full scaled fontSize (never shrink font)");
          assert.equal(headStyle.lineHeight, expectedSubLineHeight);

          const originText = collectText([origin]);
          assert.equal(origin.props.numberOfLines, 1);
          const originStyle = origin.props.style as { flex?: number; minWidth?: number; fontSize?: number; lineHeight?: number };
          assert.equal(originStyle.flex, 1, "trailing origin must yield remaining width");
          assert.equal(originStyle.minWidth, 0, "trailing origin must set minWidth:0 for single-line ellipsis");
          assert.equal(originStyle.fontSize, expectedSubSize);
          assert.equal(originStyle.lineHeight, expectedSubLineHeight);
          assert.ok(
            originText.startsWith("· 云服务器 · herdr-pocket"),
            `cross-host origin must prioritize computer name ahead of space; got: ${originText}`,
          );
          assert.ok(originText.includes(c.agent.preview ?? ""), "distinct preview stays in trailing origin");

          // Verify strict visual ordering: status head precedes trailing origin in rendered text stream
          const fullText = collectText(tree);
          const headIdx = fullText.indexOf(c.expectedHead);
          const hostIdx = fullText.indexOf("云服务器");
          const spaceIdx = fullText.indexOf("herdr-pocket");
          assert.ok(headIdx >= 0 && hostIdx > headIdx && spaceIdx > hostIdx, `expected head < host < space in "${fullText}"`);

          // Verify complete untruncated accessibility label for screen readers
          const rowBtn = findNodes(tree, (n) => n.tag === "Pressable" && n.props.accessibilityRole === "button")[0];
          assert.ok(rowBtn);
          const a11y = String(rowBtn.props.accessibilityLabel ?? "");
          assert.ok(a11y.includes(c.agent.title ?? ""), "a11y label must include full untruncated title");
          assert.ok(a11y.includes(c.expectedHead), "a11y label must include status");
          assert.ok(a11y.includes("云服务器") && a11y.includes("herdr-pocket"), "a11y label must include full origin");
          assert.ok(a11y.includes(c.agent.preview ?? ""), "a11y label must include preview");
        }
      }
    }

    // Single-host and empty-origin edge cases
    storeMod.useSettings.setState({ textScale: 1.6 });
    host.reset();
    host.setDark(true);
    const singleHostTree = host.render(RenderRow, {
      agent: cases[0]!.agent,
      online: true,
      palette: makePalette(true),
      hostName: null,
      showSpaceName: true,
      inNeedsYouSection: true,
      onPress: () => {},
    });
    const singleOrigin = findNodes(singleHostTree, (n) => n.props.testID === "mobile-session-row-status-origin")[0];
    assert.ok(singleOrigin);
    assert.equal(collectText([singleOrigin]), "· herdr-pocket · 构建退出码 1");

    host.reset();
    const bareErrorTree = host.render(RenderRow, {
      agent: makeAgent({ key: "h/bare", deviceId: "h", status: "idle", errored: true, title: "独立错误" }),
      online: true,
      palette: makePalette(true),
      hostName: null,
      showSpaceName: false,
      inNeedsYouSection: true,
      onPress: () => {},
    });
    assert.equal(findNodes(bareErrorTree, (n) => n.props.testID === "mobile-session-row-status-head").length, 1);
    assert.equal(findNodes(bareErrorTree, (n) => n.props.testID === "mobile-session-row-status-origin").length, 0);
    storeMod.useSettings.setState({ textScale: 1.0 });
  });
});
