/**
 * Experimental Sessions Hub (Tab 1 `会话`) — multi-machine unified overview with
 * attention-first triage (`需要你` pinned top + floating `QueuePill`), inline host actions,
 * optional `协作助理` horizontal strip, persisted grouping/folding, and `space.delete` (`spaceId` + `spaceName`).
 *
 * Uses narrowed primitive selectors (`selectExperimentalSessionsHubSig`, `selectPendingAssistantActionListSig`),
 * memoized session rows (`sameAgentRowFields`), and virtualized `FlatList` so volatile CPU/RSS/runtime
 * heartbeats and large session counts never stall mobile tap latency.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentRef } from "react";
import * as ReactNative from "react-native";
import { Keyboard, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, useWindowDimensions, View, type FlatList as FlatListType, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { router, useIsFocused, useLocalSearchParams } from "expo-router";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { useQueryClient } from "@tanstack/react-query";
import type { Agent, Device } from "@herdr-pocket/protocol";
import { ConnectionBanner, SpaceBadge } from "../agents";
import { CreateAgentSheet, type CreateTarget } from "../CreateAgentSheet";
import { HostMetricsSheet } from "../HostMetricsSheet";
import { HostToolsSheet } from "../HostToolsSheet";
import { MobilePortalModal } from "../MobilePortalModal";
import { MobileQuietSessionEmpty, MobileStatusCornerBadge, PocketStatusMark } from "../MobileSessionRow";
import { ExperimentalSessionRow, sameExperimentalSessionRowProps, type ExperimentalSessionRowProps } from "./ExperimentalSessionRow";
import { MobileSmartSearchResults, useMobileSmartSearch } from "../MobileSmartSearchResults";
import { PocketDialog, PocketSearch } from "../pocket";
import { HarnessAvatar, PageBackground, PocketToast } from "../ui";
import {
  ExperimentalHostManageSheet,
  ExperimentalSessionPreviewSheet,
  ExperimentalSessionsScopeSheet,
} from "./ExperimentalSessionsSheets";
import { useAssistant } from "../../lib/assistant";
import {
  selectExperimentalSessionsHubSig,
  selectPendingAssistantActionListSig,
} from "../../lib/experimentalRenderSelectors";
import { agentSpace, agentTitle, canUseMobileChatUi } from "../../lib/format";
import { horizontalPad } from "../../lib/layoutMetrics";
import { resolveMobileAgentStatusKey } from "../../lib/mobileUiHelpers";
import { shouldCondenseNeedsYouHeader, solveMobileBottomBoundary } from "../../lib/mobileBottomBoundary";
import { openAgentGuarded } from "../../lib/mobileNavGuard";
import {
  NEEDS_YOU_DEFAULT_ACTIONS,
  NEEDS_YOU_SOURCE_LABELS,
  buildLocalNeedsYouFallback,
  loadMobileBotRooms,
  loadMobileNeedsYou,
  useMobileBotCollaboration,
  type NeedsYouItem,
} from "../../lib/mobileBotCollaborationClient";
import { loadMobileProjectBotOverview, useMobileProjectBots } from "../../lib/mobileProjectBotClient";
import { buildMobileSpaceDeletePayload, resolveAuthoritativeSpaceId, type MobileSpaceDeletePayload, type SpaceInfoLike } from "../../lib/mobileSpaceDelete";
import { call, pingNow } from "../../lib/relay";
import { allAgents, useLive, useSettings } from "../../lib/store";
import { useKeyboardState } from "../../lib/useKeyboardState";
import { POCKET_MOTION_MS, resolveMotionDuration, useReducedMotionFlag } from "../../theme/pocketMotion";
import { usePalette } from "../../theme/theme";
import { effectiveAgentStatus, fonts, radius, space } from "../../theme/tokens";

const NO_SPACE = "__none__";
const recentTs = (a: Agent) => a.statusSince ?? a.updatedAt;
const byRecent = (x: Agent, y: Agent) => recentTs(y) - recentTs(x);
const noopSub = () => () => {};
const minuteTick = () => Math.floor(Date.now() / 60_000);
const subMinute = (cb: () => void) => { const t = setInterval(cb, 15_000); return () => clearInterval(t); };

export type DeleteSpacePayload = MobileSpaceDeletePayload;
export function buildSpaceDeleteParams(name: string, spaceId?: string | null): DeleteSpacePayload {
  return buildMobileSpaceDeletePayload(name, spaceId);
}
export const buildExperimentalSpaceDeletePayload = buildMobileSpaceDeletePayload;

export function partitionSessionsTriage(agents: readonly Agent[], isOnline: (a: Agent) => boolean) {
  const needsYou: Agent[] = [];
  const working: Agent[] = [];
  const rest: Agent[] = [];
  for (const a of agents) {
    if (!isOnline(a)) { rest.push(a); continue; }
    const st = effectiveAgentStatus(a);
    if (st === "blocked") needsYou.push(a);
    else if (st === "working") working.push(a);
    else rest.push(a);
  }
  needsYou.sort(byRecent);
  working.sort(byRecent);
  rest.sort(byRecent);
  return { needsYou, working, rest };
}

export { ExperimentalSessionRow, sameExperimentalSessionRowProps, type ExperimentalSessionRowProps };

type HubListItem =
  | { id: string; kind: "empty"; noHosts: boolean; selectedHostName: string | null; selectedHostOffline: boolean }
  | { id: string; kind: "section"; title: string; accent: boolean; isNeedsYou?: boolean }
  | { id: string; kind: "session"; agent: Agent; online: boolean; hostName: string | null; showSpaceName: boolean; showDivider: boolean; firstInCard: boolean; lastInCard: boolean; accentCard: boolean }
  | { id: string; kind: "extraNeedsYou"; item: NeedsYouItem; targetAgent?: Agent; targetOnline: boolean; showDivider: boolean; firstInCard: boolean; lastInCard: boolean }
  | { id: string; kind: "spaceHeader"; foldKey: string; hostId: string; spaceName: string | null; count: number; folded: boolean; canDelete: boolean };

function extractHubItemKey(item: HubListItem): string {
  return item.id;
}
export function ExperimentalSessionsHub() {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const focused = useIsFocused();
  const reducedMotion = useReducedMotionFlag();
  const { host } = useLocalSearchParams<{ host?: string }>();
  const showShells = useSettings((s) => s.showShells);
  const hostFilterSaved = useSettings((s) => s.hostFilter);
  const grouping = useSettings((s) => s.agentGrouping) ?? "status";
  const foldedGroups = useSettings((s) => s.foldedGroups);
  const defaultAgentMode = useSettings((s) => s.defaultAgentMode);
  const setSettings = useSettings((s) => s.set);
  const link = useLive((s) => s.link);
  const liveSnapshotRef = useRef<{ agentsByHost: Record<string, Agent[]>; devices: Record<string, Device> }>({
    agentsByHost: {},
    devices: {},
  });
  const assistantItemsRef = useRef<readonly import("@herdr-pocket/protocol").AssistantItem[]>([]);
  const hubLiveSig = useLive((s) => {
    liveSnapshotRef.current = { agentsByHost: s.agents, devices: s.devices };
    return selectExperimentalSessionsHubSig(s.agents, s.devices, showShells);
  });
  const pendingActionsSig = useAssistant((s) => {
    assistantItemsRef.current = s.items;
    return selectPendingAssistantActionListSig(s.items);
  });
  const projectOverview = useMobileProjectBots((s) => s.overview);
  const remoteNeedsYou = useMobileBotCollaboration((s) => s.needsYou);
  const qc = useQueryClient();
  const minuteBucket = useSyncExternalStore(focused ? subMinute : noopSub, minuteTick);

  const liveSnapshot = useMemo(() => liveSnapshotRef.current, [hubLiveSig]);
  const { agentsByHost, devices } = liveSnapshot;
  const assistantItems = useMemo(() => assistantItemsRef.current, [pendingActionsSig]);

  const flatListRef = useRef<FlatListType<HubListItem>>(null);
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const lastScrollYRef = useRef(0);
  const pendingScrollRestoreRef = useRef<number | null>(null);
  const prevQueryActiveRef = useRef(false);
  const needsYouBottomRef = useRef<number | null>(null);
  const prevScopeKeyRef = useRef<string | null>(null);
  const AnimatedApi = (ReactNative as { Animated?: typeof ReactNative.Animated }).Animated;
  const titleFadeRef = useRef<ReactNative.Animated.Value | null>(null);
  const titleShiftRef = useRef<ReactNative.Animated.Value | null>(null);
  if (!titleFadeRef.current && AnimatedApi?.Value) titleFadeRef.current = new AnimatedApi.Value(1);
  if (!titleShiftRef.current && AnimatedApi?.Value) titleShiftRef.current = new AnimatedApi.Value(0);
  const { height: winHeight } = useWindowDimensions();
  const { keyboardOpen, keyboardHeight, keyboardScreenY } = useKeyboardState();
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [scopeSheetOpen, setScopeSheetOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [showQueuePill, setShowQueuePill] = useState(false);
  const [create, setCreate] = useState<CreateTarget | null>(null);
  const [previewAgent, setPreviewAgent] = useState<Agent | null>(null);
  const [hostSheet, setHostSheet] = useState<Device | null>(null);
  const [metricsHost, setMetricsHost] = useState<Device | null>(null);
  const [toolsHost, setToolsHost] = useState<Device | null>(null);
  const [remoteHost, setRemoteHost] = useState<Device | null>(null);
  const [deleteSpaceTarget, setDeleteSpaceTarget] = useState<{ host: string; spaceId?: string; name: string; count: number } | null>(null);
  const [deletingSpace, setDeletingSpace] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  useEffect(() => {
    if (host) { setSettings({ hostFilter: host }); router.setParams({ host: undefined }); }
  }, [host, setSettings]);

  useEffect(() => {
    if (!focused) return;
    void loadMobileNeedsYou();
    void loadMobileBotRooms();
    void loadMobileProjectBotOverview();
  }, [focused, link]);

  const hosts = useMemo(() => {
    const list = Object.values(devices).filter((d) => d.kind === "host");
    for (const id of Object.keys(agentsByHost)) {
      if (!devices[id]) list.push({ id, name: id, kind: "host", online: false, createdAt: 0, lastSeenAt: 0 });
    }
    return list.sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  }, [devices, agentsByHost]);

  const onlineHostsCount = useMemo(() => hosts.filter((h) => h.online).length, [hosts]);
  // Filter strictly by exact host ID; never auto-switch away from a selected offline host.
  const selectedHost = useMemo(
    () => (hostFilterSaved ? hosts.find((h) => h.id === hostFilterSaved) ?? null : null),
    [hostFilterSaved, hosts],
  );
  const hostFilter = selectedHost?.id ?? null;

  // Subtle in-place baseline settle when switching host scope (160ms, <= 4dp shift, 0ms when reduced-motion).
  useEffect(() => {
    const scopeKey = hostFilter ?? "__all__";
    if (prevScopeKeyRef.current === null) {
      prevScopeKeyRef.current = scopeKey;
      return;
    }
    if (prevScopeKeyRef.current === scopeKey) return;
    prevScopeKeyRef.current = scopeKey;
    const dur = resolveMotionDuration(POCKET_MOTION_MS.swap, reducedMotion);
    const fade = titleFadeRef.current;
    const shift = titleShiftRef.current;
    if (!AnimatedApi || !fade || !shift) return;
    if (dur === 0) {
      fade.setValue(1);
      shift.setValue(0);
      return;
    }
    fade.setValue(0.35);
    shift.setValue(4);
    AnimatedApi.parallel([
      AnimatedApi.timing(fade, { toValue: 1, duration: dur, useNativeDriver: true }),
      AnimatedApi.timing(shift, { toValue: 0, duration: dur, useNativeDriver: true }),
    ]).start();
  }, [AnimatedApi, hostFilter, reducedMotion]);
  const isOnline = useCallback((a: Agent) => devices[a.deviceId]?.online ?? false, [devices]);
  const all = useMemo(() => allAgents(agentsByHost).filter((a) => showShells || !a.isShell), [agentsByHost, showShells]);
  const scoped = useMemo(() => all.filter((a) => !hostFilter || a.deviceId === hostFilter), [all, hostFilter]);
  const allTriage = useMemo(() => partitionSessionsTriage(all, isOnline), [all, isOnline]);
  const scopedTriage = useMemo(() => partitionSessionsTriage(scoped, isOnline), [scoped, isOnline]);
  // Never silently narrow urgent `需要你` items when filtering by a single host.
  const triage = useMemo(
    () => ({ needsYou: allTriage.needsYou, working: scopedTriage.working, rest: scopedTriage.rest }),
    [allTriage.needsYou, scopedTriage.rest, scopedTriage.working],
  );
  const hostCounts = useMemo(() => {
    const map: Record<string, number> = {};
    for (const a of all) map[a.deviceId] = (map[a.deviceId] ?? 0) + 1;
    return map;
  }, [all]);

  const extraNeedsYou = useMemo<NeedsYouItem[]>(() => {
    const blockedKeys = new Set(triage.needsYou.map((a) => a.key));
    const local = buildLocalNeedsYouFallback({ agentsByHost, devices, assistantItems, projectOverview });
    const base = remoteNeedsYou && !remoteNeedsYou.fromFallback ? remoteNeedsYou.items : local.items;
    return base.filter((item) => !(item.source === "agent_blocked" && item.agentKey && blockedKeys.has(item.agentKey)));
  }, [agentsByHost, devices, assistantItems, projectOverview, remoteNeedsYou, triage.needsYou]);
  const totalNeedsYou = triage.needsYou.length + extraNeedsYou.length;

  const groupedRest = useMemo(() => {
    if (grouping !== "space") return null;
    const map = new Map<string, { foldKey: string; hostId: string; spaceName: string | null; items: Agent[] }>();
    for (const a of triage.rest) {
      const sp = agentSpace(a) ?? NO_SPACE;
      const key = `space:${a.deviceId}:${sp}`;
      const existing = map.get(key);
      if (existing) existing.items.push(a);
      else map.set(key, { foldKey: key, hostId: a.deviceId, spaceName: sp === NO_SPACE ? null : sp, items: [a] });
    }
    return [...map.values()].sort((x, y) => Number(x.spaceName === null) - Number(y.spaceName === null) || recentTs(y.items[0]!) - recentTs(x.items[0]!));
  }, [grouping, triage.rest]);

  const q = query.trim();
  const smartSearch = useMobileSmartSearch({ query, agents: scoped, devices, hosts, hostFilter, activeSpace: null, statusFilter: null, isOnline });

  const openSession = useCallback((agent: Agent) => {
    openAgentGuarded(router, { key: agent.key, tab: !canUseMobileChatUi(agent) ? "terminal" : defaultAgentMode });
  }, [defaultAgentMode]);

  const openSessionTerminal = useCallback((agent: Agent) => {
    openAgentGuarded(router, { key: agent.key, tab: "terminal" });
  }, []);

  const copySessionPath = useCallback((agent: Agent) => {
    if (!agent.cwd) {
      setToast("该会话未记录目录路径");
      return;
    }
    const targetPath = agent.cwd;
    void import("expo-clipboard")
      .then((clip) => clip.setStringAsync(targetPath))
      .then(() => setToast("路径已复制"))
      .catch(() => setToast("复制路径失败"));
  }, []);

  const toggleFold = useCallback((key: string) => {
    setSettings({ foldedGroups: foldedGroups.includes(key) ? foldedGroups.filter((k) => k !== key) : [...foldedGroups, key] });
  }, [foldedGroups, setSettings]);

  const requestDeleteSpace = useCallback((hostId: string, spaceName: string, count: number) => {
    const cached = qc.getQueryData<{ spaces?: readonly SpaceInfoLike[] }>(["spaces.list", hostId]);
    setDeleteSpaceTarget({ host: hostId, spaceId: resolveAuthoritativeSpaceId(cached?.spaces, spaceName), name: spaceName, count });
  }, [qc]);

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    pingNow();
    void Promise.all([loadMobileNeedsYou(), loadMobileBotRooms(), loadMobileProjectBotOverview()]).finally(() => setTimeout(() => setRefreshing(false), 450));
  }, []);

  const handleScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const y = e.nativeEvent.contentOffset.y;
    if (Number.isFinite(y) && y >= 0) lastScrollYRef.current = y;
    const shouldShow = shouldCondenseNeedsYouHeader({
      totalNeedsYou,
      scrollOffsetY: y,
      needsYouSectionBottomY: needsYouBottomRef.current,
    });
    setShowQueuePill((prev) => (prev === shouldShow ? prev : shouldShow));
  }, [totalNeedsYou]);

  // Restore prior scroll offset cleanly when returning from search results instead of snapping to top.
  useEffect(() => {
    const active = Boolean(q);
    const wasActive = prevQueryActiveRef.current;
    prevQueryActiveRef.current = active;
    if (wasActive && !active && lastScrollYRef.current > 0) {
      const targetY = lastScrollYRef.current;
      pendingScrollRestoreRef.current = targetY;
      const restore = () => {
        if (pendingScrollRestoreRef.current === null) return;
        const y = pendingScrollRestoreRef.current;
        pendingScrollRestoreRef.current = null;
        scrollRef.current?.scrollTo({ y, animated: false });
      };
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(restore);
      else restore();
    }
  }, [q]);

  const nextAttentionTarget = useMemo(() => {
    if (triage.needsYou.length > 0) {
      const first = triage.needsYou[0]!;
      return {
        label: agentTitle(first),
        jump: () => openSession(first),
      };
    }
    if (extraNeedsYou.length > 0) {
      const first = extraNeedsYou[0]!;
      const targetAgent = first.agentKey ? all.find((a) => a.key === first.agentKey) : undefined;
      return {
        label: first.title,
        jump: () => (targetAgent ? openSession(targetAgent) : router.navigate("/(tabs)")),
      };
    }
    return null;
  }, [all, extraNeedsYou, openSession, triage.needsYou]);

  const scrollToTop = useCallback(() => {
    if (flatListRef.current) flatListRef.current.scrollToOffset({ offset: 0, animated: true });
    else scrollRef.current?.scrollTo({ y: 0, animated: true });
  }, []);

  const padLeft = horizontalPad(space.lg, insets.left);
  const padRight = horizontalPad(space.lg, insets.right);
  const bottomBoundary = useMemo(
    () =>
      solveMobileBottomBoundary({
        platform: Platform.OS === "ios" ? "ios" : Platform.OS === "android" ? "android" : "web",
        windowHeight: winHeight,
        safeBottomInset: insets.bottom,
        tabBarMode: "floating",
        keyboardOpen,
        keyboardHeight,
        keyboardScreenY,
        keyboardConsumedByAncestor: false,
      }),
    [insets.bottom, keyboardHeight, keyboardOpen, keyboardScreenY, winHeight],
  );
  const hostNameFor = useCallback(
    (a: Agent) => (hosts.length > 1 && (!hostFilter || a.deviceId !== hostFilter) ? (devices[a.deviceId]?.name ?? null) : null),
    [devices, hostFilter, hosts.length],
  );
  const showSpaceName = grouping !== "space";

  const listItems = useMemo<HubListItem[]>(() => {
    const out: HubListItem[] = [];
    if (scoped.length === 0 && totalNeedsYou === 0) {
      out.push({ id: "empty", kind: "empty", noHosts: hosts.length === 0, selectedHostName: selectedHost?.name ?? null, selectedHostOffline: Boolean(selectedHost && !selectedHost.online) });
      return out;
    }
    const byKey = extraNeedsYou.length > 0 ? new Map(all.map((a) => [a.key, a])) : null;
    if (totalNeedsYou > 0) {
      out.push({ id: "sec:needs", kind: "section", title: `需要你 · ${totalNeedsYou}`, accent: true, isNeedsYou: true });
      const totalCardRows = triage.needsYou.length + extraNeedsYou.length;
      for (let i = 0; i < triage.needsYou.length; i += 1) {
        const a = triage.needsYou[i]!;
        out.push({ id: `needs:${a.key}`, kind: "session", agent: a, online: isOnline(a), hostName: hostNameFor(a), showSpaceName, showDivider: i > 0, firstInCard: i === 0, lastInCard: i === totalCardRows - 1, accentCard: true });
      }
      for (let i = 0; i < extraNeedsYou.length; i += 1) {
        const item = extraNeedsYou[i]!;
        const rowIdx = triage.needsYou.length + i;
        const targetAgent = item.agentKey ? byKey?.get(item.agentKey) : undefined;
        out.push({ id: `extra:${item.id}`, kind: "extraNeedsYou", item, targetAgent, targetOnline: targetAgent ? Boolean(devices[targetAgent.deviceId]?.online) : false, showDivider: rowIdx > 0, firstInCard: rowIdx === 0, lastInCard: rowIdx === totalCardRows - 1 });
      }
    }
    if (triage.working.length > 0) {
      out.push({ id: "sec:working", kind: "section", title: `运行中 · ${triage.working.length}`, accent: false });
      for (let i = 0; i < triage.working.length; i += 1) {
        const a = triage.working[i]!;
        out.push({ id: `work:${a.key}`, kind: "session", agent: a, online: isOnline(a), hostName: hostNameFor(a), showSpaceName, showDivider: i > 0, firstInCard: i === 0, lastInCard: i === triage.working.length - 1, accentCard: false });
      }
    }
    if (triage.rest.length > 0) {
      if (grouping === "space" && groupedRest) {
        out.push({ id: "sec:rest-space", kind: "section", title: "全部会话 · 按空间", accent: false });
        for (const g of groupedRest) {
          const folded = foldedGroups.includes(g.foldKey);
          out.push({ id: `sph:${g.foldKey}`, kind: "spaceHeader", foldKey: g.foldKey, hostId: g.hostId, spaceName: g.spaceName, count: g.items.length, folded, canDelete: Boolean(g.spaceName && devices[g.hostId]?.online) });
          if (!folded) {
            for (let i = 0; i < g.items.length; i += 1) {
              const a = g.items[i]!;
              out.push({ id: `sp:${g.foldKey}:${a.key}`, kind: "session", agent: a, online: isOnline(a), hostName: hostNameFor(a), showSpaceName: false, showDivider: true, firstInCard: false, lastInCard: i === g.items.length - 1, accentCard: false });
            }
          }
        }
      } else {
        out.push({ id: "sec:rest", kind: "section", title: `其他会话 · ${triage.rest.length}`, accent: false });
        for (let i = 0; i < triage.rest.length; i += 1) {
          const a = triage.rest[i]!;
          out.push({ id: `rest:${a.key}`, kind: "session", agent: a, online: isOnline(a), hostName: hostNameFor(a), showSpaceName, showDivider: i > 0, firstInCard: i === 0, lastInCard: i === triage.rest.length - 1, accentCard: false });
        }
      }
    }
    return out;
  }, [all, devices, extraNeedsYou, foldedGroups, groupedRest, grouping, hostNameFor, hosts.length, isOnline, scoped.length, selectedHost, showSpaceName, totalNeedsYou, triage.needsYou, triage.rest, triage.working]);

  const renderHubItem = useCallback(({ item }: { item: HubListItem }) => {
    if (item.kind === "empty") {
      return (
        <MobileQuietSessionEmpty
          palette={p}
          icon={item.noHosts ? "laptop" : "layers-outline"}
          title={item.noHosts ? "还没有电脑加入" : item.selectedHostName ? `${item.selectedHostName} 暂无会话` : "还没有运行中的会话"}
          body={item.noHosts ? "扫一下电脑端二维码，几秒就能直接连上。" : item.selectedHostOffline ? "这台电脑当前离线，上线后会同步最新会话。" : "点右上角「+」新建一个会话或工作空间。"}
          actionLabel={item.noHosts ? "扫码连接电脑" : undefined}
          actionIcon="qrcode-scan"
          actionTestID="experimental-empty-scan-btn"
          onAction={item.noHosts ? () => router.push("/scan") : undefined}
        />
      );
    }
    if (item.kind === "section") {
      return (
        <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: item.accent ? p.accentText : p.muted, paddingHorizontal: 2, marginBottom: 6 }}>
          {item.title}
        </Text>
      );
    }
    if (item.kind === "session") {
      return (
        <ExperimentalSessionRow
          agent={item.agent}
          online={item.online}
          hostName={item.hostName}
          showSpaceName={item.showSpaceName}
          showDivider={item.showDivider}
          firstInCard={item.firstInCard}
          lastInCard={item.lastInCard}
          accentCard={item.accentCard}
          minuteBucket={minuteBucket}
          onOpen={openSession}
          onOpenTerminal={openSessionTerminal}
          onCopyPath={copySessionPath}
          onLongPressPreview={setPreviewAgent}
        />
      );
    }
    if (item.kind === "spaceHeader") {
      const label = item.spaceName ?? "未分空间";
      return (
        <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: space.md, paddingVertical: 10, gap: 8, backgroundColor: p.surface, borderLeftWidth: StyleSheet.hairlineWidth, borderRightWidth: StyleSheet.hairlineWidth, borderTopWidth: StyleSheet.hairlineWidth, borderBottomWidth: item.folded ? StyleSheet.hairlineWidth : 0, borderColor: p.divider, borderTopLeftRadius: radius.card, borderTopRightRadius: radius.card, borderBottomLeftRadius: item.folded ? radius.card : 0, borderBottomRightRadius: item.folded ? radius.card : 0, marginBottom: item.folded ? space.sm : 0 }}>
          <Pressable onPress={() => toggleFold(item.foldKey)} style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8 }}>
            {item.spaceName ? <SpaceBadge name={item.spaceName} size={20} /> : <MaterialCommunityIcons name="folder-outline" size={17} color={p.muted} />}
            <Text numberOfLines={1} style={{ flexShrink: 1, fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>{label}</Text>
            <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.faint }}>{item.count}</Text>
            <MaterialCommunityIcons name={item.folded ? "chevron-right" : "chevron-down"} size={16} color={p.faint} />
          </Pressable>
          {item.canDelete && item.spaceName ? (
            <Pressable accessibilityRole="button" accessibilityLabel={`关闭空间 ${item.spaceName}`} onPress={() => requestDeleteSpace(item.hostId, item.spaceName!, item.count)} hitSlop={6} style={{ padding: 4 }}>
              <MaterialCommunityIcons name="trash-can-outline" size={15} color={p.faint} />
            </Pressable>
          ) : null}
        </View>
      );
    }
    const sourceLabel = NEEDS_YOU_SOURCE_LABELS[item.item.source];
    const actionLabel = item.item.actionLabel || NEEDS_YOU_DEFAULT_ACTIONS[item.item.source];
    return (
      <Pressable
        testID={`experimental-extra-needs-you-${item.item.id}`}
        onPress={() => (item.targetAgent ? openSession(item.targetAgent) : router.navigate("/(tabs)"))}
        style={({ pressed }) => [styles.row, { backgroundColor: pressed ? p.surface3 : p.surface, borderLeftWidth: StyleSheet.hairlineWidth, borderRightWidth: StyleSheet.hairlineWidth, borderLeftColor: p.accentBorder, borderRightColor: p.accentBorder, borderTopWidth: item.firstInCard ? StyleSheet.hairlineWidth : item.showDivider ? StyleSheet.hairlineWidth : 0, borderTopColor: item.firstInCard ? p.accentBorder : p.divider, borderBottomWidth: item.lastInCard ? StyleSheet.hairlineWidth : 0, borderBottomColor: p.accentBorder, borderTopLeftRadius: item.firstInCard ? radius.card : 0, borderTopRightRadius: item.firstInCard ? radius.card : 0, borderBottomLeftRadius: item.lastInCard ? radius.card : 0, borderBottomRightRadius: item.lastInCard ? radius.card : 0, marginBottom: item.lastInCard ? space.md : 0 }]}
      >
        {item.targetAgent ? (
          <View style={{ width: 34, height: 34, flexShrink: 0, position: "relative", alignItems: "center", justifyContent: "center" }}>
            <HarnessAvatar harness={item.targetAgent.harness} isShell={item.targetAgent.isShell} dim={!item.targetOnline} size={34} />
            <MobileStatusCornerBadge status={resolveMobileAgentStatusKey(item.targetAgent, item.targetOnline)} palette={p} />
          </View>
        ) : (
          <View style={{ paddingTop: 2 }}><PocketStatusMark status="blocked" palette={p} size={18} /></View>
        )}
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontFamily: fonts.bodyBold, fontSize: 15, color: p.ink }}>{item.item.title}</Text>
            <Text style={{ fontSize: 11, fontFamily: fonts.bodySemi, color: item.item.urgency === "now" ? p.accentText : p.muted }}>{sourceLabel}</Text>
          </View>
          <Text numberOfLines={1} style={{ fontSize: 12.5, color: p.accentText }}>{item.item.summary || item.item.subtitle || actionLabel}</Text>
        </View>
        <Text style={{ fontSize: 12, fontFamily: fonts.bodySemi, color: p.accentText }}>{actionLabel}</Text>
        <MaterialCommunityIcons name="chevron-right" size={16} color={p.faint} />
      </Pressable>
    );
  }, [copySessionPath, minuteBucket, openSession, openSessionTerminal, p, requestDeleteSpace, toggleFold]);

  const listContentStyle = useMemo(
    () => ({ paddingLeft: padLeft, paddingRight: padRight, paddingTop: space.xs, paddingBottom: bottomBoundary.listTailPadding }),
    [bottomBoundary.listTailPadding, padLeft, padRight],
  );
  const NativeFlatList = (ReactNative as { FlatList?: typeof FlatListType }).FlatList;

  return (
    <PageBackground>
      <View style={{ paddingTop: insets.top + space.xs }}><ConnectionBanner /></View>

      {/* Single clean 52dp top bar: `全部会话 ⌄` (or selected host) | borderless Search, QR Scan, primary `+`; search expands in-place. */}
      <View style={[styles.topBar, { paddingLeft: padLeft, paddingRight: padRight }]}>
        {searching ? (
          <>
            <PocketSearch
              autoFocus
              value={query}
              onChangeText={setQuery}
              placeholder="搜索会话、空间或消息…"
              style={{ flex: 1, minHeight: 40 }}
            />
            <Pressable
              testID="experimental-search-cancel"
              accessibilityRole="button"
              accessibilityLabel="收起搜索"
              onPress={() => {
                Keyboard.dismiss();
                setQuery("");
                setSearching(false);
              }}
              style={{ minHeight: 44, paddingHorizontal: 8, justifyContent: "center", flexShrink: 0 }}
            >
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 14, color: p.muted }}>取消</Text>
            </Pressable>
          </>
        ) : (
          <>
            <Pressable
              testID="experimental-scope-trigger"
              accessibilityRole="button"
              accessibilityLabel={`${selectedHost ? selectedHost.name : "全部会话"}，切换电脑或分组方式`}
              onPress={() => setScopeSheetOpen(true)}
              style={({ pressed }) => [styles.scopeTitleBtn, { opacity: pressed ? 0.68 : 1 }]}
            >
              {AnimatedApi?.View && titleFadeRef.current && titleShiftRef.current ? (
                <AnimatedApi.View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    flexShrink: 1,
                    minWidth: 0,
                    opacity: titleFadeRef.current,
                    transform: [{ translateY: titleShiftRef.current }],
                  }}
                >
                  <Text
                    numberOfLines={1}
                    style={{
                      flexShrink: 1,
                      minWidth: 0,
                      fontFamily: fonts.bodySemi,
                      fontSize: 20.5,
                      lineHeight: 26,
                      color: p.ink,
                    }}
                  >
                    {selectedHost ? selectedHost.name : "全部会话"}
                  </Text>
                  <MaterialCommunityIcons
                    name={scopeSheetOpen ? "chevron-up" : "chevron-down"}
                    size={19}
                    color={p.faint}
                    style={{ flexShrink: 0 }}
                  />
                </AnimatedApi.View>
              ) : (
                <>
                  <Text
                    numberOfLines={1}
                    style={{
                      flexShrink: 1,
                      minWidth: 0,
                      fontFamily: fonts.bodySemi,
                      fontSize: 20.5,
                      lineHeight: 26,
                      color: p.ink,
                    }}
                  >
                    {selectedHost ? selectedHost.name : "全部会话"}
                  </Text>
                  <MaterialCommunityIcons
                    name={scopeSheetOpen ? "chevron-up" : "chevron-down"}
                    size={19}
                    color={p.faint}
                    style={{ flexShrink: 0 }}
                  />
                </>
              )}
            </Pressable>

            <View style={{ flexDirection: "row", alignItems: "center", gap: 2, flexShrink: 0 }}>
              <Pressable
                testID="experimental-search-btn"
                accessibilityRole="button"
                accessibilityLabel="搜索会话"
                onPress={() => setSearching(true)}
                style={({ pressed }) => [styles.bareIconBtn, { backgroundColor: pressed ? p.surface2 : "transparent" }]}
              >
                <MaterialCommunityIcons name="magnify" size={22} color={p.ink} />
              </Pressable>

              {hosts.length > 0 ? (
                <Pressable
                  testID="experimental-scan-btn"
                  accessibilityRole="button"
                  accessibilityLabel="扫码连接电脑"
                  onPress={() => router.push("/scan")}
                  style={({ pressed }) => [styles.bareIconBtn, { backgroundColor: pressed ? p.surface2 : "transparent" }]}
                >
                  <MaterialCommunityIcons name="qrcode-scan" size={20} color={p.ink} />
                </Pressable>
              ) : null}

              <Pressable
                testID="experimental-create-btn"
                accessibilityRole="button"
                accessibilityLabel="新建会话或空间"
                hitSlop={4}
                onPress={() => setCreate({ host: hostFilter, spaceName: null })}
                style={({ pressed }) => [styles.createBtn, { backgroundColor: pressed ? p.primaryPressed : p.primary }]}
              >
                <MaterialCommunityIcons name="plus" size={20} color={p.onPrimary} />
              </Pressable>
            </View>
          </>
        )}
      </View>

      {q ? (
        <MobileSmartSearchResults
          scrollable characterFree results={smartSearch.results} deepLoading={smartSearch.deepLoading} deepError={smartSearch.deepError}
          agentByKey={smartSearch.agentByKey} agentBySessionKey={smartSearch.agentBySessionKey} multiHost={hosts.length > 1 && !hostFilter}
          padLeft={padLeft} padRight={padRight} bottomPad={bottomBoundary.listTailPadding} viewportBottomInset={bottomBoundary.listViewportBottomInset}
          onSelectSpace={(_sp, deviceId) => { Keyboard.dismiss(); setSettings({ hostFilter: deviceId }); setQuery(""); setSearching(false); }}
          onOpenAgent={openSession} onOpenMessageAgent={openSession}
          onArchivedHit={(hit) => { Keyboard.dismiss(); setToast(`历史会话「${hit.title || hit.sessionKey}」当前未在运行中`); }}
        />
      ) : (
        <View style={{ flex: 1, marginBottom: bottomBoundary.listViewportBottomInset }}>
          {/* In-flow condensed attention bar: appears ONLY once top 需要你 scrolls out of view (0px overlap with row 1). */}
          {showQueuePill && totalNeedsYou > 0 ? (
            <View style={{ paddingLeft: padLeft, paddingRight: padRight, paddingTop: 4, paddingBottom: 6 }}>
              <Pressable
                testID="experimental-queue-pill"
                accessibilityRole="button"
                accessibilityLabel={`还有 ${totalNeedsYou} 项需要你，点按直达下一条${nextAttentionTarget ? `：${nextAttentionTarget.label}` : ""}`}
                onPress={() => { if (nextAttentionTarget) nextAttentionTarget.jump(); else scrollToTop(); }}
                style={({ pressed }) => [styles.condensedAttentionBar, { backgroundColor: pressed ? p.accentPressed : p.accentContainer, borderColor: p.accentBorder }]}
              >
                <PocketStatusMark status="blocked" palette={p} size={16} />
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.accentText, flexShrink: 0 }}>待处理 {totalNeedsYou}</Text>
                {nextAttentionTarget ? <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: 12.5, color: p.ink }}>{nextAttentionTarget.label}</Text> : <View style={{ flex: 1 }} />}
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.accentText, flexShrink: 0 }}>下一条</Text>
                <MaterialCommunityIcons name="chevron-right" size={15} color={p.accentText} />
              </Pressable>
            </View>
          ) : null}

          {NativeFlatList ? (
            <NativeFlatList
              ref={flatListRef}
              data={listItems}
              keyExtractor={extractHubItemKey}
              renderItem={renderHubItem}
              onScroll={handleScroll}
              scrollEventThrottle={32}
              initialNumToRender={16}
              maxToRenderPerBatch={12}
              windowSize={7}
              removeClippedSubviews={Platform.OS === "android"}
              refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} colors={[p.primary]} />}
              scrollIndicatorInsets={{ bottom: bottomBoundary.listTailPadding }}
              contentContainerStyle={listContentStyle}
            />
          ) : (
            <ScrollView
              ref={scrollRef}
              onScroll={handleScroll}
              scrollEventThrottle={32}
              style={{ flex: 1 }}
              refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} colors={[p.primary]} />}
              scrollIndicatorInsets={{ bottom: bottomBoundary.listTailPadding }}
              contentContainerStyle={listContentStyle}
            >
              {listItems.map((item) => (<View key={item.id}>{renderHubItem({ item })}</View>))}
            </ScrollView>
          )}
        </View>
      )}

      <ExperimentalSessionsScopeSheet
        visible={scopeSheetOpen}
        onDismiss={() => setScopeSheetOpen(false)}
        hosts={hosts}
        onlineHostsCount={onlineHostsCount}
        totalSessions={all.length}
        hostCounts={hostCounts}
        hostFilter={hostFilter}
        grouping={grouping}
        onSelectHost={(id) => setSettings({ hostFilter: id })}
        onManageHost={(h) => setHostSheet(h)}
        onSelectGrouping={(g) => setSettings({ agentGrouping: g })}
      />

      <ExperimentalSessionPreviewSheet
        agent={previewAgent}
        online={previewAgent ? isOnline(previewAgent) : false}
        hostName={previewAgent ? devices[previewAgent.deviceId]?.name : undefined}
        onDismiss={() => setPreviewAgent(null)}
        onOpenChat={openSession}
        onOpenTerminal={openSessionTerminal}
        onCopyPath={copySessionPath}
      />

      <ExperimentalHostManageSheet
        host={hostSheet}
        onDismiss={() => setHostSheet(null)}
        onOpenMetrics={(h) => setMetricsHost(h)}
        onOpenRemote={(h) => setRemoteHost(h)}
        onOpenTools={(h) => setToolsHost(h)}
        onOpenScan={() => router.push("/scan")}
      />

      {metricsHost ? <HostMetricsSheet visible host={metricsHost} onDismiss={() => setMetricsHost(null)} onOpenRemoteDesktop={(h) => { setMetricsHost(null); setRemoteHost(h); }} /> : null}
      {toolsHost ? <HostToolsSheet visible host={toolsHost} onDismiss={() => setToolsHost(null)} /> : null}
      {remoteHost ? <MobilePortalModal visible host={remoteHost} autoOpenScreen onDismiss={() => setRemoteHost(null)} /> : null}
      {create ? <CreateAgentSheet visible onDismiss={() => setCreate(null)} target={create} hosts={hosts} /> : null}

      <PocketDialog
        visible={Boolean(deleteSpaceTarget)}
        onDismiss={() => { if (!deletingSpace) setDeleteSpaceTarget(null); }}
        title={deleteSpaceTarget ? `关闭空间「${deleteSpaceTarget.name}」？` : ""}
        body={deleteSpaceTarget ? `将关闭该空间并结束其中 ${deleteSpaceTarget.count} 个终端/Agent，磁盘文件不会删除。` : undefined}
        actions={[
          { label: "取消", tone: "ghost", disabled: deletingSpace, onPress: () => setDeleteSpaceTarget(null) },
          {
            label: "关闭空间",
            tone: "danger",
            loading: deletingSpace,
            onPress: () => {
              const tgt = deleteSpaceTarget;
              if (!tgt || deletingSpace) return;
              setDeletingSpace(true);
              void call(tgt.host, "space.delete", buildSpaceDeleteParams(tgt.name, tgt.spaceId))
                .then(() => { setDeleteSpaceTarget(null); qc.invalidateQueries({ queryKey: ["spaces.list", tgt.host] }); pingNow(); setToast(`已关闭空间「${tgt.name}」`); })
                .catch((e) => setToast((e as Error).message || "关闭空间失败"))
                .finally(() => setDeletingSpace(false));
            },
          },
        ]}
      />
      <PocketToast visible={Boolean(toast)} message={toast} onDismiss={() => setToast(null)} bottom={bottomBoundary.toastBottomOffset} />
    </PageBackground>
  );
}

const styles = StyleSheet.create({
  topBar: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", minHeight: 52, gap: 8, paddingVertical: 4 },
  scopeTitleBtn: { flex: 1, minWidth: 0, minHeight: 44, flexDirection: "row", alignItems: "center", gap: 4 },
  bareIconBtn: { width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center" },
  createBtn: { width: 36, height: 36, borderRadius: 18, alignItems: "center", justifyContent: "center", marginLeft: 2 },
  card: { borderRadius: radius.card, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  row: { flexDirection: "row", alignItems: "flex-start", gap: 12, paddingHorizontal: 16, paddingVertical: 12, minHeight: 64 },
  condensedAttentionBar: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 40, paddingHorizontal: 12, paddingVertical: 8, borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth },
});
