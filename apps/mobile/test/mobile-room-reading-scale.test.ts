import assert from "node:assert/strict";
import test from "node:test";
import {
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  findNodes,
  flattenStyle,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_ROOM_SCALE_HOST__";
const ENV_KEY = "__HP_ROOM_SCALE_ENV__";

const host = createInteractiveReactHost();
const env = {
  liveReplies: [
    { roomId: "r1", runId: "one", botId: "b1", phase: "responding", text: "本地示例" },
  ],
  messages: [
    { id: "m1", messageId: "m1", roomId: "r1", role: "bot", botId: "b1", text: "本地示例", ts: 1_700_000_000_000 },
  ],
};

const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[ENV_KEY] = env;

const NS = "hp-mobile-room-scale";
installMobileTsxHooks({
  namespace: NS,
  resolveOverride(specifier) {
    const v = (k: string) => ({ url: `virtual-${NS}:${k}`, shortCircuit: true as const });
    if (specifier === "expo-router") return v("expo-router");
    if (specifier === "../../lib/routerReadiness") return v("routerReadiness");
    if (specifier === "../../lib/mobileBotCollaborationClient") return v("botCollab");
    if (specifier === "../../lib/mobileChatRecoveryAndDate") return v("chatRecovery");
    if (specifier === "../../lib/assistantConfig") return v("assistantConfig");
    if (specifier === "../../lib/mobileProjectBotClient") return v("projectBots");
    if (specifier === "../MobileChatRecoveryElements") return v("recovery");
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    "react-native-reanimated": `export default {}; export const Easing = { bezier: () => (t) => t };`,
    "react-native": `
      import { createElement } from "react";
      const mk = (tag) => (props) => createElement(tag, props, props?.children);
      export const View = mk("View");
      export const ScrollView = mk("ScrollView");
      export const Pressable = mk("Pressable");
      export const TextInput = mk("TextInput");
      export const AppState = { currentState: "active", addEventListener: () => ({ remove: () => {} }) };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }), addEventListener: () => ({ remove: () => {} }) };
      export const Keyboard = { addListener: () => ({ remove: () => {} }), dismiss: () => {} };
      export const ActivityIndicator = mk("ActivityIndicator");
      export const Platform = { OS: "ios" };
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s };
      export default { View, ScrollView, Pressable, TextInput, ActivityIndicator, Platform, StyleSheet };
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export const Text = (props) => createElement("Text", props, props?.children);
    `,
    "@expo/vector-icons": `
      import { createElement } from "react";
      export const MaterialCommunityIcons = (props) => createElement("Icon", props);
    `,
    "expo-secure-store": `export async function getItemAsync() { return null; } export async function setItemAsync() {} export async function deleteItemAsync() {}`,
    "expo-router": `export const router = { push() {}, back() {} }; export const useFocusEffect = () => {};`,
    routerReadiness: `export const mobileRouter = { push() {}, back() {} };`,
    botCollab: `
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      export const EMPTY_MOBILE_BOT_ROOM_LIVE_REPLIES = [];
      export const deleteMobileBotRoom = async () => {};
      export const isMobileBotRoomStopped = () => false;
      export const loadMobileBotRoomMessages = async () => {};
      export const resolveMobileBotRoomSenderName = () => "Bot";
      export const sendMobileBotRoomMessage = async () => {};
      export const startMobileBotRoomMessageSync = () => () => {};
      export const stopMobileBotRoom = async () => {};
      export const subscribeOpenMobileBotRoom = () => () => {};
      const state = {
        rooms: [{ roomId: "r1", name: "测试室", kind: "direct", directBotId: "b1", memberBotIds: ["b1"], replyMode: "lead" }],
        activeRoomId: "r1",
        messagesByRoom: { r1: E().messages },
        roomDeletes: {},
        roomSends: {},
        roomDrafts: {},
        sendingRoomId: null,
        roomDraftKey: () => "k1",
        roomVisit: () => 1,
        roomRoster: () => [],
      };
      export const useMobileBotCollaboration = (sel) => (sel ? sel(state) : state);
      useMobileBotCollaboration.getState = () => state;
      const liveState = { byRoom: { r1: E().liveReplies } };
      export const useMobileBotRoomLive = (sel) => (sel ? sel(liveState) : liveState);
    `,
    assistantConfig: `
      const cfg = { config: null };
      export const useAssistantConfig = (sel) => (sel ? sel(cfg) : cfg);
      useAssistantConfig.getState = () => cfg;
    `,
    projectBots: `export const useMobileProjectBots = (sel) => sel({ overview: { projects: [] } });`,
    chatRecovery: `
      export const buildMobileModelSwitchChoices = () => [];
      export const classifyMobileReplyOutcome = () => ({ kind: "ok" });
      export const findRetrySourceForBotRoomMessage = () => null;
      export const projectAscendingWithDateDividers = (items) => items.map((item) => ({ kind: "item", item }));
      export const retryMobileBotRoomMessage = async () => ({ ok: true });
      export const switchModelAndRetryBotRoomMessage = async () => ({ ok: true });
    `,
    recovery: `
      export const MobileDateDivider = () => null;
      export const MobileFailedReplyCard = () => null;
      export const MobileSwitchModelRetrySheet = () => null;
    `,
  },
});

const { ExperimentalActiveRoomView } = await import("../src/components/experimental/ExperimentalActiveRoomView.tsx");

test("V3 live and settled room replies read the same current scale, including reset without a palette change", () => {
  const palette = {
    dark: false,
    ink: "#111",
    muted: "#666",
    faint: "#888",
    surface: "#fff",
    surface2: "#f5f5f5",
    divider: "#ddd",
    accentText: "#111",
    primary: "#111",
    onPrimary: "#fff",
    warn: "#b45309",
    error: "#dc2626",
  };
  const room = { roomId: "r1", name: "测试室", kind: "direct", directBotId: "b1", memberBotIds: ["b1"], replyMode: "lead" };
  const rows: number[][] = [];
  host.reset();
  const RenderRoom = ExperimentalActiveRoomView as unknown as (p: Record<string, unknown>) => unknown;
  for (const scale of [1, 1.3, 1.15, 1]) {
    const tree = host.render(RenderRoom, {
      palette,
      assistantName: "小羊",
      activeRoom: room,
      focused: true,
      padLeft: 16,
      scale,
      composerBottomMargin: 0,
      maxComposerInputHeight: 120,
      onError: () => {},
    });
    const liveNode = findNodes(tree, (n) => n.props?.testID === "experimental-room-live-text-one")[0]!;
    const settledNode = findNodes(tree, (n) => n.tag === "Text" && n.props?.selectable === true && n.props?.children === "本地示例" && n.props?.testID !== "experimental-room-live-text-one")[0]!;
    assert.ok(liveNode, `live reply text must render at scale=${scale}`);
    assert.ok(settledNode, `settled reply text must render at scale=${scale}`);
    const ls = flattenStyle(liveNode.props.style);
    const ss = flattenStyle(settledNode.props.style);
    rows.push([Number(ls.fontSize), Number(ls.lineHeight), Number(ss.fontSize), Number(ss.lineHeight)].map((n) => +n.toFixed(2)));
  }
  assert.deepEqual(rows, [
    [16, 24, 16, 24],
    [20.8, 31.2, 20.8, 31.2],
    [18.4, 27.6, 18.4, 27.6],
    [16, 24, 16, 24],
  ]);
});
