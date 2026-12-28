import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState, FlatList, Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { router, useIsFocused } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { Device, HostMetrics } from "@herdr-pocket/protocol";
import { ConnectionBanner } from "../../components/agents";
import { Card, EmptyState, PageBackground, PageTitle, SectionHeader } from "../../components/ui";
import { PocketActionSheet, PocketButton, PocketDialog } from "../../components/pocket";
import { HostToolsSheet } from "../../components/HostToolsSheet";
import { HostMetricsSheet } from "../../components/HostMetricsSheet";
import { MobilePortalModal } from "../../components/MobilePortalModal";
import { useLive, useSettings } from "../../lib/store";
import { createRefGuardedSelector, selectDevicesListSig } from "../../lib/mobileTapPerf";
import { loadToken } from "../../lib/auth";
import { call, revokeDevice } from "../../lib/relay";
import { mobileLinkPriority } from "../../lib/mobileLinkPriority";
import { friendlyError } from "../../lib/session";
import { relTime } from "../../lib/format";
import {
  HOST_METRICS_POLL_INTERVAL_MS,
  HOST_METRICS_RPC_TIMEOUT_MS,
  HostMetricsRequestFence,
  LEGACY_HOST_METRICS_NOTICE,
  evaluateMetricSeverity,
  formatMetricsSummaryLine,
  isUnsupportedMetricsError,
  shouldPollHostMetrics,
} from "../../lib/hostMetricsFormat";
import { computeV3TabBarMetrics, horizontalPad } from "../../lib/layoutMetrics";
import { usePalette } from "../../theme/theme";
import { fonts, radius, space } from "../../theme/tokens";

