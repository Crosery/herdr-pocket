import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { FlatList, Keyboard, Pressable, RefreshControl, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { router, useLocalSearchParams } from "expo-router";
import * as Clipboard from "expo-clipboard";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { Agent, AgentStatus, Device } from "@herdr-pocket/protocol";
import { ConnectionBanner, SpaceBadge } from "./agents";
import { StatusIndicatorGlyph } from "./StatusIndicatorGlyph";
import { EmptyState, HarnessAvatar, IconTile, PageBackground, PocketToast } from "./ui";
import { PocketActionSheet, PocketButton, PocketSearch, PocketSheet, type SheetAction } from "./pocket";
import { CreateAgentSheet, type CreateTarget } from "./CreateAgentSheet";
import { MobileSmartSearchResults, useMobileSmartSearch } from "./MobileSmartSearchResults";
import { allAgents, useLive, useSettings } from "../lib/store";
import { buildAlmaSpacePills } from "../lib/almaMobile";
import { agentSpace, agentTitle, canUseMobileChatUi, relTime } from "../lib/format";
import { computeV3TabBarMetrics, horizontalPad } from "../lib/layoutMetrics";
import { prefetchMobileSessionEvents } from "../lib/mobileSessionEventsCache";
import { sameAgentRowFields } from "../lib/mobileRenderStability";
import { resolveMobileAgentStatusKey, resolveMobileAgentStatusStyle } from "../lib/mobileUiHelpers";
import { pingNow } from "../lib/relay";
import { usePalette } from "../theme/theme";
import { agentStatusLabel, effectiveAgentStatus, fonts, radius, space } from "../theme/tokens";

export { resolveMobileAgentStatusStyle };

type ViewMode = "active" | "space";

const RANK: Record<AgentStatus, number> = { blocked: 0, working: 1, done: 2, idle: 3, unknown: 4 };
const recent = (a: Agent) => a.statusSince ?? a.updatedAt;
const byRecent = (x: Agent, y: Agent) => recent(y) - recent(x);

const PLATFORM_ICON: Record<string, "apple" | "linux" | "microsoft-windows" | "laptop"> = {
  darwin: "apple",
  linux: "linux",
  win32: "microsoft-windows",
};

type V3TaskRowProps = {
  agent: Agent;
  online: boolean;
  hostName?: string;
  showSpaceName: boolean;
  firstInGroup: boolean;
  lastInGroup: boolean;
  cardRadius: number;
  borderWidth: number;
  onLongPress: (agent: Agent) => void;
};

function sameV3TaskRowProps(a: V3TaskRowProps, b: V3TaskRowProps): boolean {
  return (
    a.online === b.online &&
    a.hostName === b.hostName &&
    a.showSpaceName === b.showSpaceName &&
    a.firstInGroup === b.firstInGroup &&
    a.lastInGroup === b.lastInGroup &&
    a.cardRadius === b.cardRadius &&
    a.borderWidth === b.borderWidth &&
    a.onLongPress === b.onLongPress &&
    sameAgentRowFields(a.agent, b.agent)
  );
}

const V3TaskRow = memo(function V3TaskRow({
  agent,
  online,
  hostName,
  showSpaceName,
  firstInGroup,
  lastInGroup,
  cardRadius,
  borderWidth,
  onLongPress,
}: V3TaskRowProps) {
  const p = usePalette();
  const statusKey = resolveMobileAgentStatusKey(agent, online);
  const baseStyle = resolveMobileAgentStatusStyle(statusKey, p);
  const rawStatusText = online ? agentStatusLabel(agent) : "离线";
  const statusText = statusKey === "working" && rawStatusText === "工作中" ? "运行中" : rawStatusText;
  const isWorkingStatus = statusKey === "working";
  const isDoneStatus = statusKey === "done";
  const workingCobalt = p.dark ? "#60A5FA" : "#2563EB";
  const workingBg = p.dark ? "rgba(96, 165, 250, 0.16)" : "rgba(37, 99, 235, 0.10)";
  const workingBorder = p.dark ? "rgba(96, 165, 250, 0.30)" : "rgba(37, 99, 235, 0.24)";
  const doneEmerald = p.dark ? "#34D399" : "#16A34A";
  const doneBg = p.dark ? "rgba(52, 211, 153, 0.14)" : "rgba(22, 163, 74, 0.10)";
  const doneBorder = p.dark ? "rgba(52, 211, 153, 0.30)" : "rgba(22, 163, 74, 0.24)";
  const statusStyle = isWorkingStatus
    ? { ...baseStyle, dot: workingCobalt, fg: workingCobalt, bg: workingBg, border: workingBorder }
    : isDoneStatus
      ? { ...baseStyle, dot: doneEmerald, fg: doneEmerald, bg: doneBg, border: doneBorder }
      : baseStyle;
  const originParts = [hostName ?? null, showSpaceName ? agentSpace(agent) : null].filter(Boolean);
  const originText = originParts.length > 0 ? originParts.join(" · ") : (agent.where || agent.harness || "");
  const primaryPort = agent.listeningPorts?.length ? `:${agent.listeningPorts[0]!.port}` : null;
  const subagentBadge = agent.subagents
    ? agent.subagentsWorking
      ? `${agent.subagentsWorking}/${agent.subagents}`
      : `${agent.subagents}子`
    : null;

  return (
    <Pressable
      onPressIn={online && !agent.isShell ? () => { void prefetchMobileSessionEvents(agent.deviceId, agent.key, agent.sessionKey); } : undefined}
      onPress={() => {
        Keyboard.dismiss();
        router.push({ pathname: "/agent/[key]", params: { key: agent.key, tab: agent.isShell ? "terminal" : "chat" } });
      }}
      onLongPress={() => onLongPress(agent)}
      style={({ pressed }) => ({
        flexDirection: "row", alignItems: "center", gap: 11, paddingHorizontal: 13, paddingVertical: 11,
        backgroundColor: pressed ? p.surface2 : p.surface,
        borderLeftWidth: borderWidth, borderRightWidth: borderWidth,
        borderTopWidth: firstInGroup ? borderWidth : StyleSheet.hairlineWidth,
        borderBottomWidth: lastInGroup ? borderWidth : 0,
        borderColor: p.divider,
        borderTopLeftRadius: firstInGroup ? cardRadius : 0, borderTopRightRadius: firstInGroup ? cardRadius : 0,
        borderBottomLeftRadius: lastInGroup ? cardRadius : 0, borderBottomRightRadius: lastInGroup ? cardRadius : 0,
        marginBottom: lastInGroup ? space.md : 0,
      })}
    >
      <View style={{ position: "relative", flexShrink: 0 }}>
        <HarnessAvatar harness={agent.harness} isShell={agent.isShell} size={34} />
        {isDoneStatus ? (
          <View style={{ position: "absolute", right: -3, bottom: -3, width: 14, height: 14, borderRadius: 7, backgroundColor: statusStyle.dot, borderWidth: 1.5, borderColor: p.surface, alignItems: "center", justifyContent: "center" }}>
            <MaterialCommunityIcons name="check" size={9} color="#FFFFFF" />
          </View>
        ) : (
          <View style={{ position: "absolute", right: -2, bottom: -2, width: 11, height: 11, borderRadius: 6, backgroundColor: statusStyle.dot, borderWidth: 2, borderColor: p.surface }} />
        )}
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 5, overflow: "hidden" }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0 }}>
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontFamily: fonts.bodyBold, fontSize: 14.5, color: online ? p.ink : p.muted }}>{agentTitle(agent)}</Text>
          <Text numberOfLines={1} style={{ flexShrink: 0, fontFamily: fonts.mono, fontSize: 11.5, color: p.faint }}>{relTime(agent.statusSince ?? agent.updatedAt)}</Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0 }}>
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: 12, fontFamily: fonts.body, color: p.muted }}>{originText}</Text>
          <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", gap: 5 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 7, paddingVertical: 2, borderRadius: radius.pill, backgroundColor: statusStyle.bg, borderWidth: 1, borderColor: statusStyle.border }}>
              <StatusIndicatorGlyph state={statusStyle.tone} compact size={13} />
              <Text numberOfLines={1} style={{ fontSize: 11, fontFamily: fonts.bodySemi, color: statusStyle.fg }}>{statusText}</Text>
            </View>
            {primaryPort ? (
              <View style={{ paddingHorizontal: 6, paddingVertical: 2, borderRadius: radius.pill, backgroundColor: p.surface2, borderWidth: 1, borderColor: p.divider }}>
                <Text numberOfLines={1} style={{ fontSize: 10.5, fontFamily: fonts.mono, color: p.muted }}>{primaryPort}</Text>
              </View>
            ) : null}
            {subagentBadge ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 3, paddingHorizontal: 6, paddingVertical: 2, borderRadius: radius.pill, backgroundColor: agent.subagentsWorking ? p.skyContainer : p.surface2, borderWidth: 1, borderColor: p.divider }}>
                <MaterialCommunityIcons name="source-branch" size={10.5} color={agent.subagentsWorking ? p.sky : p.muted} />
                <Text numberOfLines={1} style={{ fontSize: 10.5, fontFamily: fonts.mono, color: agent.subagentsWorking ? p.sky : p.muted }}>{subagentBadge}</Text>
              </View>
            ) : null}
          </View>
        </View>
      </View>
    </Pressable>
  );
}, sameV3TaskRowProps);

