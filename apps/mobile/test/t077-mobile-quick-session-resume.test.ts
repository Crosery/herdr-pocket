/**
 * Permanent Regression Suite: Mobile Quick-Resume Sessions, 1-Tap Filter/Space/Host Strip
 * & Large-List Idle/Offline Auto-Fold (Light & Dark, 320px narrow viewport).
 *
 * Strictly pure runtime + real compiled TSX rendering via `_tsxRenderHelper.mjs` (zero `.tsx` source grep).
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
  flattenStyle,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const HOST_KEY = "__HP_T077_QUICK_SESSIONS_HOST__";
const ENV_KEY = "__HP_T077_QUICK_SESSIONS_ENV__";
const reactHost = createInteractiveReactHost();

const env = {
  width: 320,
  height: 680,
  palette: null as unknown,
  agentsByHost: {} as Record<string, Agent[]>,
  devices: {} as Record<string, Device>,
  recentAgentKeys: [] as string[],
  pinnedAgentKeys: [] as string[],
  foldedGroups: [] as string[],
  hostFilter: null as string | null,
  showShells: false,
  remoteFocusAgentKey: null as string | null,
  openedAgents: [] as Array<{ key: string; tab?: string }>,
  routerPushes: [] as string[],
  settingsPatches: [] as Array<Record<string, unknown>>,
};

const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = reactHost;
g[ENV_KEY] = env;
const NS = "hp-t077-quick-sessions";

installMobileTsxHooks({
  namespace: NS,
  resolveOverride(specifier) {
    if (specifier === "../../theme/theme" || specifier === "../theme/theme") return { url: `virtual-${NS}:theme`, shortCircuit: true };
    if (specifier === "../../components/agents" || specifier === "../components/agents") return { url: `virtual-${NS}:agents-comp`, shortCircuit: true };
    if (specifier === "../../components/ui" || specifier === "../components/ui" || specifier === "./ui") return { url: `virtual-${NS}:ui`, shortCircuit: true };
    if (specifier === "expo-linear-gradient") return { url: `virtual-${NS}:linear-grad`, shortCircuit: true };
    if (specifier === "../../components/pocket" || specifier === "../components/pocket") return { url: `virtual-${NS}:pocket`, shortCircuit: true };
    if (specifier === "../../components/icons") return { url: `virtual-${NS}:icons`, shortCircuit: true };
    if (specifier === "../../components/Sidebar") return { url: `virtual-${NS}:sidebar`, shortCircuit: true };
    if (specifier === "../../components/experimental/ExperimentalSessionsHub") return { url: `virtual-${NS}:exp-sessions`, shortCircuit: true };
    if (specifier === "../../components/experimental/useSessionInbox") return { url: `virtual-${NS}:inbox`, shortCircuit: true };
    if (specifier === "../../components/CreateAgentSheet") return { url: `virtual-${NS}:create-sheet`, shortCircuit: true };
    if (specifier === "../../components/MobileSmartSearchResults") return { url: `virtual-${NS}:smart-search`, shortCircuit: true };
    if (specifier === "../../lib/relay") return { url: `virtual-${NS}:relay`, shortCircuit: true };
    if (specifier === "../../lib/store") return { url: `virtual-${NS}:store`, shortCircuit: true };
    if (specifier === "@react-native-async-storage/async-storage") return { url: `virtual-${NS}:async-storage`, shortCircuit: true };
    if (specifier === "../../lib/uiStateSync") return { url: `virtual-${NS}:ui-sync`, shortCircuit: true };
    if (specifier === "../../lib/mobileNavGuard") return { url: `virtual-${NS}:nav-guard`, shortCircuit: true };
    if (specifier === "../../lib/safeWindowDimensions") return { url: `virtual-${NS}:safe-win`, shortCircuit: true };
    if (specifier === "@shopify/flash-list") return { url: `virtual-${NS}:flash-list`, shortCircuit: true };
    if (specifier === "@tanstack/react-query") return { url: `virtual-${NS}:react-query`, shortCircuit: true };
    if (specifier === "expo-clipboard") return { url: `virtual-${NS}:clipboard`, shortCircuit: true };
    if (specifier === "expo-haptics") return { url: `virtual-${NS}:haptics`, shortCircuit: true };
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "react-native": `
      import { createElement } from "react";
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      const mk = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = mk("View");
      export const Text = mk("Text");
      export const Pressable = mk("Pressable");
      export const ScrollView = mk("ScrollView");
      export const RefreshControl = mk("RefreshControl");
      export const Keyboard = { dismiss() {} };
      export const StyleSheet = { hairlineWidth: 1, create: (s) => s };
      export function useWindowDimensions() { return { width: E().width, height: E().height }; }
      export const Dimensions = { get: () => ({ width: E().width, height: E().height }) };
    `,
    "react-native-paper": `import { createElement } from "react"; export function Text(props) { return createElement("Text", props, props?.children); }`,
    "react-native-safe-area-context": `export function useSafeAreaInsets() { return { top: 20, bottom: 12, left: 0, right: 0 }; }`,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t };`,
    "linear-grad": `import { createElement } from "react"; export function LinearGradient(props) { return createElement("LinearGradient", props, props?.children); }`,
    "@expo/vector-icons": `import { createElement } from "react"; export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }`,
    "expo-router": `
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      export const router = {
        push: () => { throw new Error("BARE_GLOBAL_ROUTER_MUST_NOT_BE_USED"); },
        navigate: () => { throw new Error("BARE_GLOBAL_ROUTER_MUST_NOT_BE_USED"); },
        replace: () => { throw new Error("BARE_GLOBAL_ROUTER_MUST_NOT_BE_USED"); },
        back: () => { throw new Error("BARE_GLOBAL_ROUTER_MUST_NOT_BE_USED"); },
        setParams: () => {},
      };
      export function useRouter() {
        return {
          push: (href) => E().routerPushes.push(String(href)),
          navigate: (href) => E().routerPushes.push(String(href)),
          replace: (href) => E().routerPushes.push(String(href)),
          back: () => {},
          setParams: () => {},
        };
      }
      export function useIsFocused() { return true; }
      export function useLocalSearchParams() { return {}; }
      export function useNavigation() { return { setOptions() {} }; }
    `,
    "flash-list": `
      import { createElement } from "react";
      export function FlashList(props) {
        const rows = Array.isArray(props.data) ? props.data : [];
        return createElement(
          "FlashList",
          props,
          rows.length > 0
            ? rows.map((item, index) => createElement("FlashRow", { key: props.keyExtractor ? props.keyExtractor(item, index) : String(index) }, props.renderItem?.({ item, index })))
            : props.ListEmptyComponent ?? null,
        );
      }
    `,
    "react-query": `export function useQueryClient() { return { getQueryData: () => null, invalidateQueries: () => {} }; }`,
    "async-storage": `
      const m = new Map();
      export default {
        async getItem(k) { return m.has(k) ? m.get(k) : null; },
        async setItem(k, v) { m.set(k, String(v)); },
        async removeItem(k) { m.delete(k); },
      };
    `,
    clipboard: `export async function setStringAsync() {}`,
    haptics: `export const ImpactFeedbackStyle = { Light: "light" }; export async function impactAsync() {}`,
    theme: `const E = () => globalThis[${JSON.stringify(ENV_KEY)}]; export function usePalette() { return E().palette; }`,
    "safe-win": `const E = () => globalThis[${JSON.stringify(ENV_KEY)}]; export function useSafeWindowDimensions() { return { width: E().width, height: E().height }; }`,
    "agents-comp": `
      import { createElement } from "react";
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      export function AgentRow(props) {
        return createElement("AgentRow", {
          testID: "agent-row-" + props.agent.key,
          agentKey: props.agent.key,
          onLongPress: () => props.onLongPress?.(props.agent),
        }, props.agent.title || props.agent.key);
      }
      export function ConnectionBanner() { return null; }
      export function SpaceBadge(props) { return createElement("SpaceBadge", props); }
      export function openAgent(key, tab) { E().openedAgents.push({ key, tab }); }
    `,
    ui: `
      import { createElement } from "react";
      const mk = (tag) => (p) => createElement(tag, p, p?.children);
      export const EmptyState = mk("EmptyState");
      export const HarnessAvatar = mk("HarnessAvatar");
      export const IconTile = (p) => createElement("Pressable", { accessibilityRole: "button", accessibilityLabel: p.a11y, onPress: p.onPress }, createElement("IconTile", p));
      export const PageBackground = mk("PageBackground");
      export const PocketToast = mk("PocketToast");
    `,
    pocket: `
      import { createElement } from "react";
      export function PocketActionSheet(props) {
        if (!props.visible) return null;
        return createElement(
          "PocketActionSheet",
          props,
          (props.actions ?? []).map((a) =>
            createElement("Pressable", {
              key: a.key,
              testID: "sheet-action-" + a.key,
              icon: a.icon,
              onPress: a.onPress,
            }, a.label),
          ),
        );
      }
      export function PocketDialog() { return null; }
      export function PocketSearch(props) { return createElement("PocketSearch", props); }
    `,
    icons: `import { createElement } from "react"; export function CuteIcon(props) { return createElement("CuteIcon", props); }`,
    sidebar: `export function Sidebar() { return null; } export function useSidebar() { return { open: false, show() {}, hide() {} }; }`,
    "exp-sessions": `export function ExperimentalSessionsHub() { return null; }`,
    inbox: `const E = () => globalThis[${JSON.stringify(ENV_KEY)}]; export function useInboxSnapshot() { return { agentsByHost: E().agentsByHost, devices: E().devices }; }`,
    "create-sheet": `export function CreateAgentSheet() { return null; }`,
    "smart-search": `export function MobileSmartSearchResults() { return null; } export function useMobileSmartSearch() { return { results: null, deepLoading: false, deepError: null, agentByKey: new Map(), agentBySessionKey: new Map() }; }`,
    relay: `export async function call() { return {}; } export function pingNow() {}`,
    "nav-guard": `export function releaseAgentOpenGuard() {}`,
    "ui-sync": `
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      export function useSyncedUiState(sel) {
        const st = {
          pendingRemoteFocus: E().remoteFocusAgentKey ? { selectedAgentKey: E().remoteFocusAgentKey } : null,
        };
        return typeof sel === "function" ? sel(st) : st;
      }
    `,
    store: `
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      import { togglePinnedAgentKey as togglePinPure, pushRecentAgentKey as pushRecentPure } from "../src/lib/mobileQuickSessions.ts";
      export function allAgents(byHost) {
        const out = [];
        for (const list of Object.values(byHost ?? {})) if (Array.isArray(list)) out.push(...list);
        return out;
      }
      export function useLive(sel) {
        const st = { link: "online", agents: E().agentsByHost, devices: E().devices };
        return typeof sel === "function" ? sel(st) : st;
      }
      function settingsObj() {
        return {
          mobileUiV3: false,
          showShells: E().showShells,
          hostFilter: E().hostFilter,
          foldedGroups: E().foldedGroups,
          agentGrouping: "status",
          recentAgentKeys: E().recentAgentKeys,
          pinnedAgentKeys: E().pinnedAgentKeys,
          set(patch) {
            E().settingsPatches.push(patch);
            if ("foldedGroups" in patch) E().foldedGroups = patch.foldedGroups;
            if ("hostFilter" in patch) E().hostFilter = patch.hostFilter;
          },
          recordRecentAgentKey(key) { E().recentAgentKeys = pushRecentPure(E().recentAgentKeys, key); },
          togglePinnedAgentKey(key) { E().pinnedAgentKeys = togglePinPure(E().pinnedAgentKeys, key); },
        };
      }
      export function useSettings(sel) {
        const s = settingsObj();
        return typeof sel === "function" ? sel(s) : s;
      }
      useSettings.getState = settingsObj;
    `,
  },
});

const quickMod = (await import("../src/lib/mobileQuickSessions.ts")) as typeof import("../src/lib/mobileQuickSessions.ts");
const stripMod = (await import("../src/components/MobileQuickSessionStrip.tsx")) as typeof import("../src/components/MobileQuickSessionStrip.tsx");
const tokensMod = (await import("../src/theme/tokens.ts")) as typeof import("../src/theme/tokens.ts");
const realStoreMod = (await import("../src/lib/store.ts")) as typeof import("../src/lib/store.ts");
const agentsPageMod = (await import("../src/app/(tabs)/agents.tsx")) as typeof import("../src/app/(tabs)/agents.tsx");

function makeDevice(id: string, name: string, online = true): Device {
  return { id, name, kind: "host", platform: "darwin", online, createdAt: 1000, lastSeenAt: 2000 };
}

function makeAgent(
  id: string,
  opts: Partial<Agent> & { dormant?: boolean; exitedToShell?: boolean } = {},
): Agent {
  const deviceId = opts.deviceId ?? "h1";
  const key = opts.key ?? `${deviceId}/hc:${id}`;
  return {
    key,
    deviceId,
    localId: id,
    harness: "claude",
    status: "idle",
    title: opts.title ?? `会话 ${id}`,
    where: opts.where ?? "herdr-pocket / main",
    updatedAt: opts.updatedAt ?? 1000,
    ...opts,
  } as Agent;
}

describe("Mobile Quick-Resume Sessions, 1-Tap Filter Strip & Auto-Fold", () => {
  test("1. Pure quick-session builder enforces remote > pinned > recent dedup, filtering, caps, and Home restraint", () => {
    const devices = {
      h1: makeDevice("h1", "Mac Studio", true),
      h2: makeDevice("h2", "Offline Mini", false),
    };
    const agentsByHost = {
      h1: [
        makeAgent("a1", { status: "working", title: "发版验收" }),
        makeAgent("a2", { status: "blocked", title: "接口联调" }),
        makeAgent("a3", { status: "idle", title: "文档整理" }),
        makeAgent("a4", { status: "done", title: "样式精修" }),
        makeAgent("a5", { status: "idle", title: "性能优化" }),
        makeAgent("a6", { status: "idle", title: "日志巡检" }),
        makeAgent("sh1", { status: "idle", title: "zsh", isShell: true }),
        makeAgent("dorm", { status: "idle", title: "休眠会话", dormant: true }),
        makeAgent("exited", { status: "idle", title: "已退回终端", exitedToShell: true }),
      ],
      h2: [makeAgent("off1", { deviceId: "h2", status: "working", title: "离线任务" })],
    };

    const items = quickMod.buildMobileQuickSessions({
      agentsByHost,
      devices,
      remoteFocusAgentKey: "h1/hc:a2",
      pinnedAgentKeys: ["h1/hc:a2", "h1/hc:a3", "h1/hc:dorm", "h2/hc:off1", "h1/hc:sh1", "h1/hc:missing"],
      recentAgentKeys: ["h1/hc:a1", "h1/hc:a3", "h1/hc:a4", "h1/hc:a5", "h1/hc:a6", "h1/hc:exited"],
      showShells: false,
    });

    // Deduped order: a2 (remote, also pinned -> remote wins once), a3 (pinned), a1, a4, a5 (capped at 5)
    assert.deepEqual(
      items.map((x) => [x.key, x.source, x.badge, x.shortBadge]),
      [
        ["h1/hc:a2", "remote", "电脑正在看", "电脑"],
        ["h1/hc:a3", "pinned", "置顶", "置顶"],
        ["h1/hc:a1", "recent", "最近", "最近"],
        ["h1/hc:a4", "recent", "最近", "最近"],
        ["h1/hc:a5", "recent", "最近", "最近"],
      ],
    );
    assert.equal(items[0]!.pinned, true, "remote item that is also pinned preserves pinned flag");

    // Enabling showShells surfaces shell key cleanly
    const withShell = quickMod.buildMobileQuickSessions({
      agentsByHost,
      devices,
      recentAgentKeys: ["h1/hc:sh1"],
      pinnedAgentKeys: [],
      showShells: true,
    });
    assert.deepEqual(withShell.map((x) => x.key), ["h1/hc:sh1"]);

    // Key mutation helpers: MRU cap (8) & pin toggle/order cap (6)
    let recent: string[] = [];
    for (let i = 1; i <= 10; i += 1) recent = quickMod.pushRecentAgentKey(recent, `h1/hc:r${i}`);
    assert.equal(recent.length, quickMod.MOBILE_RECENT_AGENTS_MAX);
    assert.equal(recent[0], "h1/hc:r10");
    recent = quickMod.pushRecentAgentKey(recent, "h1/hc:r5");
    assert.equal(recent[0], "h1/hc:r5");
    assert.equal(recent.filter((k) => k === "h1/hc:r5").length, 1);

    let pinned: string[] = [];
    for (let i = 1; i <= 7; i += 1) pinned = quickMod.togglePinnedAgentKey(pinned, `h1/hc:p${i}`);
    assert.equal(pinned.length, quickMod.MOBILE_PINNED_AGENTS_MAX);
    assert.deepEqual(pinned, ["h1/hc:p2", "h1/hc:p3", "h1/hc:p4", "h1/hc:p5", "h1/hc:p6", "h1/hc:p7"]);
    pinned = quickMod.togglePinnedAgentKey(pinned, "h1/hc:p4");
    assert.equal(pinned.includes("h1/hc:p4"), false);

    // Home quick resume restraint: ignores recent-only, picks remote/pinned online only
    const recentOnly = quickMod.buildMobileQuickSessions({
      agentsByHost,
      devices,
      recentAgentKeys: ["h1/hc:a1"],
      pinnedAgentKeys: [],
    });
    assert.equal(quickMod.pickHomeQuickResumeSession(recentOnly), null, "recent-only stays clean on Home");
    assert.equal(quickMod.pickHomeQuickResumeSession(items)?.key, "h1/hc:a2");
  });

  test("2. Auto-fold hides idle/offline noise only for large active lists (>= 12) while preserving small lists & manual expand", () => {
    // Small list (< 12) stays fully expanded
    assert.equal(
      quickMod.isAgentStatusGroupFolded({
        groupKey: "idle",
        canFold: true,
        totalInScope: 11,
        activeCount: 2,
        explicitlyFoldedGroups: [],
        manuallyExpandedGroups: new Set(),
      }),
      false,
    );
    // Large list (>= 12) with active work auto-folds idle & offline, keeps blocked/working/done expanded
    assert.equal(
      quickMod.isAgentStatusGroupFolded({
        groupKey: "idle",
        canFold: true,
        totalInScope: 15,
        activeCount: 3,
        explicitlyFoldedGroups: [],
        manuallyExpandedGroups: new Set(),
      }),
      true,
    );
    assert.equal(
      quickMod.isAgentStatusGroupFolded({
        groupKey: "offline",
        canFold: true,
        totalInScope: 15,
        activeCount: 3,
        explicitlyFoldedGroups: [],
        manuallyExpandedGroups: new Set(),
      }),
      true,
    );
    assert.equal(
      quickMod.isAgentStatusGroupFolded({
        groupKey: "working",
        canFold: true,
        totalInScope: 15,
        activeCount: 3,
        explicitlyFoldedGroups: [],
        manuallyExpandedGroups: new Set(),
      }),
      false,
    );
    // Manually expanding idle overrides auto-fold; searching/filtering (!canFold) expands everything
    assert.equal(
      quickMod.isAgentStatusGroupFolded({
        groupKey: "idle",
        canFold: true,
        totalInScope: 15,
        activeCount: 3,
        explicitlyFoldedGroups: [],
        manuallyExpandedGroups: new Set(["idle"]),
      }),
      false,
    );
    assert.equal(
      quickMod.isAgentStatusGroupFolded({
        groupKey: "idle",
        canFold: false,
        totalInScope: 25,
        activeCount: 3,
        explicitlyFoldedGroups: ["idle"],
        manuallyExpandedGroups: new Set(),
      }),
      false,
    );
  });

  test("3. MobileQuickSessionStrip & MobileHomeQuickResumePill hide cleanly when empty and render zero-emoji compact pills in Light & Dark", () => {
    for (const dark of [false, true]) {
      const palette = tokensMod.makePalette(dark);
      const emptyStrip = reactHost.render(stripMod.MobileQuickSessionStrip, {
        items: [],
        palette,
        padLeft: 12,
        padRight: 12,
        onOpen: () => {},
      });
      assert.equal(findNodes(emptyStrip, (n) => n.props.testID === "mobile-quick-session-strip").length, 0);

      const emptyHome = reactHost.render(stripMod.MobileHomeQuickResumePill, {
        item: null,
        palette,
        padLeft: 16,
        padRight: 16,
        onOpen: () => {},
      });
      assert.equal(findNodes(emptyHome, (n) => n.props.testID === "mobile-home-quick-resume-pill").length, 0);

      const item = quickMod.buildMobileQuickSessions({
        agentsByHost: { h1: [makeAgent("k1", { status: "working", title: "快速验收", where: "pocket:main" })] },
        devices: { h1: makeDevice("h1", "Mac", true) },
        pinnedAgentKeys: ["h1/hc:k1"],
        recentAgentKeys: [],
      })[0]!;

      const opened: string[] = [];
      const strip = reactHost.render(stripMod.MobileQuickSessionStrip, {
        items: [item],
        palette,
        padLeft: 12,
        padRight: 12,
        onOpen: (x: { key: string }) => opened.push(x.key),
      });
      const stripText = collectText(strip);
      assert.equal(EMOJI_RE.test(stripText), false, "quick strip must contain zero emoji");
      assert.ok(stripText.includes("快速验收") && stripText.includes("置顶"));
      const pill = findNodes(strip, (n) => n.props.testID === "mobile-quick-session-h1/hc:k1")[0]!;
      assert.equal(flattenStyle(pill.props.style)?.height, 34, "capsule height stays compact (34dp)");
      (pill.props.onPress as () => void)();
      assert.deepEqual(opened, ["h1/hc:k1"]);

      const homePillTree = reactHost.render(stripMod.MobileHomeQuickResumePill, {
        item,
        palette,
        padLeft: 16,
        padRight: 16,
        onOpen: (x: { key: string }) => opened.push(`home:${x.key}`),
      });
      const homeText = collectText(homePillTree);
      assert.equal(EMOJI_RE.test(homeText), false);
      assert.ok(homeText.includes("继续 ·") && homeText.includes("快速验收") && homeText.includes("置顶"));
    }
  });

  test("4. Real compiled <AgentsHub /> wires quick-resume strip, 1-tap active/space/host pills, large-list auto-fold, and pin/unpin menu", () => {
    env.palette = tokensMod.makePalette(false);
    env.width = 320;
    env.height = 680;
    env.devices = {
      h1: makeDevice("h1", "MacBook", true),
      h2: makeDevice("h2", "LinuxBox", false),
    };
    const h1Agents: Agent[] = [
      makeAgent("b1", { status: "blocked", title: "审批发布", where: "alpha / main", updatedAt: 9000 }),
      makeAgent("b2", { status: "blocked", title: "确认迁移", where: "beta / main", updatedAt: 8500 }),
      makeAgent("w1", { status: "working", title: "构建安卓", where: "alpha / dev", updatedAt: 8000 }),
      makeAgent("w2", { status: "working", title: "跑回归测", where: "beta / dev", updatedAt: 7500 }),
      makeAgent("d1", { status: "done", title: "样式收口", where: "alpha / ui", updatedAt: 7000 }),
      ...Array.from({ length: 8 }, (_, idx) =>
        makeAgent(`i${idx + 1}`, { status: "idle", title: `旧会话 ${idx + 1}`, where: idx % 2 === 0 ? "alpha / old" : "beta / old", updatedAt: 1000 + idx }),
      ),
    ];
    const h2Agents: Agent[] = [
      makeAgent("o1", { deviceId: "h2", status: "idle", title: "离线1", where: "gamma / old", updatedAt: 500 }),
      makeAgent("o2", { deviceId: "h2", status: "idle", title: "离线2", where: "gamma / old", updatedAt: 400 }),
    ];
    env.agentsByHost = { h1: h1Agents, h2: h2Agents };
    env.remoteFocusAgentKey = "h1/hc:w1";
    env.pinnedAgentKeys = ["h1/hc:b1"];
    env.recentAgentKeys = ["h1/hc:d1"];
    env.foldedGroups = [];
    env.hostFilter = null;
    env.openedAgents = [];

    reactHost.reset();
    let tree = reactHost.render(agentsPageMod.default, {});

    // 1. Quick-resume strip renders remote + pinned + recent in exact priority order, zero emoji
    assert.equal(EMOJI_RE.test(collectText(tree)), false, "AgentsHub must render zero emoji");
    const quickBtns = findNodes(tree, (n) => typeof n.props.testID === "string" && n.props.testID.startsWith("mobile-quick-session-h"));
    assert.deepEqual(
      quickBtns.map((n) => n.props.testID),
      ["mobile-quick-session-h1/hc:w1", "mobile-quick-session-h1/hc:b1", "mobile-quick-session-h1/hc:d1"],
    );

    // 1-tap quick capsule opens via openAgent (mobileRouter, never bare router)
    (quickBtns[0]!.props.onPress as () => void)();
    assert.deepEqual(env.openedAgents, [{ key: "h1/hc:w1", tab: "chat" }]);

    // 2. Auto-fold hides the 8 idle + 2 offline rows while keeping blocked(2) + working(2) + done(1) = 5 visible!
    const initialRows = findNodes(tree, (n) => n.tag === "AgentRow").map((n) => n.props.agentKey);
    assert.equal(initialRows.length, 5, "15-agent list auto-folds idle(8) and offline(2), showing 5 active/done rows");
    assert.equal(initialRows.includes("h1/hc:i1"), false);
    assert.equal(initialRows.includes("h2/hc:o1"), false);

    // Tapping "空闲 8" header expands all 8 idle rows in 1 tap!
    const idleHeader = findNodes(
      tree,
      (n) => n.tag === "Pressable" && typeof n.props.accessibilityLabel === "string" && n.props.accessibilityLabel.startsWith("空闲 8 个"),
    )[0]!;
    (idleHeader.props.onPress as () => void)();
    tree = reactHost.render(agentsPageMod.default, {});
    const afterExpandRows = findNodes(tree, (n) => n.tag === "AgentRow").map((n) => n.props.agentKey);
    assert.equal(afterExpandRows.includes("h1/hc:i1"), true, "1-tap on auto-folded idle header expands idle rows");

    // 3. 1-tap "仅活跃" filter narrows directly to 4 active rows (blocked + working), hiding done/idle/offline
    const activePill = findNodes(tree, (n) => n.props.testID === "mobile-agents-filter-active")[0]!;
    (activePill.props.onPress as () => void)();
    tree = reactHost.render(agentsPageMod.default, {});
    const activeOnlyRows = findNodes(tree, (n) => n.tag === "AgentRow").map((n) => n.props.agentKey);
    assert.deepEqual(activeOnlyRows.sort(), ["h1/hc:b1", "h1/hc:b2", "h1/hc:w1", "h1/hc:w2"]);

    // 4. 1-tap space pill "alpha" narrows active rows further to alpha only (b1 + w1)
    const alphaPill = findNodes(tree, (n) => n.props.testID === "mobile-agents-space-pill-alpha")[0]!;
    (alphaPill.props.onPress as () => void)();
    tree = reactHost.render(agentsPageMod.default, {});
    const alphaActiveRows = findNodes(tree, (n) => n.tag === "AgentRow").map((n) => n.props.agentKey);
    assert.deepEqual(alphaActiveRows.sort(), ["h1/hc:b1", "h1/hc:w1"]);

    // 5. Long-pressing agent opens menu with pin/unpin toggle using MaterialCommunityIcons pin / pin-off
    const w1Row = findNodes(tree, (n) => n.props.testID === "agent-row-h1/hc:w1")[0]!;
    (w1Row.props.onLongPress as () => void)();
    tree = reactHost.render(agentsPageMod.default, {});
    const pinBtn = findNodes(tree, (n) => n.props.testID === "sheet-action-pin")[0]!;
    assert.equal(collectText([pinBtn]).trim(), "置顶会话");
    assert.equal(pinBtn.props.icon, "pin");
    (pinBtn.props.onPress as () => void)();
    assert.equal(env.pinnedAgentKeys.includes("h1/hc:w1"), true, "pin action updates pinnedAgentKeys");

    tree = reactHost.render(agentsPageMod.default, {});
    const unpinBtn = findNodes(tree, (n) => n.props.testID === "sheet-action-pin")[0]!;
    assert.equal(collectText([unpinBtn]).trim(), "取消置顶");
    assert.equal(unpinBtn.props.icon, "pin-off");
  });

  test("5. Real useSettings store persists recent/pinned keys, clears them on server switch & signOut, and defaults mobileUiV3=true with reversible Classic toggle", () => {
    const s = realStoreMod.useSettings;
    assert.equal(s.getState().mobileUiV3, true, "mobileUiV3 default must be true (minimal focused layout)");
    s.getState().set({ server: "https://a.pocket.example.com" });
    s.getState().recordRecentAgentKey("h1/hc:a1");
    s.getState().recordRecentAgentKey("h1/hc:a2");
    s.getState().recordRecentAgentKey("h1/hc:a1");
    assert.deepEqual(s.getState().recentAgentKeys, ["h1/hc:a1", "h1/hc:a2"]);

    s.getState().togglePinnedAgentKey("h1/hc:a2");
    assert.deepEqual(s.getState().pinnedAgentKeys, ["h1/hc:a2"]);

    // Switching server clears stale agent keys automatically
    s.getState().set({ server: "https://b.pocket.example.com" });
    assert.deepEqual(s.getState().recentAgentKeys, []);
    assert.deepEqual(s.getState().pinnedAgentKeys, []);

    // Reversible rollback to Classic layout persists across signOut, and toggles back cleanly
    s.getState().set({ mobileUiV3: false });
    assert.equal(s.getState().mobileUiV3, false);

    // signOut clears keys cleanly as well
    s.getState().recordRecentAgentKey("h2/hc:b1");
    s.getState().togglePinnedAgentKey("h2/hc:b1");
    s.getState().signOut();
    assert.deepEqual(s.getState().recentAgentKeys, []);
    assert.deepEqual(s.getState().pinnedAgentKeys, []);
    assert.equal(s.getState().mobileUiV3, false);
    s.getState().set({ mobileUiV3: true });
    assert.equal(s.getState().mobileUiV3, true);
  });
});
