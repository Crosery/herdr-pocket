import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Keyboard, Pressable, RefreshControl, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useIsFocused, useLocalSearchParams, useNavigation } from "expo-router";
import { FlashList, type ListRenderItem } from "@shopify/flash-list";
import * as Clipboard from "expo-clipboard";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { useQueryClient } from "@tanstack/react-query";
import type { Agent, AgentStatus, Device } from "@herdr-pocket/protocol";
import { AgentRow, ConnectionBanner, openAgent, SpaceBadge } from "../../components/agents";
import { AgentsHubHeaderBar } from "../../components/AgentsHubHeaderBar";
import { countsLine } from "../../components/AgentsHubStatusDots";
import { MobileQuickSessionStrip } from "../../components/MobileQuickSessionStrip";
import { MobileAgentsFilterStrip, MobileSpaceDirectoryBar } from "../../components/MobileAgentsFilterStrip";
import { MobileProjectPickerSheet } from "../../components/MobileProjectPickerSheet";
import { EmptyState, HarnessAvatar, IconTile, PageBackground, PocketToast } from "../../components/ui";
import * as PocketModule from "../../components/pocket";
import { PocketActionSheet, PocketDialog, PocketSearch, type SheetAction } from "../../components/pocket";
import { CuteIcon } from "../../components/icons";
import { Sidebar, useSidebar } from "../../components/Sidebar";
import { ExperimentalSessionsHub } from "../../components/experimental/ExperimentalSessionsHub";
import { useInboxSnapshot } from "../../components/experimental/useSessionInbox";
import { releaseAgentOpenGuard } from "../../lib/mobileNavGuard";
import { mobileRouter } from "../../lib/routerReadiness";
import { useSafeWindowDimensions } from "../../lib/safeWindowDimensions";
import { CreateAgentSheet, type CreateTarget } from "../../components/CreateAgentSheet";
import { MobileSmartSearchResults, useMobileSmartSearch } from "../../components/MobileSmartSearchResults";
import {
  buildClassicAgentSpaceGroups, buildClassicAgentStatusSections, buildMobileProjectDirectory,
  collectDuplicateSpaceNames, computeNextAgentFoldState, formatActiveSpaceScopeLabel, isAgentCompleted,
  matchesActiveSpaceScope, matchesProjectSummaryItem, MOBILE_SPACE_AUTO_FOLD_MIN_SPACES, shouldShowRowDeviceName,
  type ActiveSpaceScope, type ClassicSpaceGroup, type ClassicStatusSection,
} from "../../lib/mobileProjectLocator";
import { usePersistedMobileQuickFilter, usePersistedMobileSpaceScope } from "../../lib/usePersistedMobileScope";
import { allAgents, useLive, useSettings } from "../../lib/store";
import { recordPhoneProjectVisit } from "../../lib/mobilePhoneSessionActivity";
import { buildMobileQuickSessions, isAgentStatusGroupFolded, matchesMobileAgentQuickFilter, type MobileAgentQuickFilter, type QuickSessionItem } from "../../lib/mobileQuickSessions";
import { useSyncedUiState } from "../../lib/uiStateSync";
import { agentTitle, canUseMobileChatUi } from "../../lib/format";
import { horizontalPad } from "../../lib/layoutMetrics";
import { call, pingNow } from "../../lib/relay";
import {
  buildMobileSidebarSpaceHosts, createMobileCloseScope, describeMobileSpaceCloseBody,
  getMobileSpaceClosingVersion, isMobileAgentHiddenBySpaceClose, mobileSpacesCacheSig,
  observeMobileSpaceFilter, resolveAuthoritativeSpaceId, resolveMobileAgentSpace,
  runNonBlockingMobileSpaceDelete, shouldClearMobileSpaceFilterOnConfirm, subscribeMobileSpaceClosing,
  type SpaceInfoLike,
} from "../../lib/mobileSpaceDelete";
import { useClassicAgentsScrollRestore } from "../../components/useClassicAgentsScrollRestore";
import { CHAT_SCROLL_EVENT_THROTTLE_MS } from "../../lib/mobileScrollStability";
import { usePalette } from "../../theme/theme";
import { agentStatusLabel, effectiveAgentStatus, fonts, radius, space, statusColors } from "../../theme/tokens";
const EMPTY_AGENT_KEYS: readonly string[] = [];

type StatusSection = ClassicStatusSection;
type SpaceGroup = ClassicSpaceGroup;
type AgentListRow =
  | { kind: "header"; key: string; section: StatusSection }
  | {
      kind: "host";
      key: string;
      host: Device;
      fold: string;
      folded: boolean;
      count: number;
      spaceCount: number;
      counts: Record<AgentStatus, number>;
    }
  | { kind: "space"; key: string; group: SpaceGroup }
  | { kind: "agent"; key: string; agent: Agent; lastInSection: boolean; inSpace: boolean };

const noopSubscribe = () => () => {};

/**
 * A number that changes once a minute while this tab is focused: rows re-render for their
 * "N 分钟前" even when their agent did not change, and read a fresh timestamp immediately on return.
 */
const minuteNow = () => Math.floor(Date.now() / 60_000);
function onMinute(changed: () => void): () => void {
  const t = setInterval(changed, 15_000);
  return () => clearInterval(t);
}
function useMinute(active: boolean): number {
  return useSyncExternalStore(active ? onMinute : noopSubscribe, minuteNow);
}

