import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Keyboard, Pressable, RefreshControl, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useIsFocused, useLocalSearchParams, useNavigation, router } from "expo-router";
import { FlashList, type ListRenderItem } from "@shopify/flash-list";
import * as Clipboard from "expo-clipboard";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { useQueryClient } from "@tanstack/react-query";
import type { Agent, AgentStatus, Device } from "@herdr-pocket/protocol";
import { AgentRow, ConnectionBanner, SpaceBadge } from "../../components/agents";
import { EmptyState, HarnessAvatar, IconTile, PageBackground, PocketToast } from "../../components/ui";
import { PocketActionSheet, PocketDialog, PocketSearch, type SheetAction } from "../../components/pocket";
import { CuteIcon } from "../../components/icons";
import { Sidebar, useSidebar } from "../../components/Sidebar";
import { ExperimentalSessionsHub } from "../../components/experimental/ExperimentalSessionsHub";
import { CreateAgentSheet, type CreateTarget } from "../../components/CreateAgentSheet";
import { MobileSmartSearchResults, useMobileSmartSearch } from "../../components/MobileSmartSearchResults";
import { buildAlmaSpacePills } from "../../lib/almaMobile";
import { allAgents, useLive, useSettings } from "../../lib/store";
import { agentSpace, agentTitle, canUseMobileChatUi } from "../../lib/format";
import { horizontalPad } from "../../lib/layoutMetrics";
import { call, pingNow } from "../../lib/relay";
import { buildMobileSpaceDeletePayload, resolveAuthoritativeSpaceId, type SpaceInfoLike } from "../../lib/mobileSpaceDelete";
import { usePalette } from "../../theme/theme";
import { agentStatusLabel, effectiveAgentStatus, fonts, radius, space, statusColors } from "../../theme/tokens";

/** Every agent is in exactly one group; all are listed, and a group folds when its header is tapped. */
type GroupKey = "blocked" | "working" | "done" | "idle" | "offline";
const GROUPS: { key: GroupKey; title: string }[] = [
  { key: "blocked", title: "需要你" },
  { key: "working", title: "进行中" },
  { key: "done", title: "已完成" },
  { key: "idle", title: "空闲" },
  { key: "offline", title: "离线" },
];
/** Inside a space: who needs the person first, then who is busy, then the rest. */
const RANK: Record<AgentStatus, number> = { blocked: 0, working: 1, done: 2, idle: 3, unknown: 3 };
const NO_SPACE = "__none__";

const recent = (a: Agent) => a.statusSince ?? a.updatedAt;
const byRecent = (x: Agent, y: Agent) => recent(y) - recent(x);

type StatusSection = { key: GroupKey; title: string; count: number; folded: boolean; data: Agent[] };
type SpaceGroup = {
  fold: string;
  host: string;
  /** Null: agents outside any space (a computer without the desktop herdr). */
  space: string | null;
  counts: Record<AgentStatus, number>;
  offline: boolean;
  folded: boolean;
  data: Agent[];
  total: number;
};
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

/** Tiny status counts for a space/host header: only non-zero counts, monochrome + amber/indigo accents (zero green). */
function StatusDots({ counts }: { counts: Record<AgentStatus, number> }) {
  const p = usePalette();
  const shown = (["blocked", "working", "done"] as const).filter((s) => counts[s] > 0);
  if (!shown.length) return null;
  return (
    <View style={{ flexDirection: "row", gap: 4 }}>
      {shown.map((s) => {
        const c = statusColors(s, p);
        const dot = s === "blocked" ? p.almaDotBlocked : s === "working" ? p.almaDotWorking : p.muted;
        const textColor = s === "done" ? p.muted : s === "working" ? p.almaWorkingText : c.fg;
        return (
          <View
            key={s}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 3,
              backgroundColor: p.surface2,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.divider,
              borderRadius: radius.pill,
              paddingHorizontal: 6,
              paddingVertical: 1,
            }}
          >
            <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: dot }} />
            <Text style={{ color: textColor, fontFamily: fonts.monoBold, fontSize: 11 }}>{counts[s]}</Text>
          </View>
        );
      })}
    </View>
  );
}

