import assert from "node:assert/strict";
import test from "node:test";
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
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__t077DemoPairReactHost";
const ENV_KEY = "__t077DemoPairEnv";

const reactHost = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = reactHost;

const env = {
  platformOS: "android" as "android" | "ios",
  pathname: "/devices",
  searchParams: {} as Record<string, string | undefined>,
  canGoBack: true,
  routerCalls: [] as Array<{ op: string; target: unknown }>,
  shareCalls: [] as Array<{ message?: string }>,
  clipboardWrites: [] as string[],
  signOutCalls: 0,
  completePairingCalls: [] as Array<{ server: string; code: string; name: string }>,
  createPairCodeCalls: [] as Array<{ server: string; token: string }>,
  createPairCodeResult: {
    code: "ABCD-0869",
    expiresAt: Date.now() + 10 * 60_000,
    link: "https://relay.example.org/p/ABCD-0869",
  },
  getJoinRequestCalls: [] as Array<{ server: string; id: string }>,
  answerJoinCalls: [] as Array<{ server: string; id: string; allow: boolean }>,
  realToken: "tok-real-123",
  mutationStates: new Map<number, { data?: unknown; error?: Error | null; isPending: boolean; isError: boolean }>(),
  mutationCursor: 0,
};
(globalThis as Record<string, unknown>)[ENV_KEY] = env;