const PLATFORM_ICON: Record<string, "apple" | "linux" | "microsoft-windows" | "cellphone" | "laptop" | "android"> = {
  darwin: "apple",
  linux: "linux",
  win32: "microsoft-windows",
  ios: "cellphone",
  android: "android",
};
const PLATFORM_LABEL: Record<string, string> = { darwin: "macOS", linux: "Linux", win32: "Windows", ios: "iOS", android: "Android" };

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
  const sub = [PLATFORM_LABEL[d.platform ?? ""] ?? d.platform, d.kind === "host" ? `${agentCount} 个 agent` : "手机端", d.online ? "在线" : `离线 · ${relTime(d.lastSeenAt)}`, direct ? "直连" : null]
    .filter(Boolean)
    .join(" · ");
  const isOnlineHost = d.kind === "host" && d.online;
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
      style={{ paddingVertical: space.md, paddingLeft: space.lg, paddingRight: space.xs, gap: space.sm, backgroundColor: d.online ? p.surface : p.surface2 }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 50 }}>
        <View style={{ width: 42, height: 42, borderRadius: 21, backgroundColor: d.kind === "host" ? p.lavenderContainer : p.accentContainer, alignItems: "center", justifyContent: "center", opacity: d.online ? 1 : 0.55 }}>
          <MaterialCommunityIcons name={icon} size={21} color={p.ink} />
          <View style={{ position: "absolute", right: -1, bottom: -1, width: 12, height: 12, borderRadius: 6, borderWidth: 2, borderColor: p.surface, backgroundColor: d.online ? p.ink : p.faint }} />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, fontFamily: fonts.bodyBold, fontSize: 16, color: d.online ? p.ink : p.muted }}>
              {d.name}
            </Text>
            {isSelf ? (
              <View style={{ backgroundColor: p.accentContainer, borderRadius: radius.pill, paddingHorizontal: 8, paddingVertical: 1 }}>
                <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 11.5 }}>这台</Text>
              </View>
            ) : null}
          </View>
          <Text numberOfLines={1} style={{ fontSize: 13, color: d.online ? p.muted : p.faint }}>
            {sub}
          </Text>
          {isOnlineHost && metricsSummary ? (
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
          ) : isOnlineHost && metricsPreview?.unsupported ? (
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

      {isOnlineHost ? (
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
  const self = useLive((s) => s.self);
  const server = useSettings((s) => s.server);
  const mobileUiV3 = useSettings((s) => s.mobileUiV3);
  const [target, setTarget] = useState<Device | null>(null);
  const [more, setMore] = useState<Device | null>(null);
  const [toolsHost, setToolsHost] = useState<Device | null>(null);
  const [metricsHost, setMetricsHost] = useState<Device | null>(null);
  const [remoteHost, setRemoteHost] = useState<Device | null>(null);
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
  const allHostsSig = useMemo(
    () => hosts.map((h) => `${h.id}:${h.online ? 1 : 0}:${h.version ?? ""}`).join("|"),
    [hosts],
  );
  const onlineHosts = useMemo(() => hosts.filter((d) => d.online), [hosts]);
  const onlineHostsKey = useMemo(
    () => onlineHosts.map((h) => `${h.id}@${h.version ?? ""}`).join("|"),
    [onlineHosts],
  );
  const allHostsRef = useRef<Device[]>(hosts);
  allHostsRef.current = hosts;
  const hostsByIdRef = useRef<Map<string, Device>>(new Map());
  hostsByIdRef.current = new Map(hosts.map((h) => [h.id, h]));
  const onlineHostsRef = useRef<Device[]>(onlineHosts);
  onlineHostsRef.current = onlineHosts;
  const viewers = useMemo(() => list.filter((d) => d.kind === "viewer"), [list]);
  const online = useMemo(() => list.filter((d) => d.online).length, [list]);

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
          [liveHost.id]: { metrics: res, unsupported: false },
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
            metricsPreview={item.d.kind === "host" && item.d.online ? metricsByHost[item.d.id] : undefined}
            onMore={setMore}
            onOpenMetrics={setMetricsHost}
            onOpenRemoteDesktop={setRemoteHost}
          />
        </View>
      ),
    [metricsByHost, selfId],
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
            <PageTitle sub={`${list.length} 台设备，${online} 台在线`}>我的设备</PageTitle>
            <View style={{ flexDirection: "row", gap: space.sm }}>
              <PocketButton size="lg" grow icon="qrcode-scan" onPress={() => router.push("/scan")}>
                扫一扫
              </PocketButton>
              <PocketButton size="lg" grow variant="soft" icon="qrcode" onPress={() => router.push("/pair-new")}>
                邀请设备
              </PocketButton>
            </View>
            <Text style={{ color: p.faint, fontSize: 12.5, lineHeight: 18, paddingHorizontal: space.xs }}>
              加电脑：在那台电脑上运行 atma up（兼容运行 hrp up），扫它显示的二维码。加手机：点“邀请设备”，让对方扫你的二维码。
            </Text>
          </View>
        }
        ListEmptyComponent={<EmptyState mood="sleepy" title="还没有设备" body="用上面的“扫一扫”或“邀请设备”把电脑和手机加进来。" />}
        scrollIndicatorInsets={{ bottom: mobileUiV3 ? computeV3TabBarMetrics(insets.bottom).scrollBottomPadding : 0 }}
        contentContainerStyle={{ paddingLeft: horizontalPad(space.lg, insets.left), paddingRight: horizontalPad(space.lg, insets.right), paddingTop: space.sm, paddingBottom: mobileUiV3 ? computeV3TabBarMetrics(insets.bottom).scrollBottomPadding + space.lg : space.xxl }}
      />
      {more ? (
        <PocketActionSheet
          visible
          onDismiss={() => setMore(null)}
          title={more.name}
          sub={`${more.kind === "host" ? "电脑" : "手机或其他客户端"} · ${more.online ? "在线" : "离线"}`}
          actions={[
            ...(more.kind === "host"
              ? [
                  ...(more.online
                    ? [
                        { key: "remote", label: "远程桌面", sub: "直连主机屏幕，无需运行 Agent", icon: "monitor" as const, onPress: () => setRemoteHost(more) },
                        { key: "metrics", label: "实时硬件状态", sub: "查看 CPU、内存、磁盘、温度与显卡负载", icon: "chip" as const, onPress: () => setMetricsHost(more) },
                      ]
                    : []),
                  { key: "show", label: "只看它的 agent", icon: "filter-variant" as const, onPress: () => router.navigate({ pathname: "/agents", params: { host: more.id } }) },
                  { key: "tools", label: "查看与更新组件", sub: "直接更新 hc、Herdr、uniflo 与守护进程", icon: "update" as const, onPress: () => setToolsHost(more) },
                ]
              : []),
            { key: "revoke", label: "移除这台设备", sub: "断开并作废授权", icon: "link-off" as const, danger: true, onPress: () => setTarget(more) },
          ]}
        />
      ) : null}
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
