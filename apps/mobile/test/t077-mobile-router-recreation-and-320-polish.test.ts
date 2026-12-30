/**
 * P0 Regression Suite (T-35b):
 * 1. Overlapping Android Activity recreation where old root unmount unbinds Expo Router's
 *    global singleton `router` (`throwBeforeFirstRender`) AND nulls global `navigationRef`:
 *    - Default Home without walkthrough -> tap Plugins (`index.tsx:426`) succeeds with 0 crash
 *    - Agents list -> tap Agent row (`openAgent` / `openAgentGuarded`) succeeds with 0 crash
 *    - Devices -> tap host -> `navigate("/agents")` + `setParams({ host: undefined })` succeeds
 *    - Back from Agent (`goBackFromAgentGuarded`) reads live per-root `canGoBack()` and pops
 *    - Standalone `mobileNavGuard` with unbound router rolls back lock cleanly without FATAL
 * 2. Same-component-instance `MobileWalkthroughOverlay` recovery & step persistence:
 *    - `rootNav.isReady()` flips `false -> true` via `"state"` listener -> unsticks & drains queued action
 *    - First imperative call throws `The imperative router is unavailable...` -> recovers via retry/state
 *    - Activity recreation restores persisted step (`2 / 4` `/agents`) instead of resetting to `1 / 4`
 *    - Skip/Exit succeeds immediately even when router is unready and resets persisted step to `0`
 *    - Demo copy has zero `"粉色"` and zero `"当前已切到真实「Agents」页"`
 * 3. `320x680` responsive layout polish:
 *    - `agents.tsx` shrinks header icons to 32dp & tighter gaps so `Agents 13` never truncates
 *    - `connect.tsx` fits `扫码配对`, `邀请链接或配对码`, and `试用演示` cleanly above the fold
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { AgentOpenRouter } from "../src/lib/mobileNavGuard.ts";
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

const HOST_KEY = "__t077RouterRecreateHost";
const ENV_KEY = "__t077RouterRecreateEnv";

const reactHost = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = reactHost;

type RouterCall = { root: string; op: string; target: unknown };

function createScopedRouter(rootName: string, calls: RouterCall[], opts?: { throwFirst?: boolean }) {
  let remainingThrows = opts?.throwFirst ? 1 : 0;
  const maybeThrow = () => {
    if (remainingThrows > 0) {
      remainingThrows -= 1;
      throw new Error("The imperative router is unavailable before the first render has finished.");
    }
  };
  return {
    push: (target: unknown) => {
      maybeThrow();
      calls.push({ root: rootName, op: "push", target });
    },
    navigate: (target: unknown) => {
      maybeThrow();
      calls.push({ root: rootName, op: "navigate", target });
    },
    replace: (target: unknown) => {
      maybeThrow();
      calls.push({ root: rootName, op: "replace", target });
    },
    back: () => {
      maybeThrow();
      calls.push({ root: rootName, op: "back", target: null });
    },
    dismiss: (count?: number) => {
      maybeThrow();
      calls.push({ root: rootName, op: "dismiss", target: count ?? 1 });
    },
    canGoBack: () => false, // Intentionally false on router (simulating nulled global navigationRef!)
    setParams: () => {
      throw new Error("Attempted to navigate before mounting the Root Layout component.");
    },
  };
}

function createScopedRootNav(rootName: string, calls: RouterCall[], initialReady = true) {
  let ready = initialReady;
  let canBack = true;
  const stateListeners = new Set<() => void>();
  return {
    setReady(next: boolean) {
      ready = next;
    },
    setCanGoBack(next: boolean) {
      canBack = next;
    },
    emitState() {
      for (const l of stateListeners) l();
    },
    nav: {
      isReady: () => ready,
      canGoBack: () => canBack,
      getRootState: () => (ready ? { key: `state-${rootName}` } : undefined),
      setParams: (params: Record<string, unknown>) => {
        calls.push({ root: rootName, op: "rootNav.setParams", target: params });
      },
      dispatch: (action: unknown) => {
        calls.push({ root: rootName, op: "rootNav.dispatch", target: action });
      },
      addListener: (event: string, cb: () => void) => {
        if (event === "state") stateListeners.add(cb);
        return () => stateListeners.delete(cb);
      },
    },
  };
}

const throwGlobalUnbound = () => {
  throw new Error("The imperative router is unavailable before the first render has finished.");
};

const env = {
  viewport: { width: 320, height: 680 },
  pathname: "/",
  globalRouterUnbound: false,
  globalNavRefReady: true,
  activeContextRouter: null as ReturnType<typeof createScopedRouter> | null,
  activeRootNav: null as ReturnType<typeof createScopedRootNav>["nav"] | null,
  activeRootStateKey: "root-live" as string | undefined,
  calls: [] as RouterCall[],
  persistedTutorialStatuses: [] as number[],
  completePairingCalls: [] as Array<{ server: string; code: string; name: string }>,
};
(globalThis as Record<string, unknown>)[ENV_KEY] = env;

installMobileTsxHooks({
  namespace: "t077-router-recreate",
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
      export const RefreshControl = mk("RefreshControl");
      export const Keyboard = { isVisible: () => false, dismiss: () => {} };
      export const AppState = { addEventListener: () => ({ remove: () => {} }) };
      export const StyleSheet = { hairlineWidth: 1, create: (x) => x };
      export const Platform = { OS: "android", select: (o) => o.android ?? o.default };
      export const Dimensions = { get: () => E().viewport };
      export const useWindowDimensions = () => E().viewport;
    `,
    "react-native-paper": `
      import React from "react";
      export const Text = (props) => React.createElement("PaperText", props, props?.children);
    `,
    "react-native-reanimated": `export const Easing = { bezier: () => () => 0 };`,
    "react-native-safe-area-context": `export const useSafeAreaInsets = () => ({ top: 24, bottom: 16, left: 0, right: 0 });`,
    "@expo/vector-icons": `
      import React from "react";
      export const MaterialCommunityIcons = (props) => React.createElement("Icon", props);
    `,
    "expo-haptics": `export const NotificationFeedbackType = { Success: 1, Error: 2 }; export const notificationAsync = async () => {};`,
    "expo-clipboard": `export const hasStringAsync = async () => false; export const getStringAsync = async () => "";`,
    "@shopify/flash-list": `
      import React from "react";
      export const FlashList = (props) => React.createElement("FlashList", props);
    `,
    "@tanstack/react-query": `export const useQueryClient = () => ({ invalidateQueries: async () => {} });`,
    "expo-router": `
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      const throwUnbound = () => { throw new Error("The imperative router is unavailable before the first render has finished."); };
      const globalOp = (op) => (target) => {
        if (E().globalRouterUnbound) throwUnbound();
        E().calls.push({ root: "global", op, target });
      };
      export const router = {
        push: globalOp("push"),
        navigate: globalOp("navigate"),
        replace: globalOp("replace"),
        back: () => { if (E().globalRouterUnbound) throwUnbound(); E().calls.push({ root: "global", op: "back", target: null }); },
        dismiss: globalOp("dismiss"),
        canGoBack: () => { if (E().globalRouterUnbound) throwUnbound(); return E().globalNavRefReady; },
        setParams: globalOp("setParams"),
      };
      export const useRouter = () => E().activeContextRouter ?? router;
      export const useRootNavigation = () => E().activeRootNav;
      export const useNavigationContainerRef = () => ({
        isReady: () => E().globalNavRefReady,
        addListener: () => () => {},
      });
      export const useRootNavigationState = () => (E().activeRootStateKey ? { key: E().activeRootStateKey } : undefined);
      export const usePathname = () => E().pathname;
      export const useIsFocused = () => true;
      export const useLocalSearchParams = () => ({});
      export const useNavigation = () => ({ setOptions: () => {} });
    `,
    "../theme/theme": `
      import { makePalette } from "../src/theme/tokens.ts";
      export function usePalette() { return makePalette(false); }
    `,
    "../../theme/theme": `
      import { makePalette } from "../src/theme/tokens.ts";
      export function usePalette() { return makePalette(false); }
    `,
    "../lib/auth": `export const loadToken = async () => "mock-token";`,
    "../lib/relay": `
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      export async function persistTutorialStatus(_srv, _tok, status) { E().persistedTutorialStatuses.push(status); }
      export async function call() { return {}; }
      export function pingNow() {}
    `,
    "../../lib/relay": `
      export async function call() { return {}; }
      export function pingNow() {}
    `,
    "../lib/session": `
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      export async function completePairing(server, code, name) { E().completePairingCalls.push({ server, code, name }); }
      export function defaultDeviceName() { return "Pixel 9"; }
      export function friendlyError(e) { return String(e); }
      export async function signOut() {}
    `,
    "../lib/assistantConfig": `export const useAssistantConfig = (sel) => sel({ config: { onboardingCompleted: true } });`,
    "../lib/mobileAssistantOnboarding": `export const shouldAutoOpenMobileAssistantOnboarding = () => false;`,
    "../components/ui": `
      import React from "react";
      const mk = (tag) => (p) => React.createElement(tag, p, p?.children);
      export const Card = mk("Card");
      export const PageBackground = mk("PageBackground");
      export const PairSuccess = mk("PairSuccess");
      export const EmptyState = mk("EmptyState");
      export const HarnessAvatar = mk("HarnessAvatar");
      export const IconTile = mk("IconTile");
      export const PocketToast = mk("PocketToast");
      export const StatusPill = mk("StatusPill");
    `,
    "../../components/ui": `
      import React from "react";
      const mk = (tag) => (p) => React.createElement(tag, p, p?.children);
      export const EmptyState = mk("EmptyState");
      export const HarnessAvatar = mk("HarnessAvatar");
      export const IconTile = mk("IconTile");
      export const PageBackground = mk("PageBackground");
      export const PocketToast = mk("PocketToast");
    `,
    "../components/pocket": `
      import React from "react";
      export const PocketButton = (p) => React.createElement("PocketButton", p, p?.children);
      export const PocketInput = (p) => React.createElement("PocketInput", p, p?.trailing);
    `,
    "../../components/pocket": `
      import React from "react";
      export const PocketActionSheet = () => null;
      export const PocketDialog = () => null;
      export const PocketSearch = (p) => React.createElement("PocketSearch", p);
    `,
    "../components/PocketKeyboardAvoidingView": `
      import React from "react";
      export const PocketKeyboardAvoidingView = (p) => React.createElement("KAV", p, p?.children);
    `,
    "../components/MobileOfficialServerCard": `export const MobileOfficialServerCard = () => null;`,
    "../components/Mascot": `
      import React from "react";
      export const Mascot = (p) => React.createElement("Mascot", p);
      export const Sparkle = (p) => React.createElement("Sparkle", p);
    `,
    "../../components/icons": `
      import React from "react";
      export const CuteIcon = (p) => React.createElement("CuteIcon", p);
    `,
    "../../components/Sidebar": `
      export const Sidebar = () => null;
      export const useSidebar = () => ({ open: false, show: () => {}, hide: () => {} });
    `,
    "../../components/experimental/ExperimentalSessionsHub": `export const ExperimentalSessionsHub = () => null;`,
    "../../components/experimental/useSessionInbox": `
      export const useInboxSnapshot = () => ({
        agentsByHost: { h1: Array.from({ length: 13 }, (_, i) => ({ key: "h1/hc:a" + i, deviceId: "h1", localId: "a" + i, harness: "claude", status: "idle", updatedAt: 1000 })) },
        devices: { h1: { id: "h1", name: "MacBook", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 } },
      });
    `,
    "../../components/CreateAgentSheet": `export const CreateAgentSheet = () => null;`,
    "../../components/MobileSmartSearchResults": `
      export const MobileSmartSearchResults = () => null;
      export const useMobileSmartSearch = () => ({ results: [], active: false });
    `,
    "../../components/agents": `
      import React from "react";
      export const AgentRow = () => null;
      export const ConnectionBanner = () => null;
      export const SpaceBadge = () => null;
      export const openAgent = () => {};
    `,
    "./ui": `
      import React from "react";
      const mk = (tag) => (p) => React.createElement(tag, p, p?.children);
      export const Card = mk("Card");
      export const HarnessAvatar = mk("HarnessAvatar");
      export const IconTile = mk("IconTile");
      export const StatusPill = mk("StatusPill");
    `,
    "./icons": `
      import React from "react";
      export const CuteIcon = (p) => React.createElement("CuteIcon", p);
    `,
    "./MobileSessionRow": `export const MobileStatusCornerBadge = () => null;`,
    "./StatusIndicatorGlyph": `export const StatusIndicatorGlyph = () => null;`,
    "../lib/mobileSessionEventsCache": `export const prefetchMobileSessionEvents = async () => {};`,
  },
});

const ExpoRouterMod = await import("expo-router");
const routerMod = await import("../src/lib/routerReadiness.ts");
const navGuardMod = await import("../src/lib/mobileNavGuard.ts");
const agentsCompMod = await import("../src/components/agents.tsx");
const storeMod = await import("../src/lib/store.ts");
const { MobileWalkthroughOverlay } = await import("../src/components/MobileWalkthroughOverlay.tsx");
const { default: AgentsHub } = await import("../src/app/(tabs)/agents.tsx");
const { default: ConnectScreen } = await import("../src/app/connect.tsx");

function resetEnv() {
  reactHost.reset();
  routerMod.resetLiveMobileRootRegistryForTest();
  navGuardMod.resetMobileNavGuard();
  env.viewport = { width: 320, height: 680 };
  env.pathname = "/";
  env.globalRouterUnbound = false;
  env.globalNavRefReady = true;
  env.activeContextRouter = null;
  env.activeRootNav = null;
  env.activeRootStateKey = "root-live";
  env.calls.length = 0;
  env.persistedTutorialStatuses.length = 0;
  env.completePairingCalls.length = 0;
  storeMod.useSettings.setState({
    hydrated: true,
    server: "mock://demo",
    deviceId: "dev_this_phone",
    tutorialStatus: 0,
    walkthroughStep: 0,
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

test("1. Overlapping Activity recreation (old root unmounts AFTER new root mounts & unbinds global router + nulls navigationRef): plugins, openAgent, devices, setParams, and back ALL succeed with 0 crash", () => {
  resetEnv();

  // Root 1 (Activity #1) mounts and registers generation 1
  const root1Router = createScopedRouter("root1", env.calls);
  const root1Nav = createScopedRootNav("root1", env.calls, true);
  const gen1 = routerMod.allocateMobileRootGeneration();
  routerMod.registerLiveMobileRoot({
    generation: gen1,
    router: root1Router,
    rootNav: root1Nav.nav,
    rootStateKey: "state-root1",
  });

  // Activity recreation: Root 2 (Activity #2) mounts BEFORE Activity #1 unmounts!
  const root2Router = createScopedRouter("root2", env.calls);
  const root2Nav = createScopedRootNav("root2", env.calls, true);
  const gen2 = routerMod.allocateMobileRootGeneration();
  routerMod.registerLiveMobileRoot({
    generation: gen2,
    router: root2Router,
    rootNav: root2Nav.nav,
    rootStateKey: "state-root2",
  });

  // Activity #1 unmounts AFTER Activity #2 mounted:
  // 1) Expo Router's ImperativeRoutingQueueBridge unconditionally unbinds global `ExpoRouter.router`
  // 2) ExpoRoot's <NavigationContainer ref={navigationRef}> clears global `navigationRef.current = null`
  // 3) Our old root cleanup calls unregisterLiveMobileRoot(gen1) — MUST NOT clear gen2!
  env.globalRouterUnbound = true;
  env.globalNavRefReady = false;
  routerMod.unregisterLiveMobileRoot(gen1);

  // Confirm our test faithfully reproduces the exact Android 14 FATAL on bare global router:
  assert.throws(
    () => ExpoRouterMod.router.push("/assistant-config/plugins?tab=plugins" as never),
    /imperative router is unavailable before the first render/i,
  );

  // A. Default Home without walkthrough -> tap top-right Plugins button (index.tsx:426)
  assert.equal(
    routerMod.mobileRouter.push("/assistant-config/plugins?tab=plugins" as never),
    true,
    "home plugins tap MUST route through live Root 2 context router",
  );

  // B. Agents list -> tap first Agent row (agents.tsx -> openAgent -> mobileNavGuard)
  agentsCompMod.openAgent("h1/hc:t1", "chat");

  // C. Devices -> tap computer -> navigate to Agents + clear ?host param via rootNav.setParams
  assert.equal(
    routerMod.mobileRouter.navigate({ pathname: "/agents", params: { host: "h1" } } as never),
    true,
  );
  assert.equal(routerMod.mobileRouter.setParams({ host: undefined }), true);

  // D. Back from Agent detail -> reads per-root rootNav.canGoBack()=true (despite nulled global ref!)
  assert.equal(routerMod.mobileRouter.canGoBack(), true);
  assert.equal(navGuardMod.goBackFromAgentDetail(routerMod.mobileRouter, "/agents"), true);

  // Verify EVERY call landed on live Root 2 (ZERO crashed, ZERO hit dead Root 1 or dead global)
  assert.deepEqual(env.calls, [
    { root: "root2", op: "push", target: "/assistant-config/plugins?tab=plugins" },
    { root: "root2", op: "push", target: { pathname: "/agent/[key]", params: { key: "h1/hc:t1", tab: "chat" } } },
    { root: "root2", op: "navigate", target: { pathname: "/agents", params: { host: "h1" } } },
    { root: "root2", op: "rootNav.setParams", target: { host: undefined } },
    { root: "root2", op: "back", target: null },
  ]);

  // E. Defensive mobileNavGuard check: even if called directly with a throwing unbound router, rolls back lock safely
  const isolatedGuard = navGuardMod.createMobileNavGuard(() => 10_000);
  const brokenRouter: AgentOpenRouter = {
    push: () => {
      throwGlobalUnbound();
    },
  };
  assert.equal(isolatedGuard.openAgent(brokenRouter, { key: "h1/hc:t9" }), false);
  // Lock was rolled back so immediate retry on a working router succeeds on the same tick!
  assert.equal(isolatedGuard.openAgent(routerMod.mobileRouter, { key: "h1/hc:t9" }), true);
});

test("2. Same-component MobileWalkthroughOverlay: state listener breaks deadlock, throw-then-ready recovers, recreation preserves Step 2, skip works unready, and demo copy is truthful", async () => {
  resetEnv();

  // --- 2A: Same component instance starts with rootNav.isReady() === false -> tap Next queues intent -> state listener flips ready -> auto-navigates ---
  const rootNav = createScopedRootNav("walk", env.calls, false);
  const ctxRouter = createScopedRouter("walk", env.calls);
  env.activeRootNav = rootNav.nav;
  env.activeContextRouter = ctxRouter;
  env.activeRootStateKey = "root-walk";
  env.globalRouterUnbound = true; // Global singleton dead!
  env.globalNavRefReady = false;
  env.pathname = "/";

  reactHost.render(MobileWalkthroughOverlay);
  reactHost.flushEffects();
  assert.equal(env.calls.length, 0, "must not navigate while rootNav.isReady() is false");

  // User taps 「打开邀请设备」 while unready -> queued & surfaces retry, NEVER silently lost
  const unreadyTree = reactHost.render(MobileWalkthroughOverlay);
  const inviteBtn = findNodes(
    unreadyTree,
    (n) => n.tag === "Pressable" && collectText(n.children).includes("打开邀请设备"),
  )[0];
  assert.ok(inviteBtn, "打开邀请设备 button must render");
  (inviteBtn.props.onPress as () => void)();
  const retryVisibleTree = reactHost.render(MobileWalkthroughOverlay);
  assert.ok(collectText(retryVisibleTree).includes("重试"), "unready tap must expose explicit retry feedback");

  // Now navigation container turns ready and emits `"state"` on the SAME component instance (zero setTimeout!)
  rootNav.setReady(true);
  rootNav.emitState();
  reactHost.render(MobileWalkthroughOverlay);
  reactHost.flushEffects();
  reactHost.render(MobileWalkthroughOverlay);
  reactHost.flushEffects();
  assert.ok(
    env.calls.some((c) => c.root === "walk" && c.op === "navigate" && c.target === "/devices"),
    "state listener must wake walkthrough and navigate to /devices",
  );
  assert.ok(
    env.calls.some((c) => c.root === "walk" && c.op === "push" && c.target === "/pair-new"),
    "queued 打开邀请设备 tap must auto-drain once ready",
  );

  // --- 2B: First navigate call throws imperative unavailable -> surfaces retry -> retry succeeds ---
  resetEnv();
  const flakyNav = createScopedRootNav("flaky", env.calls, true);
  const flakyRouter = createScopedRouter("flaky", env.calls, { throwFirst: true });
  env.activeRootNav = flakyNav.nav;
  env.activeContextRouter = flakyRouter;
  env.activeRootStateKey = "root-flaky";
  env.pathname = "/";

  reactHost.render(MobileWalkthroughOverlay);
  reactHost.flushEffects(); // firstRenderCommitted -> true
  reactHost.render(MobileWalkthroughOverlay);
  reactHost.flushEffects(); // first navigate("/devices") throws -> caught cleanly, sets retryNeeded!
  assert.equal(env.calls.length, 0, "throwing first call must be caught without crash");

  const afterThrowTree = reactHost.render(MobileWalkthroughOverlay);
  const retryBtn = findNodes(
    afterThrowTree,
    (n) => n.tag === "Pressable" && collectText(n.children).trim() === "重试",
  )[0];
  assert.ok(retryBtn, "must render clickable 重试 after caught unavailable error");
  (retryBtn.props.onPress as () => void)();
  assert.ok(
    env.calls.some((c) => c.root === "flaky" && c.op === "navigate" && c.target === "/devices"),
    "explicit retry must succeed once router recovers",
  );

  // --- 2C: Step 2 (/agents) copy honesty + persistence across Activity recreation ---
  env.pathname = "/devices";
  reactHost.render(MobileWalkthroughOverlay);
  reactHost.flushEffects();
  const step0Tree = reactHost.render(MobileWalkthroughOverlay);
  const nextBtn = findNodes(
    step0Tree,
    (n) => n.tag === "Pressable" && collectText(n.children).includes("下一步"),
  )[0];
  assert.ok(nextBtn);
  (nextBtn.props.onPress as () => void)();
  reactHost.flushEffects();
  assert.equal(storeMod.useSettings.getState().walkthroughStep, 1, "advancing to Step 2 must persist walkthroughStep=1");

  env.pathname = "/agents";
  const step1Tree = reactHost.render(MobileWalkthroughOverlay);
  const step1Text = collectText(step1Tree);
  assert.ok(step1Text.includes("2 / 4"), "step 2 badge must read 2 / 4");
  assert.equal(step1Text.includes("粉色"), false, "Agents walkthrough copy must NOT falsely claim 粉色 for amber dot");
  assert.equal(
    step1Text.includes("当前已切到真实「Agents」页"),
    false,
    "demo walkthrough must NOT falsely claim 真实「Agents」页",
  );

  // Simulate full Android Activity recreation (React tree destroyed, Activity starts on "/")
  reactHost.reset();
  env.calls.length = 0;
  env.pathname = "/";
  const recreatedNav = createScopedRootNav("recreated", env.calls, true);
  const recreatedRouter = createScopedRouter("recreated", env.calls);
  env.activeRootNav = recreatedNav.nav;
  env.activeContextRouter = recreatedRouter;

  reactHost.render(MobileWalkthroughOverlay);
  reactHost.flushEffects();
  const restoredTree = reactHost.render(MobileWalkthroughOverlay);
  reactHost.flushEffects();
  assert.ok(collectText(restoredTree).includes("2 / 4"), "Activity recreation MUST restore Step 2 (2 / 4), not reset to 1 / 4");
  assert.ok(
    env.calls.some((c) => c.root === "recreated" && c.op === "navigate" && c.target === "/agents"),
    "Activity recreation must navigate back to Step 2 route /agents",
  );

  // --- 2D: Skip works immediately even when router is unready and resets walkthroughStep to 0 ---
  recreatedNav.setReady(false);
  const beforeSkipTree = reactHost.render(MobileWalkthroughOverlay);
  const skipBtn = findNodes(
    beforeSkipTree,
    (n) => n.tag === "Pressable" && collectText(n.children).includes("跳过"),
  )[0];
  assert.ok(skipBtn);
  await (skipBtn.props.onPress as () => Promise<void>)();
  assert.equal(storeMod.useSettings.getState().tutorialStatus, 1, "skip must immediately dismiss tour");
  assert.equal(storeMod.useSettings.getState().walkthroughStep, 0, "skip must reset walkthroughStep to 0");
  assert.deepEqual(env.persistedTutorialStatuses, [1]);
});

test("3. 320x680 layout polish: Agents header compacts icons so Agents 13 fits without truncation & Connect surfaces 试用演示 above the fold", async () => {
  resetEnv();
  env.viewport = { width: 320, height: 680 };

  // A. Agents screen at 320pt wide: IconTiles shrink to 32dp, Pressable buttons shrink to 32dp with hitSlop >= 6
  const agentsTree = reactHost.render(AgentsHub);
  const iconTiles = findNodes(agentsTree, (n) => n.tag === "IconTile");
  assert.ok(iconTiles.length >= 3, "Agents header must render menu/search/terminal IconTiles");
  for (const tile of iconTiles) {
    assert.equal(tile.props.size, 32, "320pt Agents header IconTiles must compact to 32dp");
  }
  const createBtn = findNodes(
    agentsTree,
    (n) => n.tag === "Pressable" && String(n.props.accessibilityLabel || "").includes("新建 agent"),
  )[0];
  assert.ok(createBtn, "create agent button must render");
  const createStyle = flattenStyle(
    typeof createBtn.props.style === "function"
      ? (createBtn.props.style as (s: { pressed: boolean }) => unknown)({ pressed: false })
      : createBtn.props.style,
  );
  assert.equal(createStyle.width, 32, "320pt create button must compact to 32dp");
  assert.equal(createBtn.props.hitSlop, 6, "compact 32dp button must keep hitSlop >= 6 for 44dp touch target");
  assert.ok(collectText(agentsTree).includes("Agents") && collectText(agentsTree).includes("13"));

  // B. Connect screen at 320x680: compact Mascot (68dp), concise copy, and 试用演示 + 扫码配对 + 邀请链接或配对码 all inside top card
  reactHost.reset();
  const connectTree = reactHost.render(ConnectScreen);
  const mascot = findNodes(connectTree, (n) => n.tag === "Mascot")[0];
  assert.ok(mascot);
  assert.equal(mascot.props.size, 68, "320x680 Connect hero Mascot must compact to 68dp");
  const cards = findNodes(connectTree, (n) => n.tag === "Card");
  assert.ok(cards.length >= 1);
  const primaryCardText = collectText(cards[0]!.children);
  assert.ok(primaryCardText.includes("连接这台手机"), "primary card header visible");
  assert.ok(primaryCardText.includes("试用演示"), "primary card MUST expose 试用演示 above the fold at 320x680");
  assert.ok(primaryCardText.includes("扫码配对"), "primary card MUST expose 扫码配对 above the fold");
  const pairInput = findNodes(
    cards[0]!.children,
    (n) => n.tag === "PocketInput" && n.props.placeholder === "邀请链接或配对码",
  )[0];
  assert.ok(pairInput, "primary card MUST expose 邀请链接或配对码 input above the fold");
  assert.equal(
    primaryCardText.includes("新服务器就扫它启动时显示的二维码"),
    false,
    "verbose 5-line paragraph must be replaced with concise copy",
  );

  // Clicking above-the-fold 试用演示 enters demo mode cleanly
  const demoBtn = findNodes(
    cards[0]!.children,
    (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "试用演示",
  )[0];
  assert.ok(demoBtn);
  (demoBtn.props.onPress as () => void)();
  await Promise.resolve();
  assert.equal(env.completePairingCalls.length, 1);
  assert.equal(env.completePairingCalls[0]?.server, "mock://demo");
  assert.equal(env.completePairingCalls[0]?.code, "DEMO");
});
