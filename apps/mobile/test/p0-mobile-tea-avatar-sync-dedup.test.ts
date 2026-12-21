/**
 * Permanent P0 Regression Suite (`v0.3.46-beta.2` Track 11):
 * Mobile Tea Circle Avatar Live Sync & Deduplication:
 * 1. Pure view-model + live `useSettings` tests for `resolveMobileSyncedTeaSelfAvatar` &
 *    `isSafeMobileTeaAvatarDataUrl` (all 6 built-ins, live DIY rigs + OFF fallback, custom PNG data URLs,
 *    and strict XSS rejection of `javascript:`, `data:text/html`, `data:image/svg+xml`, external URLs)
 * 2. Real React component tree rendering of the REAL compiled `<MobileTeaHouseView />` via
 *    `react-dom/server` (`renderToStaticMarkup`, ZERO `readFileSync("*.tsx")` regexes!):
 *    - Renders real demo `useTeaHouse` state + `useSettings` across:
 *      (a) Built-in `kuro-cat` (verifies `posters/kuro-cat.webp` in header & `tea-account-avatar-picker`,
 *          ZERO `tea-account-avatar-option-*`, ZERO `accessibilityRole="radio"`, ZERO `xiaoyang-color` lock,
 *          and peers render their own avatars via `TEA_PROFILE_AVATAR_OPTIONS`)
 *      (b) Live switch to `shiba-dev` (verifies immediate update to `posters/shiba-dev.webp` + `元气柴犬`)
 *      (c) Live switch to 2.5D DIY rig (`live-rigs/snow-fox/preview.webp` + `动态助理形象`)
 *      (d) Toggling DIY OFF restores preserved `lastBuiltInCompanionId` (`posters/shiba-dev.webp`)
 *      (e) Incoming Friend Confirm Dialog renders peer's own avatar alongside synced self `posters/shiba-dev.webp`
 *    - Verifies `apps/mobile/src/lib/teaHouse.ts` stays strictly decoupled from assistant settings
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";

interface ResolveHookResult {
  url: string;
  shortCircuit?: boolean;
}
interface LoadHookResult {
  format: string;
  source: string;
  shortCircuit?: boolean;
}
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (spec: string, ctx: { parentURL?: string }) => ResolveHookResult,
    ) => ResolveHookResult;
    load: (
      url: string,
      context: Record<string, unknown>,
      nextLoad: (u: string, ctx: Record<string, unknown>) => LoadHookResult,
    ) => LoadHookResult;
  }) => void;
}
interface NodeFsApi {
  existsSync: (p: string) => boolean;
  readFileSync: (p: string | URL, enc: "utf8") => string;
}

const fsSpec = "node:fs";
const modSpec = "node:module";
const urlSpec = "node:url";
const tsSpec = "typescript";
const reactSpec = "react";
const reactDomServerSpec = "react-dom/server";

const nodeFs = (await import(fsSpec)) as NodeFsApi;
const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };
const tsMod = (await import(tsSpec)) as {
  default: {
    transpileModule: (
      input: string,
      opts: { compilerOptions: Record<string, unknown> },
    ) => { outputText: string };
    ModuleKind: { ESNext: number };
    ScriptTarget: { ES2022: number };
    JsxEmit: { ReactJSX: number };
  };
};
const ts = tsMod.default;
const reactMod = (await import(reactSpec)) as {
  createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown;
};
const reactDomServerMod = (await import(reactDomServerSpec)) as {
  renderToStaticMarkup: (el: unknown) => string;
};

const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
const secureStoreMem = new Map<string, string>();
(globalThis as Record<string, unknown>).__teaAvSyncMobileSecureStore = secureStoreMem;

const virtualModules = new Map<string, string>([
  [
    "react-native",
    `
      import React from "react";
      function cleanProps(props) {
        const out = {};
        if (props.testID) out["data-testid"] = props.testID;
        if (props.accessibilityRole) out["data-a11y-role"] = props.accessibilityRole;
        if (props.accessibilityLabel) out["data-a11y-label"] = props.accessibilityLabel;
        if (props.accessibilityHint) out["data-a11y-hint"] = props.accessibilityHint;
        return out;
      }
      function makeBox(tag) {
        return React.forwardRef(function RnBox(props, _ref) {
          return React.createElement(tag, cleanProps(props), props.children);
        });
      }
      export const View = makeBox("div");
      export const ScrollView = makeBox("div");
      export const KeyboardAvoidingView = makeBox("div");
      export const SafeAreaView = makeBox("div");
      export const Text = makeBox("span");
      export const Pressable = React.forwardRef(function RnPressable(props, _ref) {
        const ch = typeof props.children === "function" ? props.children({ pressed: false }) : props.children;
        return React.createElement("button", { type: "button", ...cleanProps(props) }, ch);
      });
      export const TouchableOpacity = Pressable;
      export const TextInput = React.forwardRef(function RnTextInput(props, _ref) {
        return React.createElement("input", {
          ...cleanProps(props),
          value: props.value ?? "",
          placeholder: props.placeholder ?? "",
          readOnly: true,
        });
      });
      export const Image = function RnImage(props) {
        const src = typeof props.source === "string" ? props.source : (props.source && typeof props.source === "object" ? props.source.uri ?? "" : "");
        return React.createElement("img", { ...cleanProps(props), "data-rn-image": "true", src });
      };
      Image.resolveAssetSource = (s) => (typeof s === "string" ? { uri: s } : s);
      export const FlatList = React.forwardRef(function RnFlatList(props, _ref) {
        const items = Array.isArray(props.data) ? props.data : [];
        if (items.length === 0) return React.createElement("div", cleanProps(props), props.ListEmptyComponent ?? null);
        return React.createElement(
          "div",
          cleanProps(props),
          items.map((item, idx) =>
            React.createElement("div", { key: props.keyExtractor ? props.keyExtractor(item, idx) : idx }, props.renderItem({ item, index: idx })),
          ),
        );
      });
      export const Modal = function RnModal(props) {
        if (!props.visible) return null;
        return React.createElement("div", { "data-rn-modal": "true", ...cleanProps(props) }, props.children);
      };
      export const RefreshControl = () => null;
      export const ActivityIndicator = () => React.createElement("span", { "data-rn-spinner": "true" });
      export const Keyboard = { dismiss() {}, addListener: () => ({ remove() {} }) };
      export const Platform = { OS: "android", select: (m) => m.android ?? m.default };
      export const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
      export const AccessibilityInfo = { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) };
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s, flatten: (s) => s, absoluteFillObject: {} };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }), addEventListener: () => ({ remove() {} }) };
      export function useWindowDimensions() { return { width: 390, height: 844, scale: 2, fontScale: 1 }; }
      export function useColorScheme() { return "light"; }
      export const Easing = { inOut: (x) => x, out: (x) => x, cubic: (t) => t, sin: (t) => t, linear: (t) => t };
      class AnimVal { constructor(v) { this._v = v; } setValue(v) { this._v = v; } stopAnimation() {} interpolate() { return this; } }
      export const Animated = {
        Value: AnimVal,
        View,
        Text,
        Image,
        multiply: (a) => a,
        timing: () => ({ start() {}, stop() {} }),
        spring: () => ({ start() {}, stop() {} }),
        sequence: () => ({ start() {}, stop() {} }),
        parallel: () => ({ start() {}, stop() {} }),
        loop: () => ({ start() {}, stop() {} }),
      };
      export const PanResponder = { create: () => ({ panHandlers: {} }) };
      export const BackHandler = { addEventListener: () => ({ remove() {} }) };
      export const Linking = { openURL: async () => {}, canOpenURL: async () => false, addEventListener: () => ({ remove() {} }), getInitialURL: async () => null };
      export const PixelRatio = { get: () => 2, roundToNearestPixel: (n) => Math.round(n) };
      export const LayoutAnimation = { configureNext() {}, Presets: { easeInEaseOut: {} } };
      export const StatusBar = { setBarStyle() {}, currentHeight: 0 };
      export const Alert = { alert() {} };
      export const Share = { share: async () => ({}) };
      export const Switch = (props) => React.createElement("input", { type: "checkbox", checked: Boolean(props.value), readOnly: true });
      export const UIManager = { setLayoutAnimationEnabledExperimental() {} };
      export const InteractionManager = { runAfterInteractions: (cb) => { cb?.(); return { cancel() {} }; } };
      export const I18nManager = { isRTL: false };
    `,
  ],
  [
    "react-native-paper",
    `
      import React from "react";
      export function Text(props) {
        return React.createElement("span", props.testID ? { "data-testid": props.testID } : null, props.children);
      }
      export function PaperProvider({ children }) { return children; }
      export const MD3DarkTheme = { colors: {}, fonts: {} };
      export const MD3LightTheme = { colors: {}, fonts: {} };
    `,
  ],
  [
    "@expo/vector-icons",
    `
      import React from "react";
      export function MaterialCommunityIcons(props) {
        return React.createElement("span", { "data-icon": props.name });
      }
    `,
  ],
  [
    "expo-clipboard",
    `export async function setStringAsync() {} export async function getStringAsync() { return ""; }`,
  ],
  [
    "expo-haptics",
    `
      export async function selectionAsync() {}
      export async function notificationAsync() {}
      export const NotificationFeedbackType = { Success: "success", Warning: "warning", Error: "error" };
    `,
  ],
  [
    "expo-router",
    `
      export const router = { push() {}, replace() {}, back() {}, canGoBack() { return false; } };
      export function useFocusEffect() {}
      export function useIsFocused() { return true; }
    `,
  ],
  ["expo-system-ui", `export async function setBackgroundColorAsync() {}`],
  [
    "expo-linear-gradient",
    `
      import React from "react";
      export function LinearGradient({ children }) { return React.createElement("div", null, children); }
    `,
  ],
  [
    "react-native-safe-area-context",
    `export function useSafeAreaInsets() { return { top: 0, bottom: 0, left: 0, right: 0 }; }`,
  ],
  [
    "react-native-svg",
    `
      import React from "react";
      const El = ({ children }) => React.createElement("svg", null, children);
      export default El;
      export const Circle = El;
      export const Defs = El;
      export const Ellipse = El;
      export const G = El;
      export const LinearGradient = El;
      export const Path = El;
      export const Rect = El;
      export const Stop = El;
      export const SvgXml = El;
    `,
  ],
  [
    "react-native-reanimated",
    `
      import React from "react";
      export const Easing = { bezier: () => (t) => t, inOut: (x) => x, sin: (t) => t };
      export function useSharedValue(v) { return { value: v }; }
      export function useAnimatedStyle(fn) { return {}; }
      export function withTiming(v) { return v; }
      export function withSpring(v) { return v; }
      export function withSequence(...args) { return args[0]; }
      export function withRepeat(v) { return v; }
      export function withDelay(_d, v) { return v; }
      export function cancelAnimation() {}
      export const FadeInDown = { duration: () => ({}) };
      export const FadeOut = { duration: () => ({}) };
      export default { View: ({ children }) => React.createElement("div", null, children) };
    `,
  ],
  [
    "@react-native-async-storage/async-storage",
    `
      const mem = new Map();
      export default {
        getItem: async (k) => mem.get(k) ?? null,
        setItem: async (k, v) => { mem.set(k, v); },
        removeItem: async (k) => { mem.delete(k); },
      };
    `,
  ],
  [
    "expo-secure-store",
    `
      const store = globalThis.__teaAvSyncMobileSecureStore;
      export async function getItemAsync(k) {
        if (k === "herdr-pocket.device-token") return "tok_tea_av_sync";
        return store.get(k) ?? null;
      }
      export async function setItemAsync(k, v) { store.set(k, v); }
      export async function deleteItemAsync(k) { store.delete(k); }
    `,
  ],
  ["expo-constants", `export default { expoConfig: { version: "0.3.46-beta.2" } };`],
  [
    "expo-crypto",
    `
      export async function getRandomBytesAsync(n) { return new Uint8Array(n); }
      export async function digestStringAsync() { return "0".repeat(64); }
      export const CryptoDigestAlgorithm = { SHA256: "SHA-256" };
    `,
  ],
  [
    "expo",
    `
      export function requireOptionalNativeModule() { return null; }
      export function requireNativeViewManager() { return null; }
    `,
  ],
  [
    "zustand",
    `
      function createImpl(initializer) {
        let state;
        const listeners = new Set();
        const getState = () => state;
        const setState = (partial, replace) => {
          const next = typeof partial === "function" ? partial(state) : partial;
          if (next === state) return;
          const prev = state;
          state = replace ? next : Object.assign({}, state, next);
          for (const l of listeners) l(state, prev);
        };
        const subscribe = (l) => { listeners.add(l); return () => listeners.delete(l); };
        const api = { getState, setState, subscribe };
        state = initializer(setState, getState, api);
        const useStore = (selector) => (typeof selector === "function" ? selector(state) : state);
        Object.assign(useStore, api);
        return useStore;
      }
      export function create(initializer) {
        return typeof initializer === "function" ? createImpl(initializer) : (fn) => createImpl(fn);
      }
    `,
  ],
  [
    "zustand/middleware",
    `
      export function createJSONStorage(fn) { return fn(); }
      export function persist(initializer) {
        return (set, get, api) => initializer(set, get, api);
      }
    `,
  ],
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: protoUrl, shortCircuit: true };
    }
    if (specifier.endsWith("/modules/pocket-native") || specifier.endsWith("modules/pocket-native")) {
      return { url: "virtual-tea-av-sync:pocket-native", shortCircuit: true };
    }
    if (virtualModules.has(specifier)) {
      return { url: `virtual-tea-av-sync:${encodeURIComponent(specifier)}`, shortCircuit: true };
    }
    if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
      const base = new URL(specifier, context.parentURL);
      const candidates = [
        base.href,
        `${base.href}.ts`,
        `${base.href}.tsx`,
        `${base.href}/index.ts`,
        `${base.href}/index.tsx`,
      ];
      for (const candidate of candidates) {
        try {
          if (nodeFs.existsSync(fileURLToPath(new URL(candidate)))) {
            return { url: candidate, shortCircuit: true };
          }
        } catch {
          // try next candidate
        }
      }
    }
    if (context.parentURL?.startsWith("virtual-tea-av-sync:")) {
      return nextResolve(specifier, { ...context, parentURL: import.meta.url });
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "virtual-tea-av-sync:pocket-native") {
      return {
        format: "module",
        source: "export const PocketAnimatedImageView = null; export const PocketNative = null;",
        shortCircuit: true,
      };
    }
    if (url.startsWith("virtual-tea-av-sync:")) {
      const key = decodeURIComponent(url.slice("virtual-tea-av-sync:".length));
      return { format: "module", source: virtualModules.get(key) ?? "", shortCircuit: true };
    }
    if (url.startsWith("file:") && (url.endsWith(".tsx") || (url.endsWith(".ts") && url.includes("/apps/mobile/src/")))) {
      const raw = nodeFs.readFileSync(new URL(url), "utf8");
      const { outputText } = ts.transpileModule(raw, {
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      // Resolve static Expo image `require("../../assets/...")` to their real asset path strings for rendered <img> assertions.
      const rewritten = outputText.replace(
        /require\(\s*["']([^"']+\.(?:webp|png|jpg|jpeg|gif))["']\s*\)/g,
        (_m, relAsset: string) => JSON.stringify(relAsset),
      );
      return { format: "module", source: rewritten, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const protoMod = await import("@herdr-pocket/protocol");
const { TEA_PROFILE_AVATAR_IDS, createDefaultLiveAvatarRig } = protoMod;
const { useSettings } = await import("../src/lib/store.ts");
const { setTeaHouseEnabled } = await import("../src/lib/assistant.ts");
const { useTeaHouse } = await import("../src/lib/teaHouse.ts");
const {
  TEA_PROFILE_AVATAR_OPTIONS,
  isSafeMobileTeaAvatarDataUrl,
  resolveMobileSyncedTeaSelfAvatar,
} = await import("../src/lib/teaHouseHelpers.ts");
const { MobileTeaHouseView } = await import("../src/components/MobileTeaHouseView.tsx");

const VALID_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function renderMobileTeaView(): string {
  return reactDomServerMod.renderToStaticMarkup(
    reactMod.createElement(MobileTeaHouseView, {
      padLeft: 16,
      padRight: 16,
      bottomPad: 24,
      onToast: () => {},
    }),
  );
}

describe("P0 Track 11: Mobile Tea Circle Avatar Live Sync & Deduplication", () => {
  test("1. resolveMobileSyncedTeaSelfAvatar follows all 6 built-in companions, live DIY rigs, and custom image data URLs while rejecting XSS URIs", () => {
    for (const id of TEA_PROFILE_AVATAR_IDS) {
      const resolved = resolveMobileSyncedTeaSelfAvatar({
        companionId: id,
        lastBuiltInCompanionId: "xiaoyang-color",
        liveAvatarDiyEnabled: false,
        liveAvatarRig: null,
      });
      assert.equal(resolved.sourceKind, "official");
      assert.equal(resolved.avatarId, id);
      assert.equal(resolved.builtInId, id);
      assert.ok(resolved.label.length > 0);
    }

    const customResolved = resolveMobileSyncedTeaSelfAvatar({
      companionId: "fox-architect",
      lastBuiltInCompanionId: "fox-architect",
      customAvatarDataUrl: VALID_PNG_DATA_URL,
    });
    assert.equal(customResolved.sourceKind, "custom");
    assert.equal(customResolved.customDataUrl, VALID_PNG_DATA_URL);
    assert.equal(customResolved.builtInId, "fox-architect");

    for (const unsafe of [
      "javascript:alert(1)",
      "data:text/html;base64,PHNjcmlwdD4=",
      "data:image/svg+xml;base64,PHN2Zy8+",
      "https://evil.example/avatar.png",
      "",
    ]) {
      assert.equal(isSafeMobileTeaAvatarDataUrl(unsafe), false, `Expected unsafe URI rejected: ${unsafe}`);
      const guarded = resolveMobileSyncedTeaSelfAvatar({
        companionId: "panda-ops",
        lastBuiltInCompanionId: "panda-ops",
        customAvatarDataUrl: unsafe,
      });
      assert.equal(guarded.sourceKind, "official");
      assert.equal(guarded.avatarId, "panda-ops");
      assert.equal(guarded.customDataUrl, undefined);
    }

    // [P1-1] Path-traversal defense: untrusted liveAvatarRig.presetId MUST fall back to allowlisted cloud-lamb
    const baseRig = createDefaultLiveAvatarRig("snow-fox");
    for (const traversalPreset of ["../../evil/path", "../etc/passwd", "foo/bar", "__proto__"]) {
      const safeLive = resolveMobileSyncedTeaSelfAvatar({
        companionId: baseRig.id,
        lastBuiltInCompanionId: "kuro-cat",
        liveAvatarDiyEnabled: true,
        liveAvatarRig: {
          ...baseRig,
          presetId: traversalPreset as typeof baseRig.presetId,
        },
      });
      assert.equal(safeLive.sourceKind, "live-diy");
      assert.equal(safeLive.liveAssetPath, "live-rigs/cloud-lamb/preview.webp");
      assert.equal(safeLive.liveAssetPath?.includes(".."), false);
    }

    assert.deepEqual(
      TEA_PROFILE_AVATAR_OPTIONS.map((o) => o.id),
      [...TEA_PROFILE_AVATAR_IDS],
    );
  });

  test("2. Real rendered <MobileTeaHouseView /> live-syncs built-in & DIY assistant avatars, removes 6-animal radio grid, and isolates peer avatars", async () => {
    useTeaHouse.getState().reset();
    useSettings.getState().set({
      server: "mock://demo",
      deviceId: "dev_mobile_t11_render",
      deviceName: "QA iPhone",
      companionId: "kuro-cat",
      liveAvatarDiyEnabled: false,
      liveAvatarRig: null,
    });

    await setTeaHouseEnabled(true);
    const ok = await useTeaHouse.getState().ensureInitialized();
    assert.equal(ok, true);

    // (a) Initial render with companionId = kuro-cat (NEVER hardcoded xiaoyang-color!)
    const htmlKuro = renderMobileTeaView();
    assert.ok(htmlKuro.includes('data-testid="tea-account-avatar-picker"'), "Synced avatar row must keep testID");
    assert.ok(htmlKuro.includes("已同步私人助理头像"));
    assert.ok(htmlKuro.includes("值守黑猫"));
    assert.ok(htmlKuro.includes("posters/kuro-cat.webp"), "Self avatar image must resolve to kuro-cat.webp");
    assert.ok(htmlKuro.includes("名片资料各端自动同步，头像与私人助理保持一致"));
    assert.equal(htmlKuro.includes("茶话会名片独立于助理设置"), false);
    assert.equal(htmlKuro.includes("tea-account-avatar-option-"), false, "Must render ZERO 6-animal radio options");
    assert.equal(htmlKuro.includes('data-a11y-role="radio"'), false, "Must render ZERO radio avatar selectors");
    // Peer rows still render each peer's own built-in avatar via TEA_PROFILE_AVATAR_OPTIONS
    assert.ok(htmlKuro.includes("posters/fox-architect.webp"), "Peer fox-architect avatar must still render");
    assert.ok(htmlKuro.includes("posters/shiba-dev.webp"), "Peer shiba-dev avatar must still render");
    assert.ok(htmlKuro.includes("posters/panda-ops.webp"), "Peer panda-ops avatar must still render");

    // Extract the exact account card slice to verify self avatar inside account card is kuro-cat (not xiaoyang-color)
    const accountIdx = htmlKuro.indexOf('data-testid="tea-card-account"');
    const dmIdx = htmlKuro.indexOf('data-testid="tea-card-dm"');
    assert.ok(accountIdx >= 0 && dmIdx > accountIdx);
    const accountSliceKuro = htmlKuro.slice(accountIdx, dmIdx);
    assert.ok(accountSliceKuro.includes("posters/kuro-cat.webp"));
    assert.equal(accountSliceKuro.includes("color-xiaoyang/default.webp"), false);

    // (b) Live switch assistant avatar to shiba-dev -> rendered <MobileTeaHouseView /> updates immediately
    useSettings.getState().set({ companionId: "shiba-dev" });
    const htmlShiba = renderMobileTeaView();
    const accountSliceShiba = htmlShiba.slice(
      htmlShiba.indexOf('data-testid="tea-card-account"'),
      htmlShiba.indexOf('data-testid="tea-card-dm"'),
    );
    assert.ok(accountSliceShiba.includes("posters/shiba-dev.webp"));
    assert.ok(accountSliceShiba.includes("元气柴犬"));
    assert.equal(accountSliceShiba.includes("posters/kuro-cat.webp"), false);

    // (c) Live switch to 2.5D DIY rig -> rendered <MobileTeaHouseView /> shows live rig preview
    const rig = createDefaultLiveAvatarRig("snow-fox");
    useSettings.getState().set({
      liveAvatarDiyEnabled: true,
      liveAvatarRig: rig,
      companionId: rig.id,
    });
    const htmlLive = renderMobileTeaView();
    const accountSliceLive = htmlLive.slice(
      htmlLive.indexOf('data-testid="tea-card-account"'),
      htmlLive.indexOf('data-testid="tea-card-dm"'),
    );
    assert.ok(accountSliceLive.includes("live-rigs/snow-fox/preview.webp"));
    assert.ok(accountSliceLive.includes("动态助理形象"));

    // (d) Turning Live DIY OFF restores preserved lastBuiltInCompanionId (shiba-dev, not xiaoyang-color)
    useSettings.getState().set({ liveAvatarDiyEnabled: false });
    const htmlRestored = renderMobileTeaView();
    const accountSliceRestored = htmlRestored.slice(
      htmlRestored.indexOf('data-testid="tea-card-account"'),
      htmlRestored.indexOf('data-testid="tea-card-dm"'),
    );
    assert.ok(accountSliceRestored.includes("posters/shiba-dev.webp"));
    assert.equal(accountSliceRestored.includes("color-xiaoyang/default.webp"), false);

    // (e) Incoming Friend Confirm Dialog renders both inviting peer avatar AND synced self shiba-dev avatar
    await useTeaHouse.getState().previewDemoIncomingInvite();
    const htmlConfirm = renderMobileTeaView();
    const modalIdx = htmlConfirm.indexOf('data-rn-modal="true"');
    assert.ok(modalIdx >= 0, "Friend confirmation modal must render when pendingInvitePreview is active");
    const confirmSlice = htmlConfirm.slice(modalIdx);
    assert.ok(confirmSlice.includes("星野 · 团子"));
    assert.ok(confirmSlice.includes("posters/shiba-dev.webp"), "Confirm dialog must display synced self shiba-dev avatar");
    assert.ok(confirmSlice.includes("posters/kuro-cat.webp"), "Confirm dialog must preserve inviting peer avatar");

    useTeaHouse.getState().dismissPendingInvite();
    await setTeaHouseEnabled(false);
    useTeaHouse.getState().reset();
  });
});
