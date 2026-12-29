/**
 * Permanent deterministic regression suite for v0.3.46-beta.24 (`T-058` & `T-059`):
 * - T-058A (4s iOS cold-start freeze root cause): `installMobileCryptoPolyfill` wires
 *   `PocketNative.pbkdf2Sha256` onto `globalThis.__pocketNativePbkdf2Sha256` for 0ms JS-thread
 *   derivation on Hermes, and both iOS (`DirectCrypto.swift` CommonCrypto) and Android
 *   (`DirectCrypto.kt` HmacSHA256) expose background-thread `AsyncFunction("pbkdf2Sha256")`.
 * - T-058B (tap delay mechanisms & slow-tap telemetry): tightened `mobileNavGuard` windows
 *   (`220 / 350 / 220`), `PocketActionSheet` executes normal iOS actions in 0ms (no forced 350ms
 *   delay) while preserving bounded deferral ONLY when `deferForNativeModal === true`, and
 *   `trackMobileTapResponsiveness` updates `lastAction` + emits `perf.tap` on >= 150ms stalls.
 * - T-059 (Experimental UI 6-skin StatusIndicatorGlyph parity): real compiled renders across
 *   Light & Dark × all 6 protocol skins (`equalizer`, `radar`, `beacon`, `sector`, `arc`, `spark`)
 *   verifying `MobileSessionRow`, `PocketStatusMark`, `ExperimentalSessionsHub`,
 *   `ExperimentalSessionChrome` switcher, and `ExperimentalSettingsScreen` honor `statusIndicatorSkin`
 *   with zero raw English skin IDs leaked in UI copy.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import test, { describe } from "node:test";
import type { Agent, Device, StatusIndicatorSkin } from "@herdr-pocket/protocol";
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

const HOST_KEY = "__HP_B24_HOST__";
const LOGS_KEY = "__HP_B24_APPLOGS__";
const RAF_QUEUE_KEY = "__HP_B24_RAF_QUEUE__";
const PERF_NOW_KEY = "__HP_B24_PERF_NOW__";
const host = createInteractiveReactHost();
const applogs: Array<{ level: string; kind: string; msg: string; data?: Record<string, unknown> }> = [];
const rafQueue: Array<() => void> = [];

const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[LOGS_KEY] = applogs;
g[RAF_QUEUE_KEY] = rafQueue;
g[PERF_NOW_KEY] = 1_000;
g.__HP_B24_ASYNC__ = new Map<string, string>();
g.__POCKET_TEST_SVG__ = {
  default: "Svg",
  Svg: "Svg",
  Circle: "SvgCircle",
  Path: "SvgPath",
  Rect: "SvgRect",
};

const NS = "hp-b24-freeze-tap-status";

installMobileTsxHooks({
  namespace: NS,
  resolveOverride(specifier) {
    const v = (k: string) => ({ url: `virtual-${NS}:${k}`, shortCircuit: true as const });
    if (specifier === "../theme/theme" || specifier === "../../theme/theme") return v("theme");
    if (specifier === "./applog") return v("applog");
    if (specifier === "../lib/mobileSessionEventsCache" || specifier === "../../lib/mobileSessionEventsCache") return v("events-cache");
    if (specifier === "../lib/relay" || specifier === "../../lib/relay") return v("relay");
    if (specifier === "../lib/useKeyboardState" || specifier === "../../lib/useKeyboardState") return v("kb");
    if (specifier === "../pocket" || specifier === "./pocket") return v("pocket-stub");
    if (specifier === "../rows" || specifier === "./rows") return v("rows");
    if (specifier === "../ui" || specifier === "./ui") return v("ui");
    if (specifier === "../agents" || specifier === "./agents") return v("agents");
    if (specifier === "../CreateAgentSheet" || specifier === "../HostMetricsSheet" || specifier === "../HostToolsSheet" || specifier === "../MobilePortalModal") return v("null-sheets");
    if (specifier === "../MobileSmartSearchResults") return v("smart-search");
    if (specifier === "./ExperimentalSessionsSheets") return v("sessions-sheets");
    if (specifier === "../MobileLivingCompanion") return v("companion");
    if (specifier === "../../lib/alerts") return v("alerts");
    if (specifier === "../../lib/update") return v("update");
    if (specifier === "../../lib/voice") return v("voice");
    if (specifier === "../../lib/session") return v("session");
    if (specifier === "../../lib/assistant") return v("assistant");
    if (specifier === "../../lib/assistantConfig") return v("assistant-config");
    if (specifier === "../../lib/extensions") return v("extensions");
    if (specifier.endsWith("modules/pocket-native")) return v("pocket-native");
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "react-native": `
      import { createElement } from "react";
      const makeTag = (name) => (props) => createElement(name, props, props?.children);
      export const View = makeTag("View");
      export const Text = makeTag("Text");
      export const Image = makeTag("Image");
      export const Pressable = (props) => {
        const style = typeof props?.style === "function" ? props.style({ pressed: false }) : props?.style;
        const children = typeof props?.children === "function" ? props.children({ pressed: false }) : props?.children;
        return createElement("Pressable", { ...props, style }, children);
      };
      export const ScrollView = makeTag("ScrollView");
      export const FlatList = (props) => {
        const items = Array.isArray(props?.data) ? props.data : [];
        return createElement("FlatList", props, items.map((item, index) => props.renderItem?.({ item, index }) ?? null));
      };
      export const RefreshControl = makeTag("RefreshControl");
      export const Modal = (props) => createElement("Modal", props, props.children);
      export const TextInput = makeTag("TextInput");
      export const ActivityIndicator = makeTag("ActivityIndicator");
      export const Platform = { OS: "ios", Version: "27.2.1", select: (m) => m.ios ?? m.default };
      export const Keyboard = { dismiss: () => {}, isVisible: () => false };
      export const Linking = { openURL: async () => true };
      export const PixelRatio = { getFontScale: () => 1, get: () => 3 };
      export const Dimensions = { get: () => ({ width: 402, height: 874 }) };
      export const useWindowDimensions = () => ({ width: 402, height: 874 });
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s, flatten: (s) => Array.isArray(s) ? Object.assign({}, ...s.filter(Boolean)) : (s || {}) };
      export const AccessibilityInfo = { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove: () => {} }) };
      export const AppState = { currentState: "active", addEventListener: () => ({ remove: () => {} }) };
      class AnimVal { constructor(v) { this.v = v; } setValue(v) { this.v = v; } stopAnimation() {} interpolate() { return "0deg"; } }
      export const Animated = {
        Value: AnimVal,
        View: makeTag("AnimatedView"),
        delay: () => ({ start: () => {}, stop: () => {} }),
        timing: () => ({ start: (cb) => cb?.({ finished: true }), stop: () => {} }),
        spring: () => ({ start: () => {}, stop: () => {} }),
        sequence: () => ({ start: () => {}, stop: () => {} }),
        parallel: () => ({ start: (cb) => cb?.({ finished: true }), stop: () => {} }),
        loop: () => ({ start: () => {}, stop: () => {} }),
      };
      export const Easing = { linear: (x) => x, inOut: (f) => f, out: (f) => f, in: (f) => f, sin: (x) => x, cubic: (x) => x, quad: (x) => x };
      export const PanResponder = { create: () => ({ panHandlers: {} }) };
    `,
    "react-native-paper": `import { createElement } from "react"; export const Text = (props) => createElement("Text", props, props?.children);`,
    "react-native-safe-area-context": `export const useSafeAreaInsets = () => ({ top: 47, bottom: 34, left: 0, right: 0 });`,
    "@expo/vector-icons": `import { createElement } from "react"; export const MaterialCommunityIcons = (props) => createElement("Icon", props);`,
    "@tanstack/react-query": `export const useQueryClient = () => ({ getQueryData: () => undefined, invalidateQueries: () => {} });`,
    "@react-native-async-storage/async-storage": `
      export default {
        getItem: async (k) => globalThis.__HP_B24_ASYNC__.get(k) ?? null,
        setItem: async (k, v) => { globalThis.__HP_B24_ASYNC__.set(k, v); },
        removeItem: async (k) => { globalThis.__HP_B24_ASYNC__.delete(k); },
      };
    `,
    "expo-router": `export const Stack = { Screen: () => null }; export const router = { push: () => {}, replace: () => {}, navigate: () => {}, back: () => {}, canGoBack: () => true, setParams: () => {} }; export const useFocusEffect = () => {}; export const useIsFocused = () => true; export const useLocalSearchParams = () => ({}); export const useNavigation = () => ({ addListener: () => () => {}, setOptions: () => {} });`,
    "expo-haptics": `export async function selectionAsync() {}`,
    "expo-clipboard": `export async function setStringAsync() {}`,
    "expo-secure-store": `export async function getItemAsync() { return "tok"; } export async function setItemAsync() {} export async function deleteItemAsync() {}`,
    "expo-constants": `export default { expoConfig: { version: "0.3.46-beta.24" }, nativeAppVersion: "0.3.46-beta.24" };`,
    "expo-crypto": `export async function getRandomBytesAsync(n) { return new Uint8Array(n); } export async function digestStringAsync() { return "0".repeat(64); } export const CryptoDigestAlgorithm = { SHA256: "SHA-256" };`,
    "expo-linear-gradient": `import { createElement } from "react"; export const LinearGradient = (props) => createElement("LinearGradient", props, props.children);`,
    "expo-blur": `import { createElement } from "react"; export const BlurView = (props) => createElement("BlurView", props, props.children);`,
    "react-native-svg": `import { createElement } from "react"; const mk = (n) => (p) => createElement(n, p, p?.children); export const Svg = mk("Svg"); export const Circle = mk("SvgCircle"); export const Path = mk("SvgPath"); export const Rect = mk("SvgRect"); export const Line = mk("SvgLine"); export const G = mk("SvgG"); export const Defs = mk("SvgDefs"); export const LinearGradient = mk("SvgLinearGradient"); export const Stop = mk("SvgStop"); export default Svg;`,
    "react-native-reanimated": `import { createElement } from "react"; const anim = () => ({ duration: () => ({ springify: () => ({}) }), springify: () => ({}) }); export default { View: (p) => createElement("AnimatedView", p, p.children) }; export const FadeIn = anim(); export const FadeInDown = anim(); export const FadeOut = anim(); export const Layout = anim(); export const Easing = { bezier: () => (t) => t, inOut: (f) => f, out: (f) => f, in: (f) => f, sin: (x) => x, cubic: (x) => x, quad: (x) => x, linear: (x) => x }; export const cancelAnimation = () => {}; export const useSharedValue = (v) => ({ value: v }); export const useAnimatedStyle = (fn) => (typeof fn === "function" ? fn() : {}); export const withTiming = (v) => v; export const withSpring = (v) => v; export const withDelay = (_d, v) => v; export const withRepeat = (v) => v; export const withSequence = (...xs) => xs[0];`,
    expo: `export const requireOptionalNativeModule = () => null; export const requireNativeView = () => null;`,
    applog: `export const DEFERRED_LOG_UPLOAD_MS = 1500; export function applog(level, kind, msg, data) { globalThis[${JSON.stringify(LOGS_KEY)}].push({ level, kind, msg, data }); }`,
    theme: `import { makePalette } from "../src/theme/tokens.ts"; const H = () => globalThis[${JSON.stringify(HOST_KEY)}]; export function usePalette() { return makePalette(H().isDark()); }`,
    "events-cache": `export function prefetchMobileSessionEvents() {}`,
    relay: `export async function call() { return { ok: true }; } export function pingNow() {}`,
    kb: `export const useKeyboardState = () => ({ keyboardOpen: false, keyboardHeight: 0, keyboardScreenY: 874 });`,
    "pocket-stub": `
      import { createElement } from "react";
      export const PocketSheet = (props) => props.visible ? createElement("PocketSheet", props, props.title ? createElement("Text", null, props.title) : null, props.children) : null;
      export const PocketDialog = (props) => props.visible ? createElement("PocketDialog", props, props.children) : null;
      export const PocketButton = (props) => createElement("PocketButton", props, props.children);
      export const PocketSegmented = (props) => createElement("PocketSegmented", props);
      export const PocketSearch = (props) => createElement("PocketSearch", props);
      export const PocketSpinner = () => null;
    `,
    rows: `import { createElement } from "react"; export const Row = (props) => createElement("Row", props, props.title ? createElement("Text", null, props.title) : null, props.sub ? createElement("Text", null, props.sub) : null, props.right ?? null); export const RowDivider = () => null; export const Toggle = (props) => createElement("Toggle", props);`,
    ui: `import { createElement } from "react"; export const HarnessAvatar = (props) => createElement("HarnessAvatar", props); export const PageBackground = (props) => createElement("PageBackground", props, props.children); export const PocketToast = () => null; export const IconTile = (props) => createElement("IconTile", props); export const SectionHeader = (props) => createElement("SectionHeader", props, props.title ? createElement("Text", null, props.title) : null); export const Card = (props) => createElement("Card", props, props.children); export const CardDivider = () => null; export const Chip = (props) => createElement("Chip", props, props.label ? createElement("Text", null, props.label) : props.children);`,
    agents: `export const ConnectionBanner = () => null; export const SpaceBadge = () => null;`,
    "null-sheets": `export const CreateAgentSheet = () => null; export const HostMetricsSheet = () => null; export const HostToolsSheet = () => null; export const MobilePortalModal = () => null;`,
    "smart-search": `export const MobileSmartSearchResults = () => null; export const useMobileSmartSearch = () => ({ results: [], deepLoading: false, deepError: null, agentByKey: new Map(), agentBySessionKey: new Map() });`,
    "sessions-sheets": `export const ExperimentalHostManageSheet = () => null; export const ExperimentalSessionPreviewSheet = () => null; export const ExperimentalSessionsScopeSheet = () => null;`,
    companion: `export const CompanionPickerSheet = () => null; export const MobileLivingCompanion = () => null;`,
    alerts: `export const alertsInBackground = false; export const alertsSupported = true; export const askNotificationPermission = async () => true; export const useAlerts = () => ({ connected: true, notificationsAllowed: true });`,
    update: `export const updatesSupported = false; export const currentVersion = () => "0.3.46-beta.24"; export const checkForUpdate = async () => {}; export const downloadUpdate = async () => {}; export const installUpdate = async () => {}; export const useNewRelease = () => null; export const useUpdate = () => ({ phase: "idle", note: null });`,
    voice: `export const voiceprintSupported = false; export const syncNativeVoice = () => {};`,
    session: `export const signOut = async () => {};`,
    assistant: `export const loadAssistant = async () => {}; export const loadAssistantSettings = async () => {}; export const pushGlobalAppearanceSettings = async () => {}; export const setAssistantConfirm = async () => {}; export const setTeaHouseEnabled = async () => {}; export const updateAssistantPlugins = async () => {}; export const useAssistant = (sel) => sel({ items: [], unread: 0, teaHouseEnabled: false, confirm: "never", plugins: {}, pluginConfigs: {} });`,
    "assistant-config": `export const useAssistantConfig = (sel) => sel({ config: null });`,
    extensions: `const st = { activeThemeId: "default", customThemes: [], setActiveTheme: () => {}, pocketPlugins: {}, setPocketPluginEnabled: () => {} }; export const getAvailableMobileThemes = () => []; export const useExtensions = Object.assign((sel) => (typeof sel === "function" ? sel(st) : st), { getState: () => st, subscribe: () => () => {} });`,
    "pocket-native": `import { createElement } from "react"; export const PocketNative = null; export const PocketAnimatedImageView = (p) => createElement("PocketAnimatedImageView", p);`,
  },
});

const { STATUS_INDICATOR_SKINS } = await import("@herdr-pocket/protocol");
const { installMobileCryptoPolyfill } = await import("../src/lib/cryptoPolyfill.ts");
const { AGENT_OPEN_LOCK_MS, AGENT_SAME_TARGET_LOCK_MS, GO_BACK_LOCK_MS } = await import("../src/lib/mobileNavGuard.ts");
const {
  MOBILE_SLOW_TAP_THRESHOLD_MS,
  getMobilePerfContext,
  setMobilePerfContext,
  trackMobileTapResponsiveness,
} = await import("../src/lib/perfTelemetry.ts");
const { useLive, useSettings } = await import("../src/lib/store.ts");
const { MobileSessionRow, PocketStatusMark } = await import("../src/components/MobileSessionRow.tsx");
const { PocketActionSheet } = await import("../src/components/pocket.tsx");
const { ExperimentalSessionChrome } = await import("../src/components/experimental/ExperimentalSessionChrome.tsx");
const { ExperimentalSettingsScreen } = await import("../src/components/experimental/ExperimentalSettingsScreen.tsx");
const { makePalette } = await import("../src/theme/tokens.ts");

function readMobileFile(rel: string): string {
  return fs.readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
}

function makeDevice(id: string, online = true, name = "MacBook"): Device {
  return { id, name, kind: "host", online, createdAt: 1, lastSeenAt: 1 };
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    key: "h1/a1",
    deviceId: "h1",
    name: "worker-1",
    title: "实时任务",
    harness: "claude",
    source: "hc",
    status: "working",
    cwd: "/workspace/demo",
    where: "demo",
    preview: "正在运行",
    updatedAt: 1_700_000_000_000,
    statusSince: 1_700_000_000_000,
    ...overrides,
  } as Agent;
}

describe("T-058: Eliminate 4s iOS PBKDF2 freeze, artificial tap delays & wire slow-tap telemetry", () => {
  test("T-058A: iOS & Android native modules expose background-thread PBKDF2-HMAC-SHA256 and cryptoPolyfill binds global hook", async () => {
    const swiftCrypto = readMobileFile("modules/pocket-native/ios/DirectCrypto.swift");
    const swiftMod = readMobileFile("modules/pocket-native/ios/PocketNativeModule.swift");
    const ktCrypto = readMobileFile("modules/pocket-native/android/src/main/java/dev/crosery/pocket/DirectCrypto.kt");
    const ktMod = readMobileFile("modules/pocket-native/android/src/main/java/dev/crosery/pocket/PocketNativeModule.kt");

    assert.match(swiftCrypto, /import CommonCrypto/);
    assert.match(swiftCrypto, /CCKeyDerivationPBKDF/);
    assert.match(swiftMod, /Constant\("supportsNativePbkdf2Sha256"\)\s*\{\s*true\s*\}/);
    assert.match(swiftMod, /AsyncFunction\("pbkdf2Sha256"\)/);
    assert.match(swiftMod, /DispatchQueue\.global\(qos:\s*\.userInitiated\)\.async/);

    assert.match(ktCrypto, /fun pbkdf2Sha256\(/);
    assert.match(ktCrypto, /Mac\.getInstance\("HmacSHA256"\)/);
    assert.match(ktMod, /Constant\("supportsNativePbkdf2Sha256"\)\s*\{\s*true\s*\}/);
    assert.match(ktMod, /AsyncFunction\("pbkdf2Sha256"\)/);

    const prevHook = (globalThis as Record<string, unknown>).__pocketNativePbkdf2Sha256;
    const prevExpo = (globalThis as Record<string, unknown>).expo;
    try {
      let called = false;
      (globalThis as Record<string, unknown>).__pocketNativePbkdf2Sha256 = undefined;
      (globalThis as Record<string, unknown>).expo = {
        modules: {
          PocketNative: {
            supportsNativePbkdf2Sha256: true,
            randomBytes: (n: number) => new Uint8Array(n),
            pbkdf2Sha256: async (_pw: Uint8Array, _salt: Uint8Array, _it: number, dkLen: number) => {
              called = true;
              return new Uint8Array(dkLen);
            },
          },
        },
      };
      const fakeTarget: Record<string, unknown> = {};
      installMobileCryptoPolyfill({ target: fakeTarget });
      const hook = (globalThis as Record<string, unknown>).__pocketNativePbkdf2Sha256 as
        | ((pw: Uint8Array, salt: Uint8Array, it: number, dkLen: number) => Promise<Uint8Array>)
        | undefined;
      assert.equal(typeof hook, "function", "cryptoPolyfill must bind PocketNative.pbkdf2Sha256 onto global hook");
      const out = await hook!(new Uint8Array([1]), new Uint8Array([2]), 10, 32);
      assert.equal(called, true);
      assert.equal(out.byteLength, 32);
    } finally {
      (globalThis as Record<string, unknown>).__pocketNativePbkdf2Sha256 = prevHook;
      (globalThis as Record<string, unknown>).expo = prevExpo;
    }
  });

  test("T-058B: mobileNavGuard removes 450/900ms lag lockouts, PocketActionSheet drops forced 350ms iOS delay, and perf.tap logs slow taps", () => {
    assert.ok(AGENT_OPEN_LOCK_MS <= 250, `AGENT_OPEN_LOCK_MS must stay <=250ms, got ${AGENT_OPEN_LOCK_MS}`);
    assert.ok(AGENT_SAME_TARGET_LOCK_MS <= 400, `AGENT_SAME_TARGET_LOCK_MS must stay <=400ms, got ${AGENT_SAME_TARGET_LOCK_MS}`);
    assert.ok(GO_BACK_LOCK_MS <= 250, `GO_BACK_LOCK_MS must stay <=250ms, got ${GO_BACK_LOCK_MS}`);

    // Real compiled PocketActionSheet behavior on iOS: regular actions fire synchronously in 0ms;
    // only explicit `deferForNativeModal: true` actions defer via setTimeout(120ms) for UIKit picker safety.
    const scheduledDelays: number[] = [];
    const scheduledCbs: Array<() => void> = [];
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    let instantRan = 0;
    let deferredRan = 0;
    let dismissed = 0;
    try {
      (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((fn: () => void, ms?: number) => {
        scheduledDelays.push(Number(ms ?? 0));
        scheduledCbs.push(fn);
        return scheduledCbs.length as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout;
      (globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = (() => {}) as typeof clearTimeout;

      host.reset();
      host.setDark(false);
      const sheetProps = {
        visible: true,
        onDismiss: () => { dismissed += 1; },
        title: "更多操作",
        actions: [
          { key: "normal", icon: "pencil-outline", label: "立刻响应操作", onPress: () => { instantRan += 1; } },
          { key: "native", icon: "image-outline", label: "选择系统相册", deferForNativeModal: true, onPress: () => { deferredRan += 1; } },
        ],
      };
      host.render(PocketActionSheet as unknown as (p: Record<string, unknown>) => unknown, sheetProps);
      host.flushEffects();
      const sheetTree = host.render(PocketActionSheet as unknown as (p: Record<string, unknown>) => unknown, sheetProps);
      const pressables = findNodes(sheetTree, (n) => n.tag === "Pressable" && typeof n.props.accessibilityLabel === "string");
      const normalBtn = pressables.find((n) => String(n.props.accessibilityLabel).includes("立刻响应操作"));
      const nativeBtn = pressables.find((n) => String(n.props.accessibilityLabel).includes("选择系统相册"));
      assert.ok(normalBtn && nativeBtn, "PocketActionSheet must render both regular and native-picker action pressables");

      scheduledDelays.length = 0;
      scheduledCbs.length = 0;
      (normalBtn.props.onPress as () => void)();
      assert.equal(dismissed, 1);
      assert.equal(instantRan, 1, "regular iOS PocketActionSheet action must fire synchronously (0ms delay)");
      assert.equal(scheduledDelays.length, 0, "regular iOS PocketActionSheet action must NOT schedule any 350ms setTimeout");

      (nativeBtn.props.onPress as () => void)();
      assert.equal(deferredRan, 0, "deferForNativeModal action defers until modal dismissal frame");
      assert.deepEqual(scheduledDelays, [120], "deferForNativeModal must defer strictly 120ms, never 350ms");
      scheduledCbs.shift()!();
      assert.equal(deferredRan, 1);
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }

    const origRaf = globalThis.requestAnimationFrame;
    const origPerfNow = performance.now.bind(performance);
    applogs.length = 0;
    rafQueue.length = 0;
    let fakeNow = 10_000;
    try {
      (performance as { now: () => number }).now = () => fakeNow;
      globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        rafQueue.push(() => cb(fakeNow));
        return rafQueue.length;
      }) as typeof requestAnimationFrame;

      setMobilePerfContext("tabs/agents");
      trackMobileTapResponsiveness("session-row:open");
      assert.equal(getMobilePerfContext().lastAction, "session-row:open");
      // Fast 16ms paint -> 0 slow-tap logs
      fakeNow += 16;
      rafQueue.shift()!();
      assert.equal(applogs.length, 0);

      // Slow 240ms tap -> emits perf.tap with target & route
      fakeNow += 1_200;
      trackMobileTapResponsiveness("tab:index");
      fakeNow += MOBILE_SLOW_TAP_THRESHOLD_MS + 90;
      rafQueue.shift()!();
      assert.equal(applogs.length, 1);
      assert.equal(applogs[0]!.kind, "perf.tap");
      assert.equal(applogs[0]!.data?.target, "tab:index");
      assert.equal(applogs[0]!.data?.route, "tabs/agents");
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      (performance as { now: () => number }).now = origPerfNow;
    }
  });
});

describe("T-059: Experimental UI restores full 6-skin StatusIndicatorGlyph parity", () => {
  test("MobileSessionRow, PocketStatusMark & ExperimentalSessionChrome switcher react dynamically to all 6 statusIndicatorSkin values across Light & Dark", () => {
    const workingAgent = makeAgent({ status: "working", title: "构建测试中" });
    const doneAgent = makeAgent({ key: "h1/a2", status: "done", title: "已完成迁移" });
    const blockedAgent = makeAgent({ key: "h1/a3", status: "blocked", title: "等待确认操作" });
    const idleAgent = makeAgent({ key: "h1/a4", status: "idle", title: "空闲待命" });

    useLive.setState({
      link: "online",
      devices: { h1: makeDevice("h1", true, "MacBook") },
      agents: { h1: [workingAgent, doneAgent, blockedAgent, idleAgent] },
    });

    for (const dark of [false, true]) {
      const palette = makePalette(dark);
      const skinSignatures = new Set<string>();

      for (const skin of STATUS_INDICATOR_SKINS) {
        useSettings.setState({ statusIndicatorSkin: skin as StatusIndicatorSkin });
        host.reset();
        host.setDark(dark);

        const rowTree = host.render(MobileSessionRow as unknown as (p: Record<string, unknown>) => unknown, {
          agent: workingAgent,
          online: true,
          palette,
          avatar: { $$type: "el", type: "HarnessAvatar", props: { harness: "claude", size: 34 } },
          hostName: "MacBook",
          onPress: () => {},
        });
        const glyphSlot = findNodes(rowTree, (n) => n.props.testID === "mobile-session-row-status-glyph")[0];
        assert.ok(glyphSlot, `MobileSessionRow must render status glyph slot for skin=${skin}`);
        skinSignatures.add(JSON.stringify(glyphSlot));

        // Non-avatar PocketStatusMark keeps 18x18 wrapper AND delegates to StatusIndicatorGlyph
        const markTree = host.render(PocketStatusMark as unknown as (p: Record<string, unknown>) => unknown, {
          status: "done",
          palette,
          size: 18,
        });
        const markWrapper = findNodes(markTree, (n) => n.props.testID === "pocket-status-mark")[0];
        assert.ok(markWrapper, `PocketStatusMark must render optical wrapper for skin=${skin}`);
        const st = markWrapper.props.style as { width?: number; height?: number };
        assert.equal(st.width, 18);
        assert.equal(st.height, 18);
      }

      assert.equal(
        skinSignatures.size,
        STATUS_INDICATOR_SKINS.length,
        `all 6 statusIndicatorSkin values must produce distinct rendered glyphs in Experimental MobileSessionRow (dark=${dark})`,
      );

      // ExperimentalSessionChrome switcher sheet renders PocketStatusMark (StatusIndicatorGlyph) for every session row
      host.reset();
      host.setDark(dark);
      const chromeTree = host.render(ExperimentalSessionChrome as unknown as (p: Record<string, unknown>) => unknown, {
        agent: workingAgent,
        tab: "chat",
        chatAllowed: true,
        padLeft: 16,
        padRight: 16,
        topInset: 47,
        hostName: "MacBook",
        runtimeTotal: 0,
        portalCount: 0,
        switcherCount: 4,
        switcherA11y: "切换会话",
        onSelectTab: () => {},
        onOpenPortals: () => {},
        onTriggerComposerCommand: () => {},
      });
      const titleBtn = findNodes(chromeTree, (n) => n.props.testID === "experimental-session-title-btn")[0];
      assert.ok(titleBtn);
      (titleBtn.props.onPress as () => void)();
      const openChromeTree = host.render(ExperimentalSessionChrome as unknown as (p: Record<string, unknown>) => unknown, {
        agent: workingAgent,
        tab: "chat",
        chatAllowed: true,
        padLeft: 16,
        padRight: 16,
        topInset: 47,
        hostName: "MacBook",
        runtimeTotal: 0,
        portalCount: 0,
        switcherCount: 4,
        switcherA11y: "切换会话",
        onSelectTab: () => {},
        onOpenPortals: () => {},
        onTriggerComposerCommand: () => {},
      });
      assert.equal(
        findNodes(openChromeTree, (n) => n.props.testID === "pocket-status-mark").length,
        4,
        "ExperimentalSessionChrome switcher sheet must display live StatusIndicatorGlyph on every session row",
      );
    }

    // Real compiled ExperimentalSettingsScreen: open Appearance sheet across ALL 6 skins and verify
    // the 状态样式 row renders distinct live StatusIndicatorSkinPreviewStrip trees with zero raw English IDs.
    const settingsSkinSignatures = new Set<string>();
    for (const skin of STATUS_INDICATOR_SKINS) {
      useSettings.setState({ statusIndicatorSkin: skin as StatusIndicatorSkin, mobileUiV3: true });
      host.reset();
      host.setDark(false);
      const settingsClosedTree = host.render(ExperimentalSettingsScreen as unknown as (p: Record<string, unknown>) => unknown, {});
      const appearanceBtn = findNodes(
        settingsClosedTree,
        (n) => n.props.testID === "phone-setting-appearance" && typeof n.props.onPress === "function",
      )[0];
      assert.ok(appearanceBtn, "ExperimentalSettingsScreen must expose clickable phone-setting-appearance entry");
      (appearanceBtn.props.onPress as () => void)();
      const settingsOpenTree = host.render(ExperimentalSettingsScreen as unknown as (p: Record<string, unknown>) => unknown, {});
      const appearanceText = collectText(settingsOpenTree);
      assert.ok(appearanceText.includes("状态样式"), "Appearance sheet must render 状态样式 row");
      assert.equal(appearanceText.includes(skin), false, `ExperimentalSettingsScreen must NEVER render raw English skin ID (${skin})`);
      const statusRow = findNodes(settingsOpenTree, (n) => n.tag === "Row" && n.props.title === "状态样式")[0];
      assert.ok(statusRow, `Appearance sheet must render 状态样式 Row for skin=${skin}`);
      assert.equal(statusRow.props.sub, undefined, "状态样式 row must not show raw English sub text");
      settingsSkinSignatures.add(JSON.stringify(statusRow.children));
    }
    assert.equal(
      settingsSkinSignatures.size,
      STATUS_INDICATOR_SKINS.length,
      "ExperimentalSettingsScreen 状态样式 preview strip must render distinct visuals for all 6 skins",
    );
  });
});