installMobileTsxHooks({
  namespace: "t077-demo-pair",
  transpileTs: true,
  stubs: {
    react: `${createVirtualReactHostSource(HOST_KEY)}\nexport const lazy = (fn) => fn;\nexport const Suspense = ({ children }) => children;`,
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "@react-native-async-storage/async-storage": `
      const store = new Map();
      export default {
        getItem: async (k) => (store.has(k) ? store.get(k) : null),
        setItem: async (k, v) => { store.set(k, String(v)); },
        removeItem: async (k) => { store.delete(k); },
      };
    `,
    "react-native": `
      import React from "react";
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      const mk = (tag) => (props) => React.createElement(tag, props, props?.children);
      export const View = mk("View");
      export const Text = mk("Text");
      export const ScrollView = mk("ScrollView");
      export const Pressable = mk("Pressable");
      export const Modal = mk("Modal");
      export const TextInput = mk("TextInput");
      export const FlatList = ({ data = [], renderItem, ListHeaderComponent, ListEmptyComponent }) =>
        React.createElement(
          "FlatList",
          null,
          ListHeaderComponent ?? null,
          data.length === 0 ? (ListEmptyComponent ?? null) : data.map((item, index) => renderItem({ item, index })),
        );
      export const StyleSheet = { hairlineWidth: 1, absoluteFill: { position: "absolute", inset: 0 }, create: (x) => x };
      export const Keyboard = { dismiss: () => {} };
      export const Linking = { openSettings: async () => {}, openURL: async () => {} };
      export const AppState = {
        currentState: "active",
        addEventListener: () => ({ remove: () => {} }),
      };
      export const Share = {
        share: async (payload) => { E().shareCalls.push(payload); return { action: "sharedAction" }; },
      };
      export const Platform = {
        get OS() { return E().platformOS; },
        constants: { Model: "Pixel 9", Brand: "Google" },
        select: (obj) => obj[E().platformOS] ?? obj.default,
      };
    `,
    "react-native-paper": `
      import React from "react";
      export const Text = (props) => React.createElement("PaperText", props, props?.children);
    `,
    "react-native-reanimated": `
      export const Easing = { bezier: () => () => 0 };
    `,
    "react-native-safe-area-context": `
      export const useSafeAreaInsets = () => ({ top: 24, bottom: 16, left: 0, right: 0 });
    `,
    "@expo/vector-icons": `
      import React from "react";
      export const MaterialCommunityIcons = (props) => React.createElement("Icon", props);
    `,
    "expo-router": `
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      export const router = {
        push: (t) => E().routerCalls.push({ op: "push", target: t }),
        replace: (t) => E().routerCalls.push({ op: "replace", target: t }),
        navigate: (t) => E().routerCalls.push({ op: "navigate", target: t }),
        back: () => E().routerCalls.push({ op: "back", target: null }),
        canGoBack: () => E().canGoBack,
      };
      export const useRouter = () => router;
      export const useRootNavigationState = () => ({ key: "root-ready" });
      export const useNavigationContainerRef = () => ({ isReady: () => true });
      export const usePathname = () => E().pathname;
      export const useLocalSearchParams = () => E().searchParams;
      export const useIsFocused = () => true;
    `,
    "expo-haptics": `
      export const NotificationFeedbackType = { Success: "success", Error: "error" };
      export const notificationAsync = async () => {};
    `,
    "expo-clipboard": `
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      export const hasStringAsync = async () => false;
      export const getStringAsync = async () => "";
      export const setStringAsync = async (text) => { E().clipboardWrites.push(String(text)); };
    `,
    "react-native-qrcode-svg": `
      import React from "react";
      export default function QRCode(props) { return React.createElement("QRCode", props); }
    `,
    "@tanstack/react-query": `
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      export function useMutation(opts) {
        const id = E().mutationCursor++;
        let st = E().mutationStates.get(id);
        if (!st) {
          st = { data: undefined, error: null, isPending: false, isError: false };
          E().mutationStates.set(id, st);
        }
        return {
          get data() { return st.data; },
          get error() { return st.error; },
          get isPending() { return st.isPending; },
          get isError() { return st.isError; },
          mutate: () => {
            st.isPending = true;
            st.isError = false;
            st.error = null;
            Promise.resolve()
              .then(() => opts.mutationFn())
              .then((res) => {
                st.data = res;
                st.isPending = false;
                opts.onSuccess?.(res);
              })
              .catch((err) => {
                st.error = err;
                st.isError = true;
                st.isPending = false;
              });
          },
        };
      }
    `,
    "../theme/theme": `
      import { makePalette } from "../src/theme/tokens.ts";
      const H = () => globalThis[${JSON.stringify(HOST_KEY)}];
      export function usePalette() { return makePalette(H().isDark()); }
    `,
    "../../theme/theme": `
      import { makePalette } from "../src/theme/tokens.ts";
      const H = () => globalThis[${JSON.stringify(HOST_KEY)}];
      export function usePalette() { return makePalette(H().isDark()); }
    `,
    "../components/Mascot": `
      import React from "react";
      export const Mascot = (props) => React.createElement("Mascot", props);
      export const Sparkle = (props) => React.createElement("Sparkle", props);
    `,
    "./Mascot": `
      import React from "react";
      export const Mascot = (props) => React.createElement("Mascot", props);
      export const Sparkle = (props) => React.createElement("Sparkle", props);
    `,
    "../components/pocket": `
      import React from "react";
      export const PocketButton = (props) => React.createElement("PocketButton", props, props.children);
      export const PocketInput = (props) => React.createElement("PocketInput", props);
      export const PocketProgress = (props) => React.createElement("PocketProgress", props);
      export const PocketSpinner = (props) => React.createElement("PocketSpinner", props);
      export const PocketActionSheet = () => null;
      export const PocketDialog = () => null;
    `,
    "../../components/pocket": `
      import React from "react";
      export const PocketButton = (props) => React.createElement("PocketButton", props, props.children);
      export const PocketInput = (props) => React.createElement("PocketInput", props);
      export const PocketProgress = (props) => React.createElement("PocketProgress", props);
      export const PocketSpinner = (props) => React.createElement("PocketSpinner", props);
      export const PocketActionSheet = () => null;
      export const PocketDialog = () => null;
    `,
    "../components/PocketKeyboardAvoidingView": `
      import React from "react";
      export const PocketKeyboardAvoidingView = ({ children, ...rest }) => React.createElement("KeyboardView", rest, children);
    `,
    "../components/MobileOfficialServerCard": `
      export const MobileOfficialServerCard = () => null;
    `,
    "../../components/agents": `
      export const ConnectionBanner = () => null;
    `,
    "../../components/HostToolsSheet": `
      export const HostToolsSheet = () => null;
    `,
    "../../components/HostMetricsSheet": `
      export const HostMetricsSheet = () => null;
    `,
    "../../components/MobilePortalModal": `
      export const MobilePortalModal = () => null;
    `,
    "../components/ui": `
      import React from "react";
      export { PairSuccess } from "../src/components/MobilePairSuccessOverlay.tsx";
      export const Card = (props) => React.createElement("Card", props, props.children);
      export const PageBackground = (props) => React.createElement("PageBackground", props, props.children);
      export const EmptyState = (props) => React.createElement("EmptyState", props, props.title, props.body, props.action);
      export const PageTitle = (props) => React.createElement("PageTitle", props, props.children, props.sub);
      export const SectionHeader = (props) => React.createElement("SectionHeader", props, props.title);
    `,
    "../../components/ui": `
      import React from "react";
      export { PairSuccess } from "../src/components/MobilePairSuccessOverlay.tsx";
      export const Card = (props) => React.createElement("Card", props, props.children);
      export const PageBackground = (props) => React.createElement("PageBackground", props, props.children);
      export const EmptyState = (props) => React.createElement("EmptyState", props, props.title, props.body, props.action);
      export const PageTitle = (props) => React.createElement("PageTitle", props, props.children, props.sub);
      export const SectionHeader = (props) => React.createElement("SectionHeader", props, props.title);
    `,
    "../lib/auth": `
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      export const loadToken = async () => E().realToken;
      export const saveToken = async () => {};
      export const clearToken = async () => {};
    `,
    "../../lib/auth": `
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      export const loadToken = async () => E().realToken;
      export const saveToken = async () => {};
      export const clearToken = async () => {};
    `,
    "../lib/relay": `
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      export function normalizeServer(raw) {
        const s = String(raw ?? "").trim().replace(/\\/+$/, "");
        if (!s) return "";
        if (s.startsWith("mock://") || /^https?:\\/\\//i.test(s)) return s;
        return "https://" + s;
      }
      export async function createPairCode(server, token) {
        E().createPairCodeCalls.push({ server, token });
        return E().createPairCodeResult;
      }
      export async function getJoinRequest(server, _token, id) {
        E().getJoinRequestCalls.push({ server, id });
        return { id, name: "Lab Workstation", kind: "host", platform: "linux", expiresAt: Date.now() + 60_000 };
      }
      export async function answerJoinRequest(server, _token, id, allow) {
        E().answerJoinCalls.push({ server, id, allow });
        return allow ? { id: "dev_" + id, name: "Lab Workstation", kind: "host", platform: "linux", online: true, createdAt: Date.now(), lastSeenAt: Date.now() } : null;
      }
      export async function persistTutorialStatus() {}
      export async function call() { return {}; }
      export async function revokeDevice() {}
    `,
    "../../lib/relay": `
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      export function normalizeServer(raw) {
        const s = String(raw ?? "").trim().replace(/\\/+$/, "");
        if (!s) return "";
        if (s.startsWith("mock://") || /^https?:\\/\\//i.test(s)) return s;
        return "https://" + s;
      }
      export async function createPairCode(server, token) {
        E().createPairCodeCalls.push({ server, token });
        return E().createPairCodeResult;
      }
      export async function getJoinRequest(server, _token, id) {
        E().getJoinRequestCalls.push({ server, id });
        return { id, name: "Lab Workstation", kind: "host", platform: "linux", expiresAt: Date.now() + 60_000 };
      }
      export async function answerJoinRequest(server, _token, id, allow) {
        E().answerJoinCalls.push({ server, id, allow });
        return allow ? { id: "dev_" + id, name: "Lab Workstation", kind: "host", platform: "linux", online: true, createdAt: Date.now(), lastSeenAt: Date.now() } : null;
      }
      export async function persistTutorialStatus() {}
      export async function call() { return {}; }
      export async function revokeDevice() {}
    `,
    "../lib/session": `
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      export function defaultDeviceName() { return "Pixel 9"; }
      export function friendlyError(e) { return e instanceof Error ? e.message : String(e); }
      export async function completePairing(server, code, name) {
        E().completePairingCalls.push({ server, code, name });
      }
      export async function signOut() { E().signOutCalls += 1; }
      export function takeScannedInvite() { return false; }
      export function markScannedInvite() {}
    `,
    "../../lib/session": `
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      export function defaultDeviceName() { return "Pixel 9"; }
      export function friendlyError(e) { return e instanceof Error ? e.message : String(e); }
      export async function completePairing(server, code, name) {
        E().completePairingCalls.push({ server, code, name });
      }
      export async function signOut() { E().signOutCalls += 1; }
      export function takeScannedInvite() { return false; }
      export function markScannedInvite() {}
    `,
    "../lib/assistantConfig": `
      export const useAssistantConfig = (sel) => sel({ config: { onboardingCompleted: true } });
    `,
    "../lib/mobileAssistantOnboarding": `
      export const shouldAutoOpenMobileAssistantOnboarding = () => false;
    `,
    "../../lib/mobileLinkPriority": `
      export const mobileLinkPriority = {
        shouldDeferBackgroundProbe: () => true,
        subscribe: () => () => {},
      };
    `,
  },
});

