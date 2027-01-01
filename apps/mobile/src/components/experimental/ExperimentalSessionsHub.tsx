/**
 * Experimental Sessions Hub (Tab 1 `会话`) — multi-machine unified overview with
 * attention-first triage (`需要你` pinned top + floating `QueuePill`), inline host actions,
 * optional `协作助理` horizontal strip, persisted grouping/folding, and `space.delete` (`spaceId` + `spaceName`).
 *
 * Uses narrowed primitive selectors (`selectExperimentalSessionsHubSig`, `selectPendingAssistantActionListSig`),
 * memoized session rows (`sameAgentRowFields`), and virtualized `FlatList` so volatile CPU/RSS/runtime
 * heartbeats and large session counts never stall mobile tap latency.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import * as ReactNative from "react-native";
import { Keyboard, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, useWindowDimensions, View, type FlatList as FlatListType } from "react-native";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useIsFocused, useLocalSearchParams } from "expo-router";
import { mobileRouter as router } from "../../lib/routerReadiness";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { useQueryClient } from "@tanstack/react-query";
import type { Agent, AgentSearchTarget, Device } from "@herdr-pocket/protocol";
import { ConnectionBanner, SpaceBadge } from "../agents";
import { CreateAgentSheet, type CreateTarget } from "../CreateAgentSheet";
import { HostMetricsSheet } from "../HostMetricsSheet";
import { HostToolsSheet } from "../HostToolsSheet";
import { MobileHeaderQuotaButton } from "../MobileHeaderQuotaButton";
import { MobilePortalModal } from "../MobilePortalModal";
import { MobileActiveProjectChip, MobileProjectPickerSheet } from "../MobileProjectPickerSheet";
import { MobileQuietSessionEmpty, MobileStatusCornerBadge, PocketStatusMark } from "../MobileSessionRow";
import { ExperimentalSessionRow, sameExperimentalSessionRowProps, type ExperimentalSessionRowProps } from "./ExperimentalSessionRow";
import { MobileSmartSearchResults, useMobileSmartSearch } from "../MobileSmartSearchResults";
import { PocketDialog, PocketSearch, PocketSheet } from "../pocket";
import { HarnessAvatar, PageBackground, PocketToast } from "../ui";
import {
  ExperimentalHostManageSheet,
  ExperimentalSessionPreviewSheet,
  ExperimentalSessionsScopeSheet,
} from "./ExperimentalSessionsSheets";
import { sessionPreview } from "../../lib/sessionAttention";
import { reviewSchedule, useInboxSnapshot, useSessionInbox } from "./useSessionInbox";
import { useSessionListPosition } from "./useSessionListPosition";
import { agentTitle, canUseMobileChatUi } from "../../lib/format";
import { horizontalPad } from "../../lib/layoutMetrics";
import { resolveMobileAgentStatusKey } from "../../lib/mobileUiHelpers";
import { CHAT_SCROLL_EVENT_THROTTLE_MS } from "../../lib/mobileScrollStability";
import { solveMobileNavClearance } from "../../lib/mobileNavClearance";
import { openAgentGuarded, releaseAgentOpenGuard } from "../../lib/mobileNavGuard";
import {
  NEEDS_YOU_DEFAULT_ACTIONS,
  NEEDS_YOU_SOURCE_LABELS,
  loadMobileBotRooms,
  loadMobileNeedsYou,
  type NeedsYouItem,
} from "../../lib/mobileBotCollaborationClient";
import { loadMobileProjectBotOverview } from "../../lib/mobileProjectBotClient";
import { buildMobileSpaceDeletePayload, createMobileCloseScope, describeMobileSpaceCloseBody, getMobileSpaceClosingVersion, isMobileAgentHiddenBySpaceClose, mobileSpacesCacheSig, observeMobileSpaceFilter, resolveAuthoritativeSpaceId, resolveMobileAgentSpace, runNonBlockingMobileSpaceDelete, shouldClearMobileSpaceFilterOnConfirm, subscribeMobileSpaceClosing, type MobileSpaceDeletePayload, type SpaceInfoLike } from "../../lib/mobileSpaceDelete";
import { buildOrderedHostList, partitionSessionsTriageCore, resolveScopedNeedsYouRows, shouldShowRowDeviceName, type ActiveSpaceScope } from "../../lib/mobileProjectLocator";
import { MobileSpaceDirectoryBar } from "../MobileAgentsFilterStrip";
import { useSessionSpaceGroups } from "./useSessionSpaceGroups";
import { SessionQuickFilters } from "./SessionQuickFilters";
import { matchesMobileAgentQuickFilter } from "../../lib/mobileQuickSessions";
import { useMobileProjectScopeView, usePersistedMobileQuickFilter } from "../../lib/usePersistedMobileScope";
import { call, pingNow } from "../../lib/relay";
import { allAgents, useLive, useSettings } from "../../lib/store";
import { recordPhoneProjectVisit } from "../../lib/mobilePhoneSessionActivity";
import { useKeyboardState } from "../../lib/useKeyboardState";
import { POCKET_MOTION_MS, resolveMotionDuration, useReducedMotionFlag } from "../../theme/pocketMotion";
import { usePalette } from "../../theme/theme";
import { fonts, radius, space } from "../../theme/tokens";
const noopSub = () => () => {};
const minuteTick = () => Math.floor(Date.now() / 60_000);
const subMinute = (cb: () => void) => { const t = setInterval(cb, 15_000); return () => clearInterval(t); };

export type DeleteSpacePayload = MobileSpaceDeletePayload;
export function buildSpaceDeleteParams(name: string, spaceId?: string | null): DeleteSpacePayload {
  return buildMobileSpaceDeletePayload(name, spaceId);
}
export const buildExperimentalSpaceDeletePayload = buildMobileSpaceDeletePayload;

export function partitionSessionsTriage(agents: readonly Agent[], isOnline: (a: Agent) => boolean) {
  return partitionSessionsTriageCore(agents, isOnline);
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
  const savedSpaceScope = useSettings((s) => s.activeSpaceScope);
  const grouping = useSettings((s) => s.agentGrouping) ?? "status";
  const foldedGroups = useSettings((s) => s.foldedGroups);
  const defaultAgentMode = useSettings((s) => s.defaultAgentMode);
  const setSettings = useSettings((s) => s.set);
  const link = useLive((s) => s.link);
  const hasSnapshot = useLive((s) => s.hasSnapshot);
  const liveSnapshot = useInboxSnapshot(showShells);
  const qc = useQueryClient();
  const minuteBucket = useSyncExternalStore(focused ? subMinute : noopSub, minuteTick);

  const { agentsByHost, devices } = liveSnapshot;
  const prevScopeKeyRef = useRef<string | null>(null);
  const AnimatedApi = (ReactNative as { Animated?: typeof ReactNative.Animated }).Animated;
  const [titleFade] = useState(() => AnimatedApi?.Value ? new AnimatedApi.Value(1) : null);
  const [titleShift] = useState(() => AnimatedApi?.Value ? new AnimatedApi.Value(0) : null);
  const { height: winHeight } = useWindowDimensions();
  const { keyboardOpen, keyboardHeight, keyboardScreenY } = useKeyboardState();
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [scopeSheetOpen, setScopeSheetOpen] = useState(false);
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [create, setCreate] = useState<CreateTarget | null>(null);
  const [previewAgent, setPreviewAgent] = useState<Agent | null>(null);
  const [hostSheet, setHostSheet] = useState<Device | null>(null);
  const [metricsHost, setMetricsHost] = useState<Device | null>(null);
  const [toolsHost, setToolsHost] = useState<Device | null>(null);
  const [remoteHost, setRemoteHost] = useState<Device | null>(null);
  const [deleteSpaceTarget, setDeleteSpaceTarget] = useState<{ host: string; hostName?: string; spaceId?: string; name: string; count: number; expectedAgentKeys?: readonly string[] } | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  useEffect(() => {
    if (host) { setSettings({ hostFilter: host }); router.setParams({ host: undefined }); }
  }, [host, setSettings]);

  useEffect(() => {
    if (!focused) return;
    releaseAgentOpenGuard();
    void loadMobileNeedsYou();
    void loadMobileBotRooms();
    void loadMobileProjectBotOverview();
  }, [focused, link]);

  const hosts = useMemo(() => buildOrderedHostList(devices, agentsByHost), [devices, agentsByHost]);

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
    const fade = titleFade;
    const shift = titleShift;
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
  }, [AnimatedApi, hostFilter, reducedMotion, titleFade, titleShift]);
  const isOnline = useCallback((a: Agent) => devices[a.deviceId]?.online ?? false, [devices]);
  const closeScope = useMemo(() => createMobileCloseScope("experimental", qc), [qc]);
  const closingSpaceVer = (() => { const ver = useSyncExternalStore(subscribeMobileSpaceClosing, getMobileSpaceClosingVersion, getMobileSpaceClosingVersion); return `${closeScope}:${ver}:${mobileSpacesCacheSig(hosts, (id) => qc?.getQueryData?.<{ spaces?: readonly SpaceInfoLike[] }>(["spaces.list", id])?.spaces)}`; })();
  const resolveAgentSpace = useCallback((a: Agent) => resolveMobileAgentSpace(a, qc?.getQueryData?.<{ spaces?: readonly SpaceInfoLike[] }>(["spaces.list", a.deviceId])?.spaces), [qc, closingSpaceVer]);
  const all = useMemo(() => allAgents(agentsByHost).filter((a) => { if (!showShells && a.isShell) return false; const cached = qc?.getQueryData?.<{ spaces?: readonly SpaceInfoLike[] }>(["spaces.list", a.deviceId]); const spName = resolveMobileAgentSpace(a, cached?.spaces); return !spName || !isMobileAgentHiddenBySpaceClose(a, spName, resolveAuthoritativeSpaceId(cached?.spaces, spName), closingSpaceVer); }), [agentsByHost, closingSpaceVer, qc, showShells]);
  const hostScoped = useMemo(() => all.filter((a) => !hostFilter || a.deviceId === hostFilter), [all, hostFilter]);
  const persistSpaceScope = useCallback((activeSpaceScope: ActiveSpaceScope | null) => setSettings({ activeSpaceScope }), [setSettings]);
  const { duplicateSpaceNames, projectDirectory, activeScope: activeProjectScope, setScope: setPersistedProjectScope, activeLabel: activeProject, scoped: projectAgents } = useMobileProjectScopeView({
    all, hostScoped, devices, hostFilter, snapshotReady: hasSnapshot !== false && hosts.length > 0, savedScope: savedSpaceScope, isOnline, persist: persistSpaceScope, getSpaceName: resolveAgentSpace,
  });
  const [filter, setFilter] = usePersistedMobileQuickFilter({
    savedFilter: useSettings((s) => s.agentQuickFilter),
    persist: (agentQuickFilter) => setSettings({ agentQuickFilter }),
  });
  const scoped = useMemo(() => filter
    ? projectAgents.filter(a => matchesMobileAgentQuickFilter(a, isOnline(a), filter))
    : projectAgents, [filter, isOnline, projectAgents]);
  const setProjectScope = useCallback((next: ActiveSpaceScope | null) => {
    if (next?.space && next.space !== activeProjectScope?.space) recordPhoneProjectVisit(next.space);
    setPersistedProjectScope(next);
  }, [activeProjectScope?.space, setPersistedProjectScope]);
  observeMobileSpaceFilter(closeScope, activeProjectScope?.space ?? null, hostFilter);
  const allTriage = useMemo(() => partitionSessionsTriage(all, isOnline), [all, isOnline]);
  const scopedTriage = useMemo(() => partitionSessionsTriage(scoped, isOnline), [scoped, isOnline]);
  const allByKey = useMemo(() => new Map(all.map((a) => [a.key, a])), [all]);
  const { extras: rawExtraNeedsYou } = useSessionInbox(liveSnapshot);
  // Keep global cross-host `需要你` when browsing all projects; strictly scope to active project when narrowed.
  const scopedNeeds = useMemo(
    () =>
      resolveScopedNeedsYouRows({
        activeScope: activeProjectScope,
        allNeedsYou: filter ? scopedTriage.needsYou : allTriage.needsYou,
        scopedNeedsYou: scopedTriage.needsYou,
        extraNeedsYou: filter ? [] : rawExtraNeedsYou,
        allAgentsByKey: allByKey,
        getSpaceName: resolveAgentSpace,
      }),
    [activeProjectScope, filter, allByKey, allTriage.needsYou, rawExtraNeedsYou, resolveAgentSpace, scopedTriage.needsYou],
  );
  const triage = useMemo(
    () => ({ needsYou: scopedNeeds.needsYou, working: scopedTriage.working, done: scopedTriage.done, rest: scopedTriage.rest }),
    [scopedNeeds.needsYou, scopedTriage.done, scopedTriage.rest, scopedTriage.working],
  );
  const extraNeedsYou = scopedNeeds.extras;
  const totalNeedsYou = scopedNeeds.count;
  const hostCounts = useMemo(() => {
    const map: Record<string, number> = {};
    for (const a of all) map[a.deviceId] = (map[a.deviceId] ?? 0) + 1;
    return map;
  }, [all]);

  const { groups: groupedRest, working, done, toggleFold, directory } = useSessionSpaceGroups(
    grouping === "space" && !activeProjectScope && !filter, scopedTriage, resolveAgentSpace, foldedGroups, setSettings,
  );

  const q = query.trim();
  const smartSearch = useMobileSmartSearch({ query, agents: scoped, devices, hosts, hostFilter, activeSpace: activeProjectScope?.space ?? null, statusFilter: filter === "active" ? null : filter, isOnline });

  const searchResults = useMemo(() => {
    if (!q || (!filter && !activeProjectScope)) return smartSearch.results;
    const { results, agentByKey } = smartSearch;
    return { ...results, messages: results.messages.filter(hit => hit.agentKey && agentByKey.has(hit.agentKey)) };
  }, [q, filter, activeProjectScope, smartSearch.results, smartSearch.agentByKey]);

  const openSession = useCallback((agent: Agent, search?: AgentSearchTarget) => {
    openAgentGuarded(router, { key: agent.key, tab: !canUseMobileChatUi(agent) ? "terminal" : search ? "chat" : defaultAgentMode, search });
  }, [defaultAgentMode]);

  const openSessionTerminal = useCallback((agent: Agent) => {
    openAgentGuarded(router, { key: agent.key, tab: "terminal" });
  }, []);

  const copySessionPath = useCallback((agent: Agent) => {
    if (!agent.cwd) { setToast("该会话未记录目录路径"); return; }
    const targetPath = agent.cwd;
    void import("expo-clipboard").then((clip) => clip.setStringAsync(targetPath)).then(() => setToast("路径已复制")).catch(() => setToast("复制路径失败"));
  }, []);

  const requestDeleteSpace = useCallback((hostId: string, spaceName: string, _count?: number) => {
    const spaces = qc.getQueryData<{ spaces?: readonly SpaceInfoLike[] }>(["spaces.list", hostId])?.spaces;
    const catId = resolveAuthoritativeSpaceId(spaces, spaceName);
    const matched = allAgents(agentsByHost).filter((a) => a.deviceId === hostId && resolveMobileAgentSpace(a, spaces) === spaceName && !isMobileAgentHiddenBySpaceClose(a, spaceName, catId, closingSpaceVer));
    setDeleteSpaceTarget({ host: hostId, hostName: devices[hostId]?.name, spaceId: resolveAuthoritativeSpaceId(spaces, spaceName, matched), name: spaceName, count: matched.length, expectedAgentKeys: matched.map((a) => a.key) }); }, [agentsByHost, closingSpaceVer, devices, qc]);

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    pingNow();
    void Promise.all([
      loadMobileNeedsYou({ force: true }),
      loadMobileBotRooms({ force: true }),
      loadMobileProjectBotOverview({ force: true }),
    ]).finally(() => setTimeout(() => setRefreshing(false), 450));
  }, []);

  const {
    flatListRef, scrollRef, handleScroll, scrollToTop, showQueuePill, CellRenderer,
    onContentSizeChange, onListLayout, onScrollBeginDrag, measureQueueEnd,
  } = useSessionListPosition<HubListItem>(Boolean(q), totalNeedsYou);

  const openExtra = useCallback((item: NeedsYouItem, agent?: Agent) => {
    void reviewSchedule(item, setToast);
    if (agent) openSession(agent);
    else router.navigate("/(tabs)");
  }, [openSession]);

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
        label: sessionPreview(first.title),
        jump: () => openExtra(first, targetAgent),
      };
    }
    return null;
  }, [all, extraNeedsYou, openExtra, openSession, triage.needsYou]);

  const padLeft = horizontalPad(space.lg, insets.left);
  const padRight = horizontalPad(space.lg, insets.right);
  const bottomBoundary = useMemo(
    () =>
      solveMobileNavClearance({
        platform: Platform.OS === "ios" ? "ios" : Platform.OS === "android" ? "android" : "web",
        windowHeight: winHeight,
        safeBottomInset: insets.bottom,
        tabBarMode: "floating",
        tabBarBorderWidth: StyleSheet.hairlineWidth,
        keyboardOpen,
        keyboardHeight,
        keyboardScreenY,
        keyboardConsumedByAncestor: false,
      }),
    [insets.bottom, keyboardHeight, keyboardOpen, keyboardScreenY, winHeight],
  );
  const hostNameFor = useCallback(
    (a: Agent) =>
      shouldShowRowDeviceName({ agent: a, hostCount: hosts.length, hostFilter, activeScope: activeProjectScope, duplicateSpaceNames })
        ? (devices[a.deviceId]?.name ?? null)
        : null,
    [activeProjectScope, devices, duplicateSpaceNames, hostFilter, hosts.length],
  );
  const showSpaceName = !groupedRest;

  const listItems = useMemo<HubListItem[]>(() => {
    const out: HubListItem[] = [];
    if (scoped.length === 0 && totalNeedsYou === 0) {
      out.push({ id: "empty", kind: "empty", noHosts: hosts.length === 0, selectedHostName: selectedHost?.name ?? null, selectedHostOffline: Boolean(selectedHost && !selectedHost.online) });
      return out;
    }
    const byKey = extraNeedsYou.length > 0 ? allByKey : null;
    const totalCardRows = triage.needsYou.length + extraNeedsYou.length;
    if (totalCardRows > 0) {
      out.push({ id: "sec:needs", kind: "section", title: `需要你 · ${totalCardRows}`, accent: true, isNeedsYou: true });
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
    if (working.length > 0) {
      out.push({ id: "sec:working", kind: "section", title: `运行中 · ${working.length}`, accent: false });
      for (let i = 0; i < working.length; i += 1) {
        const a = working[i]!;
        out.push({ id: `work:${a.key}`, kind: "session", agent: a, online: isOnline(a), hostName: hostNameFor(a), showSpaceName, showDivider: i > 0, firstInCard: i === 0, lastInCard: i === working.length - 1, accentCard: false });
      }
    }
    if (done.length > 0) {
      out.push({ id: "sec:done", kind: "section", title: `已完成 · ${done.length}`, accent: false });
      for (let i = 0; i < done.length; i += 1) {
        const a = done[i]!;
        out.push({ id: `done:${a.key}`, kind: "session", agent: a, online: isOnline(a), hostName: hostNameFor(a), showSpaceName, showDivider: i > 0, firstInCard: i === 0, lastInCard: i === done.length - 1, accentCard: false });
      }
    }
    if (triage.rest.length > 0 || groupedRest?.length) {
      if (grouping === "space" && groupedRest) {
        out.push({ id: "sec:rest-space", kind: "section", title: "全部会话 · 按空间", accent: false });
        for (const g of groupedRest) {
          const folded = g.folded;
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
  }, [allByKey, devices, extraNeedsYou, groupedRest, grouping, hostNameFor, hosts.length, isOnline, scoped.length, selectedHost, showSpaceName, totalNeedsYou, done, triage.needsYou, triage.rest, working]);

  const renderHubItem = useCallback(({ item }: { item: HubListItem }) => {
    if (item.kind === "empty") {
      if (filter && !item.noHosts) return (
        <MobileQuietSessionEmpty palette={p} icon="layers-outline" title="没有符合筛选条件的会话"
          body="选择「全部」，查看当前范围内的其他会话。" />
      );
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
        <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: space.md, paddingVertical: 6, minHeight: 46, gap: 8, backgroundColor: p.surface, borderLeftWidth: StyleSheet.hairlineWidth, borderRightWidth: StyleSheet.hairlineWidth, borderTopWidth: StyleSheet.hairlineWidth, borderBottomWidth: item.folded ? StyleSheet.hairlineWidth : 0, borderColor: p.divider, borderTopLeftRadius: radius.card, borderTopRightRadius: radius.card, borderBottomLeftRadius: item.folded ? radius.card : 0, borderBottomRightRadius: item.folded ? radius.card : 0, marginBottom: item.folded ? space.sm : 0 }}>
          <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ expanded: !item.folded }} onPress={() => toggleFold(item.foldKey, item.folded)} style={({ pressed }) => ({ flex: 1, minWidth: 0, minHeight: 36, flexDirection: "row", alignItems: "center", gap: 8, opacity: pressed ? 0.72 : 1 })}>
            {item.spaceName ? <SpaceBadge name={item.spaceName} size={20} /> : <MaterialCommunityIcons name="folder-outline" size={17} color={p.muted} />}
            <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>{label}</Text>
            <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.faint, flexShrink: 0 }}>{item.count}</Text>
            <MaterialCommunityIcons name={item.folded ? "chevron-right" : "chevron-down"} size={16} color={p.faint} />
          </Pressable>
          {item.canDelete && item.spaceName ? (
            <Pressable accessibilityRole="button" accessibilityLabel={`关闭空间 ${item.spaceName}`} onPress={() => requestDeleteSpace(item.hostId, item.spaceName!, item.count)} hitSlop={6} style={({ pressed }) => ({ width: 32, height: 32, borderRadius: 16, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.surface3 : "transparent" })}>
              <MaterialCommunityIcons name="trash-can-outline" size={15} color={p.faint} />
            </Pressable>
          ) : null}
        </View>
      );
    }
    const sourceLabel = item.item.source === "schedule" ? "会话提醒" : NEEDS_YOU_SOURCE_LABELS[item.item.source];
    const actionLabel = item.item.actionLabel || NEEDS_YOU_DEFAULT_ACTIONS[item.item.source];
    return (
      <Pressable
        accessibilityRole="button"
        testID={`experimental-extra-needs-you-${item.item.id}`}
        onPress={() => openExtra(item.item, item.targetAgent)}
        style={({ pressed }) => [styles.row, { alignItems: "center", backgroundColor: pressed ? p.surface3 : p.surface, borderLeftWidth: StyleSheet.hairlineWidth, borderRightWidth: StyleSheet.hairlineWidth, borderLeftColor: p.accentBorder, borderRightColor: p.accentBorder, borderTopWidth: item.firstInCard ? StyleSheet.hairlineWidth : item.showDivider ? StyleSheet.hairlineWidth : 0, borderTopColor: item.firstInCard ? p.accentBorder : p.divider, borderBottomWidth: item.lastInCard ? StyleSheet.hairlineWidth : 0, borderBottomColor: p.accentBorder, borderTopLeftRadius: item.firstInCard ? radius.card : 0, borderTopRightRadius: item.firstInCard ? radius.card : 0, borderBottomLeftRadius: item.lastInCard ? radius.card : 0, borderBottomRightRadius: item.lastInCard ? radius.card : 0, marginBottom: item.lastInCard ? space.md : 0 }]}
      >
        {item.targetAgent ? (
          <View style={{ width: 34, height: 34, flexShrink: 0, position: "relative", alignItems: "center", justifyContent: "center" }}>
            <HarnessAvatar harness={item.targetAgent.harness} isShell={item.targetAgent.isShell} dim={!item.targetOnline} size={34} />
            <MobileStatusCornerBadge status={resolveMobileAgentStatusKey(item.targetAgent, item.targetOnline)} palette={p} />
          </View>
        ) : (
          <View style={{ width: 34, height: 34, borderRadius: 10, backgroundColor: p.accentContainer, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
            <PocketStatusMark status="blocked" palette={p} size={18} />
          </View>
        )}
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontFamily: fonts.bodyBold, fontSize: 15, color: p.ink }}>{sessionPreview(item.item.title)}</Text>
            {item.targetAgent ? (
              <PocketStatusMark status={resolveMobileAgentStatusKey(item.targetAgent, item.targetOnline)} palette={p} size={16} />
            ) : null}
            <View style={{ paddingHorizontal: 6, paddingVertical: 1.5, borderRadius: radius.pill, backgroundColor: item.item.urgency === "now" ? p.accentContainer : p.surface2, flexShrink: 0 }}>
              <Text numberOfLines={1} style={{ fontSize: 10.5, fontFamily: fonts.bodySemi, color: item.item.urgency === "now" ? p.accentText : p.muted }}>{sourceLabel}</Text>
            </View>
          </View>
          <Text numberOfLines={1} style={{ fontSize: 12.5, color: p.accentText }}>{sessionPreview(item.item.summary || item.item.subtitle) || actionLabel}</Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 2, flexShrink: 0 }}>
          <Text numberOfLines={1} style={{ fontSize: 12, fontFamily: fonts.bodySemi, color: p.accentText }}>{actionLabel}</Text>
          <MaterialCommunityIcons name="chevron-right" size={16} color={p.faint} />
        </View>
      </Pressable>
    );
  }, [filter, setFilter, copySessionPath, minuteBucket, openExtra, openSession, openSessionTerminal, p, requestDeleteSpace, toggleFold]);

  const listContentStyle = useMemo(
    () => ({ paddingLeft: padLeft, paddingRight: padRight, paddingTop: space.xs, paddingBottom: bottomBoundary.scrollContentBottomPad }),
    [bottomBoundary.scrollContentBottomPad, padLeft, padRight],
  );
  const NativeFlatList = (ReactNative as { FlatList?: typeof FlatListType }).FlatList;

  return (
    <PageBackground style={{ flex: 1, minHeight: 0, overflow: "hidden" }}>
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
              {AnimatedApi?.View && titleFade && titleShift ? (
                <AnimatedApi.View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    flexShrink: 1,
                    minWidth: 0,
                    opacity: titleFade,
                    transform: [{ translateY: titleShift }],
                  }}
                >
                  <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, fontFamily: fonts.bodySemi, fontSize: 20.5, lineHeight: 26, color: p.ink }}>
                    {selectedHost ? selectedHost.name : "全部会话"}
                  </Text>
                  <MaterialCommunityIcons name={scopeSheetOpen ? "chevron-up" : "chevron-down"} size={19} color={p.faint} style={{ flexShrink: 0 }} />
                </AnimatedApi.View>
              ) : (
                <>
                  <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, fontFamily: fonts.bodySemi, fontSize: 20.5, lineHeight: 26, color: p.ink }}>
                    {selectedHost ? selectedHost.name : "全部会话"}
                  </Text>
                  <MaterialCommunityIcons name={scopeSheetOpen ? "chevron-up" : "chevron-down"} size={19} color={p.faint} style={{ flexShrink: 0 }} />
                </>
              )}
            </Pressable>

            <View style={{ flexDirection: "row", alignItems: "center", gap: 2, flexShrink: 0 }}>
              <MobileHeaderQuotaButton palette={p} compact testID="experimental-sessions-quota-dot" />
              <Pressable testID="experimental-search-btn" accessibilityRole="button" accessibilityLabel="搜索会话" onPress={() => setSearching(true)} style={({ pressed }) => [styles.bareIconBtn, { backgroundColor: pressed ? p.surface2 : "transparent" }]}>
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
                onPress={() => setCreate({ host: activeProjectScope?.deviceId ?? hostFilter, spaceName: activeProjectScope?.space ?? null })}
                style={({ pressed }) => [styles.createBtn, { backgroundColor: pressed ? p.primaryPressed : p.primary }]}
              >
                <MaterialCommunityIcons name="plus" size={20} color={p.onPrimary} />
              </Pressable>
              <Pressable
                testID="experimental-sessions-settings"
                accessibilityRole="button"
                accessibilityLabel="设置"
                onPress={() => router.navigate("/(tabs)/settings")}
                style={({ pressed }) => [styles.bareIconBtn, { backgroundColor: pressed ? p.surface2 : "transparent" }]}
              >
                <MaterialCommunityIcons name="cog-outline" size={22} color={p.ink} />
              </Pressable>
            </View>
          </>
        )}
      </View>

      {activeProject && !searching ? (
        <MobileActiveProjectChip palette={p} projectName={activeProject} sessionCount={projectAgents.length} padLeft={padLeft} padRight={padRight} onPressSwitch={() => setProjectPickerOpen(true)} onClear={() => setProjectScope(null)} />
      ) : null}

      {!searching ? (
        <SessionQuickFilters padLeft={padLeft} padRight={padRight} agents={projectAgents} isOnline={isOnline}
          filter={filter} onFilter={setFilter} projects={projectDirectory} activeProject={activeProject}
          onProject={setProjectScope} openPicker={() => setProjectPickerOpen(true)} />
      ) : null}
      {!searching && directory ? <MobileSpaceDirectoryBar palette={p} padLeft={padLeft} padRight={padRight} {...directory} /> : null}
      {q ? (
        <MobileSmartSearchResults
          scrollable characterFree results={searchResults} deepLoading={smartSearch.deepLoading} deepError={smartSearch.deepError}
          agentByKey={smartSearch.agentByKey} agentBySessionKey={smartSearch.agentBySessionKey} multiHost={hosts.length > 1 && !hostFilter}
          padLeft={padLeft} padRight={padRight} bottomPad={bottomBoundary.scrollContentBottomPad} viewportBottomInset={bottomBoundary.scrollViewportBottomMargin}
          onSelectSpace={(_sp, deviceId) => { Keyboard.dismiss(); setSettings({ hostFilter: deviceId }); setQuery(""); setSearching(false); }}
          onOpenAgent={openSession} onOpenMessageAgent={openSession}
          onArchivedHit={(hit, reason) => { Keyboard.dismiss(); setToast(reason ?? `历史会话「${hit.title || hit.sessionKey}」当前未在运行中`); }}
        />
      ) : (
        <View style={{ flex: 1, minHeight: 0, overflow: "hidden", position: "relative", marginBottom: bottomBoundary.scrollViewportBottomMargin }}>
          {NativeFlatList ? (
            <NativeFlatList
              ref={flatListRef}
              style={{ flex: 1, minHeight: 0 }}
              data={listItems}
              keyExtractor={extractHubItemKey}
              renderItem={renderHubItem}
              CellRendererComponent={CellRenderer}
              onScroll={handleScroll}
              onLayout={onListLayout}
              onScrollBeginDrag={onScrollBeginDrag}
              onContentSizeChange={onContentSizeChange}
              scrollEventThrottle={CHAT_SCROLL_EVENT_THROTTLE_MS}
              initialNumToRender={16}
              maxToRenderPerBatch={12}
              windowSize={7}
              removeClippedSubviews={Platform.OS === "android"}
              keyboardShouldPersistTaps="handled"
              refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} colors={[p.primary]} />}
              scrollIndicatorInsets={{ bottom: bottomBoundary.scrollContentBottomPad }}
              contentContainerStyle={listContentStyle}
            />
          ) : (
            <ScrollView
              ref={scrollRef}
              onScroll={handleScroll}
              onLayout={onListLayout}
              onScrollBeginDrag={onScrollBeginDrag}
              onContentSizeChange={onContentSizeChange}
              scrollEventThrottle={CHAT_SCROLL_EVENT_THROTTLE_MS}
              keyboardShouldPersistTaps="handled"
              style={{ flex: 1, minHeight: 0 }}
              refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} colors={[p.primary]} />}
              scrollIndicatorInsets={{ bottom: bottomBoundary.scrollContentBottomPad }}
              contentContainerStyle={listContentStyle}
            >
              {listItems.map((item, index) => (<View key={item.id} onLayout={totalNeedsYou > 0 && index === totalNeedsYou ? measureQueueEnd : undefined}>{renderHubItem({ item })}</View>))}
            </ScrollView>
          )}

          {/* Absolute overlay attention bar (0dp FlatList layout shift) with asymmetric hysteresis. */}
          {showQueuePill && totalNeedsYou > 0 ? (
            <View
              testID="experimental-queue-pill-overlay"
              pointerEvents="box-none"
              style={[styles.queuePillOverlay, { paddingLeft: padLeft, paddingRight: padRight }]}
            >
              <Pressable
                testID="experimental-queue-pill"
                accessibilityRole="button"
                accessibilityLabel={`还有 ${totalNeedsYou} 项需要你，点按直达下一条${nextAttentionTarget ? `：${nextAttentionTarget.label}` : ""}`}
                onPress={() => { if (nextAttentionTarget) nextAttentionTarget.jump(); else scrollToTop(); }}
                style={({ pressed }) => [
                  styles.condensedAttentionBar,
                  {
                    backgroundColor: pressed ? p.accentPressed : p.accentContainer,
                    borderColor: p.accentBorder,
                    shadowColor: p.shadow,
                    shadowOpacity: p.dark ? 0.24 : 0.1,
                    elevation: p.dark ? 2 : 3,
                  },
                ]}
              >
                <PocketStatusMark status="blocked" palette={p} size={16} />
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.accentText, flexShrink: 0 }}>待处理 {totalNeedsYou}</Text>
                {nextAttentionTarget ? <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: 12.5, color: p.ink }}>{nextAttentionTarget.label}</Text> : <View style={{ flex: 1 }} />}
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.accentText, flexShrink: 0 }}>下一条</Text>
                <MaterialCommunityIcons name="chevron-right" size={15} color={p.accentText} />
              </Pressable>
            </View>
          ) : null}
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
        projectCount={projectDirectory.length}
        activeProject={activeProject}
        onSelectHost={(id) => setSettings({ hostFilter: id })}
        onManageHost={(h) => setHostSheet(h)}
        onSelectGrouping={(g) => setSettings({ agentGrouping: g })}
        onOpenProjectPicker={() => setProjectPickerOpen(true)}
      />

      <MobileProjectPickerSheet
        visible={projectPickerOpen} onDismiss={() => setProjectPickerOpen(false)} palette={p}
        projects={projectDirectory} totalSessions={hostScoped.length} activeProject={activeProjectScope}
        multiHost={hosts.length > 1 && !hostFilter} onSelectProject={setProjectScope}
        canCloseHost={id => Boolean(devices[id]?.online)}
        onRequestClose={requestDeleteSpace}
        SheetComponent={PocketSheet} SearchComponent={PocketSearch}
      />

      <ExperimentalSessionPreviewSheet
        agent={previewAgent} online={previewAgent ? isOnline(previewAgent) : false}
        hostName={previewAgent ? devices[previewAgent.deviceId]?.name : undefined}
        onDismiss={() => setPreviewAgent(null)} onOpenChat={openSession}
        onOpenTerminal={openSessionTerminal} onCopyPath={copySessionPath}
      />

      <ExperimentalHostManageSheet
        host={hostSheet} onDismiss={() => setHostSheet(null)}
        onOpenMetrics={(h) => setMetricsHost(h)} onOpenRemote={(h) => setRemoteHost(h)}
        onOpenTools={(h) => setToolsHost(h)} onOpenScan={() => router.push("/scan")}
      />

      {metricsHost ? <HostMetricsSheet visible host={metricsHost} onDismiss={() => setMetricsHost(null)} onOpenRemoteDesktop={(h) => { setMetricsHost(null); setRemoteHost(h); }} /> : null}
      {toolsHost ? <HostToolsSheet visible host={toolsHost} onDismiss={() => setToolsHost(null)} /> : null}
      {remoteHost ? <MobilePortalModal visible host={remoteHost} autoOpenScreen onDismiss={() => setRemoteHost(null)} /> : null}
      {create ? <CreateAgentSheet visible onDismiss={() => setCreate(null)} target={create} hosts={hosts} /> : null}

      <PocketDialog
        visible={Boolean(deleteSpaceTarget)}
        onDismiss={() => setDeleteSpaceTarget(null)}
        title={deleteSpaceTarget ? `关闭空间「${deleteSpaceTarget.name}」？` : ""}
        body={deleteSpaceTarget ? describeMobileSpaceCloseBody(deleteSpaceTarget.count, hosts.length > 1 ? deleteSpaceTarget.hostName : undefined) : undefined}
        actions={[
          { label: "取消", tone: "ghost", onPress: () => setDeleteSpaceTarget(null) },
          {
            label: "关闭空间",
            tone: "danger",
            onPress: () => {
              const tgt = deleteSpaceTarget;
              if (!tgt) return;
              void runNonBlockingMobileSpaceDelete({
                target: tgt,
                scopeToken: closingSpaceVer,
                hostAgents: allAgents(agentsByHost).filter((a) => a.deviceId === tgt.host), agentKeys: allAgents(agentsByHost).filter((a) => a.deviceId === tgt.host && resolveMobileAgentSpace(a, qc.getQueryData<{ spaces?: readonly SpaceInfoLike[] }>(["spaces.list", tgt.host])?.spaces) === tgt.name).map((a) => a.key),
                expectedAgentKeys: tgt.expectedAgentKeys,
                getCurrentSpaces: () => qc.getQueryData<{ spaces?: readonly SpaceInfoLike[] }>(["spaces.list", tgt.host])?.spaces,
                callRpc: (h, method, params) => call(h, method as never, params as never),
                dismissDialog: () => setDeleteSpaceTarget(null),
                onConfirmed: ({ hasSuccessor }) => { if (shouldClearMobileSpaceFilterOnConfirm(closingSpaceVer, tgt.host, tgt.name, hasSuccessor)) setProjectScope(null); },
                onSpacesVerified: (spaces) => { qc.setQueryData?.(["spaces.list", tgt.host], (prev: { spaces?: readonly SpaceInfoLike[] } | undefined) => ({ ...(prev && typeof prev === "object" ? prev : {}), spaces })); },
                onRefresh: () => { qc.invalidateQueries({ queryKey: ["spaces.list", tgt.host] }); pingNow(); },
                onToast: setToast,
              });
            }, },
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
  queuePillOverlay: { position: "absolute", top: 4, left: 0, right: 0, zIndex: 10 },
  condensedAttentionBar: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 40, paddingHorizontal: 12, paddingVertical: 8, borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, shadowRadius: 8, shadowOffset: { width: 0, height: 2 } },
});
