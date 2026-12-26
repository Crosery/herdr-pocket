/**
 * Experimental Sessions Hub (Tab 1 `会话`) — multi-machine unified overview with
 * attention-first triage (`需要你` pinned top + floating `QueuePill`), inline host actions,
 * optional `协作助理` horizontal strip, persisted grouping/folding, and `space.delete` (`spaceId` + `spaceName`).
 *
 * Uses narrowed primitive selectors (`selectExperimentalSessionsHubSig`, `selectPendingAssistantActionListSig`),
 * memoized session rows (`sameAgentRowFields`), and virtualized `FlatList` so volatile CPU/RSS/runtime
 * heartbeats and large session counts never stall mobile tap latency.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentRef } from "react";
import * as ReactNative from "react-native";
import { Keyboard, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, View, type FlatList as FlatListType, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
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
import { MobileSmartSearchResults, useMobileSmartSearch } from "../MobileSmartSearchResults";
import { PocketDialog, PocketSearch, PocketSheet } from "../pocket";
import { Row, RowDivider, Toggle } from "../rows";
import { EmptyState, HarnessAvatar, IconTile, PageBackground, PocketToast } from "../ui";
import { useAssistant } from "../../lib/assistant";
import {
  selectExperimentalSessionsHubSig,
  selectPendingAssistantActionListSig,
} from "../../lib/experimentalRenderSelectors";
import { agentSpace, agentTitle, canUseMobileChatUi, relTime } from "../../lib/format";
import { computeV3TabBarMetrics, horizontalPad } from "../../lib/layoutMetrics";
import { openAgentGuarded } from "../../lib/mobileNavGuard";
import { sameAgentRowFields } from "../../lib/mobileRenderStability";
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
import { resolveMobileAgentStatusKey, resolveMobileAgentStatusStyle } from "../../lib/mobileUiHelpers";
import { call, pingNow } from "../../lib/relay";
import { createRestoreSettings, restoreCopy, restoreRequest } from "../../lib/restoreSettings";
import { allAgents, useLive, useSettings } from "../../lib/store";
import { usePalette } from "../../theme/theme";
import { agentStatusLabel, effectiveAgentStatus, fonts, radius, space } from "../../theme/tokens";

const QUEUE_PILL_SCROLL_THRESHOLD_PX = 140;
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

export interface ExperimentalSessionRowProps {
  agent: Agent;
  online: boolean;
  hostName: string | null;
  showDivider: boolean;
  firstInCard: boolean;
  lastInCard: boolean;
  accentCard: boolean;
  minuteBucket: number;
  onOpen: (agent: Agent) => void;
}

export function sameExperimentalSessionRowProps(
  a: ExperimentalSessionRowProps,
  b: ExperimentalSessionRowProps,
): boolean {
  return (
    a.online === b.online &&
    a.hostName === b.hostName &&
    a.showDivider === b.showDivider &&
    a.firstInCard === b.firstInCard &&
    a.lastInCard === b.lastInCard &&
    a.accentCard === b.accentCard &&
    a.minuteBucket === b.minuteBucket &&
    a.onOpen === b.onOpen &&
    sameAgentRowFields(a.agent, b.agent)
  );
}

export const ExperimentalSessionRow = memo(function ExperimentalSessionRow({
  agent,
  online,
  hostName,
  showDivider,
  firstInCard,
  lastInCard,
  accentCard,
  onOpen,
}: ExperimentalSessionRowProps) {
  const p = usePalette();
  const statusKey = resolveMobileAgentStatusKey(agent, online);
  const stStyle = resolveMobileAgentStatusStyle(statusKey, p);
  const hasSubagentsWorking = agent.status !== "working" && agent.status !== "blocked" && (agent.subagentsWorking ?? 0) > 0;
  const statusText = hasSubagentsWorking ? "后台运行中" : agentStatusLabel(agent);
  const subtitle = [agentSpace(agent), hostName, agent.preview?.trim() || statusText].filter(Boolean).join(" · ");
  const cardBorderColor = accentCard ? p.accentBorder : p.divider;
  const handlePress = useCallback(() => onOpen(agent), [onOpen, agent]);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${agentTitle(agent)}，${statusText}`}
      onPress={handlePress}
      style={({ pressed }) => [
        styles.row,
        {
          backgroundColor: pressed ? p.surface3 : p.surface,
          borderLeftWidth: 1,
          borderRightWidth: 1,
          borderLeftColor: cardBorderColor,
          borderRightColor: cardBorderColor,
          borderTopWidth: firstInCard ? 1 : showDivider ? StyleSheet.hairlineWidth : 0,
          borderTopColor: firstInCard ? cardBorderColor : p.divider,
          borderBottomWidth: lastInCard ? 1 : 0,
          borderBottomColor: cardBorderColor,
          borderTopLeftRadius: firstInCard ? radius.card : 0,
          borderTopRightRadius: firstInCard ? radius.card : 0,
          borderBottomLeftRadius: lastInCard ? radius.card : 0,
          borderBottomRightRadius: lastInCard ? radius.card : 0,
          marginBottom: lastInCard ? space.md : 0,
        },
      ]}
    >
      <View style={{ position: "relative" }}>
        <HarnessAvatar harness={agent.harness} isShell={agent.isShell} size={36} />
        <View style={[styles.dot, { backgroundColor: stStyle.dot, borderColor: p.surface }]} />
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontFamily: fonts.bodyBold, fontSize: 14.5, color: p.ink }}>{agentTitle(agent)}</Text>
          <Text style={{ flexShrink: 0, fontFamily: fonts.mono, fontSize: 11, color: p.faint }}>{relTime(recentTs(agent))}</Text>
        </View>
        <Text numberOfLines={1} style={{ fontSize: 12.5, color: statusKey === "blocked" ? p.accentText : p.muted }}>{subtitle}</Text>
      </View>
    </Pressable>
  );
}, sameExperimentalSessionRowProps);

type HubListItem =
  | { id: string; kind: "empty"; noHosts: boolean }
  | { id: string; kind: "section"; title: string; accent: boolean }
  | { id: string; kind: "session"; agent: Agent; online: boolean; hostName: string | null; showDivider: boolean; firstInCard: boolean; lastInCard: boolean; accentCard: boolean }
  | { id: string; kind: "extraNeedsYou"; item: NeedsYouItem; targetAgent?: Agent; showDivider: boolean; firstInCard: boolean; lastInCard: boolean }
  | { id: string; kind: "spaceHeader"; foldKey: string; hostId: string; spaceName: string | null; count: number; folded: boolean; canDelete: boolean };

function extractHubItemKey(item: HubListItem): string {
  return item.id;
}

function HostRestoreSection({ host }: { host: Device }) {
  const online = useLive((s) => s.link === "online");
  const id = online && host.online ? host.id : "";
  const client = useMemo(() => createRestoreSettings(id, restoreRequest(call)), [id]);
  const { settings, legacy, error } = useSyncExternalStore(client.subscribe, client.snapshot, client.snapshot);
  useEffect(() => { void client.load(); }, [client]);
  if (!id) return <Row icon="restart" title={restoreCopy.resume} sub={restoreCopy.offline} dim />;
  return (
    <View style={{ gap: 2 }}>
      <Row
        icon="restart"
        title={restoreCopy.resume}
        sub={legacy ? restoreCopy.legacy : settings ? restoreCopy.about : error || "读取中…"}
        right={settings ? <Toggle label={restoreCopy.resume} value={settings.autoResume} disabled={client.disabled("autoResume")} onChange={(autoResume) => void client.save({ autoResume })} /> : null}
      />
      {settings && !legacy ? (
        <>
          <RowDivider />
          <Row
            icon="play-circle-outline"
            title={restoreCopy.continue}
            sub={restoreCopy.continueAbout}
            right={<Toggle label={restoreCopy.continue} value={settings.autoContinueOnRestart} disabled={client.disabled("autoContinueOnRestart")} onChange={(autoContinueOnRestart) => void client.save({ autoContinueOnRestart })} />}
          />
        </>
      ) : null}
    </View>
  );
}

export function ExperimentalSessionsHub() {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const focused = useIsFocused();
  const { host } = useLocalSearchParams<{ host?: string }>();
  const showShells = useSettings((s) => s.showShells);
  const hostFilterSaved = useSettings((s) => s.hostFilter);
  const grouping = useSettings((s) => s.agentGrouping) ?? "status";
  const foldedGroups = useSettings((s) => s.foldedGroups);
  const defaultAgentMode = useSettings((s) => s.defaultAgentMode);
  const setSettings = useSettings((s) => s.set);
  const link = useLive((s) => s.link);
  const hubLiveSig = useLive((s) => selectExperimentalSessionsHubSig(s.agents, s.devices, showShells));
  const pendingActionsSig = useAssistant((s) => selectPendingAssistantActionListSig(s.items));
  const projectOverview = useMobileProjectBots((s) => s.overview);
  const rooms = useMobileBotCollaboration((s) => s.rooms);
  const remoteNeedsYou = useMobileBotCollaboration((s) => s.needsYou);
  const qc = useQueryClient();
  const minuteBucket = useSyncExternalStore(focused ? subMinute : noopSub, minuteTick);

  const liveSnapshot = useMemo(() => {
    const state = useLive.getState();
    return { agentsByHost: state.agents, devices: state.devices };
  }, [hubLiveSig]);
  const { agentsByHost, devices } = liveSnapshot;
  const assistantItems = useMemo(() => useAssistant.getState().items, [pendingActionsSig]);

  const flatListRef = useRef<FlatListType<HubListItem>>(null);
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [showQueuePill, setShowQueuePill] = useState(false);
  const [create, setCreate] = useState<CreateTarget | null>(null);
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
  const hostFilter = hostFilterSaved && hosts.some((h) => h.id === hostFilterSaved) ? hostFilterSaved : null;
  const isOnline = useCallback((a: Agent) => devices[a.deviceId]?.online ?? false, [devices]);
  const all = useMemo(() => allAgents(agentsByHost).filter((a) => showShells || !a.isShell), [agentsByHost, showShells]);
  const scoped = useMemo(() => all.filter((a) => !hostFilter || a.deviceId === hostFilter), [all, hostFilter]);
  const triage = useMemo(() => partitionSessionsTriage(scoped, isOnline), [scoped, isOnline]);

  const extraNeedsYou = useMemo<NeedsYouItem[]>(() => {
    const blockedKeys = new Set(triage.needsYou.map((a) => a.key));
    const local = buildLocalNeedsYouFallback({ agentsByHost, devices, assistantItems, projectOverview });
    const base = remoteNeedsYou && !remoteNeedsYou.fromFallback ? remoteNeedsYou.items : local.items;
    return base.filter((item) => !(item.source === "agent_blocked" && item.agentKey && blockedKeys.has(item.agentKey)));
  }, [agentsByHost, devices, assistantItems, projectOverview, remoteNeedsYou, triage.needsYou]);
  const totalNeedsYou = triage.needsYou.length + extraNeedsYou.length;

  const botsStripItems = useMemo(() => {
    const list: Array<{ id: string; name: string; needs: number; kind: "project" | "room" }> = [];
    for (const entry of projectOverview?.projects ?? []) {
      list.push({ id: entry.bot.projectId, name: entry.bot.name, needs: entry.counts.needs_you ?? 0, kind: "project" });
    }
    for (const room of rooms) list.push({ id: room.roomId, name: room.name, needs: room.unreadCount ?? 0, kind: "room" });
    return list;
  }, [projectOverview, rooms]);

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
    const shouldShow = e.nativeEvent.contentOffset.y > QUEUE_PILL_SCROLL_THRESHOLD_PX;
    setShowQueuePill((prev) => (prev === shouldShow ? prev : shouldShow));
  }, []);

  const scrollToTop = useCallback(() => {
    if (flatListRef.current) flatListRef.current.scrollToOffset({ offset: 0, animated: true });
    else scrollRef.current?.scrollTo({ y: 0, animated: true });
  }, []);

  const padLeft = horizontalPad(space.lg, insets.left);
  const padRight = horizontalPad(space.lg, insets.right);
  const v3Bar = computeV3TabBarMetrics(insets.bottom);
  const showHostName = !hostFilter && hosts.length > 1;

  const listItems = useMemo<HubListItem[]>(() => {
    const out: HubListItem[] = [];
    if (scoped.length === 0 && extraNeedsYou.length === 0) {
      out.push({ id: "empty", kind: "empty", noHosts: hosts.length === 0 });
      return out;
    }

    const byKey = extraNeedsYou.length > 0 ? new Map(all.map((a) => [a.key, a])) : null;
    if (totalNeedsYou > 0) {
      out.push({ id: "sec:needs", kind: "section", title: `需要你 · ${totalNeedsYou}`, accent: true });
      const totalCardRows = triage.needsYou.length + extraNeedsYou.length;
      for (let i = 0; i < triage.needsYou.length; i += 1) {
        const a = triage.needsYou[i]!;
        out.push({
          id: `needs:${a.key}`, kind: "session", agent: a, online: isOnline(a),
          hostName: showHostName ? (devices[a.deviceId]?.name ?? null) : null,
          showDivider: i > 0, firstInCard: i === 0, lastInCard: i === totalCardRows - 1, accentCard: true,
        });
      }
      for (let i = 0; i < extraNeedsYou.length; i += 1) {
        const item = extraNeedsYou[i]!;
        const rowIdx = triage.needsYou.length + i;
        out.push({
          id: `extra:${item.id}`, kind: "extraNeedsYou", item,
          targetAgent: item.agentKey ? byKey?.get(item.agentKey) : undefined,
          showDivider: rowIdx > 0, firstInCard: rowIdx === 0, lastInCard: rowIdx === totalCardRows - 1,
        });
      }
    }

    if (triage.working.length > 0) {
      out.push({ id: "sec:working", kind: "section", title: `运行中 · ${triage.working.length}`, accent: false });
      for (let i = 0; i < triage.working.length; i += 1) {
        const a = triage.working[i]!;
        out.push({
          id: `work:${a.key}`, kind: "session", agent: a, online: isOnline(a),
          hostName: showHostName ? (devices[a.deviceId]?.name ?? null) : null,
          showDivider: i > 0, firstInCard: i === 0, lastInCard: i === triage.working.length - 1, accentCard: false,
        });
      }
    }

    if (triage.rest.length > 0) {
      if (grouping === "space" && groupedRest) {
        out.push({ id: "sec:rest-space", kind: "section", title: "全部会话 · 按空间", accent: false });
        for (const g of groupedRest) {
          const folded = foldedGroups.includes(g.foldKey);
          out.push({
            id: `sph:${g.foldKey}`, kind: "spaceHeader", foldKey: g.foldKey, hostId: g.hostId,
            spaceName: g.spaceName, count: g.items.length, folded,
            canDelete: Boolean(g.spaceName && devices[g.hostId]?.online),
          });
          if (!folded) {
            for (let i = 0; i < g.items.length; i += 1) {
              const a = g.items[i]!;
              out.push({
                id: `sp:${g.foldKey}:${a.key}`, kind: "session", agent: a, online: isOnline(a),
                hostName: showHostName ? (devices[a.deviceId]?.name ?? null) : null,
                showDivider: true, firstInCard: false, lastInCard: i === g.items.length - 1, accentCard: false,
              });
            }
          }
        }
      } else {
        out.push({ id: "sec:rest", kind: "section", title: `空闲与全部 · ${triage.rest.length}`, accent: false });
        for (let i = 0; i < triage.rest.length; i += 1) {
          const a = triage.rest[i]!;
          out.push({
            id: `rest:${a.key}`, kind: "session", agent: a, online: isOnline(a),
            hostName: showHostName ? (devices[a.deviceId]?.name ?? null) : null,
            showDivider: i > 0, firstInCard: i === 0, lastInCard: i === triage.rest.length - 1, accentCard: false,
          });
        }
      }
    }

    return out;
  }, [all, devices, extraNeedsYou, foldedGroups, groupedRest, grouping, hosts.length, isOnline, scoped.length, showHostName, totalNeedsYou, triage.needsYou, triage.rest, triage.working]);

  const renderHubItem = useCallback(({ item }: { item: HubListItem }) => {
    if (item.kind === "empty") {
      return (
        <EmptyState
          mood="sleepy"
          title={item.noHosts ? "还没有电脑加入" : "还没有运行中的会话"}
          body={item.noHosts ? "前往设置 → 已配对电脑扫码接入你的开发机。" : "点右上角「+」新建一个会话或工作空间。"}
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
          showDivider={item.showDivider}
          firstInCard={item.firstInCard}
          lastInCard={item.lastInCard}
          accentCard={item.accentCard}
          minuteBucket={minuteBucket}
          onOpen={openSession}
        />
      );
    }
    if (item.kind === "spaceHeader") {
      const label = item.spaceName ?? "未分空间";
      return (
        <View
          style={{
            flexDirection: "row", alignItems: "center", paddingHorizontal: space.md, paddingVertical: 10, gap: 8,
            backgroundColor: p.surface, borderLeftWidth: 1, borderRightWidth: 1, borderTopWidth: 1,
            borderBottomWidth: item.folded ? 1 : 0, borderColor: p.divider,
            borderTopLeftRadius: radius.card, borderTopRightRadius: radius.card,
            borderBottomLeftRadius: item.folded ? radius.card : 0, borderBottomRightRadius: item.folded ? radius.card : 0,
            marginBottom: item.folded ? space.sm : 0,
          }}
        >
          <Pressable onPress={() => toggleFold(item.foldKey)} style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8 }}>
            {item.spaceName ? <SpaceBadge name={item.spaceName} size={20} /> : <MaterialCommunityIcons name="folder-outline" size={17} color={p.muted} />}
            <Text numberOfLines={1} style={{ flexShrink: 1, fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>{label}</Text>
            <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.faint }}>{item.count}</Text>
            <MaterialCommunityIcons name={item.folded ? "chevron-right" : "chevron-down"} size={16} color={p.faint} />
          </Pressable>
          {item.canDelete && item.spaceName ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`关闭空间 ${item.spaceName}`}
              onPress={() => requestDeleteSpace(item.hostId, item.spaceName!, item.count)}
              hitSlop={6}
              style={{ padding: 4 }}
            >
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
        onPress={() => (item.targetAgent ? openSession(item.targetAgent) : router.navigate("/(tabs)"))}
        style={({ pressed }) => [
          styles.row,
          {
            backgroundColor: pressed ? p.surface3 : p.surface,
            borderLeftWidth: 1, borderRightWidth: 1, borderLeftColor: p.accentBorder, borderRightColor: p.accentBorder,
            borderTopWidth: item.firstInCard ? 1 : item.showDivider ? StyleSheet.hairlineWidth : 0,
            borderTopColor: item.firstInCard ? p.accentBorder : p.divider,
            borderBottomWidth: item.lastInCard ? 1 : 0, borderBottomColor: p.accentBorder,
            borderTopLeftRadius: item.firstInCard ? radius.card : 0, borderTopRightRadius: item.firstInCard ? radius.card : 0,
            borderBottomLeftRadius: item.lastInCard ? radius.card : 0, borderBottomRightRadius: item.lastInCard ? radius.card : 0,
            marginBottom: item.lastInCard ? space.md : 0,
          },
        ]}
      >
        <View style={{ width: 36, height: 36, borderRadius: 18, backgroundColor: p.accentContainer, alignItems: "center", justifyContent: "center" }}>
          <MaterialCommunityIcons name="bell-alert-outline" size={18} color={p.accentText} />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: radius.pill, backgroundColor: item.item.urgency === "now" ? p.accentContainer : p.surface2 }}>
              <Text style={{ fontSize: 10, fontFamily: fonts.bodyBold, color: item.item.urgency === "now" ? p.accentText : p.muted }}>{sourceLabel}</Text>
            </View>
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>{item.item.title}</Text>
          </View>
          <Text numberOfLines={1} style={{ fontSize: 12, color: p.accentText }}>{item.item.summary || item.item.subtitle || actionLabel}</Text>
        </View>
        <Text style={{ fontSize: 11.5, fontFamily: fonts.bodySemi, color: p.accentText }}>{actionLabel}</Text>
        <MaterialCommunityIcons name="chevron-right" size={16} color={p.faint} />
      </Pressable>
    );
  }, [minuteBucket, openSession, p, requestDeleteSpace, toggleFold]);

  const listContentStyle = useMemo(
    () => ({ paddingLeft: padLeft, paddingRight: padRight, paddingTop: space.xs, paddingBottom: v3Bar.scrollBottomPadding + space.lg }),
    [padLeft, padRight, v3Bar.scrollBottomPadding],
  );
  const NativeFlatList = (ReactNative as { FlatList?: typeof FlatListType }).FlatList;

  return (
    <PageBackground>
      <View style={{ paddingTop: insets.top + space.xs }}><ConnectionBanner /></View>

      <View style={[styles.topBar, { paddingLeft: padLeft, paddingRight: padRight }]}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 20, color: p.ink }}>全部会话</Text>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 5, marginTop: 1 }}>
            <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: onlineHostsCount > 0 ? p.primary : p.faint }} />
            <Text style={{ fontSize: 12, color: p.muted }}>
              {onlineHostsCount > 0 ? `${onlineHostsCount} 台电脑在线 · ${scoped.length} 个会话` : "等待电脑上线"}
            </Text>
          </View>
        </View>
        <IconTile icon="search" tone="plain" size={36} iconSize={17} active={searching || Boolean(q)} onPress={() => setSearching((v) => { if (v) setQuery(""); return !v; })} a11y={searching ? "收起搜索" : "搜索会话"} />
        <Pressable accessibilityRole="button" accessibilityLabel={grouping === "space" ? "切换为按最近分组" : "切换为按空间分组"} onPress={() => setSettings({ agentGrouping: grouping === "space" ? "status" : "space" })} style={({ pressed }) => [styles.circleBtn, { backgroundColor: pressed ? p.surface3 : p.surface, borderColor: p.divider }]}>
          <MaterialCommunityIcons name={grouping === "space" ? "folder-outline" : "clock-outline"} size={17} color={p.ink} />
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel="新建会话或空间" onPress={() => setCreate({ host: hostFilter, spaceName: null })} style={({ pressed }) => [styles.circleBtn, { backgroundColor: pressed ? p.primaryPressed : p.primary, borderColor: "transparent" }]}>
          <MaterialCommunityIcons name="plus" size={19} color={p.onPrimary} />
        </Pressable>
      </View>

      {searching ? (
        <View style={[styles.searchRow, { paddingLeft: padLeft, paddingRight: padRight }]}>
          <PocketSearch autoFocus value={query} onChangeText={setQuery} placeholder="搜索会话、空间或消息…" style={{ flex: 1, minHeight: 40 }} />
          <Pressable accessibilityRole="button" onPress={() => { Keyboard.dismiss(); setQuery(""); setSearching(false); }} style={{ paddingHorizontal: 8, minHeight: 36, justifyContent: "center" }}>
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.muted }}>取消</Text>
          </Pressable>
        </View>
      ) : null}

      {hosts.length > 0 ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={{ paddingLeft: padLeft, paddingRight: padRight, paddingVertical: 4, gap: 8 }}>
          <Pressable accessibilityRole="tab" accessibilityState={{ selected: !hostFilter }} onPress={() => setSettings({ hostFilter: null })} style={[styles.hostChip, { paddingHorizontal: 12, backgroundColor: !hostFilter ? p.accentContainer : p.surface, borderColor: !hostFilter ? p.primary : p.divider }]}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: !hostFilter ? p.accentText : p.ink }}>全部电脑</Text>
            <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: !hostFilter ? p.accentText : p.faint }}>{all.length}</Text>
          </Pressable>
          {hosts.map((h) => {
            const active = hostFilter === h.id;
            return (
              <View key={h.id} style={[styles.hostChip, { paddingLeft: 10, paddingRight: 4, backgroundColor: active ? p.accentContainer : p.surface, borderColor: active ? p.primary : p.divider }]}>
                <Pressable accessibilityRole="tab" accessibilityState={{ selected: active }} onPress={() => setSettings({ hostFilter: active ? null : h.id })} style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 4 }}>
                  <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: h.online ? p.primary : p.warn }} />
                  <Text numberOfLines={1} style={{ maxWidth: 120, fontFamily: fonts.bodySemi, fontSize: 12.5, color: active ? p.accentText : p.ink }}>{h.name}</Text>
                </Pressable>
                <Pressable accessibilityRole="button" accessibilityLabel={`${h.name} 电脑管理`} onPress={() => setHostSheet(h)} hitSlop={6} style={{ width: 26, height: 26, borderRadius: 13, alignItems: "center", justifyContent: "center" }}>
                  <MaterialCommunityIcons name="dots-horizontal" size={15} color={active ? p.accentText : p.muted} />
                </Pressable>
              </View>
            );
          })}
        </ScrollView>
      ) : null}

      {botsStripItems.length > 0 ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={{ paddingLeft: padLeft, paddingRight: padRight, paddingTop: 4, paddingBottom: 6, gap: 8 }}>
          {botsStripItems.map((bot) => (
            <Pressable
              key={`${bot.kind}:${bot.id}`}
              accessibilityRole="button"
              onPress={() => { if (bot.kind === "room") useMobileBotCollaboration.getState().setActiveRoomId(bot.id); router.navigate("/(tabs)"); }}
              style={({ pressed }) => [styles.botChip, { backgroundColor: pressed ? p.surface3 : p.surface2, borderColor: bot.needs > 0 ? p.accentBorder : p.divider }]}
            >
              <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: bot.needs > 0 ? p.primary : p.accentText }} />
              <Text numberOfLines={1} style={{ maxWidth: 128, fontFamily: fonts.bodySemi, fontSize: 12, color: p.ink }}>{bot.name}</Text>
              {bot.needs > 0 ? (
                <View style={{ backgroundColor: p.primary, borderRadius: radius.pill, paddingHorizontal: 5, paddingVertical: 1 }}>
                  <Text style={{ fontFamily: fonts.monoBold, fontSize: 10, color: p.onPrimary }}>需要你 {bot.needs}</Text>
                </View>
              ) : null}
            </Pressable>
          ))}
        </ScrollView>
      ) : null}

      {q ? (
        <MobileSmartSearchResults
          scrollable results={smartSearch.results} deepLoading={smartSearch.deepLoading} deepError={smartSearch.deepError}
          agentByKey={smartSearch.agentByKey} agentBySessionKey={smartSearch.agentBySessionKey} multiHost={hosts.length > 1 && !hostFilter}
          padLeft={padLeft} padRight={padRight} bottomPad={v3Bar.scrollBottomPadding + space.lg}
          onSelectSpace={(_sp, deviceId) => { Keyboard.dismiss(); setSettings({ hostFilter: deviceId }); setQuery(""); setSearching(false); }}
          onOpenAgent={openSession} onOpenMessageAgent={openSession}
          onArchivedHit={(hit) => { Keyboard.dismiss(); setToast(`历史会话「${hit.title || hit.sessionKey}」当前未在运行中`); }}
        />
      ) : (
        <View style={{ flex: 1, position: "relative" }}>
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
              scrollIndicatorInsets={{ bottom: v3Bar.scrollBottomPadding }}
              contentContainerStyle={listContentStyle}
            />
          ) : (
            <ScrollView
              ref={scrollRef}
              onScroll={handleScroll}
              scrollEventThrottle={32}
              refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} colors={[p.primary]} />}
              scrollIndicatorInsets={{ bottom: v3Bar.scrollBottomPadding }}
              contentContainerStyle={listContentStyle}
            >
              {listItems.map((item) => (
                <View key={item.id}>{renderHubItem({ item })}</View>
              ))}
            </ScrollView>
          )}

          {showQueuePill && totalNeedsYou > 0 ? (
            <Pressable testID="experimental-queue-pill" accessibilityRole="button" accessibilityLabel={`待处理 ${totalNeedsYou} 项，点按回到顶部`} onPress={scrollToTop} style={({ pressed }) => [styles.queuePill, { backgroundColor: pressed ? p.primaryPressed : p.primary, shadowColor: p.shadow }]}>
              <MaterialCommunityIcons name="arrow-up" size={14} color={p.onPrimary} />
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.onPrimary }}>待处理 {totalNeedsYou}</Text>
            </Pressable>
          ) : null}
        </View>
      )}

      <PocketSheet visible={Boolean(hostSheet)} onDismiss={() => setHostSheet(null)} title={hostSheet?.name ?? "电脑管理"} sub={hostSheet ? `${hostSheet.online ? "在线" : "离线"} · ${hostSheet.platform ?? "主机"}` : undefined}>
        {hostSheet ? (
          <View style={{ gap: 2 }}>
            <Row icon="chip" title="实时硬件状态" sub="查看 CPU、内存、磁盘、温度与显卡负载" dim={!hostSheet.online} onPress={hostSheet.online ? () => { const h = hostSheet; setHostSheet(null); setMetricsHost(h); } : undefined} />
            <RowDivider />
            <Row icon="monitor" title="远程桌面" sub="直连主机画面，无需单独开启 Agent" dim={!hostSheet.online} onPress={hostSheet.online ? () => { const h = hostSheet; setHostSheet(null); setRemoteHost(h); } : undefined} />
            <RowDivider />
            <Row icon="update" title="电脑端组件更新" sub="检查并更新 hc、Herdr、uniflo 与守护进程" onPress={() => { const h = hostSheet; setHostSheet(null); setToolsHost(h); }} />
            <RowDivider />
            <HostRestoreSection host={hostSheet} />
            <RowDivider />
            <Row icon="qrcode-scan" title="重新配对 / 添加设备" sub="扫码加入或管理已配对设备" onPress={() => { setHostSheet(null); router.push("/scan"); }} />
          </View>
        ) : null}
      </PocketSheet>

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
      <PocketToast visible={Boolean(toast)} message={toast} onDismiss={() => setToast(null)} bottom={v3Bar.composerBottomMargin} />
    </PageBackground>
  );
}

const styles = StyleSheet.create({
  topBar: { flexDirection: "row", alignItems: "center", gap: 8, paddingTop: space.xs, paddingBottom: space.xs },
  circleBtn: { width: 36, height: 36, borderRadius: 18, alignItems: "center", justifyContent: "center", borderWidth: 1 },
  searchRow: { flexDirection: "row", alignItems: "center", gap: space.xs, paddingBottom: space.xs },
  hostChip: { height: 34, borderRadius: radius.pill, flexDirection: "row", alignItems: "center", borderWidth: 1, gap: 4 },
  botChip: { height: 32, paddingHorizontal: 11, borderRadius: radius.pill, flexDirection: "row", alignItems: "center", gap: 6, borderWidth: 1 },
  row: { flexDirection: "row", alignItems: "center", gap: space.md, paddingHorizontal: space.md, paddingVertical: 11 },
  dot: { position: "absolute", right: -2, bottom: -2, width: 11, height: 11, borderRadius: 6, borderWidth: 2 },
  queuePill: { position: "absolute", top: 8, alignSelf: "center", flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 14, paddingVertical: 7, borderRadius: radius.pill, shadowOpacity: 0.2, shadowRadius: 8, shadowOffset: { width: 0, height: 3 }, elevation: 4 },
});
