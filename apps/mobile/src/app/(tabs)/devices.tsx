import { memo, useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { AppState, FlatList, Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { useIsFocused } from "expo-router";
import { mobileRouter as router } from "../../lib/routerReadiness";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { Device, HostMetrics } from "@herdr-pocket/protocol";
import { ConnectionBanner } from "../../components/agents";
import { Card, EmptyState, PageBackground, PageTitle, SectionHeader } from "../../components/ui";
import { PocketActionSheet, PocketButton, PocketDialog } from "../../components/pocket";
import { HostToolsSheet } from "../../components/HostToolsSheet";
import { HostMetricsSheet } from "../../components/HostMetricsSheet";
import { MobilePortalModal } from "../../components/MobilePortalModal";
type HostConnSheetComp = ComponentType<{ visible: boolean; host: Device | null; onDismiss: () => void }>;
let cachedHostConnSheet: HostConnSheetComp | null = null;
function LazyHostConnectionSheet({ host, onDismiss }: { host: Device | null; onDismiss: () => void }) {
  const [Comp, setComp] = useState<HostConnSheetComp | null>(() => cachedHostConnSheet);
  useEffect(() => {
    if (!host || Comp) return;
    let alive = true;
    void import("../../components/MobileHostConnectionSheet").then((m) => {
      cachedHostConnSheet = m.MobileHostConnectionSheet;
      if (alive) setComp(() => m.MobileHostConnectionSheet);
    }).catch(() => {});
    return () => { alive = false; };
  }, [host, Comp]);
  return Comp ? <Comp visible host={host} onDismiss={onDismiss} /> : null;
}
import { useLive, useSettings } from "../../lib/store";
import { createRefGuardedSelector, selectDevicesListSig } from "../../lib/mobileTapPerf";
import { loadToken } from "../../lib/auth";
import * as relayMod from "../../lib/relay";
const { call, revokeDevice } = relayMod;
import { mobileLinkPriority } from "../../lib/mobileLinkPriority";
import { isMockServer } from "../../lib/mockFlag";
import { friendlyError, signOut } from "../../lib/session";
import { relTime } from "../../lib/format";
import {
  HOST_METRICS_POLL_INTERVAL_MS,
  HOST_METRICS_RPC_TIMEOUT_MS,
  HostMetricsRequestFence,
  LEGACY_HOST_METRICS_NOTICE,
  evaluateMetricSeverity,
  formatMetricsSummaryLine,
  isUnsupportedMetricsError,
  sanitizeHostMetrics,
  shouldPollHostMetrics,
} from "../../lib/hostMetricsFormat";
import {
  formatMobileDeviceActionSheetSub,
  formatMobileDeviceSubline,
  formatMobileDevicesHeaderSub,
  isMobileDeviceReachable,
  resolveLiveMobileDevice,
  resolveMobileDeviceAvailability,
  withMobileDirectReachability,
} from "../../lib/mobileDeviceAvailability";
import { computeV3TabBarMetrics, horizontalPad } from "../../lib/layoutMetrics";
import { usePalette } from "../../theme/theme";
import { fonts, radius, space } from "../../theme/tokens";

const PLATFORM_ICON: Record<string, "apple" | "linux" | "microsoft-windows" | "cellphone" | "laptop" | "android"> = {
  darwin: "apple",
  macos: "apple",
  linux: "linux",
  win32: "microsoft-windows",
  windows: "microsoft-windows",
  ios: "cellphone",
  android: "android",
  harmony: "cellphone",
};
const PLATFORM_LABEL: Record<string, string> = { darwin: "macOS", macos: "macOS", linux: "Linux", win32: "Windows", windows: "Windows", ios: "iOS", android: "Android", harmony: "HarmonyOS", web: "Web" };

interface HostMetricsPreview {
  metrics: HostMetrics | null;
  unsupported: boolean;
}

/** Max concurrent `host.metrics` summary RPCs across paired computers (prevents 12-host burst jank). */
const MAX_CONCURRENT_HOST_METRICS_POLLS = 2;

const unsupportedDevicesMetricsHosts = new Map<string, string>();

const DeviceRow = memo(function DeviceRow({
  d,
  isSelf,
  metricsPreview,
  onMore,
  onOpenMetrics,
  onOpenRemoteDesktop,
}: {
  d: Device;
  isSelf: boolean;
  metricsPreview?: HostMetricsPreview;
  onMore: (d: Device) => void;
  onOpenMetrics: (d: Device) => void;
  onOpenRemoteDesktop: (d: Device) => void;
}) {
  const p = usePalette();
  const icon = PLATFORM_ICON[d.platform ?? ""] ?? (d.kind === "host" ? "laptop" : "cellphone");
  // Narrow per-host selectors so unrelated agent heartbeats NEVER re-render DevicesScreen or other DeviceRows.
  const agentCount = useLive((x) => (d.kind === "host" ? (x.agents[d.id]?.length ?? 0) : 0));
  const direct = useLive((x) => x.direct[d.id]);
  const sub = [
    PLATFORM_LABEL[d.platform ?? ""] ?? d.platform,
    d.kind === "host" ? `${agentCount} 个 agent` : "手机端",
    d.online || Boolean(d.kind === "host" && direct) ? "在线" : `离线 · ${relTime(d.lastSeenAt)}`,
    d.kind === "host" && (d.online || Boolean(direct)) ? (direct ? "直连" : "中继") : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const isOnlineHost = d.kind === "host" && (d.online || Boolean(direct));
  const link = useLive((x) => x.link);
  const availability = resolveMobileDeviceAvailability(d, { link, hasDirect: Boolean(direct) });
  const displaySub =
    link === "online"
      ? sub
      : formatMobileDeviceSubline({
          device: d,
          platformLabel: PLATFORM_LABEL[d.platform ?? ""] ?? d.platform,
          agentCount,
          relTimeText: relTime(d.lastSeenAt),
          availability,
        });
  const canInteractHost = link === "online" ? isOnlineHost : availability.canInteractHost;
  const reachable = availability.reachable;
  const metricsSummary = metricsPreview?.metrics ? formatMetricsSummaryLine(metricsPreview.metrics) : null;
  const metricsSeverity = metricsPreview?.metrics ? evaluateMetricSeverity(metricsPreview.metrics) : null;
  const severityDotColor =
    metricsSeverity === "hot"
      ? p.error
      : metricsSeverity === "warn"
        ? p.warn
        : metricsSeverity === "normal"
          ? p.ink
          : p.faint;

  return (
    <Card
      onPress={d.kind === "host" ? () => router.navigate({ pathname: "/agents", params: { host: d.id } }) : undefined}
      accessibilityLabel={`${d.name}，${d.online ? "在线" : "离线"}`}
      style={{ paddingVertical: space.md, paddingLeft: space.lg, paddingRight: space.xs, gap: space.sm, backgroundColor: reachable ? p.surface : p.surface2 }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 50 }}>
        <View style={{ width: 42, height: 42, borderRadius: 21, backgroundColor: d.kind === "host" ? p.lavenderContainer : p.accentContainer, alignItems: "center", justifyContent: "center", opacity: reachable ? 1 : 0.55 }}>
          <MaterialCommunityIcons name={icon} size={21} color={p.ink} />
          <View style={{ position: "absolute", right: -1, bottom: -1, width: 12, height: 12, borderRadius: 6, borderWidth: 2, borderColor: p.surface, backgroundColor: reachable ? p.ink : p.faint }} />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, fontFamily: fonts.bodyBold, fontSize: 16, color: reachable ? p.ink : p.muted }}>
              {d.name}
            </Text>
            {isSelf ? (
              <View style={{ backgroundColor: p.accentContainer, borderRadius: radius.pill, paddingHorizontal: 8, paddingVertical: 1 }}>
                <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 11.5 }}>这台</Text>
              </View>
            ) : null}
          </View>
          <Text numberOfLines={1} style={{ fontSize: 13, color: reachable ? p.muted : p.faint }}>
            {displaySub}
          </Text>
          {canInteractHost && metricsSummary ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginTop: 2 }}>
              <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: severityDotColor }} />
              <Text
                numberOfLines={1}
                style={{
                  flex: 1,
                  fontFamily: fonts.mono,
                  fontSize: 11.5,
                  color: metricsSeverity === "hot" ? p.error : metricsSeverity === "warn" ? p.warn : p.muted,
                }}
              >
                {metricsSummary}
              </Text>
            </View>
          ) : canInteractHost && metricsPreview?.unsupported ? (
            <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.faint, marginTop: 2 }}>
              {LEGACY_HOST_METRICS_NOTICE}
            </Text>
          ) : null}
        </View>
        {isSelf ? (
          <View style={{ width: 44 }} />
        ) : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${d.name} 的更多操作`}
            onPress={() => onMore(d)}
            style={({ pressed }) => ({ width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.surface3 : "transparent" })}
          >
            <MaterialCommunityIcons name="dots-horizontal" size={22} color={p.muted} />
          </Pressable>
        )}
      </View>

      {canInteractHost ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingRight: space.md }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`打开 ${d.name} 远程桌面`}
            onPress={() => onOpenRemoteDesktop(d)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              paddingHorizontal: 12,
              paddingVertical: 6,
              borderRadius: radius.pill,
              backgroundColor: pressed ? p.surface3 : p.accentContainer,
              borderWidth: 1,
              borderColor: p.accentBorder,
            })}
          >
            <MaterialCommunityIcons name="monitor" size={14} color={p.accentText} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.accentText }}>远程桌面</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`查看 ${d.name} 实时硬件`}
            onPress={() => onOpenMetrics(d)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              paddingHorizontal: 12,
              paddingVertical: 6,
              borderRadius: radius.pill,
              backgroundColor: pressed ? p.surface3 : p.surface2,
              borderWidth: 1,
              borderColor: p.divider,
            })}
          >
            <MaterialCommunityIcons name="chip" size={14} color={p.ink} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.ink }}>实时硬件</Text>
          </Pressable>
        </View>
      ) : null}
    </Card>
  );
});

const DeviceMoreActionSheet = memo(function DeviceMoreActionSheet({
  more,
  sub,
  onDismiss,
  onOpenRemote,
  onOpenMetrics,
  onOpenTools,
  onRetryDirect,
  onOpenDiagnostics,
  onRevoke,
}: {
  more: Device;
  sub: string;
  onDismiss: () => void;
  onOpenRemote: (d: Device) => void;
  onOpenMetrics: (d: Device) => void;
  onOpenTools: (d: Device) => void;
  onRetryDirect: (d: Device) => void;
  onOpenDiagnostics: (d: Device) => void;
  onRevoke: (d: Device) => void;
}) {
  return (
    <PocketActionSheet
      visible
      onDismiss={onDismiss}
      title={more.name}
      sub={sub}
      actions={[
        ...(more.kind === "host"
          ? [
              ...(more.online
                ? [
                    { key: "remote", label: "远程桌面", sub: "直连主机屏幕，无需运行 Agent", icon: "monitor" as const, onPress: () => onOpenRemote(more) },
                    { key: "metrics", label: "实时硬件状态", sub: "查看 CPU、内存、磁盘、温度与显卡负载", icon: "chip" as const, onPress: () => onOpenMetrics(more) },
                  ]
                : []),
              { key: "direct", label: "尝试直连", sub: "主动探测局域网或端到端低延迟通道", icon: "lan-connect" as const, onPress: () => onRetryDirect(more) },
              { key: "diag", label: "连接诊断", sub: "查看中继、主机在线与直连三跳状态", icon: "pulse" as const, onPress: () => onOpenDiagnostics(more) },
              { key: "show", label: "只看它的 agent", icon: "filter-variant" as const, onPress: () => router.navigate({ pathname: "/agents", params: { host: more.id } }) },
              { key: "tools", label: "查看与更新组件", sub: "直接更新 hc、Herdr、uniflo 与守护进程", icon: "update" as const, onPress: () => onOpenTools(more) },
            ]
          : []),
        { key: "revoke", label: "移除这台设备", sub: "断开并作废授权", icon: "link-off" as const, danger: true, onPress: () => onRevoke(more) },
      ]}
    />
  );
});

export default function DevicesScreen() {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const isFocused = useIsFocused();
  const devicesSelector = useMemo(
    () => createRefGuardedSelector(
      (prev: { devices: Record<string, Device> }, next: { devices: Record<string, Device> }) => prev.devices === next.devices,
      (s: { devices: Record<string, Device> }) => selectDevicesListSig(s.devices),
      (s: { devices: Record<string, Device> }) => s.devices,
    ),
    [],
  );
  const devices = useLive(devicesSelector);
  const directMap = useLive((s) => s.direct);
  const link = useLive((s) => s.link);
  const self = useLive((s) => s.self);
  const server = useSettings((s) => s.server);
  const isDemo = isMockServer(server);
  const mobileUiV3 = useSettings((s) => s.mobileUiV3);
  const [target, setTarget] = useState<Device | null>(null);
  const [moreId, setMoreId] = useState<string | null>(null);
  const setMore = useCallback((d: Device | null) => setMoreId(d ? d.id : null), []);
  const rawMore = useMemo(() => (moreId ? devices[moreId] ?? null : null), [devices, moreId]);
  const more = useMemo(() => resolveLiveMobileDevice(moreId, devices, directMap), [devices, directMap, moreId]);
  const activeMore = useMemo(
    () => (link === "online" ? more : resolveLiveMobileDevice(moreId, devices, directMap, link)),
    [devices, directMap, link, more, moreId],
  );
  const moreAvailability = useMemo(
    () => (rawMore ? resolveMobileDeviceAvailability(rawMore, { link, hasDirect: Boolean(directMap[rawMore.id]) }) : null),
    [directMap, link, rawMore],
  );
  const [toolsHost, setToolsHost] = useState<Device | null>(null);
  const [metricsHost, setMetricsHost] = useState<Device | null>(null);
  const [remoteHost, setRemoteHost] = useState<Device | null>(null);
  const [diagHost, setDiagHost] = useState<Device | null>(null);
  const handleRetryDirect = useCallback((d: Device) => {
    relayMod.retryDirectLinkNow?.(d.id);
    setDiagHost(d);
  }, []);
  const [metricsByHost, setMetricsByHost] = useState<Record<string, HostMetricsPreview>>({});
  const [appActive, setAppActive] = useState(() => AppState.currentState === "active");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const metricsFenceRef = useRef<HostMetricsRequestFence>(new HostMetricsRequestFence());
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  useEffect(() => {
    const sub = AppState.addEventListener("change", (next) => {
      setAppActive(next === "active");
    });
    return () => sub.remove();
  }, []);

  const list = useMemo(
    () => Object.values(devices).sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "host" ? -1 : 1) || Number(b.online) - Number(a.online) || a.name.localeCompare(b.name)),
    [devices],
  );
  const hosts = useMemo(() => list.filter((d) => d.kind === "host"), [list]);
  const effectiveHosts = useMemo(() => withMobileDirectReachability(hosts, directMap, link), [directMap, hosts, link]);
  const allHostsSig = useMemo(
    () => effectiveHosts.map((h) => `${h.id}:${h.online ? 1 : 0}:${h.version ?? ""}`).join("|"),
    [effectiveHosts],
  );
  const onlineHosts = useMemo(() => effectiveHosts.filter((d) => d.online), [effectiveHosts]);
  const onlineHostsKey = useMemo(
    () => onlineHosts.map((h) => `${h.id}@${h.version ?? ""}`).join("|"),
    [onlineHosts],
  );
  const allHostsRef = useRef<Device[]>(effectiveHosts);
  allHostsRef.current = effectiveHosts;
  const hostsByIdRef = useRef<Map<string, Device>>(new Map());
  hostsByIdRef.current = new Map(effectiveHosts.map((h) => [h.id, h]));
  const onlineHostsRef = useRef<Device[]>(onlineHosts);
  onlineHostsRef.current = onlineHosts;
  const viewers = useMemo(() => list.filter((d) => d.kind === "viewer"), [list]);
  const headerSub = useMemo(
    () => formatMobileDevicesHeaderSub({ list, directMap, link, isDemo }),
    [directMap, isDemo, link, list],
  );

  const reconcileHostMetricsNow = useCallback(() => {
    const invalidated = metricsFenceRef.current.reconcile(allHostsRef.current);
    if (invalidated.length === 0) return;
    for (const id of invalidated) {
      unsupportedDevicesMetricsHosts.delete(id);
    }
    setMetricsByHost((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const id of invalidated) {
        if (id in next) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  useEffect(() => {
    reconcileHostMetricsNow();
  }, [allHostsSig, reconcileHostMetricsNow]);

  const pollOneHostMetrics = useCallback((h: Device): Promise<void> => {
    const liveHost = hostsByIdRef.current.get(h.id);
    if (!liveHost || !liveHost.online) return Promise.resolve();
    const verSig = `${liveHost.id}:${liveHost.version ?? ""}`;
    if (unsupportedDevicesMetricsHosts.get(liveHost.id) === verSig) {
      setMetricsByHost((prev) =>
        prev[liveHost.id]?.unsupported ? prev : { ...prev, [liveHost.id]: { metrics: null, unsupported: true } },
      );
      return Promise.resolve();
    }
    const token = metricsFenceRef.current.begin(liveHost.id, verSig, false);
    if (!token) return Promise.resolve();
    return call(liveHost.id, "host.metrics", {}, HOST_METRICS_RPC_TIMEOUT_MS)
      .then((res) => {
        if (!aliveRef.current) return;
        const latestHost = hostsByIdRef.current.get(liveHost.id) ?? null;
        if (!metricsFenceRef.current.isCurrent(token, latestHost)) return;
        unsupportedDevicesMetricsHosts.delete(liveHost.id);
        setMetricsByHost((prev) => ({
          ...prev,
          [liveHost.id]: { metrics: sanitizeHostMetrics(res), unsupported: false },
        }));
      })
      .catch((err: unknown) => {
        if (!aliveRef.current) return;
        const latestHost = hostsByIdRef.current.get(liveHost.id) ?? null;
        if (!metricsFenceRef.current.isCurrent(token, latestHost)) return;
        if (isUnsupportedMetricsError(err)) {
          unsupportedDevicesMetricsHosts.set(liveHost.id, token.verSig);
          setMetricsByHost((prev) => ({
            ...prev,
            [liveHost.id]: { metrics: null, unsupported: true },
          }));
        }
      })
      .finally(() => {
        metricsFenceRef.current.finish(token);
      });
  }, []);

  // Zero-idle polling with bounded concurrency (max 2 hosts at once so 12-host fleets stay jank-free)
  // and priority deferral during foreground link recovery or active assistant streaming.
  const [metricsDeferred, setMetricsDeferred] = useState(() =>
    mobileLinkPriority.shouldDeferBackgroundProbe("host.metrics"),
  );
  useEffect(
    () =>
      mobileLinkPriority.subscribe((snap) => {
        setMetricsDeferred(snap.deferringBackgroundProbes);
      }),
    [],
  );
  const canPollSummary = isFocused && appActive && !metricsDeferred && !metricsHost && !remoteHost;
  useEffect(() => {
    if (!canPollSummary || onlineHosts.length === 0) return;
    let cancelled = false;
    const run = () => {
      reconcileHostMetricsNow();
      const queue = onlineHostsRef.current.filter((h) => {
        const verSig = `${h.id}:${h.version ?? ""}`;
        const unsupported = unsupportedDevicesMetricsHosts.get(h.id) === verSig;
        return shouldPollHostMetrics({ visible: true, hostOnline: h.online, unsupported });
      });
      if (queue.length === 0) return;
      let cursor = 0;
      const worker = async () => {
        while (!cancelled && cursor < queue.length) {
          const next = queue[cursor++]!;
          await pollOneHostMetrics(next);
        }
      };
      const workerCount = Math.min(MAX_CONCURRENT_HOST_METRICS_POLLS, queue.length);
      for (let i = 0; i < workerCount; i++) void worker();
    };
    run();
    const timer = setInterval(run, HOST_METRICS_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [canPollSummary, onlineHosts.length, onlineHostsKey, pollOneHostMetrics, reconcileHostMetricsNow]);

  async function revoke() {
    if (!target || !server) return;
    setBusy(true);
    setError(null);
    try {
      const token = (await loadToken()) ?? "mock-token";
      await revokeDevice(server, token, target.id);
      setTarget(null);
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      setBusy(false);
    }
  }

  const rows = useMemo<Array<{ kind: "header"; title: string } | { kind: "device"; d: Device }>>(
    () => [
      ...(hosts.length ? [{ kind: "header" as const, title: "电脑" }, ...hosts.map((d) => ({ kind: "device" as const, d }))] : []),
      ...(viewers.length ? [{ kind: "header" as const, title: "手机和其他客户端" }, ...viewers.map((d) => ({ kind: "device" as const, d }))] : []),
    ],
    [hosts, viewers],
  );
  const selfId = self?.id;
  const renderDeviceItem = useCallback(
    ({ item }: { item: { kind: "header"; title: string } | { kind: "device"; d: Device } }) =>
      item.kind === "header" ? (
        <SectionHeader title={item.title} />
      ) : (
        <View style={{ marginBottom: space.sm }}>
          <DeviceRow
            d={item.d}
            isSelf={item.d.id === selfId}
            metricsPreview={item.d.kind === "host" && isMobileDeviceReachable(item.d, directMap, link) ? metricsByHost[item.d.id] : undefined}
            onMore={setMore}
            onOpenMetrics={setMetricsHost}
            onOpenRemoteDesktop={setRemoteHost}
          />
        </View>
      ),
    [directMap, link, metricsByHost, selfId, setMore],
  );

  return (
    <PageBackground>
      <View style={{ paddingTop: insets.top + space.sm }}>
        <ConnectionBanner />
      </View>
      <FlatList
        data={rows}
        keyboardShouldPersistTaps="handled"
        keyExtractor={(r, i) => (r.kind === "header" ? `h${i}` : r.d.id)}
        renderItem={renderDeviceItem}
        ListHeaderComponent={
          <View style={{ gap: space.lg }}>
            <PageTitle sub={headerSub}>我的设备</PageTitle>
            {isDemo ? (
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.sm,
                  backgroundColor: p.accentContainer,
                  borderWidth: 1,
                  borderColor: p.accentBorder,
                  borderRadius: radius.card,
                  paddingHorizontal: space.md,
                  paddingVertical: space.sm,
                }}
              >
                <MaterialCommunityIcons name="flask-outline" size={16} color={p.accentText} />
                <Text style={{ flex: 1, color: p.accentText, fontFamily: fonts.bodySemi, fontSize: 12.5, lineHeight: 18 }}>
                  演示模式（本地模拟，不会连接真实设备）
                </Text>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    void signOut().then(() => router.replace("/connect"));
                  }}
                  style={({ pressed }) => ({
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: radius.pill,
                    backgroundColor: pressed ? p.surface3 : p.surface,
                  })}
                >
                  <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 12 }}>连接真实服务器</Text>
                </Pressable>
              </View>
            ) : null}
            <View style={{ flexDirection: "row", gap: space.sm }}>
              <PocketButton size="lg" grow icon="qrcode-scan" onPress={() => router.push("/scan")}>
                扫一扫
              </PocketButton>
              <PocketButton size="lg" grow variant="soft" icon="qrcode" onPress={() => router.push("/pair-new")}>
                邀请设备
              </PocketButton>
            </View>
            <Text style={{ color: p.faint, fontSize: 12.5, lineHeight: 18, paddingHorizontal: space.xs }}>
              {isDemo
                ? "当前为演示模式：点「邀请设备」可体验模拟接入或退出演示；点「扫一扫」可扫描真实服务器的配对二维码。"
                : "加电脑：在那台电脑上运行 atma up（兼容运行 hrp up），扫它显示的二维码。加手机：点“邀请设备”，让对方扫你的二维码。"}
            </Text>
          </View>
        }
        ListEmptyComponent={<EmptyState mood="sleepy" title="还没有设备" body="用上面的“扫一扫”或“邀请设备”把电脑和手机加进来。" />}
        scrollIndicatorInsets={{ bottom: mobileUiV3 ? computeV3TabBarMetrics(insets.bottom).scrollBottomPadding : 0 }}
        contentContainerStyle={{ paddingLeft: horizontalPad(space.lg, insets.left), paddingRight: horizontalPad(space.lg, insets.right), paddingTop: space.sm, paddingBottom: mobileUiV3 ? computeV3TabBarMetrics(insets.bottom).scrollBottomPadding + space.lg : space.xxl }}
      />
      {activeMore ? (
        <DeviceMoreActionSheet
          more={activeMore}
          sub={moreAvailability ? formatMobileDeviceActionSheetSub(activeMore, moreAvailability) : `${activeMore.kind === "host" ? "电脑" : "手机或其他客户端"} · ${activeMore.online ? "在线" : "离线"}`}
          onDismiss={() => setMore(null)}
          onOpenRemote={setRemoteHost}
          onOpenMetrics={setMetricsHost}
          onOpenTools={setToolsHost}
          onRetryDirect={handleRetryDirect}
          onOpenDiagnostics={setDiagHost}
          onRevoke={setTarget}
        />
      ) : null}
      {diagHost ? <LazyHostConnectionSheet host={diagHost} onDismiss={() => setDiagHost(null)} /> : null}
      {toolsHost ? <HostToolsSheet visible host={toolsHost} onDismiss={() => setToolsHost(null)} /> : null}
      {metricsHost ? (
        <HostMetricsSheet
          visible
          host={metricsHost}
          onDismiss={() => setMetricsHost(null)}
          onOpenRemoteDesktop={(h) => {
            setMetricsHost(null);
            setRemoteHost(h);
          }}
        />
      ) : null}
      {remoteHost ? (
        <MobilePortalModal
          visible
          host={remoteHost}
          autoOpenScreen
          onDismiss={() => setRemoteHost(null)}
        />
      ) : null}
      <PocketDialog
        visible={!!target}
        onDismiss={() => setTarget(null)}
        title={`移除“${target?.name ?? ""}”？`}
        body={`它会马上断开，授权作废，之后要重新配对才能再连上。${target?.kind === "host" ? "这台电脑上的 agent 也会从列表里消失。" : ""}`}
        actions={[
          { label: "取消", onPress: () => setTarget(null), tone: "ghost" },
          { label: "移除并断开", onPress: () => void revoke(), tone: "danger", loading: busy },
        ]}
      >
        {error ? <Text style={{ color: p.error }}>{error}</Text> : null}
      </PocketDialog>
    </PageBackground>
  );
}