type V3ListRow =
  | { kind: "search"; key: string }
  | { kind: "controls"; key: string }
  | { kind: "empty"; key: string }
  | { kind: "sec_header"; key: string; secKey: string; title: string; count: number; isFolded: boolean }
  | { kind: "space_header"; key: string; label: string; deviceId: string; hostName?: string; hostOnline: boolean }
  | { kind: "agent"; key: string; agent: Agent; online: boolean; hostName?: string; showSpaceName: boolean; firstInGroup: boolean; lastInGroup: boolean; cardRadius: number; borderWidth: number };

const v3RowKey = (item: V3ListRow) => item.key;

export function AgentsHubV3() {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const { host } = useLocalSearchParams<{ host?: string }>();
  const agentsByHost = useLive((s) => s.agents);
  const devices = useLive((s) => s.devices);
  const link = useLive((s) => s.link);
  const showShellsDefault = useSettings((s) => s.showShells);
  const hostFilterSaved = useSettings((s) => s.hostFilter);
  const setSettings = useSettings((s) => s.set);

  const [statusFilter, setStatusFilter] = useState<AgentStatus | null>(null);
  const [spaceFilter, setSpaceFilter] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<ViewMode>("active");
  const [hostSheetOpen, setHostSheetOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [showShells, setShowShells] = useState(showShellsDefault);
  const [refreshing, setRefreshing] = useState(false);
  const [create, setCreate] = useState<CreateTarget | null>(null);
  const [menu, setMenu] = useState<Agent | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [folded, setFolded] = useState<Record<string, boolean>>({});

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
  const spaces = useMemo(() => {
    return spacePills.map((sp): [string, { count: number; blocked: number; deviceId: string }] => [
      sp.name,
      { count: sp.count, blocked: sp.blocked, deviceId: sp.deviceId },
    ]);
  }, [spacePills]);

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
      !statusFilter
        ? inScope
        : inScope.filter((a) => isOnline(a) && effectiveAgentStatus(a) === statusFilter),
    [inScope, isOnline, statusFilter],
  );
  const smartSearch = useMobileSmartSearch({
    query,
    agents: searchScopeAgents,
    devices,
    hosts,
    hostFilter,
    activeSpace,
    statusFilter,
    isOnline,
  });
  const visibleAgents = useMemo(() => {
    return inScope
      .filter((a) => {
        if (q && ![agentTitle(a), a.harness, a.where, a.cwd, a.preview].some((s) => s?.toLowerCase().includes(q))) return false;
        if (statusFilter) {
          if (!isOnline(a)) return false;
          return effectiveAgentStatus(a) === statusFilter;
        }
        return true;
      })
      .sort((x, y) => {
        const ox = isOnline(x);
        const oy = isOnline(y);
        if (ox !== oy) return ox ? -1 : 1;
        return (ox ? RANK[effectiveAgentStatus(x)] - RANK[effectiveAgentStatus(y)] : 0) || byRecent(x, y);
      });
  }, [inScope, isOnline, q, statusFilter]);

  const almaSections = useMemo(() => {
    const buckets: { key: string; title: string; list: Agent[] }[] = [
      { key: "blocked", title: "需要你", list: [] },
      { key: "working", title: "进行中", list: [] },
      { key: "done", title: "已完成", list: [] },
      { key: "other", title: "空闲与离线", list: [] },
    ];
    for (const a of visibleAgents) {
      if (!isOnline(a)) {
        buckets[3]!.list.push(a);
        continue;
      }
      const st = effectiveAgentStatus(a);
      if (st === "blocked") buckets[0]!.list.push(a);
      else if (st === "working") buckets[1]!.list.push(a);
      else if (st === "done") buckets[2]!.list.push(a);
      else buckets[3]!.list.push(a);
    }
    return buckets.filter((b) => b.list.length > 0);
  }, [isOnline, visibleAgents]);

  const spaceGroups = useMemo(() => {
    const map = new Map<string, { key: string; label: string; deviceId: string; list: Agent[]; blocked: number }>();
    for (const a of visibleAgents) {
      const sp = agentSpace(a) ?? "";
      const k = `${a.deviceId}:${sp}`;
      const cur = map.get(k) ?? { key: k, label: sp || "未分空间", deviceId: a.deviceId, list: [], blocked: 0 };
      cur.list.push(a);
      if (isOnline(a) && effectiveAgentStatus(a) === "blocked") cur.blocked += 1;
      map.set(k, cur);
    }
    return [...map.values()].sort(
      (a, b) => b.blocked - a.blocked || Number(b.label !== "未分空间") - Number(a.label !== "未分空间") || byRecent(a.list[0]!, b.list[0]!),
    );
  }, [isOnline, visibleAgents]);

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    pingNow();
    setTimeout(() => setRefreshing(false), 700);
  }, []);

  const onlineHostCount = hosts.filter((h) => h.online).length;
  const scopeTitle = hostFilter ? devices[hostFilter]?.name ?? hostFilter : "全部电脑";
  const scopeOnline = hostFilter ? Boolean(devices[hostFilter]?.online) : onlineHostCount > 0;
  const padLeft = horizontalPad(space.lg, insets.left);
  const padRight = horizontalPad(space.lg, insets.right);
  const v3TabBar = computeV3TabBarMetrics(insets.bottom);

  const openMenu = useCallback((agent: Agent) => setMenu(agent), []);
  const multiHost = !hostFilter && hosts.length > 1;
  const v3Rows = useMemo<V3ListRow[]>(() => {
    if (q) return [{ kind: "search", key: "v3-search" }];
    const out: V3ListRow[] = [{ kind: "controls", key: "v3-controls" }];
    if (visibleAgents.length === 0) {
      out.push({ kind: "empty", key: "v3-empty" });
      return out;
    }
    if (viewMode === "active") {
      for (const sec of almaSections) {
        const isFolded = Boolean(folded[sec.key]) && !q && !statusFilter;
        out.push({ kind: "sec_header", key: `sec:${sec.key}`, secKey: sec.key, title: sec.title, count: sec.list.length, isFolded });
        if (!isFolded) {
          for (let i = 0; i < sec.list.length; i += 1) {
            const a = sec.list[i]!;
            out.push({
              kind: "agent",
              key: `a:${a.key}`,
              agent: a,
              online: isOnline(a),
              hostName: multiHost ? devices[a.deviceId]?.name : undefined,
              showSpaceName: true,
              firstInGroup: i === 0,
              lastInGroup: i === sec.list.length - 1,
              cardRadius: 14,
              borderWidth: StyleSheet.hairlineWidth,
            });
          }
        }
      }
      return out;
    }
    for (const g of spaceGroups) {
      out.push({
        kind: "space_header",
        key: `sp:${g.key}`,
        label: g.label,
        deviceId: g.deviceId,
        hostName: multiHost ? devices[g.deviceId]?.name : undefined,
        hostOnline: Boolean(devices[g.deviceId]?.online),
      });
      for (let i = 0; i < g.list.length; i += 1) {
        const a = g.list[i]!;
        out.push({
          kind: "agent",
          key: `sp-a:${a.key}`,
          agent: a,
          online: isOnline(a),
          hostName: multiHost ? devices[a.deviceId]?.name : undefined,
          showSpaceName: false,
          firstInGroup: i === 0,
          lastInGroup: i === g.list.length - 1,
          cardRadius: 18,
          borderWidth: 1,
        });
      }
    }
    return out;
  }, [almaSections, devices, folded, isOnline, multiHost, q, spaceGroups, statusFilter, viewMode, visibleAgents.length]);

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

  return (
    <PageBackground>
      <View style={{ paddingTop: insets.top + space.xs }}>
        <ConnectionBanner />
      </View>

      {/* Single focused top bar — grounded host/space scope trigger + Search / Shell / New */}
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
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`切换电脑或空间：当前 ${scopeTitle}`}
          onPress={() => setHostSheetOpen(true)}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 7,
            minHeight: 38,
            maxWidth: 228,
            paddingLeft: 11,
            paddingRight: 10,
            borderRadius: radius.pill,
            backgroundColor: pressed ? p.surface3 : p.surface,
            borderWidth: 1,
            borderColor: hostSheetOpen ? p.primary : p.divider,
          })}
        >
          <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: scopeOnline ? p.ink : p.faint }} />
          <Text numberOfLines={1} style={{ flexShrink: 1, fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>
            {activeSpace ? `${scopeTitle} · ${activeSpace}` : scopeTitle}
          </Text>
          <View style={{ backgroundColor: p.surface2, borderRadius: radius.pill, paddingHorizontal: 6, paddingVertical: 1 }}>
            <Text style={{ fontFamily: fonts.monoBold, fontSize: 11, color: p.muted }}>{inScope.length}</Text>
          </View>
          <MaterialCommunityIcons name="chevron-down" size={16} color={p.muted} />
        </Pressable>

        <View style={{ flex: 1 }} />
        <IconTile
          icon="search"
          tone="plain"
          size={38}
          active={searching || Boolean(query)}
          onPress={() => {
            setSearching((v) => {
              if (v) setQuery("");
              return !v;
            });
          }}
          a11y={searching ? "收起搜索" : "搜索"}
        />
        <IconTile icon="terminal" tone="plain" size={38} active={showShells} onPress={() => setShowShells((v) => !v)} a11y="显示普通终端" />
        <IconTile icon="plus" tone="soft" size={38} onPress={() => setCreate({ host: hostFilter, spaceName: activeSpace })} a11y="新建 Agent" />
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
            placeholder="搜索空间、标题或消息内容..."
            value={query}
            onChangeText={setQuery}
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

      <FlatList
        data={v3Rows}
        keyExtractor={v3RowKey}
        initialNumToRender={14}
        maxToRenderPerBatch={10}
        windowSize={5}
        removeClippedSubviews={false}
        keyboardShouldPersistTaps="handled"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} colors={[p.primary]} />}
        contentContainerStyle={{
          paddingLeft: padLeft,
          paddingRight: padRight,
          paddingTop: space.xs,
          paddingBottom: v3TabBar.scrollBottomPadding,
        }}
        renderItem={({ item }) => {
          if (item.kind === "search") {
            return (
              <MobileSmartSearchResults
                scrollable={false}
                results={smartSearch.results}
                deepLoading={smartSearch.deepLoading}
                deepError={smartSearch.deepError}
                agentByKey={smartSearch.agentByKey}
                agentBySessionKey={smartSearch.agentBySessionKey}
                multiHost={multiHost}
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
            );
          }
          if (item.kind === "controls") {
            return (
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6, minWidth: 0, marginBottom: space.md }}>
                <View style={{ flex: 1, minWidth: 0, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                  {(
                    [
                      { key: null, label: "全部", count: 0, dot: null },
                      { key: "blocked" as const, label: "需要你", count: counts.blocked, dot: p.almaDotBlocked },
                      { key: "working" as const, label: "进行中", count: counts.working, dot: p.almaDotWorking },
                      { key: "done" as const, label: "已完成", count: counts.done, dot: p.muted },
                    ] as const
                  ).map((chip) => {
                    const on = chip.key === null ? statusFilter === null && !activeSpace : statusFilter === chip.key;
                    if (chip.key !== null && chip.count === 0 && !on) return null;
                    return (
                      <Pressable
                        key={chip.label}
                        onPress={() => {
                          if (chip.key === null) {
                            setStatusFilter(null);
                            setSpaceFilter(null);
                          } else {
                            setStatusFilter(on ? null : chip.key);
                          }
                        }}
                        style={{
                          flexShrink: 0,
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 5,
                          height: 30,
                          paddingHorizontal: 11,
                          borderRadius: radius.pill,
                          backgroundColor: on ? p.primary : p.surface2,
                          borderWidth: on ? 0 : StyleSheet.hairlineWidth,
                          borderColor: p.divider,
                        }}
                      >
                        {chip.dot ? <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: on ? p.onPrimary : chip.dot }} /> : null}
                        <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: on ? p.onPrimary : p.ink }}>
                          {chip.label}
                        </Text>
                        {chip.count > 0 ? (
                          <Text style={{ fontFamily: fonts.monoBold, fontSize: 11.5, color: on ? p.onPrimary : p.muted }}>{chip.count}</Text>
                        ) : null}
                      </Pressable>
                    );
                  })}
                  {activeSpace ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`清除空间筛选 ${activeSpace}`}
                      onPress={() => setSpaceFilter(null)}
                      style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", gap: 4, height: 30, paddingHorizontal: 10, borderRadius: radius.pill, backgroundColor: p.primary }}
                    >
                      <Text numberOfLines={1} style={{ maxWidth: 120, fontFamily: fonts.bodySemi, fontSize: 12, color: p.onPrimary }}>
                        {activeSpace}
                      </Text>
                      <MaterialCommunityIcons name="close" size={13} color={p.onPrimary} />
                    </Pressable>
                  ) : null}
                </View>
                <Pressable
                  onPress={() => setViewMode((m) => (m === "active" ? "space" : "active"))}
                  style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", gap: 4, minHeight: 30, paddingHorizontal: 10, borderRadius: radius.pill, backgroundColor: p.surface, borderWidth: 1, borderColor: p.divider }}
                >
                  <MaterialCommunityIcons name={viewMode === "active" ? "folder-outline" : "format-list-bulleted"} size={14} color={p.muted} />
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: p.muted }}>
                    {viewMode === "active" ? "按空间" : "按状态"}
                  </Text>
                </Pressable>
              </View>
            );
          }
          if (item.kind === "empty") {
            return link !== "online" ? (
              <EmptyState mood="sleepy" title="还在连服务器" body="连上以后，各台电脑上的 agent 会出现在这里。" />
            ) : hosts.length === 0 ? (
              <EmptyState mood="sleepy" title="还没有电脑加入" body="在电脑上运行 hrp up，再到“设备”页扫码配对。" />
            ) : (
              <EmptyState mood="sleepy" title={statusFilter || q ? "这里空空的" : "还没有 agent"} body={statusFilter || q ? "换个筛选条件试试。" : "点右上角的“+”开一个。"} />
            );
          }
          if (item.kind === "sec_header") {
            return (
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: !item.isFolded }}
                onPress={() => setFolded((prev) => ({ ...prev, [item.secKey]: !prev[item.secKey] }))}
                style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 2, paddingVertical: 4, marginBottom: item.isFolded ? space.md : 4 }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: p.muted }}>{item.title}</Text>
                  <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.faint }}>{item.count}</Text>
                </View>
                <MaterialCommunityIcons name={item.isFolded ? "chevron-right" : "chevron-down"} size={16} color={p.faint} />
              </Pressable>
            );
          }
          if (item.kind === "space_header") {
            return (
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingHorizontal: 2, marginBottom: 6 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0, overflow: "hidden" }}>
                  {item.label !== "未分空间" ? <SpaceBadge name={item.label} size={22} /> : <MaterialCommunityIcons name="console" size={18} color={p.muted} />}
                  <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>
                    {item.label}
                  </Text>
                  {item.hostName ? (
                    <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, fontSize: 11.5, color: p.faint }}>
                      {item.hostName}
                    </Text>
                  ) : null}
                </View>
                {item.label !== "未分空间" && item.hostOnline ? (
                  <View style={{ flexShrink: 0 }}>
                    <IconTile icon="plus" tone="soft" size={30} iconSize={15} onPress={() => setCreate({ host: item.deviceId, spaceName: item.label })} a11y={`在 ${item.label} 新建`} />
                  </View>
                ) : null}
              </View>
            );
          }
          return (
            <V3TaskRow
              agent={item.agent}
              online={item.online}
              hostName={item.hostName}
              showSpaceName={item.showSpaceName}
              firstInGroup={item.firstInGroup}
              lastInGroup={item.lastInGroup}
              cardRadius={item.cardRadius}
              borderWidth={item.borderWidth}
              onLongPress={openMenu}
            />
          );
        }}
      />

      {hostSheetOpen ? (
        <V3HostSwitcherSheet
          hosts={hosts}
          onlineHostCount={onlineHostCount}
          allCount={all.length}
          hostFilter={hostFilter}
          hostCounts={hostCounts}
          hostBlockedCounts={hostBlockedCounts}
          spacePills={spacePills}
          activeSpace={activeSpace}
          onDismiss={() => setHostSheetOpen(false)}
          onSelectHost={(nextHost) => {
            setSettings({ hostFilter: nextHost });
            setHostSheetOpen(false);
          }}
          onSelectSpace={(nextSpace) => {
            setSpaceFilter(nextSpace);
            setHostSheetOpen(false);
          }}
        />
      ) : null}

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
      <PocketToast visible={!!toast} message={toast} onDismiss={() => setToast(null)} bottom={v3TabBar.composerBottomMargin} />
    </PageBackground>
  );
}