const storeMod = await import("../src/lib/store.ts");
const mockMod = await import("../src/lib/mock.ts");
const pairingModeMod = await import("../src/lib/mobilePairingMode.ts");
const { MobileWalkthroughOverlay } = await import("../src/components/MobileWalkthroughOverlay.tsx");
const { default: InviteScreen } = await import("../src/app/pair-new.tsx");
const { default: ConnectScreen } = await import("../src/app/connect.tsx");
const { default: JoinScreen } = await import("../src/app/join.tsx");
const { default: PairLinkScreen } = await import("../src/app/pair.tsx");
const { default: DevicesScreen } = await import("../src/app/(tabs)/devices.tsx");

function resetAll() {
  reactHost.reset();
  reactHost.setDark(false);
  env.platformOS = "android";
  env.pathname = "/devices";
  env.searchParams = {};
  env.canGoBack = true;
  env.routerCalls.length = 0;
  env.shareCalls.length = 0;
  env.clipboardWrites.length = 0;
  env.signOutCalls = 0;
  env.completePairingCalls.length = 0;
  env.createPairCodeCalls.length = 0;
  env.getJoinRequestCalls.length = 0;
  env.answerJoinCalls.length = 0;
  env.mutationStates.clear();
  env.mutationCursor = 0;
  storeMod.useSettings.setState({
    hydrated: true,
    server: null,
    lastServer: null,
    deviceId: null,
    deviceName: null,
    tutorialStatus: 0,
    mobileUiV3: false,
  });
  storeMod.useLive.getState().reset();
  storeMod.useLive.setState({
    tutorialServerSynced: true,
    tutorialReplayOpen: false,
    assistantOnboardingOpen: false,
    lifecycleServerSynced: true,
    lifecycleLegacyFallback: true,
  });
}

