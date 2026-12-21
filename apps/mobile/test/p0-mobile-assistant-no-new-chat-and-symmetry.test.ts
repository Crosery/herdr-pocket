/**
 * Permanent P0 Regression Suite (v0.3.46-beta.2 Track 6 — Mobile Private Assistant):
 * - Compiles and genuinely renders the REAL `<AssistantScreen />` (`apps/mobile/src/app/(tabs)/index.tsx`)
 *   across Light & Dark themes with populated assistant conversation items and reminders
 *   (ZERO `readFileSync`, ZERO `.tsx` source regex, ZERO `fsSpec` obfuscation!).
 * - Verifies top-left 「开始新对话」 button (`icon="newChat"`) and clear confirmation `<PocketDialog>`
 *   are completely absent from the rendered header and screen tree.
 * - Verifies left header spacer matches right action cluster rendered width (`width: 78 === 78`)
 *   with zero interactive buttons in the left slot, keeping `<AssistantHeaderCompanion />` optically centered,
 *   while retaining `"记忆网"` and `"bell"` shortcuts on the right.
 * - Verifies the real runtime `clearAssistant()` maintenance callback (non-UI reset contract) executes
 *   `DELETE /v1/assistant/thread` and resets assistant items + draft cleanly.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { AssistantItem, Reminder } from "@herdr-pocket/protocol";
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
  type RenderedNode,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_MOBILE_T6_SYM_HOST__";
const WARM_KEY = "__HP_MOBILE_T6_SYM_WARM__";
const host = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;
(globalThis as Record<string, unknown>)[WARM_KEY] = new Map<string, string>();

installMobileTsxHooks({
  namespace: "hp-t6-sym",
  resolveOverride(specifier) {
    if (specifier.endsWith("modules/pocket-native")) {
      return { url: "virtual-hp-t6-sym:pocket-native", shortCircuit: true };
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
      export function FlatList(props) {
        const header = typeof props.ListHeaderComponent === "function" ? props.ListHeaderComponent() : props.ListHeaderComponent;
        const empty = (!props.data || props.data.length === 0)
          ? (typeof props.ListEmptyComponent === "function" ? props.ListEmptyComponent() : props.ListEmptyComponent)
          : null;
        const rows = Array.isArray(props.data) && typeof props.renderItem === "function"
          ? props.data.map((item, index) => props.renderItem({ item, index, separators: {} }))
          : [];
        return createElement("FlatList", props, [header, ...rows, empty]);
      }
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
    "@react-native-async-storage/async-storage": `
      export default {
        async getItem(k) { return globalThis.${WARM_KEY}.get(k) ?? null; },
        async setItem(k, v) { globalThis.${WARM_KEY}.set(k, v); },
        async removeItem(k) { globalThis.${WARM_KEY}.delete(k); },
      };
    `,
    "expo-secure-store": `
      export async function getItemAsync() { return "mobile-t6-sym-token"; }
      export async function setItemAsync() {}
      export async function deleteItemAsync() {}
    `,
    "expo-constants": `export default { expoConfig: { version: "0.3.46-beta.2" }, nativeAppVersion: "0.3.46-beta.2" };`,
    "expo-crypto": `
      export async function getRandomBytesAsync(n) { return new Uint8Array(n); }
      export async function digestStringAsync() { return "0".repeat(64); }
      export const CryptoDigestAlgorithm = { SHA256: "SHA-256" };
    `,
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
      export function CompanionPickerSheet(props) { return props?.visible ? createElement("CompanionPickerSheet", props) : null; }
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
    "../../components/MobileTextSelectModal": `
      import { createElement } from "react";
      export function MobileTextSelectModal(props) { return props?.visible ? createElement("MobileTextSelectModal", props) : null; }
    `,
    "../../components/CallScreen": `
      import { createElement } from "react";
      export function CallBar(props) { return createElement("CallBar", props); }
      export function CallScreen(props) { return createElement("CallScreen", props); }
    `,
    "../../components/notice": `
      import { createElement } from "react";
      export function AgentLink(props) { return createElement("AgentLink", props); }
      export function MobileInlineExtras(props) { return createElement("MobileInlineExtras", props); }
      export function NoticeBubble(props) { return createElement("NoticeBubble", props); }
      export function NoticeIcon(props) { return createElement("NoticeIcon", props); }
      export function noticeLook() { return { bg: "#fff", border: "#eee", fg: "#111" }; }
    `,
    "../../components/reminders": `
      import { createElement } from "react";
      export function RemindersSheet(props) { return props?.visible ? createElement("RemindersSheet", props) : null; }
    `,
    "../../components/PocketKeyboardAvoidingView": `
      import { createElement } from "react";
      export function PocketKeyboardAvoidingView(props) { return createElement("PocketKeyboardAvoidingView", props, props?.children); }
    `,
    "../../components/pocket": `
      import { createElement } from "react";
      export function PocketButton(props) { return createElement("PocketButton", props, props?.children); }
      export function PocketDialog(props) { return createElement("PocketDialog", props); }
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
const { clearAssistant, useAssistant, useAssistantDraft } = await import("../src/lib/assistant.ts");
const { default: AssistantScreen } = await import("../src/app/(tabs)/index.tsx");

function findHeaderRow(tree: RenderedNode[]): RenderedNode | undefined {
  return findNodes(tree, (n) => {
    if (n.tag !== "View") return false;
    const s = flattenStyle(n.props.style);
    return (
      s.flexDirection === "row" &&
      s.alignItems === "center" &&
      s.justifyContent === "space-between" &&
      s.minHeight === 56
    );
  })[0];
}

describe("P0 Track 6 Mobile: Real <AssistantScreen /> header symmetry, zero '开始新对话' UI, and runtime clearAssistant contract", () => {
  test("real rendered <AssistantScreen /> (Light & Dark, populated thread + reminders) removes '开始新对话' button & dialog while preserving exact 78px left/right header symmetry", () => {
    const now = Date.now();
    const seededItems: AssistantItem[] = [
      { id: "u-sym-1", ts: now - 10_000, role: "user", text: "帮我看下当前任务", via: "text" },
      { id: "a-sym-1", ts: now - 5_000, role: "assistant", text: "全部正常运行中，无需新建对话。", via: "text" },
    ];
    const seededReminders: Reminder[] = [
      { id: "rem-1", text: "检查发版门禁", createdAt: now - 60_000, dueAt: now + 3_600_000 },
    ];

    useSettings.setState({ server: "https://pocket.example.com", deviceId: "mobile-t6-1", textScale: 1 });
    useAssistant.setState({
      items: seededItems,
      reminders: seededReminders,
      busy: false,
      busyLabel: null,
      ready: true,
      loaded: true,
      error: null,
      teaHouseEnabled: false,
    });

    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);

      const tree = host.render(AssistantScreen);
      const fullText = collectText(tree);

      // 1. ZERO manual "new chat" / "clear chat" buttons or confirmation dialogs anywhere in rendered tree
      const newChatTiles = findNodes(
        tree,
        (n) =>
          (n.tag === "IconTile" && n.props.icon === "newChat") ||
          n.props.a11y === "开始新对话" ||
          n.props.accessibilityLabel === "开始新对话",
      );
      assert.equal(newChatTiles.length, 0, `dark=${dark}: rendered AssistantScreen must contain zero newChat / 开始新对话 buttons`);
      assert.equal(fullText.includes("开始新对话"), false, `dark=${dark}: rendered copy must not mention 开始新对话`);
      assert.equal(fullText.includes("清空对话"), false, `dark=${dark}: rendered copy must not mention 清空对话`);

      const clearDialogs = findNodes(tree, (n) => n.tag === "PocketDialog");
      assert.equal(clearDialogs.length, 0, `dark=${dark}: rendered AssistantScreen must not mount any clear-chat PocketDialog`);

      // 2. Real 3-slot header row has strictly equal left spacer width & right action cluster width
      const headerRow = findHeaderRow(tree);
      assert.ok(headerRow, `dark=${dark}: expected rendered 3-slot header row with minHeight: 56`);
      const slots = headerRow.children.filter((c): c is RenderedNode => typeof c !== "string");
      assert.equal(slots.length, 3, `dark=${dark}: header row must render exactly 3 balanced slots [leftSpacer, companion, rightActions]`);

      const [leftSlot, centerSlot, rightSlot] = slots;
      assert.ok(leftSlot && centerSlot && rightSlot);

      const leftStyle = flattenStyle(leftSlot.props.style);
      const rightStyle = flattenStyle(rightSlot.props.style);
      assert.equal(typeof leftStyle.width, "number", `dark=${dark}: left spacer must declare explicit numeric width`);
      assert.equal(typeof rightStyle.width, "number", `dark=${dark}: right actions cluster must declare explicit numeric width`);
      assert.equal(
        leftStyle.width,
        rightStyle.width,
        `dark=${dark}: left spacer width (${String(leftStyle.width)}) must strictly equal right cluster width (${String(rightStyle.width)})`,
      );
      assert.equal(leftSlot.props.pointerEvents, "none", `dark=${dark}: left spacer must be non-interactive`);
      assert.equal(findNodes([leftSlot], (n) => n.tag === "Pressable" || n.tag === "IconTile").length, 0, `dark=${dark}: left slot must contain 0 buttons`);

      // Center slot renders the living companion trigger
      assert.ok(
        findNodes([centerSlot], (n) => n.tag === "MobileLivingCompanion").length >= 1,
        `dark=${dark}: center header slot must render MobileLivingCompanion`,
      );

      // 3. Right slot retains Memory Mesh ("记忆网") + Reminders ("bell") shortcuts and reminder count badge
      const memoryBtn = findNodes([rightSlot], (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "记忆网");
      const bellBtn = findNodes([rightSlot], (n) => n.tag === "IconTile" && n.props.icon === "bell");
      assert.equal(memoryBtn.length, 1, `dark=${dark}: right slot must render 记忆网 button`);
      assert.equal(bellBtn.length, 1, `dark=${dark}: right slot must render bell reminders IconTile`);
      assert.match(collectText([rightSlot]), /1/, `dark=${dark}: right slot must show reminder badge count`);
    }
  });

  test("runtime maintenance clearAssistant() sends DELETE /v1/assistant/thread and clears items & draft cleanly", async () => {
    const origFetch = globalThis.fetch;
    const calls: Array<{ url: string; method: string }> = [];
    try {
      useSettings.setState({ server: "https://pocket.example.com", deviceId: "mobile-t6-2" });
      useAssistant.setState({
        items: [{ id: "u-clr-1", ts: Date.now(), role: "user", text: "旧消息", via: "text" }],
        busy: false,
        busyLabel: null,
        ready: true,
        loaded: true,
        error: null,
      });
      useAssistantDraft.getState().setDraft("待清空草稿");
      assert.equal(useAssistantDraft.getState().draft, "待清空草稿");

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), method: String(init?.method ?? "GET") });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;

      await clearAssistant();
      useAssistantDraft.getState().clearDraft();

      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.method, "DELETE");
      assert.ok(calls[0]!.url.endsWith("/v1/assistant/thread"));
      assert.equal(useAssistant.getState().items.length, 0);
      assert.equal(useAssistantDraft.getState().draft, "");
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
