/**
 * Experimental Sessions Hub (Tab 1 `会话`) — multi-machine unified overview with
 * attention-first triage (`需要你` pinned top + floating `QueuePill`), inline host actions,
 * optional `协作助理` horizontal strip, persisted grouping/folding, and `space.delete` (`spaceId` + `spaceName`).
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentRef } from "react";
import { Keyboard, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, useWindowDimensions, View, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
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
import { MobileQuietSessionEmpty, MobileSessionRow, PocketStatusMark } from "../MobileSessionRow";
import { MobileSmartSearchResults, useMobileSmartSearch } from "../MobileSmartSearchResults";
import { PocketDialog, PocketSearch, PocketSheet } from "../pocket";
import { Row, RowDivider, Toggle } from "../rows";
import { IconTile, PageBackground, PocketToast } from "../ui";
import { useAssistant } from "../../lib/assistant";
import { agentSpace, agentTitle, canUseMobileChatUi, relTime, shortPath } from "../../lib/format";
import { horizontalPad } from "../../lib/layoutMetrics";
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
import { createRestoreSettings, restoreCopy, restoreRequest } from "../../lib/restoreSettings";
import { allAgents, useLive, useSettings } from "../../lib/store";
import { useKeyboardState } from "../../lib/useKeyboardState";
import { usePalette } from "../../theme/theme";
import { agentStatusLabel, effectiveAgentStatus, fonts, radius, space } from "../../theme/tokens";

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
  const agentsByHost = useLive((s) => s.agents);
  const devices = useLive((s) => s.devices);
  const link = useLive((s) => s.link);
  const showShells = useSettings((s) => s.showShells);
  const hostFilterSaved = useSettings((s) => s.hostFilter);
  const grouping = useSettings((s) => s.agentGrouping) ?? "status";
  const foldedGroups = useSettings((s) => s.foldedGroups);
  const defaultAgentMode = useSettings((s) => s.defaultAgentMode);
  const setSettings = useSettings((s) => s.set);
  const assistantItems = useAssistant((s) => s.items);
  const projectOverview = useMobileProjectBots((s) => s.overview);
  const rooms = useMobileBotCollaboration((s) => s.rooms);
  const remoteNeedsYou = useMobileBotCollaboration((s) => s.needsYou);
  const qc = useQueryClient();
  useSyncExternalStore(focused ? subMinute : noopSub, minuteTick);

  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const needsYouBottomRef = useRef<number | null>(null);
  const { height: winHeight } = useWindowDimensions();
  const { keyboardOpen, keyboardHeight, keyboardScreenY } = useKeyboardState();
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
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

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    pingNow();
    void Promise.all([loadMobileNeedsYou(), loadMobileBotRooms(), loadMobileProjectBotOverview()]).finally(() => setTimeout(() => setRefreshing(false), 450));
  }, []);

  const handleScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const shouldShow = shouldCondenseNeedsYouHeader({
      totalNeedsYou,
      scrollOffsetY: e.nativeEvent.contentOffset.y,
      needsYouSectionBottomY: needsYouBottomRef.current,
    });
    setShowQueuePill((prev) => (prev === shouldShow ? prev : shouldShow));
  }, [totalNeedsYou]);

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

  const renderSessionRow = (agent: Agent, showDivider: boolean) => {
    const hostName = !hostFilter && hosts.length > 1 ? devices[agent.deviceId]?.name : null;
    return (
      <MobileSessionRow
        key={agent.key}
        agent={agent}
        online={isOnline(agent)}
        palette={p}
        hostName={hostName}
        showSpaceName={grouping !== "space"}
        showDivider={showDivider}
        onPress={openSession}
        onOpenTerminal={openSessionTerminal}
        onCopyPath={copySessionPath}
        onLongPressPreview={setPreviewAgent}
      />
    );
  };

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
                onPress={() => {
                  if (nextAttentionTarget) nextAttentionTarget.jump();
                  else scrollRef.current?.scrollTo({ y: 0, animated: true });
                }}
                style={({ pressed }) => [
                  styles.condensedAttentionBar,
                  {
                    backgroundColor: pressed ? p.accentPressed : p.accentContainer,
                    borderColor: p.accentBorder,
                  },
                ]}
              >
                <PocketStatusMark status="blocked" palette={p} size={16} />
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.accentText, flexShrink: 0 }}>
                  待处理 {totalNeedsYou}
                </Text>
                {nextAttentionTarget ? (
                  <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: 12.5, color: p.ink }}>
                    {nextAttentionTarget.label}
                  </Text>
                ) : (
                  <View style={{ flex: 1 }} />
                )}
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.accentText, flexShrink: 0 }}>
                  下一条
                </Text>
                <MaterialCommunityIcons name="chevron-right" size={15} color={p.accentText} />
              </Pressable>
            </View>
          ) : null}

          <ScrollView
            ref={scrollRef} onScroll={handleScroll} scrollEventThrottle={32}
            style={{ flex: 1 }}
            refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} colors={[p.primary]} />}
            scrollIndicatorInsets={{ bottom: bottomBoundary.listTailPadding }}
            contentContainerStyle={{ paddingLeft: padLeft, paddingRight: padRight, paddingTop: space.xs, paddingBottom: bottomBoundary.listTailPadding, gap: space.md }}
          >
            {scoped.length === 0 && extraNeedsYou.length === 0 ? (
              <MobileQuietSessionEmpty
                palette={p}
                icon={hosts.length === 0 ? "laptop" : "layers-outline"}
                title={hosts.length === 0 ? "还没有电脑加入" : "还没有运行中的会话"}
                body={hosts.length === 0 ? "前往设置 → 已配对电脑扫码接入你的开发机。" : "点右上角「+」新建一个会话或工作空间。"}
              />
            ) : null}

            {totalNeedsYou > 0 ? (
              <View
                onLayout={(e) => {
                  const { y, height } = e.nativeEvent.layout;
                  if (Number.isFinite(y) && Number.isFinite(height) && height > 0) {
                    needsYouBottomRef.current = y + height;
                  }
                }}
                style={{ gap: 6 }}
              >
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.accentText, paddingHorizontal: 2 }}>需要你 · {totalNeedsYou}</Text>
                <View style={[styles.card, { backgroundColor: p.surface, borderColor: p.accentBorder }]}>
                  {triage.needsYou.map((a, idx) => renderSessionRow(a, idx > 0))}
                  {extraNeedsYou.map((item, idx) => {
                    const sourceLabel = NEEDS_YOU_SOURCE_LABELS[item.source];
                    const actionLabel = item.actionLabel || NEEDS_YOU_DEFAULT_ACTIONS[item.source];
                    const targetAgent = item.agentKey ? all.find((a) => a.key === item.agentKey) : undefined;
                    return (
                      <Pressable
                        key={item.id}
                        onPress={() => (targetAgent ? openSession(targetAgent) : router.navigate("/(tabs)"))}
                        style={({ pressed }) => [styles.row, { backgroundColor: pressed ? p.surface3 : "transparent", borderTopWidth: triage.needsYou.length > 0 || idx > 0 ? StyleSheet.hairlineWidth : 0, borderTopColor: p.divider }]}
                      >
                        <View style={{ paddingTop: 2 }}>
                          <PocketStatusMark status="blocked" palette={p} size={18} />
                        </View>
                        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                            <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontFamily: fonts.bodyBold, fontSize: 15, color: p.ink }}>{item.title}</Text>
                            <Text style={{ fontSize: 11, fontFamily: fonts.bodySemi, color: item.urgency === "now" ? p.accentText : p.muted }}>{sourceLabel}</Text>
                          </View>
                          <Text numberOfLines={1} style={{ fontSize: 12.5, color: p.accentText }}>{item.summary || item.subtitle || actionLabel}</Text>
                        </View>
                        <Text style={{ fontSize: 12, fontFamily: fonts.bodySemi, color: p.accentText }}>{actionLabel}</Text>
                        <MaterialCommunityIcons name="chevron-right" size={16} color={p.faint} />
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}

            {triage.working.length > 0 ? (
              <View style={{ gap: 6 }}>
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.muted, paddingHorizontal: 2 }}>运行中 · {triage.working.length}</Text>
                <View style={[styles.card, { backgroundColor: p.surface, borderColor: p.divider }]}>
                  {triage.working.map((a, idx) => renderSessionRow(a, idx > 0))}
                </View>
              </View>
            ) : null}

            {triage.rest.length > 0 ? (
              grouping === "space" && groupedRest ? (
                <View style={{ gap: space.sm }}>
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.muted, paddingHorizontal: 2 }}>全部会话 · 按空间</Text>
                  {groupedRest.map((g) => {
                    const folded = foldedGroups.includes(g.foldKey);
                    const label = g.spaceName ?? "未分空间";
                    return (
                      <View key={g.foldKey} style={[styles.card, { backgroundColor: p.surface, borderColor: p.divider }]}>
                        <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: space.md, paddingVertical: 10, gap: 8 }}>
                          <Pressable onPress={() => toggleFold(g.foldKey)} style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8 }}>
                            {g.spaceName ? <SpaceBadge name={g.spaceName} size={20} /> : <MaterialCommunityIcons name="folder-outline" size={17} color={p.muted} />}
                            <Text numberOfLines={1} style={{ flexShrink: 1, fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>{label}</Text>
                            <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.faint }}>{g.items.length}</Text>
                            <MaterialCommunityIcons name={folded ? "chevron-right" : "chevron-down"} size={16} color={p.faint} />
                          </Pressable>
                          {g.spaceName && devices[g.hostId]?.online ? (
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={`关闭空间 ${g.spaceName}`}
                              onPress={() => {
                                const cached = qc.getQueryData<{ spaces?: readonly SpaceInfoLike[] }>(["spaces.list", g.hostId]);
                                setDeleteSpaceTarget({ host: g.hostId, spaceId: resolveAuthoritativeSpaceId(cached?.spaces, g.spaceName!), name: g.spaceName!, count: g.items.length });
                              }}
                              hitSlop={6}
                              style={{ padding: 4 }}
                            >
                              <MaterialCommunityIcons name="trash-can-outline" size={15} color={p.faint} />
                            </Pressable>
                          ) : null}
                        </View>
                        {!folded ? g.items.map((a) => renderSessionRow(a, true)) : null}
                      </View>
                    );
                  })}
                </View>
              ) : (
                <View style={{ gap: 6 }}>
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.muted, paddingHorizontal: 2 }}>空闲与全部 · {triage.rest.length}</Text>
                  <View style={[styles.card, { backgroundColor: p.surface, borderColor: p.divider }]}>
                    {triage.rest.map((a, idx) => renderSessionRow(a, idx > 0))}
                  </View>
                </View>
              )
            ) : null}
          </ScrollView>
        </View>
      )}

      {/* Long-press in-place session preview sheet (reversible, zero accidental navigation/send/delete) */}
      <PocketSheet
        visible={Boolean(previewAgent)}
        onDismiss={() => setPreviewAgent(null)}
        title={previewAgent ? agentTitle(previewAgent) : ""}
        sub={
          previewAgent
            ? [
                agentSpace(previewAgent),
                devices[previewAgent.deviceId]?.name,
                isOnline(previewAgent) ? agentStatusLabel(previewAgent) : "离线",
                previewAgent.model,
              ]
                .filter(Boolean)
                .join(" · ")
            : undefined
        }
      >
        {previewAgent ? (
          <View style={{ gap: space.sm }}>
            {previewAgent.preview?.trim() ? (
              <View style={{ padding: space.md, borderRadius: radius.md, backgroundColor: p.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider }}>
                <Text numberOfLines={4} style={{ fontSize: 13.5, lineHeight: 20, color: p.ink }}>
                  {previewAgent.preview.trim()}
                </Text>
              </View>
            ) : null}
            <View style={{ gap: 2 }}>
              {canUseMobileChatUi(previewAgent) ? (
                <>
                  <Row icon="message-text-outline" title="打开对话" sub="进入当前会话阅读最新回复" onPress={() => { const target = previewAgent; setPreviewAgent(null); openSession(target); }} />
                  <RowDivider />
                </>
              ) : null}
              <Row icon="console" title="查看终端" sub="直连实时终端输出与按键控制" onPress={() => { const target = previewAgent; setPreviewAgent(null); openSessionTerminal(target); }} />
              <RowDivider />
              <Row icon="content-copy" title="复制工作目录" sub={previewAgent.cwd ? shortPath(previewAgent.cwd) : "未记录工作目录"} dim={!previewAgent.cwd} onPress={previewAgent.cwd ? () => { const target = previewAgent; setPreviewAgent(null); copySessionPath(target); } : undefined} />
            </View>
          </View>
        ) : null}
      </PocketSheet>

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
      <PocketToast visible={Boolean(toast)} message={toast} onDismiss={() => setToast(null)} bottom={bottomBoundary.toastBottomOffset} />
    </PageBackground>
  );
}

const styles = StyleSheet.create({
  topBar: { flexDirection: "row", alignItems: "center", gap: 8, paddingTop: space.xs, paddingBottom: space.xs },
  circleBtn: { width: 36, height: 36, borderRadius: 18, alignItems: "center", justifyContent: "center", borderWidth: 1 },
  searchRow: { flexDirection: "row", alignItems: "center", gap: space.xs, paddingBottom: space.xs },
  hostChip: { height: 34, borderRadius: radius.pill, flexDirection: "row", alignItems: "center", borderWidth: 1, gap: 4 },
  botChip: { height: 32, paddingHorizontal: 11, borderRadius: radius.pill, flexDirection: "row", alignItems: "center", gap: 6, borderWidth: 1 },
  card: { borderRadius: radius.card, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  row: { flexDirection: "row", alignItems: "flex-start", gap: 12, paddingHorizontal: 16, paddingVertical: 12, minHeight: 64 },
  condensedAttentionBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: 40,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
});
