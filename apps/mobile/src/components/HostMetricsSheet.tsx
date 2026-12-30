import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { Device, HostMetrics } from "@herdr-pocket/protocol";
import {
  HOST_METRIC_THRESHOLDS,
  HOST_METRICS_POLL_INTERVAL_MS,
  HOST_METRICS_RPC_TIMEOUT_MS,
  HostMetricsRequestFence,
  LEGACY_HOST_METRICS_NOTICE,
  clampPct,
  evaluatePctSeverity,
  evaluateTempSeverity,
  formatBytesPairCompact,
  formatUptimeCompact,
  isUnsupportedMetricsError,
  resolveActiveMetricsSheetHost,
  sanitizeHostMetrics,
  severityLabel,
  shouldPollHostMetrics,
  type HostMetricSeverity,
} from "../lib/hostMetricsFormat";
import {
  buildHostMetricsCachedNotice,
  buildHostMetricsHeroViewModel,
  buildHostMetricsNetworkTile,
  buildHostMetricsUnavailableMessage,
  formatHostMetricsSheetSub,
} from "../lib/hostMetricsSheetModel";
import { resolveMobileDeviceAvailability } from "../lib/mobileDeviceAvailability";
import { call, getDirectTransportInfo } from "../lib/relay";
import { friendlyError } from "../lib/session";
import { useLive } from "../lib/store";
import { usePalette } from "../theme/theme";
import { fonts, radius, space, type Palette } from "../theme/tokens";
import { PocketButton, PocketSheet, PocketSpinner } from "./pocket";
import { Card } from "./ui";

const unsupportedMetricsHosts = new Map<string, string>();

function hostVersionKey(host: Pick<Device, "id" | "version">): string {
  return `${host.id}:${host.version ?? ""}`;
}

/** Monochrome + amber/red severity scale (zero bright green bars or dots). */
function severityColors(
  severity: HostMetricSeverity,
  p: Palette,
): { fg: string; bg: string; bar: string } {
  if (severity === "hot") {
    return { fg: p.error, bg: p.errorContainer, bar: p.error };
  }
  if (severity === "warn") {
    return { fg: p.warn, bg: p.warnContainer, bar: p.warn };
  }
  if (severity === "unknown") {
    return { fg: p.muted, bg: p.surface2, bar: p.faint };
  }
  return { fg: p.ink, bg: p.surface2, bar: p.primary };
}

function ProgressTrack({ pct, color, bg }: { pct: number; color: string; bg: string }) {
  const safe = clampPct(pct);
  return (
    <View style={{ height: 6, borderRadius: radius.pill, backgroundColor: bg, overflow: "hidden" }}>
      <View style={{ height: "100%", width: `${safe}%`, borderRadius: radius.pill, backgroundColor: color }} />
    </View>
  );
}

export function HostMetricsSheet({
  visible,
  host,
  onDismiss,
  onOpenRemoteDesktop,
}: {
  visible: boolean;
  host?: Device | null;
  onDismiss: () => void;
  onOpenRemoteDesktop?: (host: Device) => void;
}) {
  if (!visible) return null;
  return (
    <HostMetricsSheetInner
      host={host}
      onDismiss={onDismiss}
      onOpenRemoteDesktop={onOpenRemoteDesktop}
    />
  );
}