function StatusDots({ counts }: { counts: Record<AgentStatus, number> }) {
  const p = usePalette();
  const shown = (["blocked", "working", "done"] as const).filter((s) => counts[s] > 0);
  if (!shown.length) return null;
  return (
    <View style={{ flexDirection: "row", gap: 4 }}>
      {shown.map((s) => {
        const c = statusColors(s, p);
        const dot = s === "blocked" ? p.almaDotBlocked : s === "working" ? p.almaDotWorking : p.accentText;
        return (
          <View key={s} style={{ flexDirection: "row", alignItems: "center", gap: 3, backgroundColor: p.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider, borderRadius: radius.pill, paddingHorizontal: 6, paddingVertical: 1 }}>
            <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: dot }} />
            <Text style={{ color: s === "done" ? p.accentText : s === "working" ? p.almaWorkingText : c.fg, fontFamily: fonts.monoBold, fontSize: 11 }}>{counts[s]}</Text>
          </View>
        );
      })}
    </View>
  );
}

export default function AgentsHub() {
  const mobileUiV3 = useSettings((s) => s.mobileUiV3);
  if (mobileUiV3) return <ExperimentalSessionsHub />;
  return <ClassicAgentsHub />;
}

function ClassicAgentsHub() {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const { host } = useLocalSearchParams<{ host?: string }>();
  const link = useLive((s) => s.link);
  const hasSnapshot = useLive((s) => s.hasSnapshot);
  const showShellsDefault = useSettings((s) => s.showShells);
  const [showShells, setShowShells] = useState(showShellsDefault);
  const { agentsByHost, devices } = useInboxSnapshot(showShells);
  const hostFilterSaved = useSettings((s) => s.hostFilter);
  const savedSpaceScope = useSettings((s) => s.activeSpaceScope);
  const savedQuickFilter = useSettings((s) => s.agentQuickFilter);
  const foldedGroups = useSettings((s) => s.foldedGroups);
  const recentAgentKeys = useSettings((s) => s.recentAgentKeys) ?? EMPTY_AGENT_KEYS;
  const pinnedAgentKeys = useSettings((s) => s.pinnedAgentKeys) ?? EMPTY_AGENT_KEYS;
  const remoteFocusAgentKey = useSyncedUiState((s) => s.pendingRemoteFocus?.selectedAgentKey ?? null);
  const grouping = useSettings((s) => s.agentGrouping) ?? "status";
  const setSettings = useSettings((s) => s.set);
  const sidebar = useSidebar();
  const focused = useIsFocused();
  const navigation = useNavigation();
  // The sidebar is a full-height overlay: hide the tab bar while it is open.
  useEffect(() => {
    navigation.setOptions({
      tabBarStyle: {
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: p.divider,
        backgroundColor: p.surface,
        elevation: 0,
        display: sidebar.open ? "none" : "flex",
      },
    });
  }, [navigation, sidebar.open, p.surface, p.divider]);

  const persistQuickFilter = useCallback((agentQuickFilter: MobileAgentQuickFilter) => setSettings({ agentQuickFilter }), [setSettings]);
  const persistSpaceScope = useCallback((activeSpaceScope: ActiveSpaceScope | null) => setSettings({ activeSpaceScope }), [setSettings]);
  const [filter, setFilter] = usePersistedMobileQuickFilter({ savedFilter: savedQuickFilter, persist: persistQuickFilter });
  const [manuallyExpandedGroups, setManuallyExpandedGroups] = useState<ReadonlySet<string>>(() => new Set());
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  useEffect(() => { if (focused) releaseAgentOpenGuard(); }, [focused]);
  const [create, setCreate] = useState<CreateTarget | null>(null);
  const [menu, setMenu] = useState<Agent | null>(null);
  const [deleteSpaceTarget, setDeleteSpaceTarget] = useState<{ host: string; hostName?: string; spaceId?: string; name: string; count: number; expectedAgentKeys?: readonly string[] } | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const qc = useQueryClient();

  // "Show this computer" from the devices tab arrives as ?host=; store it as the remembered choice.
  useEffect(() => {
    if (host) {
      setSettings({ hostFilter: host });
      mobileRouter.setParams({ host: undefined });
    }
  }, [host, setSettings]);

  const hosts = useMemo(() => {
    const list = Object.values(devices).filter((d) => d.kind === "host");
    for (const id of Object.keys(agentsByHost)) {
      if (!devices[id]) list.push({ id, name: id, kind: "host", online: false, createdAt: 0, lastSeenAt: 0 });
    }
    return list.sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  }, [devices, agentsByHost]);
  const hostFilter = hostFilterSaved && hosts.some((h) => h.id === hostFilterSaved) ? hostFilterSaved : null;
  const isOnline = useCallback((a: Agent) => devices[a.deviceId]?.online ?? false, [devices]);

  const closeScope = useMemo(() => createMobileCloseScope("classic", qc), [qc]);
  const closingSpaceVersion = (() => {
    const ver = useSyncExternalStore(subscribeMobileSpaceClosing, getMobileSpaceClosingVersion, getMobileSpaceClosingVersion);
    return `${closeScope}:${ver}:${mobileSpacesCacheSig(hosts, (id) => qc?.getQueryData?.<{ spaces?: readonly SpaceInfoLike[] }>(["spaces.list", id])?.spaces)}`;
  })();
  const resolveAgentSpace = useCallback(
    (a: Agent) => resolveMobileAgentSpace(a, qc?.getQueryData?.<{ spaces?: readonly SpaceInfoLike[] }>(["spaces.list", a.deviceId])?.spaces),
    [qc, closingSpaceVersion],
  );
  const all = useMemo(() => {
    return allAgents(agentsByHost).filter((a) => {
      if (!showShells && a.isShell) return false;
      const cached = qc?.getQueryData?.<{ spaces?: readonly SpaceInfoLike[] }>(["spaces.list", a.deviceId]);
      const spName = resolveMobileAgentSpace(a, cached?.spaces);
      if (!spName) return true;
      return !isMobileAgentHiddenBySpaceClose(a, spName, resolveAuthoritativeSpaceId(cached?.spaces, spName), closingSpaceVersion);
    });
  }, [agentsByHost, closingSpaceVersion, qc, showShells]);
  const hostCounts = useMemo(() => {
    const m: Record<string, number> = {};
    for (const a of all) m[a.deviceId] = (m[a.deviceId] ?? 0) + 1;
    return m;
  }, [all]);
  const hostBlockedCounts = useMemo(() => {
    const m: Record<string, number> = {};
    for (const a of all) {
      if (isOnline(a) && effectiveAgentStatus(a) === "blocked") {
        m[a.deviceId] = (m[a.deviceId] ?? 0) + 1;
      }
    }
    return m;
  }, [all, isOnline]);
  const onHost = useMemo(() => all.filter((a) => !hostFilter || a.deviceId === hostFilter), [all, hostFilter]);
  const duplicateSpaceNames = useMemo(() => collectDuplicateSpaceNames(all, resolveAgentSpace), [all, resolveAgentSpace]);
  const projectDirectory = useMemo(
    () => buildMobileProjectDirectory(onHost, devices, isOnline, resolveAgentSpace),
    [devices, isOnline, onHost, resolveAgentSpace],
  );
  const spaces = useMemo<Array<[string, number]>>(() => {
    const totals = new Map<string, number>();
    for (const proj of projectDirectory) totals.set(proj.name, (totals.get(proj.name) ?? 0) + proj.count);
    return [...totals.entries()];
  }, [projectDirectory]);
  const { activeScope, setScope: setPersistedSpaceScope } = usePersistedMobileSpaceScope({
    savedScope: savedSpaceScope,
    directory: projectDirectory,
    hostFilter,
    snapshotReady: hasSnapshot !== false && hosts.length > 0,
    persist: persistSpaceScope,
  });
  const activeSpace = activeScope?.space ?? null;
  observeMobileSpaceFilter(closeScope, activeSpace, hostFilter);
  const setSpaceFilter = useCallback((next: ActiveSpaceScope | null) => {
    if (next?.space && next.space !== activeSpace) recordPhoneProjectVisit(next.space);
    setPersistedSpaceScope(next);
  }, [activeSpace, setPersistedSpaceScope]);
  const activeSpaceLabel = useMemo(
    () => formatActiveSpaceScopeLabel(activeScope, devices, duplicateSpaceNames),
    [activeScope, devices, duplicateSpaceNames],
  );
  const activeProjectCount = useMemo(
    () => (activeScope ? projectDirectory.find((proj) => matchesProjectSummaryItem(proj, activeScope))?.count : undefined),
    [activeScope, projectDirectory],
  );
  const inScope = useMemo(
    () => onHost.filter((a) => matchesActiveSpaceScope(a, activeScope, resolveAgentSpace)),
    [activeScope, onHost, resolveAgentSpace],
  );

  const counts = useMemo(() => {
    const c: Record<AgentStatus, number> = { blocked: 0, working: 0, done: 0, idle: 0, unknown: 0 };
    for (const a of inScope) {
      if (!isOnline(a)) continue;
      const st = effectiveAgentStatus(a);
      if (st === "blocked" || st === "working") c[st]++;
      else if (isAgentCompleted(a, true)) c.done++;
      else c[st]++;
    }
    return c;
  }, [inScope, isOnline]);
  const activeCount = counts.blocked + counts.working;

  const q = query.trim().toLowerCase();
  const inSearch = Boolean(q);
  const searchScopeAgents = useMemo(
    () =>
      !filter
        ? inScope
        : inScope.filter((a) => matchesMobileAgentQuickFilter(a, isOnline(a), filter)),
    [filter, inScope, isOnline],
  );
  const smartSearch = useMobileSmartSearch({
    query,
    agents: searchScopeAgents,
    devices,
    hosts,
    hostFilter,
    activeSpace,
    statusFilter: filter === "active" ? null : filter,
    isOnline,
  });
  const match = useCallback(
    (a: Agent) => !q || [agentTitle(a), resolveAgentSpace(a), a.harness, a.where, a.cwd, a.preview].some((s) => s?.toLowerCase().includes(q)),
    [q],
  );
  // A search or a picked status always shows what it found; folding is for browsing.
  const canFold = !q && !filter;
  const shown = useCallback(
    (a: Agent) => {
      if (!match(a)) return false;
      return matchesMobileAgentQuickFilter(a, isOnline(a), filter);
    },
    [filter, isOnline, match],
  );

  const shownAgents = useMemo(() => inScope.filter(shown), [inScope, shown]);

  const sections = useMemo<StatusSection[]>(() => {
    if (grouping !== "status") return [];
    return buildClassicAgentStatusSections({
      agents: shownAgents,
      totalInScope: inScope.length,
      activeCount,
      canFold,
      isOnline,
      isFolded: (groupKey) =>
        isAgentStatusGroupFolded({
          groupKey,
          canFold,
          totalInScope: inScope.length,
          activeCount,
          explicitlyFoldedGroups: foldedGroups,
          manuallyExpandedGroups,
        }),
    });
  }, [activeCount, canFold, foldedGroups, grouping, inScope.length, isOnline, manuallyExpandedGroups, shownAgents]);

  const blockedSectionBottomEstimate = useMemo(() => {
    if (grouping !== "status" || counts.blocked <= 0 || inSearch) return null;
    const sec = sections.find((s) => s.key === "blocked");
    return sec && !sec.folded && sec.data.length > 0 ? 48 + sec.data.length * 74 : null;
  }, [counts.blocked, grouping, inSearch, sections]);
  const classicScroll = useClassicAgentsScrollRestore<AgentListRow>({ inSearch, blockedCount: counts.blocked, blockedSectionBottomEstimate });

  /** Computer → space groups, each sorted by urgency with auto-fold for 6+ projects / 15+ sessions. */
  const spaceGroups = useMemo(() => {
    if (grouping !== "space") return [];
    return buildClassicAgentSpaceGroups({
      agents: shownAgents,
      hosts,
      canFold,
      explicitlyFoldedGroups: foldedGroups,
      manuallyExpandedSpaceFolds: manuallyExpandedGroups,
      getSpaceName: (a) => resolveMobileAgentSpace(a, qc?.getQueryData?.<{ spaces?: readonly SpaceInfoLike[] }>(["spaces.list", a.deviceId])?.spaces),
    });
  }, [canFold, closingSpaceVersion, foldedGroups, grouping, hosts, manuallyExpandedGroups, qc, shownAgents]);

  const allSpaceFoldKeys = useMemo(() => spaceGroups.flatMap((h) => h.groups.map((g) => g.fold)), [spaceGroups]);
  const allSpacesFolded = useMemo(
    () => allSpaceFoldKeys.length > 0 && spaceGroups.every((h) => h.groups.every((g) => g.folded)),
    [allSpaceFoldKeys.length, spaceGroups],
  );
  const foldedKeySet = useMemo(() => {
    const s = new Set<string>();
    for (const sec of sections) if (sec.folded) s.add(sec.key);
    for (const h of spaceGroups) {
      if (h.folded) s.add(h.fold);
      for (const g of h.groups) if (g.folded) s.add(g.fold);
    }
    return s;
  }, [sections, spaceGroups]);

  const multiHost = hosts.length > 1 && !hostFilter;

  const rows = useMemo<AgentListRow[]>(() => {
    const out: AgentListRow[] = [];
    if (grouping === "status") {
      for (const s of sections) {
        out.push({ kind: "header", key: `h:${s.key}`, section: s });
        s.data.forEach((agent, i) => out.push({ kind: "agent", key: agent.key, agent, lastInSection: i === s.data.length - 1, inSpace: false }));
      }
      return out;
    }
    for (const h of spaceGroups) {
      if (multiHost) {
        out.push({
          kind: "host",
          key: `c:${h.host.id}`,
          host: h.host,
          fold: h.fold,
          folded: h.folded,
          count: h.count,
          spaceCount: h.groups.length,
          counts: h.counts,
        });
      }
      if (multiHost && h.folded) continue;
      for (const g of h.groups) {
        out.push({ kind: "space", key: `s:${g.fold}`, group: g });
        g.data.forEach((agent, i) => out.push({ kind: "agent", key: agent.key, agent, lastInSection: i === g.data.length - 1, inSpace: true }));
      }
    }
    return out;
  }, [grouping, multiHost, sections, spaceGroups]);

  const toggleFold = useCallback(
    (key: string) => {
      const next = computeNextAgentFoldState({
        key,
        currentlyFolded: foldedKeySet.has(key),
        explicitlyFoldedGroups: foldedGroups,
        manuallyExpandedGroups,
      });
      setSettings({ foldedGroups: next.foldedGroups });
      setManuallyExpandedGroups(next.manuallyExpandedGroups);
    },
    [foldedGroups, foldedKeySet, manuallyExpandedGroups, setSettings],
  );
  const toggleCollapseAllSpaces = useCallback(() => {
    if (allSpacesFolded) {
      setSettings({ foldedGroups: foldedGroups.filter((k) => !k.startsWith("space:")) });
      setManuallyExpandedGroups((prev) => new Set([...prev].filter((k) => !k.startsWith("space:"))));
    } else {
      const next = new Set(foldedGroups);
      for (const k of allSpaceFoldKeys) next.add(k);
      setSettings({ foldedGroups: [...next] });
      setManuallyExpandedGroups((prev) => new Set([...prev].filter((k) => !k.startsWith("space:"))));
    }
  }, [allSpaceFoldKeys, allSpacesFolded, foldedGroups, setSettings]);

  const quickSessions = useMemo(
    () =>
      buildMobileQuickSessions({
        agentsByHost,
        devices,
        recentAgentKeys,
        pinnedAgentKeys,
        remoteFocusAgentKey,
        showShells,
        getSpaces: (id) => qc?.getQueryData?.<{ spaces?: readonly SpaceInfoLike[] }>(["spaces.list", id])?.spaces,
        scopeToken: closingSpaceVersion,
      }),
    [agentsByHost, closingSpaceVersion, devices, pinnedAgentKeys, qc, recentAgentKeys, remoteFocusAgentKey, showShells],
  );
  const handleOpenQuickSession = useCallback((item: QuickSessionItem) => {
    openAgent(item.key, item.agent.isShell ? "terminal" : "chat");
  }, []);
  const handleLongPressQuickSession = useCallback((item: QuickSessionItem) => {
    setMenu(item.agent);
  }, []);

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    pingNow();
    setTimeout(() => setRefreshing(false), 700);
  }, []);

  const openMenu = useCallback((a: Agent) => setMenu(a), []);
  const minute = useMinute(focused);
  const renderRow = useCallback<ListRenderItem<AgentListRow>>(
    ({ item }) => {
      if (item.kind === "header") {
        const { section } = item;
        return (
          <Pressable
            disabled={!canFold}
            accessibilityRole={canFold ? "button" : "header"}
            accessibilityState={canFold ? { expanded: !section.folded } : undefined}
            accessibilityLabel={`${section.title} ${section.count} 个${canFold ? `，点按${section.folded ? "展开" : "收起"}` : ""}`}
            onPress={() => toggleFold(section.key)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: space.xs,
              minHeight: 38,
              marginTop: space.md,
              paddingHorizontal: space.xs,
              paddingBottom: 6,
              borderBottomWidth: StyleSheet.hairlineWidth,
              borderBottomColor: p.divider,
              backgroundColor: pressed ? p.surface2 : "transparent",
            })}
          >
            <Text style={{ fontFamily: fonts.bodySemi, color: p.muted, fontSize: 12.5, letterSpacing: 0.2 }}>
              {section.title}
            </Text>
            <Text style={{ flex: 1, fontFamily: fonts.mono, color: p.faint, fontSize: 12 }}>{section.count}</Text>
            {canFold ? <CuteIcon name={section.folded ? "chevronRight" : "chevronDown"} size={16} color={p.faint} strokeWidth={2} /> : null}
          </Pressable>
        );
      }
      if (item.kind === "host") {
        const { host: h } = item;
        const summary = countsLine(item.counts);
        return (
          <Pressable
            disabled={!canFold}
            accessibilityRole={canFold ? "button" : "header"}
            accessibilityState={canFold ? { expanded: !item.folded } : undefined}
            accessibilityLabel={`${h.name}，${h.online ? "在线" : "离线"}，${item.spaceCount} 个空间，${item.count} 个 agent${summary ? `，${summary}` : ""}${canFold ? `，点按${item.folded ? "展开" : "收起"}` : ""}`}
            onPress={() => toggleFold(item.fold)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: space.sm,
              minHeight: 42,
              marginTop: space.md,
              paddingHorizontal: space.xs,
              paddingBottom: 6,
              borderBottomWidth: StyleSheet.hairlineWidth,
              borderBottomColor: p.divider,
              backgroundColor: pressed ? p.surface2 : "transparent",
              opacity: h.online ? 1 : 0.72,
            })}
          >
            <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 7, overflow: "hidden" }}>
              <View style={{ width: 7, height: 7, borderRadius: 4, flexShrink: 0, backgroundColor: h.online ? p.ink : p.faint }} />
              <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, fontFamily: fonts.bodyBold, fontSize: 14.5, color: p.ink }}>
                {h.name}
              </Text>
              <Text numberOfLines={1} style={{ flexShrink: 0, color: p.faint, fontFamily: fonts.mono, fontSize: 11.5 }}>
                {h.online ? `${item.spaceCount} 空间 · ${item.count}` : `离线 · ${item.count}`}
              </Text>
            </View>
            <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", gap: space.xs }}>
              <StatusDots counts={item.counts} />
              {canFold ? <CuteIcon name={item.folded ? "chevronRight" : "chevronDown"} size={16} color={p.faint} strokeWidth={2} /> : null}
            </View>
          </Pressable>
        );
      }
      if (item.kind === "space") {
        const g = item.group;
        const name = g.space ?? "未分空间";
        const summary = countsLine(g.counts);
        return (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space.xs,
              marginTop: space.sm,
              borderBottomWidth: StyleSheet.hairlineWidth,
              borderBottomColor: p.divider,
              paddingBottom: 4,
            }}
          >
            <Pressable
              disabled={!canFold}
              accessibilityRole={canFold ? "button" : "header"}
              accessibilityState={canFold ? { expanded: !g.folded } : undefined}
              accessibilityLabel={`空间 ${name}，${g.total} 个${summary ? `，${summary}` : ""}${canFold ? `，点按${g.folded ? "展开" : "收起"}` : ""}`}
              onPress={() => toggleFold(g.fold)}
              style={({ pressed }) => ({
                flex: 1,
                minWidth: 0,
                flexDirection: "row",
                alignItems: "center",
                gap: space.sm,
                minHeight: 38,
                paddingHorizontal: space.xs,
                borderRadius: radius.xs,
                backgroundColor: pressed ? p.surface2 : "transparent",
                opacity: g.offline ? 0.68 : 1,
              })}
            >
              <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.sm, overflow: "hidden" }}>
                {g.space ? <SpaceBadge name={g.space} size={20} /> : <MaterialCommunityIcons name="console" size={16} color={p.muted} />}
                <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, fontFamily: fonts.bodySemi, color: p.ink, fontSize: 13.5 }}>
                  {name}
                </Text>
                <Text style={{ flexShrink: 0, color: p.faint, fontFamily: fonts.mono, fontSize: 12 }}>{g.total}</Text>
              </View>
              <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", gap: space.xs }}>
                <StatusDots counts={g.counts} />
                {canFold ? <CuteIcon name={g.folded ? "chevronRight" : "chevronDown"} size={16} color={p.faint} strokeWidth={2} /> : null}
              </View>
            </Pressable>
            {g.offline ? null : (
              <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", gap: 2 }}>
                {g.space ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`关闭空间 ${g.space}`}
                    onPress={() => {
                      const cached = qc.getQueryData<{ spaces?: readonly SpaceInfoLike[] }>(["spaces.list", g.host]);
                      const catId = resolveAuthoritativeSpaceId(cached?.spaces, g.space!);
                      const hostAgents = allAgents(agentsByHost).filter((a) => a.deviceId === g.host && resolveMobileAgentSpace(a, cached?.spaces) === g.space! && !isMobileAgentHiddenBySpaceClose(a, g.space!, catId, closingSpaceVersion));
                      setDeleteSpaceTarget({ host: g.host, hostName: devices[g.host]?.name, spaceId: resolveAuthoritativeSpaceId(cached?.spaces, g.space!, hostAgents), name: g.space!, count: hostAgents.length, expectedAgentKeys: hostAgents.map((a) => a.key) });
                    }}
                    hitSlop={6}
                    style={({ pressed }) => ({
                      width: 32,
                      height: 32,
                      borderRadius: 16,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: pressed ? p.surface3 : "transparent",
                    })}
                  >
                    <MaterialCommunityIcons name="trash-can-outline" size={15} color={p.faint} />
                  </Pressable>
                ) : null}
                <IconTile
                  icon="plus"
                  tone="plain"
                  size={30}
                  iconSize={15}
                  onPress={() => setCreate({ host: g.host, spaceName: g.space })}
                  a11y={g.space ? `在空间 ${g.space} 新建 agent` : "在这台电脑上新建 agent"}
                />
              </View>
            )}
          </View>
        );
      }
      return (
        <AgentRow
          agent={item.agent}
          offline={!isOnline(item.agent)}
          deviceName={
            shouldShowRowDeviceName({
              agent: item.agent,
              hostCount: hosts.length,
              hostFilter,
              activeScope,
              duplicateSpaceNames,
              inSpace: item.inSpace,
            })
              ? devices[item.agent.deviceId]?.name
              : undefined
          }
          minute={minute}
          plainTitle={item.inSpace}
          lastInSection={item.lastInSection}
          onLongPress={openMenu}
        />
      );
    },
    [activeScope, agentsByHost, canFold, closingSpaceVersion, devices, duplicateSpaceNames, hostFilter, hosts.length, isOnline, minute, openMenu, p, qc, toggleFold],
  );
  const rowKey = useCallback((r: AgentListRow) => r.key, []);
  const rowType = useCallback((r: AgentListRow) => r.kind, []);

  const scopeTitle = hostFilter ? devices[hostFilter]?.name ?? hostFilter : "Agents";

  const empty =
    link !== "online" ? (
      <EmptyState mood="sleepy" title="还在连服务器" body="连上以后，各台电脑上的 Agent 会出现在这里。" />
    ) : hosts.length === 0 ? (
      <EmptyState mood="sleepy" title="还没有电脑加入" body="在电脑上运行 atma up（兼容运行 hrp up），再到“设备”页点“扫一扫”扫它显示的二维码。" />
    ) : (
      <EmptyState
        mood="sleepy"
        title={filter || activeSpace || q ? "这里空空的" : "还没有 Agent"}
        body={filter || activeSpace || q ? "换个空间或关键词试试。" : "点右上角的“+”开一个。"}
      />
    );

  const menuSpace = menu ? resolveMobileAgentSpace(menu, qc?.getQueryData?.<{ spaces?: readonly SpaceInfoLike[] }>(["spaces.list", menu.deviceId])?.spaces) : null;
  const menuOnline = menu ? isOnline(menu) : false;
  const menuPinned = menu ? pinnedAgentKeys.includes(menu.key) : false;
  const menuActions: SheetAction[] = menu
    ? [
        ...(canUseMobileChatUi(menu)
          ? [{ key: "chat", label: "打开对话", icon: "chat-processing-outline" as const, onPress: () => openAgent(menu.key, "chat") }]
          : []),
        { key: "term", label: "看终端", icon: "console", onPress: () => openAgent(menu.key, "terminal") },
        {
          key: "pin",
          label: menuPinned ? "取消置顶" : "置顶会话",
          icon: menuPinned ? "pin-off" : "pin",
          onPress: () => {
            useSettings.getState().togglePinnedAgentKey?.(menu.key);
            setToast(menuPinned ? "已取消置顶" : "已置顶到快捷栏");
          },
        },
        {
          key: "new",
          label: menuSpace ? `在「${menuSpace}」再开一个` : "在这台电脑上再开一个",
          sub: menuOnline ? undefined : "电脑离线",
          icon: "plus-circle-outline",
          disabled: !menuOnline,
          onPress: () => setCreate({ host: menu.deviceId, spaceName: menuSpace, folder: menu.cwd }),
        },
        {
          key: "copy",
          label: "复制文件夹路径",
          sub: menu.cwd ?? "没有记录文件夹",
          icon: "content-copy",
          disabled: !menu.cwd,
          onPress: () => {
            void Clipboard.setStringAsync(menu.cwd ?? "").then(() => setToast("路径已复制"));
          },
        },
      ]
    : [];

  const { width: viewportWidth } = useSafeWindowDimensions();
  const compactHeader = viewportWidth <= 360;
  const padLeft = horizontalPad(compactHeader ? 12 : space.lg, insets.left);
  const padRight = horizontalPad(compactHeader ? 12 : space.lg, insets.right);

  return (
    <PageBackground>
      <View style={{ paddingTop: insets.top + space.xs }}>
        <ConnectionBanner />
      </View>

      <AgentsHubHeaderBar
        scopeTitle={scopeTitle}
        count={onHost.length}
        compact={compactHeader}
        padLeft={padLeft}
        padRight={padRight}
        searching={searching}
        hasQuery={Boolean(query)}
        grouping={grouping}
        showShells={showShells}
        activeSpace={activeSpace}
        onOpenSidebar={sidebar.show}
        onToggleSearch={() => {
          setSearching((v) => {
            if (v) setQuery("");
            return !v;
          });
        }}
        onToggleGrouping={() => setSettings({ agentGrouping: grouping === "status" ? "space" : "status" })}
        onToggleShells={() => setShowShells((v) => !v)}
        onCreate={() => setCreate({ host: activeScope?.deviceId ?? hostFilter, spaceName: activeSpace })}
      />

      {/* Top-anchored expandable search bar (never occluded by keyboard) */}
      {searching ? (
        <View
          style={{
            paddingLeft: padLeft,
            paddingRight: padRight,
            paddingTop: 2,
            paddingBottom: space.xs,
            flexDirection: "row",
            alignItems: "center",
            gap: space.xs,
          }}
        >
          <PocketSearch
            autoFocus
            value={query}
            onChangeText={setQuery}
            placeholder="搜索空间、标题或消息内容..."
            style={{ flex: 1, minHeight: 40 }}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="取消搜索"
            onPress={() => {
              setQuery("");
              setSearching(false);
            }}
            hitSlop={6}
            style={({ pressed }) => ({
              paddingHorizontal: 8,
              minHeight: 36,
              justifyContent: "center",
              opacity: pressed ? 0.6 : 1,
            })}
          >
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13.5, color: p.muted }}>取消</Text>
          </Pressable>
        </View>
      ) : null}

      {/* 1-tap quick-resume capsules + horizontal filter/space/host strip */}
      {!searching && !q ? (
        <>
          <MobileQuickSessionStrip
            items={quickSessions}
            palette={p}
            padLeft={padLeft}
            padRight={padRight}
            onOpen={handleOpenQuickSession}
            onLongPress={handleLongPressQuickSession}
          />
          <MobileAgentsFilterStrip
            palette={p}
            padLeft={padLeft}
            padRight={padRight}
            totalCount={onHost.length}
            activeCount={activeCount}
            blockedCount={counts.blocked}
            doneCount={counts.done}
            projectCount={projectDirectory.length}
            activeProjectCount={activeProjectCount}
            filter={filter}
            activeSpace={activeScope}
            activeSpaceLabel={activeSpaceLabel}
            spacePills={projectDirectory}
            hosts={hosts}
            hostFilter={hostFilter}
            onSelectFilter={setFilter}
            onSelectSpace={setSpaceFilter}
            onSelectHost={(id) => setSettings({ hostFilter: id })}
            onOpenProjectPicker={() => setProjectPickerOpen(true)}
          />
          {grouping === "space" && canFold && allSpaceFoldKeys.length >= MOBILE_SPACE_AUTO_FOLD_MIN_SPACES ? (
            <MobileSpaceDirectoryBar
              palette={p}
              padLeft={padLeft}
              padRight={padRight}
              spaceCount={allSpaceFoldKeys.length}
              allFolded={allSpacesFolded}
              onToggleCollapseAll={toggleCollapseAllSpaces}
            />
          ) : null}
        </>
      ) : null}

      {q ? (
        <MobileSmartSearchResults
          scrollable
          results={smartSearch.results}
          deepLoading={smartSearch.deepLoading}
          deepError={smartSearch.deepError}
          agentByKey={smartSearch.agentByKey}
          agentBySessionKey={smartSearch.agentBySessionKey}
          multiHost={multiHost}
          padLeft={padLeft}
          padRight={padRight}
          bottomPad={space.xxl}
          onSelectSpace={(spaceName, deviceId) => {
            Keyboard.dismiss();
            if (hostFilter && hostFilter !== deviceId) setSettings({ hostFilter: deviceId });
            setSpaceFilter({ space: spaceName, deviceId: duplicateSpaceNames.has(spaceName) ? deviceId : null });
            setQuery("");
            setSearching(false);
          }}
          onOpenAgent={(agent) => openAgent(agent.key, agent.isShell ? "terminal" : "chat")}
          onOpenMessageAgent={(agent, search) => openAgent(agent.key, "chat", search)}
          onArchivedHit={(hit, reason) => {
            Keyboard.dismiss();
            setToast(reason ?? `历史会话「${hit.title || hit.sessionKey}」当前未在运行中`);
          }}
        />
      ) : (
        <View style={{ flex: 1, position: "relative" }}>
          <FlashList
            ref={classicScroll.listRef}
            data={rows}
            keyExtractor={rowKey}
            getItemType={rowType}
            renderItem={renderRow}
            ListEmptyComponent={empty}
            removeClippedSubviews={false}
            drawDistance={500}
            scrollEventThrottle={CHAT_SCROLL_EVENT_THROTTLE_MS}
            onScrollBeginDrag={classicScroll.onScrollBeginDrag}
            onScroll={classicScroll.onScroll}
            onContentSizeChange={classicScroll.onContentSizeChange}
            contentContainerStyle={{ paddingLeft: padLeft, paddingRight: padRight, paddingBottom: space.xl, paddingTop: 2 }}
            refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} colors={[p.primary]} />}
            keyboardShouldPersistTaps="handled"
          />
          {classicScroll.showNeedsYouPill && counts.blocked > 0 ? (
            <Pressable testID="classic-needs-you-pill" accessibilityRole="button" accessibilityLabel={`还有 ${counts.blocked} 个需要你，点击回到顶部查看`} onPress={classicScroll.scrollToTop} style={({ pressed }) => ({ position: "absolute", top: 6, left: padLeft, right: padRight, zIndex: 10, flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 12, paddingVertical: 8, borderRadius: radius.md, backgroundColor: pressed ? p.accentPressed : p.accentContainer, borderWidth: StyleSheet.hairlineWidth, borderColor: p.accentBorder })}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.accentText }}>{`需要你 · ${counts.blocked}`}</Text>
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.accentText }}>回到顶部</Text>
            </Pressable>
          ) : null}
        </View>
      )}

      <Sidebar
        s={sidebar}
        d={{
          hosts,
          hostCounts,
          hostBlockedCounts,
          allCount: all.length,
          hostFilter,
          onHost: (id) => setSettings({ hostFilter: id }),
          spaces,
          spaceHosts: buildMobileSidebarSpaceHosts(spaces, hosts, onHost, (a) => resolveMobileAgentSpace(a, qc?.getQueryData?.<{ spaces?: readonly SpaceInfoLike[] }>(["spaces.list", a.deviceId])?.spaces)),
          scopeCount: onHost.length,
          spaceFilter: activeSpace,
          onSpace: (name) => setSpaceFilter(name ? { space: name, deviceId: hostFilter } : null),
          onNewSpace: () => { sidebar.hide(); setCreate({ host: hostFilter, spaceName: null }); },
          onNewInSpace: (name, explicitHostId) => { sidebar.hide(); setCreate({ host: explicitHostId ?? hostFilter, spaceName: name }); },
          onDeleteSpace: (name, explicitHostId) => {
            sidebar.hide();
            const targetHost = explicitHostId ?? hostFilter ?? hosts.find((h) => onHost.some((a) => a.deviceId === h.id && resolveMobileAgentSpace(a, qc.getQueryData<{ spaces?: readonly SpaceInfoLike[] }>(["spaces.list", h.id])?.spaces) === name))?.id ?? hosts.find((h) => h.online)?.id;
            if (!targetHost) { setToast("找不到在线电脑，无法关闭空间"); return; }
            const cached = qc.getQueryData<{ spaces?: readonly SpaceInfoLike[] }>(["spaces.list", targetHost]);
            const catId = resolveAuthoritativeSpaceId(cached?.spaces, name);
            const matchAgents = allAgents(agentsByHost).filter((a) => a.deviceId === targetHost && resolveMobileAgentSpace(a, cached?.spaces) === name && !isMobileAgentHiddenBySpaceClose(a, name, catId, closingSpaceVersion));
            setDeleteSpaceTarget({ host: targetHost, hostName: devices[targetHost]?.name, spaceId: resolveAuthoritativeSpaceId(cached?.spaces, name, matchAgents), name, count: matchAgents.length, expectedAgentKeys: matchAgents.map((a) => a.key) });
          },
        }}
      />
      <PocketDialog
        visible={!!deleteSpaceTarget}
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
                scopeToken: closingSpaceVersion,
                hostAgents: allAgents(agentsByHost).filter((a) => a.deviceId === tgt.host),
                agentKeys: allAgents(agentsByHost).filter((a) => a.deviceId === tgt.host && resolveMobileAgentSpace(a, qc.getQueryData<{ spaces?: readonly SpaceInfoLike[] }>(["spaces.list", tgt.host])?.spaces) === tgt.name).map((a) => a.key),
                expectedAgentKeys: tgt.expectedAgentKeys,
                getCurrentSpaces: () => qc.getQueryData<{ spaces?: readonly SpaceInfoLike[] }>(["spaces.list", tgt.host])?.spaces,
                callRpc: (h, method, params) => call(h, method as never, params as never),
                dismissDialog: () => setDeleteSpaceTarget(null),
                onConfirmed: ({ hasSuccessor }) => {
                  if (shouldClearMobileSpaceFilterOnConfirm(closingSpaceVersion, tgt.host, tgt.name, hasSuccessor)) setSpaceFilter(null);
                },
                onSpacesVerified: (spaces) => {
                  qc.setQueryData?.(["spaces.list", tgt.host], (prev: { spaces?: readonly SpaceInfoLike[] } | undefined) => ({ ...(prev && typeof prev === "object" ? prev : {}), spaces }));
                },
                onRefresh: () => {
                  qc.invalidateQueries({ queryKey: ["spaces.list", tgt.host] });
                  pingNow();
                },
                onToast: setToast,
              });
            },
          },
        ]}
      />
      {menu ? (
        <PocketActionSheet
          visible
          onDismiss={() => setMenu(null)}
          title={agentTitle(menu)}
          sub={[menuSpace, devices[menu.deviceId]?.name, menuOnline ? agentStatusLabel(menu) : "电脑离线"].filter(Boolean).join(" · ")}
          lead={<HarnessAvatar harness={menu.harness} isShell={menu.isShell} size={40} />}
          actions={menuActions}
        />
      ) : null}
      {create ? <CreateAgentSheet visible onDismiss={() => setCreate(null)} target={create} hosts={hosts} /> : null}
      <MobileProjectPickerSheet
        visible={projectPickerOpen}
        onDismiss={() => setProjectPickerOpen(false)}
        palette={p}
        projects={projectDirectory}
        totalSessions={onHost.length}
        activeProject={activeScope}
        multiHost={multiHost}
        onSelectProject={setSpaceFilter}
        SheetComponent={PocketModule.PocketSheet}
        SearchComponent={PocketSearch}
      />
      <PocketToast visible={!!toast} message={toast} onDismiss={() => setToast(null)} bottom={space.lg} />
    </PageBackground>
  );
}