function renderWithCursor<P extends Record<string, unknown>>(Component: (props: P) => unknown, props = {} as P) {
  env.mutationCursor = 0;
  return reactHost.render(Component, props);
}

async function flushMicrotasks() {
  await new Promise((r) => setTimeout(r, 0));
}

test("MobileWalkthroughOverlay step 0 aligns copy and CTA to actual 「邀请设备」 in both demo and real modes", () => {
  for (const server of ["mock://demo", "https://relay.example.org"] as const) {
    for (const dark of [false, true]) {
      resetAll();
      reactHost.setDark(dark);
      env.pathname = "/devices";
      storeMod.useSettings.setState({ server, tutorialStatus: 0 });
      storeMod.useLive.setState({ tutorialReplayOpen: true });

      const tree = renderWithCursor(MobileWalkthroughOverlay);
      reactHost.flushEffects();
      const readyTree = renderWithCursor(MobileWalkthroughOverlay);
      const text = collectText(readyTree);

      assert.ok(text.includes("邀请设备"), `expected 邀请设备 in walkthrough (${server}, dark=${dark})`);
      assert.ok(text.includes("打开邀请设备"), `expected 打开邀请设备 button (${server}, dark=${dark})`);
      assert.equal(text.includes("添加设备"), false, `must not mention nonexistent 添加设备 (${server})`);
      assert.equal(text.includes("打开添加设备"), false, `must not render nonexistent 打开添加设备 (${server})`);
      if (server === "mock://demo") {
        assert.ok(text.includes("演示模式"), "demo walkthrough step 0 must label demo mode honestly");
      }

      const extraBtn = findNodes(readyTree, (n) =>
        n.tag === "Pressable" && collectText(n.children).includes("打开邀请设备"),
      )[0];
      assert.ok(extraBtn, "打开邀请设备 Pressable must exist");
      (extraBtn.props.onPress as () => void)();
      assert.deepEqual(env.routerCalls, [{ op: "push", target: "/pair-new" }]);
    }
  }
});