function HostMetricsSheetInner({
  host,
  onDismiss,
  onOpenRemoteDesktop,
}: {
  host?: Device | null;
  onDismiss: () => void;
  onOpenRemoteDesktop?: (host: Device) => void;
}) {
  const p = usePalette();
  const devices = useLive((s) => s.devices);
  const link = useLive((s) => s.link);
  const directMap = useLive((s) => s.direct);
  const hostList = useMemo(
    () =>
      Object.values(devices)
        .filter((d) => d.kind === "host")
        .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name)),
    [devices],
  );
  const [pickedId, setPickedId] = useState<string>("");
  const { activeHost, removedExplicitHost } = resolveActiveMetricsSheetHost(host, devices, hostList, pickedId);

  useEffect(() => {
    if (removedExplicitHost && host) {
      unsupportedMetricsHosts.delete(host.id);
    }
  }, [host, removedExplicitHost]);

  const activeAvail = activeHost
    ? resolveMobileDeviceAvailability(activeHost, { link, hasDirect: Boolean(directMap[activeHost.id]) })
    : null;
  const sub = formatHostMetricsSheetSub(activeHost, activeAvail);

  const canOpenRemote = Boolean(activeAvail?.canInteractHost && onOpenRemoteDesktop);

  return (
    <PocketSheet
      visible
      onDismiss={onDismiss}
      title="实时硬件状态"
      sub={sub}
      maxHeight="90%"
      footer={
        canOpenRemote && activeHost ? (
          <PocketButton
            variant="primary"
            icon="monitor"
            block
            onPress={() => {
              onDismiss();
              onOpenRemoteDesktop?.(activeHost);
            }}
          >
            打开远程桌面
          </PocketButton>
        ) : undefined
      }
    >
      {!host && hostList.length > 1 ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: space.sm }}>
          {hostList.map((h) => {
            const selected = h.id === activeHost?.id;
            return (
              <Pressable
                key={h.id}
                onPress={() => setPickedId(h.id)}
                style={{
                  paddingHorizontal: space.md,
                  paddingVertical: 8,
                  borderRadius: radius.pill,
                  backgroundColor: selected ? p.primary : p.surface,
                  borderWidth: 1,
                  borderColor: selected ? p.primary : p.divider,
                }}
              >
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: selected ? p.onPrimary : p.ink }}>
                  {h.name}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}

      {removedExplicitHost ? (
        <Card style={{ padding: space.lg, gap: space.sm }}>
          <Text style={{ color: p.muted, fontSize: 14 }}>
            {host?.name ? `${host.name} 已从设备列表移除，已停止实时硬件轮询。` : "该电脑已移除，已停止实时硬件轮询。"}
          </Text>
          <PocketButton onPress={onDismiss}>关闭</PocketButton>
        </Card>
      ) : !activeHost ? (
        <Card style={{ padding: space.lg }}>
          <Text style={{ color: p.muted, fontSize: 14 }}>还没有已配对的电脑设备。</Text>
        </Card>
      ) : (
        <HostMetricsBody key={activeHost.id} host={activeHost} visible />
      )}
    </PocketSheet>
  );
}

function HeroMetricTile({
  icon,
  label,
  value,
  sub,
  pct,
  barColor,
  valueColor,
}: {
  icon: "chip" | "memory" | "harddisk" | "lan";
  label: string;
  value: string;
  sub: string;
  pct?: number | null;
  barColor?: string;
  valueColor?: string;
}) {
  const p = usePalette();
  return (
    <View
      style={{
        width: "48%",
        flexGrow: 1,
        backgroundColor: p.surface,
        borderRadius: radius.md,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: p.divider,
        padding: space.md,
        gap: 6,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
          <MaterialCommunityIcons name={icon} size={15} color={p.muted} />
          <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.muted }}>{label}</Text>
        </View>
      </View>
      <Text numberOfLines={1} style={{ fontFamily: fonts.monoBold, fontSize: 22, letterSpacing: -0.5, color: valueColor ?? p.ink }}>
        {value}
      </Text>
      {typeof pct === "number" && barColor ? (
        <ProgressTrack pct={pct} color={barColor} bg={p.surface3} />
      ) : (
        <View style={{ height: 6 }} />
      )}
      <Text numberOfLines={1} style={{ fontFamily: fonts.mono, fontSize: 11, color: p.faint }}>
        {sub}
      </Text>
    </View>
  );
}