function countsLine(c: Record<AgentStatus, number>): string {
  return [c.blocked ? `${c.blocked} 个需要你` : null, c.working ? `${c.working} 个工作中` : null, c.done ? `${c.done} 个已完成` : null]
    .filter(Boolean)
    .join("，");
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
  const agentsByHost = useLive((s) => s.agents);
  const devices = useLive((s) => s.devices);
  const link = useLive((s) => s.link);
  const showShellsDefault = useSettings((s) => s.showShells);
  const hostFilterSaved = useSettings((s) => s.hostFilter);
  const foldedGroups = useSettings((s) => s.foldedGroups);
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

  const [filter, setFilter] = useState<AgentStatus | null>(null);
  const [spaceFilter, setSpaceFilter] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [showShells, setShowShells] = useState(showShellsDefault);
  const [refreshing, setRefreshing] = useState(false);
  const [create, setCreate] = useState<CreateTarget | null>(null);
  const [menu, setMenu] = useState<Agent | null>(null);
  const [deleteSpaceTarget, setDeleteSpaceTarget] = useState<{ host: string; spaceId?: string; name: string; count: number } | null>(null);
  const [deletingSpace, setDeletingSpace] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const qc = useQueryClient();

  // "Show this computer" from the devices tab arrives as ?host=; store it as the remembered choice.
  useEffect(() => {
    if (host) {
      setSettings({ hostFilter: host });
      router.setParams({ host: undefined });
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

  const all = useMemo(() => allAgents(agentsByHost).filter((a) => showShells || !a.isShell), [agentsByHost, showShells]);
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
  const spacePills = useMemo(() => buildAlmaSpacePills(onHost, isOnline), [onHost, isOnline]);
  const spaces = useMemo(
    () => spacePills.map((sp): [string, number] => [sp.name, sp.count]),
    [spacePills],
  );
  const activeSpace = spaceFilter && spaces.some(([s]) => s === spaceFilter) ? spaceFilter : null;
  const inScope = useMemo(() => onHost.filter((a) => !activeSpace || agentSpace(a) === activeSpace), [onHost, activeSpace]);

  const counts = useMemo(() => {
    const c: Record<AgentStatus, number> = { blocked: 0, working: 0, done: 0, idle: 0, unknown: 0 };
    for (const a of inScope) if (isOnline(a)) c[effectiveAgentStatus(a)]++;
    return c;
  }, [inScope, isOnline]);

  const q = query.trim().toLowerCase();
  const searchScopeAgents = useMemo(
    () =>
      !filter
        ? inScope
        : inScope.filter((a) => {
            if (!isOnline(a)) return false;
            const st = effectiveAgentStatus(a);
            return filter === "idle" ? st === "idle" || st === "unknown" : st === filter;
          }),
    [filter, inScope, isOnline],
  );
  const smartSearch = useMobileSmartSearch({
    query,
    agents: searchScopeAgents,
    devices,
    hosts,
    hostFilter,
    activeSpace,
    statusFilter: filter,
    isOnline,
  });
  const match = useCallback(
    (a: Agent) => !q || [agentTitle(a), agentSpace(a), a.harness, a.where, a.cwd, a.preview].some((s) => s?.toLowerCase().includes(q)),
    [q],
  );
  // A search or a picked status always shows what it found; folding is for browsing.
  const canFold = !q && !filter;
  const shown = useCallback(
    (a: Agent) => {
      if (!match(a)) return false;
      if (!filter) return true;
      if (!isOnline(a)) return false;
      const st = effectiveAgentStatus(a);
      return filter === "idle" ? st === "idle" || st === "unknown" : st === filter;
    },
    [filter, isOnline, match],
  );

  const sections = useMemo((): StatusSection[] => {
    if (grouping !== "status") return [];
    const by: Record<GroupKey, Agent[]> = { blocked: [], working: [], done: [], idle: [], offline: [] };
    for (const a of inScope) {
      if (!shown(a)) continue;
      const st = effectiveAgentStatus(a);
      const g: GroupKey = !isOnline(a) ? "offline" : st === "blocked" || st === "working" || st === "done" ? st : "idle";
      by[g].push(a);
    }
    return GROUPS.filter((g) => by[g.key].length).map((g) => {
      const folded = canFold && foldedGroups.includes(g.key);
      return { key: g.key, title: g.title, count: by[g.key].length, folded, data: folded ? [] : by[g.key].sort(byRecent) };
    });
  }, [canFold, foldedGroups, grouping, inScope, isOnline, shown]);

  /** Computer → space groups, each sorted by who needs attention first. */
  const spaceGroups = useMemo((): {
    host: Device;
    fold: string;
    folded: boolean;
    groups: SpaceGroup[];
    count: number;
    counts: Record<AgentStatus, number>;
  }[] => {
    if (grouping !== "space") return [];
    const byHost = new Map<string, Map<string, Agent[]>>();
    for (const a of inScope) {
      if (!shown(a)) continue;
      const sp = agentSpace(a) ?? NO_SPACE;
      const m = byHost.get(a.deviceId) ?? new Map<string, Agent[]>();
      byHost.set(a.deviceId, m);
      m.set(sp, [...(m.get(sp) ?? []), a]);
    }
    const out: {
      host: Device;
      fold: string;
      folded: boolean;
      groups: SpaceGroup[];
      count: number;
      counts: Record<AgentStatus, number>;
    }[] = [];
    for (const h of hosts) {
      const m = byHost.get(h.id);
      if (!m) continue;
      const groups: SpaceGroup[] = [];
      let count = 0;
      const hostStatusCounts: Record<AgentStatus, number> = { blocked: 0, working: 0, done: 0, idle: 0, unknown: 0 };
      for (const [sp, list] of m) {
        const c: Record<AgentStatus, number> = { blocked: 0, working: 0, done: 0, idle: 0, unknown: 0 };
        for (const a of list) {
          if (h.online) {
            const st = effectiveAgentStatus(a);
            c[st]++;
            hostStatusCounts[st]++;
          }
        }
        list.sort((x, y) => (h.online ? RANK[effectiveAgentStatus(x)] - RANK[effectiveAgentStatus(y)] : 0) || byRecent(x, y));
        const fold = `space:${h.id}:${sp}`;
        const folded = canFold && foldedGroups.includes(fold);
        count += list.length;
        groups.push({ fold, host: h.id, space: sp === NO_SPACE ? null : sp, counts: c, offline: !h.online, folded, data: folded ? [] : list, total: list.length });
      }
      // Spaces with someone waiting first, then the busiest, then the most recently active; "no space" last.
      groups.sort((x, y) => {
        if ((x.space === null) !== (y.space === null)) return x.space === null ? 1 : -1;
        const r = (g: SpaceGroup) => (g.counts.blocked ? 0 : g.counts.working ? 1 : 2);
        const latest = (g: SpaceGroup) => Math.max(0, ...(m.get(g.space ?? NO_SPACE) ?? []).map(recent));
        return r(x) - r(y) || latest(y) - latest(x);
      });
      const hostFold = `host:${h.id}`;
      out.push({
        host: h,
        fold: hostFold,
        folded: canFold && foldedGroups.includes(hostFold),
        groups,
        count,
        counts: hostStatusCounts,
      });
    }
    return out;
  }, [canFold, foldedGroups, grouping, hosts, inScope, shown]);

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
    (key: string) => setSettings({ foldedGroups: foldedGroups.includes(key) ? foldedGroups.filter((k) => k !== key) : [...foldedGroups, key] }),
    [foldedGroups, setSettings],
  );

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
                      setDeleteSpaceTarget({ host: g.host, spaceId: resolveAuthoritativeSpaceId(cached?.spaces, g.space!), name: g.space!, count: g.total });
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
          deviceName={multiHost && !item.inSpace ? devices[item.agent.deviceId]?.name : undefined}
          minute={minute}
          plainTitle={item.inSpace}
          lastInSection={item.lastInSection}
          onLongPress={openMenu}
        />
      );
    },
    [canFold, devices, isOnline, minute, multiHost, openMenu, p, toggleFold],
  );
  const rowKey = useCallback((r: AgentListRow) => r.key, []);
  const rowType = useCallback((r: AgentListRow) => r.kind, []);

  const scopeTitle = hostFilter ? devices[hostFilter]?.name ?? hostFilter : "Agents";
  const allSelected = !activeSpace && !filter;

  const empty =
    link !== "online" ? (
      <EmptyState mood="sleepy" title="还在连服务器" body="连上以后，各台电脑上的 Agent 会出现在这里。" />
    ) : hosts.length === 0 ? (
      <EmptyState mood="sleepy" title="还没有电脑加入" body="在电脑上运行 hrp up，再到“设备”页点“扫一扫”扫它显示的二维码。" />
    ) : (
      <EmptyState
        mood="sleepy"
        title={filter || activeSpace || q ? "这里空空的" : "还没有 Agent"}
        body={filter || activeSpace || q ? "换个空间或关键词试试。" : "点右上角的“+”开一个。"}
      />
    );

  const menuSpace = menu ? agentSpace(menu) : null;
  const menuOnline = menu ? isOnline(menu) : false;
  const menuActions: SheetAction[] = menu
    ? [
        ...(canUseMobileChatUi(menu)
          ? [{ key: "chat", label: "打开对话", icon: "chat-processing-outline" as const, onPress: () => router.push({ pathname: "/agent/[key]", params: { key: menu.key, tab: "chat" } }) }]
          : []),
        { key: "term", label: "看终端", icon: "console", onPress: () => router.push({ pathname: "/agent/[key]", params: { key: menu.key, tab: "terminal" } }) },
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

  const padLeft = horizontalPad(space.lg, insets.left);
  const padRight = horizontalPad(space.lg, insets.right);

  return (
    <PageBackground>
      <View style={{ paddingTop: insets.top + space.xs }}>
        <ConnectionBanner />
      </View>

      {/* Clean monochrome header: drawer trigger, non-duplicated title, top-right search + view + shells + create */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingLeft: padLeft,
          paddingRight: padRight,
          paddingTop: space.xs,
          paddingBottom: space.xs,
        }}
      >
        <IconTile icon="menu" tone="plain" size={36} iconSize={18} onPress={sidebar.show} a11y="打开侧栏：电脑和空间" />
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text numberOfLines={1} style={{ flexShrink: 1, fontFamily: fonts.bodyBold, fontSize: 17, color: p.ink, letterSpacing: -0.2 }}>
            {scopeTitle}
          </Text>
          <Text style={{ fontFamily: fonts.mono, fontSize: 12, color: p.faint }}>{onHost.length}</Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
          <IconTile
            icon="search"
            tone="plain"
            size={36}
            iconSize={17}
            active={searching || Boolean(query)}
            onPress={() => {
              setSearching((v) => {
                if (v) setQuery("");
                return !v;
              });
            }}
            a11y={searching ? "收起搜索" : "搜索 Agent 或空间"}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={grouping === "status" ? "切换为按空间分组" : "切换为按状态分组"}
            onPress={() => setSettings({ agentGrouping: grouping === "status" ? "space" : "status" })}
            hitSlop={4}
            style={({ pressed }) => ({
              width: 36,
              height: 36,
              borderRadius: 18,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: pressed ? p.surface3 : p.surface,
              borderWidth: 1,
              borderColor: p.divider,
            })}
          >
            <MaterialCommunityIcons
              name={grouping === "status" ? "folder-outline" : "format-list-bulleted"}
              size={17}
              color={p.ink}
            />
          </Pressable>
          <IconTile
            icon="terminal"
            tone="plain"
            size={36}
            iconSize={17}
            active={showShells}
            onPress={() => setShowShells((v) => !v)}
            a11y={showShells ? "隐藏普通终端" : "显示普通终端"}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={activeSpace ? `在空间 ${activeSpace} 新建 agent` : "新建 agent 或空间"}
            onPress={() => setCreate({ host: hostFilter, spaceName: activeSpace })}
            hitSlop={4}
            style={({ pressed }) => ({
              width: 36,
              height: 36,
              flexShrink: 0,
              borderRadius: 18,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: pressed ? p.primaryPressed : p.primary,
              transform: [{ scale: pressed ? 0.94 : 1 }],
            })}
          >
            <CuteIcon name="plus" size={17} color={p.onPrimary} strokeWidth={2.6} />
          </Pressable>
        </View>
      </View>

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

      {/* Compact active filter context strip (only shown when attention-needed or sidebar space filter is active) */}
      {(activeSpace || counts.blocked > 0 || filter) ? (
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 6,
            paddingLeft: padLeft,
            paddingRight: padRight,
            paddingBottom: space.xs,
          }}
        >
          {activeSpace ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`清除空间筛选 ${activeSpace}`}
              onPress={() => setSpaceFilter(null)}
              style={({ pressed }) => ({
                height: 28,
                paddingHorizontal: 10,
                borderRadius: radius.pill,
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                backgroundColor: pressed ? p.surface3 : p.primary,
              })}
            >
              <Text numberOfLines={1} style={{ maxWidth: 160, fontFamily: fonts.bodySemi, fontSize: 12, color: p.onPrimary }}>
                空间 · {activeSpace}
              </Text>
              <MaterialCommunityIcons name="close" size={13} color={p.onPrimary} />
            </Pressable>
          ) : null}
          {counts.blocked > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected: filter === "blocked" }}
              accessibilityLabel={`需要你 ${counts.blocked} 个`}
              onPress={() => setFilter((cur) => (cur === "blocked" ? null : "blocked"))}
              style={({ pressed }) => ({
                height: 28,
                paddingHorizontal: 10,
                borderRadius: radius.pill,
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                backgroundColor: filter === "blocked" ? p.primary : pressed ? p.surface3 : p.surface2,
                borderWidth: filter === "blocked" ? 0 : StyleSheet.hairlineWidth,
                borderColor: p.divider,
              })}
            >
              <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: p.almaDotBlocked }} />
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: filter === "blocked" ? p.onPrimary : p.ink }}>
                需要你 {counts.blocked}
              </Text>
            </Pressable>
          ) : null}
          {!allSelected && filter && filter !== "blocked" ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => setFilter(null)}
              style={({ pressed }) => ({
                height: 28,
                paddingHorizontal: 10,
                borderRadius: radius.pill,
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                backgroundColor: pressed ? p.surface3 : p.surface2,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: p.divider,
              })}
            >
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.muted }}>显示全部</Text>
            </Pressable>
          ) : null}
        </View>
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
            setSpaceFilter(spaceName);
            setQuery("");
            setSearching(false);
          }}
          onOpenAgent={(agent) => {
            Keyboard.dismiss();
            router.push({ pathname: "/agent/[key]", params: { key: agent.key, tab: agent.isShell ? "terminal" : "chat" } });
          }}
          onOpenMessageAgent={(agent) => {
            Keyboard.dismiss();
            router.push({ pathname: "/agent/[key]", params: { key: agent.key, tab: "chat" } });
          }}
          onArchivedHit={(hit) => {
            Keyboard.dismiss();
            setToast(`历史会话「${hit.title || hit.sessionKey}」当前未在运行中`);
          }}
        />
      ) : (
        <FlashList
          data={rows}
          keyExtractor={rowKey}
          getItemType={rowType}
          renderItem={renderRow}
          ListEmptyComponent={empty}
          removeClippedSubviews={false}
          drawDistance={500}
          contentContainerStyle={{ paddingLeft: padLeft, paddingRight: padRight, paddingBottom: space.xl, paddingTop: 2 }}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} colors={[p.primary]} />}
          keyboardShouldPersistTaps="handled"
        />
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
          scopeCount: onHost.length,
          spaceFilter: activeSpace,
          onSpace: setSpaceFilter,
          onNewSpace: () => {
            sidebar.hide();
            setCreate({ host: hostFilter, spaceName: null });
          },
          onNewInSpace: (name) => {
            sidebar.hide();
            setCreate({ host: hostFilter, spaceName: name });
          },
          onDeleteSpace: (name) => {
            sidebar.hide();
            const matchAgents = onHost.filter((a) => agentSpace(a) === name);
            const targetHost = hostFilter ?? matchAgents[0]?.deviceId ?? hosts.find((h) => h.online)?.id;
            if (!targetHost) {
              setToast("找不到在线电脑，无法关闭空间");
              return;
            }
            const cached = qc.getQueryData<{ spaces?: readonly SpaceInfoLike[] }>(["spaces.list", targetHost]);
            setDeleteSpaceTarget({ host: targetHost, spaceId: resolveAuthoritativeSpaceId(cached?.spaces, name), name, count: matchAgents.length });
          },
        }}
      />
      <PocketDialog
        visible={!!deleteSpaceTarget}
        onDismiss={() => {
          if (!deletingSpace) setDeleteSpaceTarget(null);
        }}
        title={deleteSpaceTarget ? `关闭空间「${deleteSpaceTarget.name}」？` : ""}
        body={
          deleteSpaceTarget
            ? `${deleteSpaceTarget.count > 0 ? `将关闭该空间并结束其中的 ${deleteSpaceTarget.count} 个运行中终端/Agent。` : "将移除该空间。"}磁盘上的文件夹与代码文件不会被删除。`
            : undefined
        }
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
              void call(tgt.host, "space.delete", buildMobileSpaceDeletePayload(tgt.name, tgt.spaceId))
                .then(() => {
                  if (activeSpace === tgt.name) setSpaceFilter(null);
                  setDeleteSpaceTarget(null);
                  qc.invalidateQueries({ queryKey: ["spaces.list", tgt.host] });
                  pingNow();
                  setToast(`已关闭空间「${tgt.name}」`);
                })
                .catch((e) => setToast((e as Error).message || "关闭空间失败"))
                .finally(() => setDeletingSpace(false));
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
      <PocketToast visible={!!toast} message={toast} onDismiss={() => setToast(null)} bottom={space.lg} />
    </PageBackground>
  );
}