test("pair-new in demo mode shows clear demo simulation UI, zero fake QR/links/commands, and supports safe in-demo join + exit", async () => {
  for (const demoServer of ["mock://demo", "mock://perf"] as const) {
    resetAll();
    storeMod.useSettings.setState({ server: demoServer });
    storeMod.useLive.setState({
      devices: {
        dev_macbook: {
          id: "dev_macbook",
          name: "我的 MacBook",
          kind: "host",
          platform: "darwin",
          online: true,
          createdAt: Date.now(),
          lastSeenAt: Date.now(),
        },
      },
    });

    const tree = renderWithCursor(InviteScreen);
    reactHost.flushEffects();
    await flushMicrotasks();
    const afterEffect = renderWithCursor(InviteScreen);
    const text = collectText(afterEffect);

    assert.equal(env.createPairCodeCalls.length, 0, `${demoServer} must never request createPairCode`);
    assert.equal(findNodes(afterEffect, (n) => n.tag === "QRCode").length, 0, "demo mode must render zero QRCode");
    assert.ok(text.includes("演示模式（模拟，不会连接真实设备）"), "must show clear demo indicator");
    assert.ok(text.includes("演示模式不会生成真实邀请码"), "must state no real invite code is generated");
    assert.equal(text.includes("pocket.example.com"), false, "must never leak pocket.example.com");
    assert.equal(text.includes("MEOW-"), false, "must never render fake MEOW- pair code");
    assert.equal(text.includes("hrp up"), false, "must never render fake hrp up command");
    assert.equal(text.includes("复制命令"), false, "must not show fake copy-command CTA");
    assert.equal(text.includes("把邀请链接发给自己的另一台设备"), false, "must not show fake share CTA");
    assert.equal(text.includes("去扫一扫"), false, "must not show misleading scan CTA in demo invite");
    assert.equal(text.includes("它就连上"), false, "must not claim real connection");

    // 1. In-demo simulated device join works honestly and marks the device as local simulation.
    const simBtn = findNodes(afterEffect, (n) =>
      n.tag === "PocketButton" && collectText(n.children).includes("模拟完成新设备接入"),
    )[0];
    assert.ok(simBtn, "must offer simulated demo device join CTA");
    await (simBtn.props.onPress as () => Promise<void>)();
    await flushMicrotasks();

    const joinedTree = renderWithCursor(InviteScreen);
    const joinedText = collectText(joinedTree);
    assert.ok(joinedText.includes("演示模式 · 本地模拟"), "simulated join result must keep demo badge");
    assert.ok(joinedText.includes("已模拟接入「演示设备"), "simulated join title must state simulation");
    assert.ok(joinedText.includes("不会连接真实电脑或手机"), "simulated join body must stay honest");
    assert.ok(
      Object.values(storeMod.useLive.getState().devices).some((d) => d.id.startsWith("dev_demo_sim_")),
      "simulated demo device must be published into live store",
    );

    // 2. Exit demo CTA calls signOut and routes to /connect cleanly.
    const exitBtn = findNodes(joinedTree, (n) =>
      n.tag === "PocketButton" && collectText(n.children).includes("退出演示，连接真实服务器"),
    )[0];
    assert.ok(exitBtn, "must provide 1-tap exit demo to connect real server CTA");
    await (exitBtn.props.onPress as () => Promise<void>)();
    assert.equal(env.signOutCalls, 1);
    assert.deepEqual(env.routerCalls.at(-1), { op: "replace", target: "/connect" });
    assert.ok(mockMod.isMockServer(demoServer));
  }
});