/** Mounted ONLY while the host/space switcher sheet is open, isolating `useLive.direct` from AgentsHubV3. */
function V3HostSwitcherSheet({
  hosts, onlineHostCount, allCount, hostFilter, hostCounts, hostBlockedCounts,
  spacePills, activeSpace, onDismiss, onSelectHost, onSelectSpace,
}: {
  hosts: Device[]; onlineHostCount: number; allCount: number; hostFilter: string | null;
  hostCounts: Record<string, number>; hostBlockedCounts: Record<string, number>;
  spacePills: ReturnType<typeof buildAlmaSpacePills>; activeSpace: string | null;
  onDismiss: () => void; onSelectHost: (hostId: string | null) => void; onSelectSpace: (spaceName: string | null) => void;
}) {
  const p = usePalette();
  const direct = useLive((s) => s.direct);
  return (
    <PocketSheet
      visible
      onDismiss={onDismiss}
      title="切换电脑与空间"
      sub={`${onlineHostCount} / ${hosts.length} 台电脑在线 · 向下滑动关闭`}
      maxHeight="82%"
      footer={
        <PocketButton variant="ghost" icon="qrcode-scan" block onPress={() => { onDismiss(); router.navigate("/devices"); }}>
          管理设备与扫码配对
        </PocketButton>
      }
    >
      <View style={{ gap: 6 }}>
        <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: p.muted }}>电脑</Text>
        <Pressable onPress={() => onSelectHost(null)} style={{ flexDirection: "row", alignItems: "center", gap: 10, padding: 10, borderRadius: 14, backgroundColor: !hostFilter ? p.accentContainer : p.surface, borderWidth: 1, borderColor: !hostFilter ? p.accentBorder : p.divider }}>
          <View style={{ width: 34, height: 34, borderRadius: 11, backgroundColor: !hostFilter ? p.surface : p.surface2, alignItems: "center", justifyContent: "center" }}>
            <MaterialCommunityIcons name="layers-outline" size={18} color={!hostFilter ? p.accentText : p.ink} />
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>全部电脑</Text>
            <Text style={{ fontSize: 11.5, color: p.muted }}>{onlineHostCount} / {hosts.length} 台在线</Text>
          </View>
          <Text style={{ fontFamily: fonts.monoBold, fontSize: 12.5, color: p.muted }}>{allCount}</Text>
          {!hostFilter ? <MaterialCommunityIcons name="check" size={17} color={p.primary} /> : null}
        </Pressable>
        {hosts.map((h: Device) => {
          const selected = hostFilter === h.id;
          const blockedN = hostBlockedCounts[h.id] ?? 0;
          const isDirect = Boolean(direct[h.id]);
          const icon = PLATFORM_ICON[h.platform ?? ""] ?? "laptop";
          return (
            <Pressable key={h.id} onPress={() => onSelectHost(selected ? null : h.id)} style={{ flexDirection: "row", alignItems: "center", gap: 10, padding: 10, borderRadius: 14, backgroundColor: selected ? p.accentContainer : p.surface, borderWidth: 1, borderColor: selected ? p.accentBorder : p.divider }}>
              <View style={{ width: 34, height: 34, borderRadius: 11, backgroundColor: selected ? p.surface : p.surface2, alignItems: "center", justifyContent: "center" }}>
                <MaterialCommunityIcons name={icon} size={18} color={selected ? p.accentText : p.ink} />
                <View style={{ position: "absolute", right: -2, bottom: -2, width: 9, height: 9, borderRadius: 5, backgroundColor: h.online ? p.ink : p.faint, borderWidth: 2, borderColor: p.surface }} />
              </View>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>{h.name}</Text>
                <Text style={{ fontSize: 11.5, color: p.muted }}>{h.online ? (isDirect ? "在线 · 局域网直连" : "在线 · 中转") : "离线"}</Text>
              </View>
              {blockedN > 0 ? (
                <View style={{ backgroundColor: p.errorContainer, borderRadius: radius.pill, paddingHorizontal: 7, paddingVertical: 2 }}>
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11, color: p.error }}>{blockedN} 待批准</Text>
                </View>
              ) : null}
              <Text style={{ fontFamily: fonts.monoBold, fontSize: 12.5, color: p.muted }}>{hostCounts[h.id] ?? 0}</Text>
              {selected ? <MaterialCommunityIcons name="check" size={17} color={p.primary} /> : null}
            </Pressable>
          );
        })}
      </View>
      {spacePills.length > 0 ? (
        <View style={{ gap: 6 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: p.muted }}>按空间筛选</Text>
            {activeSpace ? (
              <Pressable onPress={() => onSelectSpace(null)}>
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.accentText }}>全部空间</Text>
              </Pressable>
            ) : null}
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {spacePills.map((sp) => {
              const on = activeSpace === sp.name;
              return (
                <Pressable key={`sheet-sp:${sp.name}`} onPress={() => onSelectSpace(on ? null : sp.name)} style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 11, paddingVertical: 7, borderRadius: radius.pill, backgroundColor: on ? p.primary : p.surface, borderWidth: 1, borderColor: on ? p.primary : p.divider }}>
                  <SpaceBadge name={sp.name} size={18} />
                  <Text numberOfLines={1} style={{ maxWidth: 140, fontFamily: fonts.bodySemi, fontSize: 12.5, color: on ? p.onPrimary : p.ink }}>{sp.name}</Text>
                  <Text style={{ fontFamily: fonts.mono, fontSize: 11, color: on ? p.onPrimary : p.faint }}>{sp.count}</Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : null}
    </PocketSheet>
  );
}