function HostMetricsBody({ host, visible }: { host: Device; visible: boolean }) {
  const p = usePalette();
  const verKey = hostVersionKey(host);
  const link = useLive((s) => s.link);
  const directAddr = useLive((s) => s.direct[host.id]);
  const rttMs = useLive((s) => s.rttMs);
  const hostAvail = resolveMobileDeviceAvailability(host, { link, hasDirect: Boolean(directAddr) });
  const hostReachable = hostAvail.canInteractHost;
  const [appActive, setAppActive] = useState(() => AppState.currentState === "active");
  const [metrics, setMetrics] = useState<HostMetrics | null>(null);
  const [loading, setLoading] = useState(false);
  const [unsupported, setUnsupported] = useState(() => unsupportedMetricsHosts.get(host.id) === verKey);
  const [error, setError] = useState<string | null>(null);
  const fenceRef = useRef<HostMetricsRequestFence>(new HostMetricsRequestFence());
  const hostRef = useRef<Device>(host);
  hostRef.current = host;
  const reachableRef = useRef(hostReachable);
  reachableRef.current = hostReachable;
  const prevReachableRef = useRef(hostReachable);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    const fence = fenceRef.current;
    return () => {
      aliveRef.current = false;
      fence.bump(hostRef.current.id);
    };
  }, []);

  useEffect(() => {
    const sub = AppState.addEventListener("change", (next) => {
      setAppActive(next === "active");
    });
    return () => sub.remove();
  }, []);

  useEffect(() => {
    const invalidated = fenceRef.current.reconcile([
      { id: hostRef.current.id, online: reachableRef.current, version: hostRef.current.version },
    ]);
    if (invalidated.length > 0) {
      unsupportedMetricsHosts.delete(host.id);
    }
    setUnsupported(unsupportedMetricsHosts.get(host.id) === verKey);
    setMetrics(null);
    setError(null);
    setLoading(false);
  }, [host.id, verKey]);

  useEffect(() => {
    const wasReachable = prevReachableRef.current;
    prevReachableRef.current = hostReachable;
    if (hostAvail.state === "offline") {
      fenceRef.current.bump(host.id);
      unsupportedMetricsHosts.delete(host.id);
      setMetrics(null);
      setError(null);
      setLoading(false);
      return;
    }
    if (!hostReachable && wasReachable) {
      fenceRef.current.bump(host.id);
      setLoading(false);
      return;
    }
    if (hostReachable && !wasReachable) {
      fenceRef.current.bump(host.id);
      setError(null);
    }
  }, [host.id, hostAvail.state, hostReachable]);

  const fetchMetrics = useCallback((force = false) => {
    const liveHost = hostRef.current;
    const liveReachable = reachableRef.current;
    const snap = { id: liveHost.id, online: liveReachable, version: liveHost.version };
    const invalidated = fenceRef.current.reconcile([snap]);
    if (invalidated.length > 0) {
      unsupportedMetricsHosts.delete(liveHost.id);
    }
    if (!liveReachable) {
      if (force) setError("还没连上服务器，连接恢复后将自动刷新");
      return;
    }
    const liveVerKey = hostVersionKey(liveHost);
    if (!force && unsupportedMetricsHosts.get(liveHost.id) === liveVerKey) {
      setUnsupported(true);
      return;
    }
    const token = fenceRef.current.begin(liveHost.id, liveVerKey, force);
    if (!token) return;
    setLoading(true);
    // HostMetricsSheet is explicitly opened by the user: run with interactive priority so long
    // assistant turns never stall or time out the visible hardware sheet.
    void call(liveHost.id, "host.metrics", {}, HOST_METRICS_RPC_TIMEOUT_MS, { priority: "interactive" })
      .then((res) => {
        if (!aliveRef.current) return;
        const curSnap = { id: hostRef.current.id, online: reachableRef.current, version: hostRef.current.version };
        if (!fenceRef.current.isCurrent(token, curSnap)) return;
        unsupportedMetricsHosts.delete(liveHost.id);
        setUnsupported(false);
        const sanitized = sanitizeHostMetrics(res);
        if (!sanitized) {
          setMetrics(null);
          setError("主机返回的硬件状态格式不完整");
          return;
        }
        setError(null);
        setMetrics(sanitized);
      })
      .catch((err: unknown) => {
        if (!aliveRef.current) return;
        const curSnap = { id: hostRef.current.id, online: reachableRef.current, version: hostRef.current.version };
        if (!fenceRef.current.isCurrent(token, curSnap)) return;
        if (isUnsupportedMetricsError(err)) {
          unsupportedMetricsHosts.set(liveHost.id, token.verSig);
          setUnsupported(true);
          setError(null);
          setMetrics(null);
          return;
        }
        setError(friendlyError(err));
      })
      .finally(() => {
        const cleared = fenceRef.current.finish(token);
        if (aliveRef.current && cleared) setLoading(false);
      });
  }, []);

  useEffect(() => {
    if (
      !shouldPollHostMetrics({
        visible: visible && appActive,
        hostOnline: hostReachable,
        unsupported,
      })
    ) {
      return;
    }
    fetchMetrics(false);
    const timer = setInterval(() => fetchMetrics(false), HOST_METRICS_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [appActive, fetchMetrics, hostReachable, unsupported, verKey, visible]);

  const safeMetrics = sanitizeHostMetrics(metrics);

  if (!hostReachable && !safeMetrics) {
    return (
      <Card style={{ padding: space.lg, gap: space.xs }}>
        <Text style={{ color: p.muted, fontSize: 14 }}>
          {buildHostMetricsUnavailableMessage(host.name, hostAvail)}
        </Text>
      </Card>
    );
  }

  if (unsupported) {
    return (
      <Card style={{ padding: space.lg, gap: space.sm }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <MaterialCommunityIcons name="information-outline" size={20} color={p.muted} />
          <Text style={{ flex: 1, color: p.ink, fontSize: 14, lineHeight: 20 }}>
            {LEGACY_HOST_METRICS_NOTICE}
          </Text>
        </View>
      </Card>
    );
  }

  if (!safeMetrics) {
    return (
      <Card style={{ padding: space.lg, alignItems: "center", gap: space.sm }}>
        {error ? (
          <>
            <Text style={{ color: p.error, fontSize: 13.5, textAlign: "center" }}>{error}</Text>
            <PocketButton size="sm" variant="soft" icon="refresh" onPress={() => fetchMetrics(true)}>
              重试读取
            </PocketButton>
          </>
        ) : (
          <>
            <PocketSpinner size={24} />
            <Text style={{ color: p.muted, fontSize: 13 }}>正在采集实时硬件状态…</Text>
          </>
        )}
      </Card>
    );
  }

  const {
    hasCpu,
    hasMem,
    hasTelemetry,
    overall,
    cpuPct,
    cpuSev,
    cpuSub,
    memPct,
    memSev,
    primaryDisk,
    diskPct,
    diskSev,
    swapPct,
    thermalText,
    sampleClock,
  } = buildHostMetricsHeroViewModel(safeMetrics);
  const overallTone = severityColors(overall, p);
  const cpuTone = severityColors(cpuSev, p);
  const memTone = severityColors(memSev, p);
  const diskTone = severityColors(diskSev, p);
  const transport = getDirectTransportInfo(host.id);
  const netTile = buildHostMetricsNetworkTile({
    availability: hostAvail,
    transportIsDirect: transport.isDirect,
    transportRttMs: transport.rttMs,
    relayRttMs: link === "online" ? rttMs : null,
    sampleClock,
  });
  const cachedNotice = buildHostMetricsCachedNotice({ availability: hostAvail, error });

  return (
    <View style={{ gap: space.md }}>
      {/* Status Summary Bar */}
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6, flex: 1 }}>
          <View
            style={{
              paddingHorizontal: 10,
              paddingVertical: 3,
              borderRadius: radius.pill,
              backgroundColor: overallTone.bg,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.divider,
            }}
          >
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: overallTone.fg }}>
              {severityLabel(overall)}
            </Text>
          </View>
          {safeMetrics.uptimeSec > 0 ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingHorizontal: 8,
                paddingVertical: 3,
                borderRadius: radius.pill,
                backgroundColor: p.surface2,
              }}
            >
              <MaterialCommunityIcons name="clock-outline" size={13} color={p.muted} />
              <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.muted }}>
                {formatUptimeCompact(safeMetrics.uptimeSec)}
              </Text>
            </View>
          ) : null}
          {typeof safeMetrics.batteryPct === "number" && Number.isFinite(safeMetrics.batteryPct) ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingHorizontal: 8,
                paddingVertical: 3,
                borderRadius: radius.pill,
                backgroundColor: p.surface2,
              }}
            >
              <MaterialCommunityIcons name="battery-charging-medium" size={13} color={p.muted} />
              <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.muted }}>
                {Math.round(clampPct(safeMetrics.batteryPct))}%
              </Text>
            </View>
          ) : null}
          {thermalText ? (
            <View
              style={{
                paddingHorizontal: 8,
                paddingVertical: 3,
                borderRadius: radius.pill,
                backgroundColor: overallTone.bg,
              }}
            >
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11.5, color: overallTone.fg }}>
                {thermalText}
              </Text>
            </View>
          ) : null}
        </View>
        <PocketButton size="sm" variant="ghost" icon="refresh" loading={loading} onPress={() => fetchMetrics(true)}>
          刷新
        </PocketButton>
      </View>

      {cachedNotice ? (
        <Card
          flat
          style={{
            padding: space.md,
            gap: space.xs,
            backgroundColor: cachedNotice.tone === "error" ? p.errorContainer : p.warnContainer,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: p.divider,
          }}
        >
          <Text style={{ fontSize: 12.5, lineHeight: 18, color: cachedNotice.tone === "error" ? p.error : p.warn }}>
            {cachedNotice.text}
          </Text>
          {cachedNotice.showRetry ? (
            <PocketButton size="sm" variant="soft" icon="refresh" onPress={() => fetchMetrics(true)}>
              重试读取
            </PocketButton>
          ) : null}
        </Card>
      ) : null}

      {!hasTelemetry ? (
        <Card flat style={{ padding: space.md, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider }}>
          <Text style={{ fontSize: 12.5, color: p.muted }}>
            当前主机仅返回了部分状态信息，缺失硬件指标暂缺。
          </Text>
        </Card>
      ) : null}

      {/* Crisp 2×2 Hero Telemetry Tiles (CPU / Memory / Disk / Net) */}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        <HeroMetricTile
          icon="chip"
          label="处理器 CPU"
          value={cpuPct !== null ? `${Math.round(cpuPct)}%` : safeMetrics.cpu.cores > 0 ? `${safeMetrics.cpu.cores} 核` : "—"}
          sub={cpuSub}
          pct={cpuPct}
          barColor={cpuTone.bar}
          valueColor={cpuSev === "normal" ? p.ink : cpuTone.fg}
        />
        <HeroMetricTile
          icon="memory"
          label="内存"
          value={memPct !== null ? `${Math.round(memPct)}%` : "—"}
          sub={hasMem ? formatBytesPairCompact(safeMetrics.memory.usedBytes, safeMetrics.memory.totalBytes) : "暂缺"}
          pct={memPct}
          barColor={memTone.bar}
          valueColor={memSev === "normal" ? p.ink : memTone.fg}
        />
        <HeroMetricTile
          icon="harddisk"
          label="磁盘"
          value={diskPct !== null ? `${Math.round(diskPct)}%` : "—"}
          sub={primaryDisk ? `${primaryDisk.mount} · ${formatBytesPairCompact(primaryDisk.usedBytes, primaryDisk.totalBytes)}` : "暂无卷信息"}
          pct={diskPct}
          barColor={diskTone.bar}
          valueColor={diskSev === "normal" ? p.ink : diskTone.fg}
        />
        <HeroMetricTile
          icon="lan"
          label="网络链路"
          value={netTile.value}
          sub={netTile.sub}
        />
      </View>

      {/* Detailed CPU & Swap Card */}
      {hasCpu || swapPct !== null ? (
        <Card flat style={{ padding: space.md, gap: space.sm, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider }}>
          <Text numberOfLines={1} style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.ink }}>
            {[safeMetrics.cpu.model, safeMetrics.cpu.cores > 0 ? `${safeMetrics.cpu.cores} 核` : null]
              .filter(Boolean)
              .join(" · ") || "处理器信息暂缺"}
          </Text>
          {safeMetrics.cpu.loadAvg ? (
            <Text style={{ fontFamily: fonts.mono, fontSize: 12, color: p.muted }}>
              平均负载：{safeMetrics.cpu.loadAvg.map((v) => v.toFixed(2)).join(" / ")}
            </Text>
          ) : null}
          {swapPct !== null && typeof safeMetrics.memory.swapTotalBytes === "number" ? (
            <View style={{ gap: 5, paddingTop: 6, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: p.divider }}>
              <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
                <Text style={{ fontSize: 12, color: p.muted }}>Swap 交换区</Text>
                <Text style={{ fontFamily: fonts.mono, fontSize: 12, color: p.muted }}>
                  {formatBytesPairCompact(safeMetrics.memory.swapUsedBytes ?? 0, safeMetrics.memory.swapTotalBytes)} ({Math.round(swapPct)}%)
                </Text>
              </View>
              <ProgressTrack
                pct={swapPct}
                color={severityColors(
                  evaluatePctSeverity(swapPct, HOST_METRIC_THRESHOLDS.memoryWarnPct, HOST_METRIC_THRESHOLDS.memoryHotPct),
                  p,
                ).bar}
                bg={p.surface3}
              />
            </View>
          ) : null}
        </Card>
      ) : null}

      {safeMetrics.disks.length > 1 ? (
        <Card flat style={{ padding: space.md, gap: space.sm, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>全部磁盘卷</Text>
            <Text style={{ fontFamily: fonts.mono, fontSize: 12, color: p.faint }}>{safeMetrics.disks.length} 卷</Text>
          </View>
          {safeMetrics.disks.map((disk) => {
            const pct = clampPct(disk.usagePct);
            const sev = evaluatePctSeverity(
              pct,
              HOST_METRIC_THRESHOLDS.diskWarnPct,
              HOST_METRIC_THRESHOLDS.diskHotPct,
            );
            const tone = severityColors(sev, p);
            return (
              <View key={disk.mount} style={{ gap: 5 }}>
                <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                  <Text numberOfLines={1} style={{ flex: 1, fontFamily: fonts.mono, fontSize: 12.5, color: p.ink }}>
                    {disk.mount}
                  </Text>
                  <Text style={{ fontFamily: fonts.mono, fontSize: 12, color: sev === "normal" ? p.muted : tone.fg }}>
                    {formatBytesPairCompact(disk.usedBytes, disk.totalBytes)} · {Math.round(pct)}%
                  </Text>
                </View>
                <ProgressTrack pct={pct} color={tone.bar} bg={p.surface3} />
              </View>
            );
          })}
        </Card>
      ) : null}

      {safeMetrics.temperatures.length > 0 ? (
        <Card flat style={{ padding: space.md, gap: space.sm, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <MaterialCommunityIcons name="thermometer" size={16} color={p.muted} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>温度传感器</Text>
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
            {safeMetrics.temperatures.map((sensor) => {
              const sev = evaluateTempSeverity(sensor.celsius);
              const tone = severityColors(sev, p);
              return (
                <View
                  key={`${sensor.label}:${sensor.celsius}`}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: radius.sm,
                    backgroundColor: sev === "normal" ? p.surface2 : tone.bg,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: p.divider,
                  }}
                >
                  <Text style={{ fontSize: 12, color: sev === "normal" ? p.muted : tone.fg }}>{sensor.label}</Text>
                  <Text style={{ fontFamily: fonts.monoBold, fontSize: 12.5, color: sev === "normal" ? p.ink : tone.fg }}>
                    {sensor.celsius.toFixed(1)}°C
                  </Text>
                </View>
              );
            })}
          </View>
        </Card>
      ) : null}

      {safeMetrics.gpus.length > 0 ? (
        <Card flat style={{ padding: space.md, gap: space.sm, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <MaterialCommunityIcons name="expansion-card" size={16} color={p.muted} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>显卡 GPU</Text>
          </View>
          {safeMetrics.gpus.map((gpu) => {
            const gpuPct = typeof gpu.usagePct === "number" ? clampPct(gpu.usagePct) : null;
            const gpuSev =
              gpuPct !== null
                ? evaluatePctSeverity(
                    gpuPct,
                    HOST_METRIC_THRESHOLDS.gpuWarnPct,
                    HOST_METRIC_THRESHOLDS.gpuHotPct,
                  )
                : "normal";
            const gpuTone = severityColors(gpuSev, p);
            const tempSev =
              typeof gpu.temperatureC === "number"
                ? evaluateTempSeverity(
                    gpu.temperatureC,
                    HOST_METRIC_THRESHOLDS.gpuTempWarnC,
                    HOST_METRIC_THRESHOLDS.gpuTempHotC,
                  )
                : "normal";
            const tempTone = severityColors(tempSev, p);
            const vramPct =
              typeof gpu.memoryTotalBytes === "number" && gpu.memoryTotalBytes > 0
                ? clampPct(((gpu.memoryUsedBytes ?? 0) / gpu.memoryTotalBytes) * 100)
                : null;
            return (
              <View key={gpu.name} style={{ gap: 6 }}>
                <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                  <Text numberOfLines={1} style={{ flex: 1, fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>
                    {gpu.name}
                  </Text>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    {gpuPct !== null ? (
                      <Text style={{ fontFamily: fonts.monoBold, fontSize: 12.5, color: gpuSev === "normal" ? p.ink : gpuTone.fg }}>
                        {Math.round(gpuPct)}%
                      </Text>
                    ) : null}
                    {typeof gpu.temperatureC === "number" ? (
                      <View
                        style={{
                          paddingHorizontal: 7,
                          paddingVertical: 2,
                          borderRadius: radius.pill,
                          backgroundColor: tempSev === "normal" ? p.surface2 : tempTone.bg,
                        }}
                      >
                        <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: tempSev === "normal" ? p.muted : tempTone.fg }}>
                          {Math.round(gpu.temperatureC)}°C
                        </Text>
                      </View>
                    ) : null}
                  </View>
                </View>
                {gpuPct !== null ? <ProgressTrack pct={gpuPct} color={gpuTone.bar} bg={p.surface3} /> : null}
                {vramPct !== null && typeof gpu.memoryTotalBytes === "number" ? (
                  <View style={{ gap: 4 }}>
                    <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
                      <Text style={{ fontSize: 12, color: p.muted }}>显存 VRAM</Text>
                      <Text style={{ fontFamily: fonts.mono, fontSize: 12, color: p.muted }}>
                        {formatBytesPairCompact(gpu.memoryUsedBytes ?? 0, gpu.memoryTotalBytes)} ({Math.round(vramPct)}%)
                      </Text>
                    </View>
                    <ProgressTrack pct={vramPct} color={p.primary} bg={p.surface3} />
                  </View>
                ) : null}
              </View>
            );
          })}
        </Card>
      ) : null}

      <Text style={{ fontFamily: fonts.mono, fontSize: 11, color: p.faint, textAlign: "center" }}>
        每 2.5s 自动刷新（切后台自动暂停） · 向下滑动关闭
      </Text>
    </View>
  );
}