test("pair-new in real mode keeps QR, share, hrp up copy, clean non-orphan caption, and monospace tabular-nums pair code + countdown", async () => {
  for (const dark of [false, true]) {
    resetAll();
    reactHost.setDark(dark);
    env.platformOS = "android";
    storeMod.useSettings.setState({ server: "https://relay.example.org" });
    env.createPairCodeResult = {
      code: "O089-61IL",
      expiresAt: Date.now() + 9 * 60_000 + 21_000,
      link: "https://relay.example.org/p/O089-61IL",
    };

    renderWithCursor(InviteScreen);
    reactHost.flushEffects();
    await flushMicrotasks();
    const tree = renderWithCursor(InviteScreen);
    const text = collectText(tree);

    assert.equal(env.createPairCodeCalls.length, 1);
    assert.equal(env.createPairCodeCalls[0]!.server, "https://relay.example.org");
    assert.equal(env.createPairCodeCalls[0]!.token, "tok-real-123");

    // Real QR code preserved
    const qrNodes = findNodes(tree, (n) => n.tag === "QRCode");
    assert.equal(qrNodes.length, 1);
    assert.equal(qrNodes[0]!.props.value, "https://relay.example.org/p/O089-61IL");

    // Concise caption with zero orphan-wrap copy
    assert.ok(text.includes(pairingModeMod.REAL_INVITE_SCAN_CAPTION));
    assert.equal(text.includes("它就连上了"), false, "old orphan-wrapping caption must be gone");

    // Pair code & countdown use crisp monospace + tabular-nums, NEVER decorative cute font
    const codeNode = findNodes(tree, (n) =>
      n.tag === "PaperText" && collectText(n.children) === "O089-61IL",
    )[0];
    assert.ok(codeNode, "real pair code text node must exist");
    const codeStyle = flattenStyle(codeNode.props.style);
    assert.equal(codeStyle.fontFamily, "monospace");
    assert.notEqual(codeStyle.fontFamily, "ZCOOLKuaiLe_400Regular");
    assert.deepEqual(codeStyle.fontVariant, ["tabular-nums"]);

    const countdownNode = findNodes(tree, (n) =>
      n.tag === "PaperText" && /^\d+:\d{2}$/.test(collectText(n.children)),
    )[0];
    assert.ok(countdownNode, "countdown text node must exist");
    const cdStyle = flattenStyle(countdownNode.props.style);
    assert.equal(cdStyle.fontFamily, "monospace");
    assert.notEqual(cdStyle.fontFamily, "ZCOOLKuaiLe_400Regular");
    assert.deepEqual(cdStyle.fontVariant, ["tabular-nums"]);

    // Share + copy hrp up + scan remain functional
    const shareBtn = findNodes(tree, (n) =>
      n.tag === "PocketButton" && collectText(n.children).includes("把邀请链接发给自己的另一台设备"),
    )[0];
    assert.ok(shareBtn);
    await (shareBtn.props.onPress as () => Promise<void>)();
    assert.equal(env.shareCalls.length, 1);
    assert.ok(env.shareCalls[0]!.message?.includes("用 Atmamis 打开这个链接就能连上"));
    assert.ok(env.shareCalls[0]!.message?.includes("https://relay.example.org/p/O089-61IL"));

    const copyBtn = findNodes(tree, (n) =>
      n.tag === "PocketButton" && collectText(n.children).includes("复制命令"),
    )[0];
    assert.ok(copyBtn);
    await (copyBtn.props.onPress as () => Promise<void>)();
    assert.deepEqual(env.clipboardWrites, ["hrp up https://relay.example.org/p/O089-61IL"]);

    // Verify iOS resolves Menlo monospace as well
    env.platformOS = "ios";
    assert.equal(pairingModeMod.resolvePairCodeMonoFont(), "Menlo");
  }
});

