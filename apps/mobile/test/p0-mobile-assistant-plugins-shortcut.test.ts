/**
 * Permanent P0 Mobile compiled-render regression test for v0.3.46-beta.5:
 * Verifies the real `<AssistantScreen />` (`apps/mobile/src/app/(tabs)/index.tsx`) renders
 * the 1-tap `mobile-assistant-plugins-btn` (`accessibilityLabel="助理插件"`) inside the
 * symmetrically balanced right header cluster (`width === leftSpacer.width`) and routes to
 * `/assistant-config/plugins?tab=plugins` when pressed.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandMiddlewareSource,
  createVirtualZustandSource,
  findNodes,
  flattenStyle,
  installMobileTsxHooks,
  type RenderedNode,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_BETA5_ASST_SHORTCUT_HOST__";
const WARM_KEY = "__HP_BETA5_ASST_SHORTCUT_WARM__";
const PUSH_KEY = "__HP_BETA5_ASST_SHORTCUT_PUSHED__";
const host = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;
(globalThis as Record<string, unknown>)[WARM_KEY] = new Map<string, string>();
(globalThis as Record<string, unknown>)[PUSH_KEY] = [] as string[];

installMobileTsxHooks({
  namespace: "hp-beta5-asst-shortcut",
  resolveOverride(specifier) {
    if (specifier.endsWith("modules/pocket-native")) {
      return { url: "virtual-hp-beta5-asst-shortcut:pocket-native", shortCircuit: true };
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
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const ScrollView = makeHost("ScrollView");
      export const Pressable = makeHost("Pressable");
      export const RefreshControl = makeHost("RefreshControl");
      export const TextInput = makeHost("TextInput");
      export const Image = makeHost("Image");
      export const ActivityIndicator = makeHost("ActivityIndicator");
      export function FlatList(props) { return createElement("FlatList", props); }
      export const Animated = {
        View: makeHost("AnimatedView"),
        Text: makeHost("AnimatedText"),
        Value: class { constructor(v) { this._v = v; } interpolate() { return 0; } setValue(v) { this._v = v; } },
        timing: () => ({ start(cb) { cb?.({ finished: true }); }, stop() {} }),
        loop: (a) => ({ start() {}, stop() {} }),
        sequence: () => ({ start() {}, stop() {} }),
        parallel: () => ({ start() {}, stop() {} }),
        spring: () => ({ start() {}, stop() {} }),
      };
      export const Easing = { inOut: (x) => x, ease: (t) => t, linear: (t) => t, bezier: () => (t) => t };
      export const Keyboard = { dismiss() {}, addListener() { return { remove() {} }; } };
      export const Platform = { OS: "ios", Version: 18, select: (m) => m.ios ?? m.default, constants: {} };
      export const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
      export const AccessibilityInfo = { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) };
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s, flatten: (s) => s };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
      export function useWindowDimensions() { return { width: 390, height: 844, scale: 3, fontScale: 1 }; }
      export const Linking = { openURL: async () => true, canOpenURL: async () => true };
      export const PermissionsAndroid = { PERMISSIONS: { RECORD_AUDIO: "RECORD_AUDIO" }, RESULTS: { GRANTED: "granted" }, request: async () => "granted" };
    `,
    "react-native-paper": `import { createElement } from "react"; export function Text(props) { return createElement("Text", props, props?.children); }`,
    "react-native-safe-area-context": `export function useSafeAreaInsets() { return { top: 47, bottom: 34, left: 0, right: 0 }; }`,
    "@expo/vector-icons": `import { createElement } from "react"; export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }`,
    "expo-clipboard": `export async function setStringAsync() {} export async function getStringAsync() { return ""; }`,
    "expo-haptics": `export async function selectionAsync() {} export async function impactAsync() {}`,
    "expo-linking": `export function openURL() { return Promise.resolve(true); } export function addEventListener() { return { remove() {} }; } export function getInitialURL() { return null; }`,
    "expo-router": `
      export const router = {
        push(to) { globalThis.${PUSH_KEY}.push(String(to)); },
        replace() {},
        back() {},
        canGoBack() { return false; },
      };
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
    "@react-native-async-storage/async-storage": `
      export default {
        async getItem(k) { return globalThis.${WARM_KEY}.get(k) ?? null; },
        async setItem(k, v) { globalThis.${WARM_KEY}.set(k, v); },
        async removeItem(k) { globalThis.${WARM_KEY}.delete(k); },
      };
    `,
    "expo-secure-store": `export async function getItemAsync() { return "tok"; } export async function setItemAsync() {} export async function deleteItemAsync() {}`,
    "expo-constants": `export default { expoConfig: { version: "0.3.46-beta.5" }, nativeAppVersion: "0.3.46-beta.5" };`,
    "expo-crypto": `export async function getRandomBytesAsync(n) { return new Uint8Array(n); } export async function digestStringAsync() { return "0".repeat(64); } export const CryptoDigestAlgorithm = { SHA256: "SHA-256" };`,
    expo: `export function requireOptionalNativeModule() { return null; } export function requireNativeView() { return null; }`,
    "../../components/ui": `
      import { createElement } from "react";
      export function Card(props) { return createElement("Card", props, props?.children); }
      export function HarnessAvatar(props) { return createElement("HarnessAvatar", props); }
      export function IconTile(props) { return createElement("IconTile", props); }
      export function PageBackground(props) { return createElement("PageBackground", props, props?.children); }
      export function PocketToast(props) { return props?.visible ? createElement("PocketToast", props, props?.message) : null; }
      export function SendPill(props) { return createElement("SendPill", props); }
    `,
    "../../components/MobileLightboxModal": `import { createElement } from "react"; export function MobileLightboxModal(props) { return createElement("MobileLightboxModal", props); }`,
    "../../components/icons": `import { createElement } from "react"; export function CuteIcon(props) { return createElement("CuteIcon", props); }`,
    "../../components/MobileLivingCompanion": `
      import { createElement } from "react";
      export function CompanionPickerSheet(props) { return props?.visible ? createElement("CompanionPickerSheet", props) : null; }
      export function MobileLivingCompanion(props) { return createElement("MobileLivingCompanion", props); }
    `,
    "../../components/MobileCalendarTab": `import { createElement } from "react"; export function MobileCalendarTab(props) { return createElement("MobileCalendarTab", props); }`,
    "../../components/MobileTeaHouseView": `import { createElement } from "react"; export function MobileTeaHouseView(props) { return createElement("MobileTeaHouseView", props); }`,
    "../../components/agents": `export function openAgent() {}`,
    "../../components/chat": `export function mdStyles() { return {}; }`,
    "../../components/md": `import { createElement } from "react"; export function Md(props) { return createElement("Md", props, props?.children); }`,
    "../../components/MobileTextSelectModal": `import { createElement } from "react"; export function MobileTextSelectModal(props) { return props?.visible ? createElement("MobileTextSelectModal", props) : null; }`,
    "../../components/CallScreen": `import { createElement } from "react"; export function CallBar(props) { return createElement("CallBar", props); } export function CallScreen(props) { return createElement("CallScreen", props); }`,
    "../../components/notice": `
      import { createElement } from "react";
      export function AgentLink(props) { return createElement("AgentLink", props); }
      export function MobileInlineExtras(props) { return createElement("MobileInlineExtras", props); }
      export function NoticeBubble(props) { return createElement("NoticeBubble", props); }
      export function NoticeIcon(props) { return createElement("NoticeIcon", props); }
      export function noticeLook() { return { bg: "#fff", border: "#eee", fg: "#111" }; }
    `,
    "../../components/reminders": `import { createElement } from "react"; export function RemindersSheet(props) { return props?.visible ? createElement("RemindersSheet", props) : null; }`,
    "../../components/PocketKeyboardAvoidingView": `import { createElement } from "react"; export function PocketKeyboardAvoidingView(props) { return createElement("PocketKeyboardAvoidingView", props, props?.children); }`,
    "../../components/pocket": `
      import { createElement } from "react";
      export function PocketButton(props) { return createElement("PocketButton", props, props?.children); }
      export function PocketDialog(props) { return createElement("PocketDialog", props); }
    `,
    "../../components/MobileAssistantMediaAttachments": `import { createElement } from "react"; export function MobileAssistantMediaAttachments(props) { return createElement("MobileAssistantMediaAttachments", props); }`,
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
    "../../lib/useKeyboardState": `export function bumpKeyboardShowSeq() {} export function useKeyboardState() { return { visible: false, height: 0, showSeq: 0 }; }`,
    "../../theme/theme": `
      import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}";
      export function usePalette() { return makePalette(globalThis.${HOST_KEY}.isDark()); }
    `,
  },
});

const { useSettings } = await import("../src/lib/store.ts");
const { default: AssistantScreen } = await import("../src/app/(tabs)/index.tsx");

test("Mobile AssistantScreen renders 1-tap 助理插件 shortcut button in balanced header and routes to /assistant-config/plugins?tab=plugins", () => {
  useSettings.setState({ mobileUiV3: false });
  const pushed = (globalThis as Record<string, unknown>)[PUSH_KEY] as string[];
  pushed.length = 0;

  const tree = host.render(() => (AssistantScreen as unknown as () => RenderedNode)());
  const btnNodes = findNodes(
    tree,
    (n) => n.tag === "Pressable" && n.props.testID === "mobile-assistant-plugins-btn",
  );
  assert.equal(btnNodes.length, 1, "Expected exactly 1 mobile-assistant-plugins-btn in AssistantScreen header");
  const btn = btnNodes[0]!;
  assert.equal(btn.props.accessibilityLabel, "助理插件");

  // Trigger real onPress handler -> navigates directly to plugins tab
  const onPress = btn.props.onPress as (() => void) | undefined;
  assert.equal(typeof onPress, "function");
  onPress!();
  assert.deepEqual(pushed, ["/assistant-config/plugins?tab=plugins"]);

  // Verify header symmetry preserved (left & right slots balanced with flex: 1; left hosts calm Phone pill)
  const headerRows = findNodes(tree, (n) => {
    if (n.tag !== "View") return false;
    const st = flattenStyle(n.props.style);
    return st.flexDirection === "row" && st.minHeight === 56;
  });
  assert.equal(headerRows.length, 1);
  const slots = headerRows[0]!.children.filter((c): c is RenderedNode => typeof c !== "string");
  assert.ok(slots.length === 2 || slots.length === 3);
  const leftStyle = flattenStyle(slots[0]!.props.style);
  const rightStyle = flattenStyle(slots[slots.length - 1]!.props.style);
  assert.equal(leftStyle.flex, 1);
  assert.equal(rightStyle.flex, 1);
  assert.equal(
    findNodes([slots[0]!], (n) => n.tag === "Pressable" && n.props.testID === "mobile-default-home-phone-btn").length,
    1,
  );
});