test("ConnectScreen and PairLinkScreen never show misleading 「配对成功」 when entering demo mode, while keeping real pairing intact", async () => {
  // 1. Entering demo mode via ConnectScreen
  resetAll();
  const initialTree = renderWithCursor(ConnectScreen);
  const demoBtn = findNodes(initialTree, (n) =>
    n.tag === "PocketButton" && collectText(n.children).includes("还没有服务器？先逛逛演示数据"),
  )[0];
  assert.ok(demoBtn, "demo entry button must exist on ConnectScreen");
  await (demoBtn.props.onPress as () => Promise<void>)();
  const demoDoneTree = renderWithCursor(ConnectScreen);
  const demoDoneText = collectText(demoDoneTree);
  assert.ok(demoDoneText.includes("演示模式 · 本地模拟"));
  assert.ok(demoDoneText.includes("已进入演示模式"));
  assert.ok(demoDoneText.includes("不会连接真实设备"));
  assert.equal(demoDoneText.includes("配对成功"), false, "entering demo mode must never claim 配对成功");

  // 2. Real pairing via PairLinkScreen keeps 配对成功
  resetAll();
  env.searchParams = { server: "https://relay.example.org", code: "ABCD-0869" };
  renderWithCursor(PairLinkScreen);
  reactHost.flushEffects();
  await flushMicrotasks();
  const realPairTree = renderWithCursor(PairLinkScreen);
  const realPairText = collectText(realPairTree);
  assert.ok(realPairText.includes("配对成功"));
  assert.equal(realPairText.includes("演示模式"), false);

  // 3. Demo deep-link via PairLinkScreen stays honestly labeled as demo mode
  resetAll();
  env.searchParams = { server: "mock://demo", code: "DEMO" };
  const loadingDemoTree = renderWithCursor(PairLinkScreen);
  assert.ok(collectText(loadingDemoTree).includes("正在进入演示模式"));
  reactHost.flushEffects();
  await flushMicrotasks();
  const demoPairTree = renderWithCursor(PairLinkScreen);
  const demoPairText = collectText(demoPairTree);
  assert.ok(demoPairText.includes("已进入演示模式"));
  assert.equal(demoPairText.includes("配对成功"), false);
});

test("JoinScreen blocks real-server join QRs while in demo mode instead of faking approval, and DevicesScreen labels demo mode clearly", async () => {
  // 1. Real server join QR scanned while phone is in demo mode
  resetAll();
  storeMod.useSettings.setState({ server: "mock://demo" });
  env.searchParams = { server: "https://relay.example.org", id: "join-real-42" };
  const blockedTree = renderWithCursor(JoinScreen);
  reactHost.flushEffects();
  await flushMicrotasks();
  const blockedText = collectText(blockedTree);
  assert.equal(env.getJoinRequestCalls.length, 0, "demo mode must never fetch or fake-accept real join QR");
  assert.ok(blockedText.includes("当前处于演示模式"));
  assert.ok(blockedText.includes("relay.example.org"));
  assert.ok(blockedText.includes("不会接入真实设备"));
  const exitBtn = findNodes(blockedTree, (n) =>
    n.tag === "PocketButton" && collectText(n.children).includes("退出演示，去连接服务器"),
  )[0];
  assert.ok(exitBtn);
  (exitBtn.props.onPress as () => void)();
  await flushMicrotasks();
  assert.equal(env.signOutCalls, 1);
  assert.deepEqual(env.routerCalls.at(-1), { op: "replace", target: "/connect" });

  // 2. Real server join QR on matching real server keeps real approval flow
  resetAll();
  storeMod.useSettings.setState({ server: "https://relay.example.org" });
  env.searchParams = { server: "https://relay.example.org", id: "join-real-42" };
  renderWithCursor(JoinScreen);
  reactHost.flushEffects();
  await flushMicrotasks();
  const realJoinTree = renderWithCursor(JoinScreen);
  const realJoinText = collectText(realJoinTree);
  assert.equal(env.getJoinRequestCalls.length, 1);
  assert.ok(realJoinText.includes("让它加入吗？"));
  assert.ok(realJoinText.includes("允许加入"));

  // 3. DevicesScreen shows honest demo banner & helper text in demo mode, real instructions in real mode
  resetAll();
  storeMod.useSettings.setState({ server: "mock://demo" });
  const demoDevicesTree = renderWithCursor(DevicesScreen);
  const demoDevicesText = collectText(demoDevicesTree);
  assert.ok(demoDevicesText.includes("演示模式（本地模拟，不会连接真实设备）"));
  assert.ok(demoDevicesText.includes("邀请设备"));
  assert.ok(demoDevicesText.includes("扫一扫"));
  assert.equal(demoDevicesText.includes("atma up"), false, "demo devices screen must not instruct atma up");

  resetAll();
  storeMod.useSettings.setState({ server: "https://relay.example.org" });
  const realDevicesTree = renderWithCursor(DevicesScreen);
  const realDevicesText = collectText(realDevicesTree);
  assert.equal(realDevicesText.includes("演示模式"), false);
  assert.ok(realDevicesText.includes("邀请设备"));
  assert.ok(realDevicesText.includes("atma up"));
});
