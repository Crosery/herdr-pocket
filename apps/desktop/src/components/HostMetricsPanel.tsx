import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  BatteryCharging,
  Clock,
  Cpu,
  HardDrive,
  Info,
  MemoryStick,
  Monitor,
  RefreshCw,
  Thermometer,
} from "lucide-react";
import type { Device, HostMetrics } from "@herdr-pocket/protocol";
import { isWindowEffectivelyHidden } from "../lib/energyClock";
import {
  HOST_METRIC_THRESHOLDS,
  HOST_METRICS_POLL_INTERVAL_MS,
  HOST_METRICS_RPC_TIMEOUT_MS,
  HostMetricsRequestFence,
  LEGACY_HOST_METRICS_NOTICE,
  clampPct,
  computeMemoryUsagePct,
  computeSwapUsagePct,
  evaluateMetricSeverity,
  evaluatePctSeverity,
  evaluateTempSeverity,
  formatBytesPairCompact,
  formatMetricsSummaryLine,
  formatUptimeCompact,
  hasAnyHostTelemetry,
  hasHostMemoryTelemetry,
  isUnsupportedMetricsError,
  sanitizeHostMetrics,
  severityLabel,
  shouldPollHostMetrics,
  thermalStateLabel,
  type HostMetricSeverity,
} from "../lib/hostMetricsFormat";
import { rpcCall } from "../lib/relay";
import { PocketBadge, PocketButton } from "./PocketUI";
import "../styles/host-metrics.css";

export interface HostMetricsEntry {
  metrics: HostMetrics | null;
  loading: boolean;
  unsupported: boolean;
  error: string | null;
}

const unsupportedHostVersions = new Map<string, string>();

function hostVersionSig(host: Pick<Device, "id" | "version">): string {
  return `${host.id}:${host.version ?? ""}`;
}

function isDocumentVisible(): boolean {
  return !isWindowEffectivelyHidden();
}

function formatSampleClock(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function severityBadgeTone(severity: HostMetricSeverity): "mint" | "warn" | "blush" | "neutral" {
  if (severity === "hot") return "blush";
  if (severity === "warn") return "warn";
  if (severity === "unknown") return "neutral";
  return "mint";
}

/**
 * Visibility-aware, zero-idle live hardware telemetry poller for online hosts.
 * Polls `host.metrics` ONLY while mounted, `enabled`, `document.visibilityState === "visible"`,
 * host is reachable (relay connected + online, or active direct link), and host is not legacy-unsupported.
 */
export function useHostMetricsPoller(
  hosts: readonly Device[],
  opts: {
    enabled?: boolean;
    relayOnline?: boolean;
    directMap?: Readonly<Record<string, string | undefined>>;
  } = {},
): {
  byHost: Record<string, HostMetricsEntry>;
  refreshHost: (hostId: string) => void;
} {
  const enabled = opts.enabled ?? true;
  const relayOnline = opts.relayOnline ?? true;
  const directMap = opts.directMap;
  const [visible, setVisible] = useState<boolean>(isDocumentVisible);
  const [byHost, setByHost] = useState<Record<string, HostMetricsEntry>>({});
  const fenceRef = useRef<HostMetricsRequestFence>(new HostMetricsRequestFence());
  const prevRelayOnlineRef = useRef<boolean>(relayOnline);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVis = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  const allHostDevices = useMemo(
    () =>
      hosts
        .filter((h) => h.kind === "host")
        .map((h) => {
          const hasDirect = Boolean(directMap?.[h.id]);
          const reachable = hasDirect || (relayOnline && h.online);
          return reachable === h.online ? h : { ...h, online: reachable };
        }),
    [directMap, hosts, relayOnline],
  );
  const rawHostsByIdRef = useRef<Map<string, Device>>(new Map());
  rawHostsByIdRef.current = new Map(hosts.filter((h) => h.kind === "host").map((h) => [h.id, h]));
  const relayOnlineRef = useRef<boolean>(relayOnline);
  relayOnlineRef.current = relayOnline;
  const directMapRef = useRef<Readonly<Record<string, string | undefined>> | undefined>(directMap);
  directMapRef.current = directMap;

  const allHostsSig = useMemo(
    () => allHostDevices.map((h) => `${h.id}:${h.online ? 1 : 0}:${h.version ?? ""}`).join("|"),
    [allHostDevices],
  );
  const onlineHosts = useMemo(
    () => allHostDevices.filter((h) => h.online),
    [allHostDevices],
  );
  const onlineKey = useMemo(
    () => onlineHosts.map((h) => `${h.id}@${h.version ?? ""}`).join("|"),
    [onlineHosts],
  );
  const allHostsRef = useRef<Device[]>(allHostDevices);
  allHostsRef.current = allHostDevices;
  const hostsByIdRef = useRef<Map<string, Device>>(new Map());
  hostsByIdRef.current = new Map(allHostDevices.map((h) => [h.id, h]));

  const reconcileHostsNow = useCallback(() => {
    const invalidated = fenceRef.current.reconcile(allHostsRef.current);
    if (invalidated.length === 0) return;
    setByHost((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const id of invalidated) {
        const raw = rawHostsByIdRef.current.get(id);
        const keepStaleOnRelayDrop =
          Boolean(raw?.online) && !relayOnlineRef.current && !directMapRef.current?.[id];
        if (keepStaleOnRelayDrop) {
          const cur = next[id];
          if (cur?.loading) {
            next[id] = { ...cur, loading: false };
            changed = true;
          }
          continue;
        }
        unsupportedHostVersions.delete(id);
        if (id in next) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  useEffect(() => {
    reconcileHostsNow();
  }, [allHostsSig, reconcileHostsNow]);

  useEffect(() => {
    const wasRelayOnline = prevRelayOnlineRef.current;
    prevRelayOnlineRef.current = relayOnline;
    if (relayOnline && !wasRelayOnline) {
      setByHost((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const [id, cur] of Object.entries(next)) {
          if (cur.error) {
            next[id] = { ...cur, error: null };
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
  }, [relayOnline]);

  const fetchOne = useCallback((hostId: string, force = false) => {
    reconcileHostsNow();
    const host = hostsByIdRef.current.get(hostId);
    if (!host || !host.online) {
      if (force && !relayOnlineRef.current && !directMapRef.current?.[hostId]) {
        setByHost((prev) => ({
          ...prev,
          [hostId]: {
            metrics: prev[hostId]?.metrics ?? null,
            loading: false,
            unsupported: false,
            error: "与服务器连接已断开，暂时无法刷新",
          },
        }));
      }
      return;
    }
    const verSig = hostVersionSig(host);
    if (!force && unsupportedHostVersions.get(hostId) === verSig) {
      setByHost((prev) => {
        const cur = prev[hostId];
        if (cur?.unsupported && !cur.loading) return prev;
        return {
          ...prev,
          [hostId]: { metrics: null, loading: false, unsupported: true, error: null },
        };
      });
      return;
    }
    const token = fenceRef.current.begin(hostId, verSig, force);
    if (!token) return;

    setByHost((prev) => {
      const cur = prev[hostId];
      if (cur?.metrics && !force) return prev;
      return {
        ...prev,
        [hostId]: {
          metrics: cur?.metrics ?? null,
          loading: true,
          unsupported: false,
          error: null,
        },
      };
    });

    void rpcCall(hostId, "host.metrics", {}, HOST_METRICS_RPC_TIMEOUT_MS)
      .then((res) => {
        if (!aliveRef.current) return;
        const latestHost = hostsByIdRef.current.get(hostId) ?? null;
        if (!fenceRef.current.isCurrent(token, latestHost)) return;
        unsupportedHostVersions.delete(hostId);
        const sanitized = sanitizeHostMetrics(res);
        setByHost((prev) => ({
          ...prev,
          [hostId]: {
            metrics: sanitized,
            loading: false,
            unsupported: false,
            error: sanitized ? null : "主机返回的硬件状态格式不完整",
          },
        }));
      })
      .catch((err: unknown) => {
        if (!aliveRef.current) return;
        const latestHost = hostsByIdRef.current.get(hostId) ?? null;
        if (!fenceRef.current.isCurrent(token, latestHost)) return;
        if (isUnsupportedMetricsError(err)) {
          unsupportedHostVersions.set(hostId, token.verSig);
          setByHost((prev) => ({
            ...prev,
            [hostId]: {
              metrics: null,
              loading: false,
              unsupported: true,
              error: null,
            },
          }));
          return;
        }
        const msg = err instanceof Error ? err.message : String(err ?? "读取硬件状态失败");
        setByHost((prev) => ({
          ...prev,
          [hostId]: {
            metrics: prev[hostId]?.metrics ?? null,
            loading: false,
            unsupported: false,
            error: msg,
          },
        }));
      })
      .finally(() => {
        fenceRef.current.finish(token);
      });
  }, [reconcileHostsNow]);

  useEffect(() => {
    if (!enabled || !visible || onlineHosts.length === 0) return;

    const pollEligibleHosts = () => {
      reconcileHostsNow();
      for (const host of hostsByIdRef.current.values()) {
        if (!host.online) continue;
        const verSig = hostVersionSig(host);
        const unsupported = unsupportedHostVersions.get(host.id) === verSig;
        if (
          shouldPollHostMetrics({
            visible: isDocumentVisible(),
            hostOnline: host.online,
            unsupported,
          })
        ) {
          fetchOne(host.id, false);
        }
      }
    };

    pollEligibleHosts();
    const timer = setInterval(pollEligibleHosts, HOST_METRICS_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [enabled, visible, onlineKey, onlineHosts.length, fetchOne, reconcileHostsNow]);

  const refreshHost = useCallback(
    (hostId: string) => {
      fetchOne(hostId, true);
    },
    [fetchOne],
  );

  return { byHost, refreshHost };
}

/** Compact one-line live telemetry strip displayed directly on online host cards. */
export function HostMetricsSummaryStrip({
  entry,
}: {
  entry?: HostMetricsEntry;
}) {
  if (!entry) return null;
  if (entry.unsupported) {
    return (
      <div className="hm-summary-row">
        <span className="hm-dot is-idle" aria-hidden />
        <span className="hm-summary-text hm-summary-notice" title={LEGACY_HOST_METRICS_NOTICE}>
          {LEGACY_HOST_METRICS_NOTICE}
        </span>
      </div>
    );
  }
  const safe = sanitizeHostMetrics(entry.metrics);
  if (safe) {
    const severity = evaluateMetricSeverity(safe);
    const line = formatMetricsSummaryLine(safe);
    if (!line) return null;
    return (
      <div className="hm-summary-row">
        <span className={`hm-dot ${severity === "unknown" ? "is-idle" : `is-${severity}`}`} aria-hidden />
        <span className="hm-summary-text mono" title={line}>
          {line}
        </span>
      </div>
    );
  }
  if (entry.loading) {
    return (
      <div className="hm-summary-row">
        <span className="hm-dot is-idle" aria-hidden />
        <span className="hm-summary-text hm-summary-notice">正在读取实时硬件状态…</span>
      </div>
    );
  }
  return null;
}

/** Expandable real-time hardware telemetry panel rendered inside a host card. */
export function HostMetricsDetailPanel({
  entry,
  onRefresh,
  disconnected = false,
}: {
  entry?: HostMetricsEntry;
  onRefresh: () => void;
  disconnected?: boolean;
}) {
  if (entry?.unsupported) {
    return (
      <div className="hm-panel" role="region" aria-label="实时硬件状态">
        <div className="hm-legacy-box">
          <Info size={15} />
          <span>{LEGACY_HOST_METRICS_NOTICE}</span>
        </div>
      </div>
    );
  }

  const m = sanitizeHostMetrics(entry?.metrics);
  if (!m) {
    return (
      <div className="hm-panel" role="region" aria-label="实时硬件状态">
        <div className="hm-panel-head">
          <span className="faint" style={{ fontSize: "calc(12.5px * var(--ts, 1))" }}>
            {disconnected
              ? "与服务器连接已断开，暂时无法读取实时硬件状态，重连后将自动恢复"
              : entry?.error
                ? `暂时无法读取：${entry.error}`
                : "正在采集主机硬件遥测…"}
          </span>
          <PocketButton size="sm" variant="ghost" disabled={entry?.loading} onClick={onRefresh}>
            <RefreshCw size={13} className={entry?.loading ? "pk-spin" : undefined} />
            <span>刷新</span>
          </PocketButton>
        </div>
      </div>
    );
  }

  const hasMem = hasHostMemoryTelemetry(m);
  const hasTelemetry = hasAnyHostTelemetry(m);
  const overallSeverity = evaluateMetricSeverity(m);
  const cpuPct = typeof m.cpu.usagePct === "number" ? clampPct(m.cpu.usagePct) : null;
  const cpuSeverity =
    cpuPct !== null
      ? evaluatePctSeverity(cpuPct, HOST_METRIC_THRESHOLDS.cpuWarnPct, HOST_METRIC_THRESHOLDS.cpuHotPct)
      : "normal";
  const memPct = hasMem ? computeMemoryUsagePct(m.memory) : null;
  const memSeverity =
    memPct !== null
      ? evaluatePctSeverity(
          memPct,
          HOST_METRIC_THRESHOLDS.memoryWarnPct,
          HOST_METRIC_THRESHOLDS.memoryHotPct,
        )
      : "normal";
  const swapPct = computeSwapUsagePct(m.memory);
  const thermalText = thermalStateLabel(m.thermalState);
  const cpuMetaLine =
    [m.cpu.model, m.cpu.cores > 0 ? `${m.cpu.cores} 核` : null].filter(Boolean).join(" · ") || "暂缺";

  return (
    <div className="hm-panel" role="region" aria-label="实时硬件状态">
      <div className="hm-panel-head">
        <div className="hm-panel-head-left">
          <PocketBadge tone={severityBadgeTone(overallSeverity)}>
            {severityLabel(overallSeverity)}
          </PocketBadge>
          {m.uptimeSec > 0 ? (
            <span className="hm-meta-chip mono">
              <Clock size={12} />
              <span>运行 {formatUptimeCompact(m.uptimeSec)}</span>
            </span>
          ) : null}
          {typeof m.batteryPct === "number" && Number.isFinite(m.batteryPct) ? (
            <span className="hm-meta-chip mono">
              <BatteryCharging size={12} />
              <span>电池 {Math.round(clampPct(m.batteryPct))}%</span>
            </span>
          ) : null}
          {thermalText ? (
            <span className={`hm-meta-chip is-${overallSeverity}`}>
              <Thermometer size={12} />
              <span>{thermalText}</span>
            </span>
          ) : null}
        </div>
        <div className="hm-panel-head-right">
          <span className="faint mono" style={{ fontSize: "calc(11.5px * var(--ts, 1))" }}>
            {formatSampleClock(m.sampledAt)}
          </span>
          <PocketButton size="sm" variant="ghost" disabled={entry?.loading} onClick={onRefresh}>
            <RefreshCw size={12} className={entry?.loading ? "pk-spin" : undefined} />
            <span>刷新</span>
          </PocketButton>
        </div>
      </div>

      {disconnected || entry?.error ? (
        <div
          className="hm-legacy-box"
          role="alert"
          style={
            entry?.error
              ? { background: "var(--blush-soft)", color: "var(--blush-text)" }
              : { background: "var(--warn-soft)", color: "var(--warn-text)" }
          }
        >
          <AlertCircle size={14} />
          <span>
            {disconnected
              ? `与服务器连接已断开，以下为上次缓存数据，重连后自动恢复刷新${entry?.error ? `（刷新失败：${entry.error}）` : ""}`
              : `刷新失败：${entry?.error}（以下为上次缓存数据）`}
          </span>
        </div>
      ) : null}

      {!hasTelemetry ? (
        <div className="hm-legacy-box">
          <Info size={14} />
          <span>当前主机仅返回了部分状态信息，缺失硬件指标暂缺</span>
        </div>
      ) : null}

      <div className="hm-grid">
        <div className="hm-card">
          <div className="hm-card-head">
            <span className="hm-card-title">
              <Cpu size={13} />
              <span>处理器</span>
            </span>
            <span className={`hm-card-value mono is-${cpuSeverity}`}>
              {cpuPct !== null ? `${Math.round(cpuPct)}%` : m.cpu.cores > 0 ? `${m.cpu.cores} 核` : "—"}
            </span>
          </div>
          {cpuPct !== null ? (
            <div className="hm-bar-track">
              <div className={`hm-bar-fill is-${cpuSeverity}`} style={{ width: `${cpuPct}%` }} />
            </div>
          ) : null}
          <div className="hm-subline" title={cpuMetaLine}>
            {cpuMetaLine}
          </div>
          {m.cpu.loadAvg ? (
            <div className="hm-subline mono">
              负载 {m.cpu.loadAvg.map((v) => v.toFixed(2)).join(" / ")}
            </div>
          ) : null}
        </div>

        <div className="hm-card">
          <div className="hm-card-head">
            <span className="hm-card-title">
              <MemoryStick size={13} />
              <span>内存</span>
            </span>
            <span className={`hm-card-value mono is-${memSeverity}`}>
              {memPct !== null ? `${Math.round(memPct)}%` : "—"}
            </span>
          </div>
          {memPct !== null ? (
            <div className="hm-bar-track">
              <div className={`hm-bar-fill is-${memSeverity}`} style={{ width: `${memPct}%` }} />
            </div>
          ) : null}
          <div className="hm-subline mono">
            {hasMem ? formatBytesPairCompact(m.memory.usedBytes, m.memory.totalBytes) : "暂缺"}
          </div>
          {swapPct !== null && typeof m.memory.swapTotalBytes === "number" ? (
            <div className="hm-row">
              <div className="hm-row-top">
                <span className="hm-subline">交换区 Swap</span>
                <span className="hm-subline mono">
                  {formatBytesPairCompact(m.memory.swapUsedBytes ?? 0, m.memory.swapTotalBytes)}
                </span>
              </div>
              <div className="hm-bar-track">
                <div
                  className={`hm-bar-fill is-${evaluatePctSeverity(swapPct, HOST_METRIC_THRESHOLDS.memoryWarnPct, HOST_METRIC_THRESHOLDS.memoryHotPct)}`}
                  style={{ width: `${swapPct}%` }}
                />
              </div>
            </div>
          ) : null}
        </div>

        {m.disks.length > 0 ? (
          <div className="hm-card">
            <div className="hm-card-head">
              <span className="hm-card-title">
                <HardDrive size={13} />
                <span>磁盘挂载</span>
              </span>
              <span className="hm-subline mono">{m.disks.length} 卷</span>
            </div>
            <div className="hm-list">
              {m.disks.map((disk) => {
                const pct = clampPct(disk.usagePct);
                const sev = evaluatePctSeverity(
                  pct,
                  HOST_METRIC_THRESHOLDS.diskWarnPct,
                  HOST_METRIC_THRESHOLDS.diskHotPct,
                );
                return (
                  <div key={disk.mount} className="hm-row">
                    <div className="hm-row-top">
                      <span className="hm-row-label mono" title={disk.mount}>
                        {disk.mount}
                      </span>
                      <span className={`hm-row-val mono is-${sev}`}>
                        {formatBytesPairCompact(disk.usedBytes, disk.totalBytes)} ({Math.round(pct)}%)
                      </span>
                    </div>
                    <div className="hm-bar-track">
                      <div className={`hm-bar-fill is-${sev}`} style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}

        {m.temperatures.length > 0 ? (
          <div className="hm-card">
            <div className="hm-card-head">
              <span className="hm-card-title">
                <Thermometer size={13} />
                <span>温度传感器</span>
              </span>
              <span className="hm-subline mono">{m.temperatures.length} 路</span>
            </div>
            <div className="hm-sensor-grid">
              {m.temperatures.map((sensor) => {
                const sev = evaluateTempSeverity(sensor.celsius);
                return (
                  <span key={`${sensor.label}:${sensor.celsius}`} className={`hm-sensor-pill is-${sev}`}>
                    <span className="truncate">{sensor.label}</span>
                    <span className="mono">{sensor.celsius.toFixed(1)}°C</span>
                  </span>
                );
              })}
            </div>
          </div>
        ) : null}

        {m.gpus.length > 0 ? (
          <div className="hm-card">
            <div className="hm-card-head">
              <span className="hm-card-title">
                <Monitor size={13} />
                <span>显卡 GPU</span>
              </span>
              <span className="hm-subline mono">{m.gpus.length} 块</span>
            </div>
            <div className="hm-list">
              {m.gpus.map((gpu) => {
                const gpuPct = typeof gpu.usagePct === "number" ? clampPct(gpu.usagePct) : null;
                const gpuSev =
                  gpuPct !== null
                    ? evaluatePctSeverity(
                        gpuPct,
                        HOST_METRIC_THRESHOLDS.gpuWarnPct,
                        HOST_METRIC_THRESHOLDS.gpuHotPct,
                      )
                    : "normal";
                const vramPct =
                  typeof gpu.memoryTotalBytes === "number" && gpu.memoryTotalBytes > 0
                    ? clampPct(((gpu.memoryUsedBytes ?? 0) / gpu.memoryTotalBytes) * 100)
                    : null;
                const tempSev =
                  typeof gpu.temperatureC === "number"
                    ? evaluateTempSeverity(
                        gpu.temperatureC,
                        HOST_METRIC_THRESHOLDS.gpuTempWarnC,
                        HOST_METRIC_THRESHOLDS.gpuTempHotC,
                      )
                    : "normal";
                return (
                  <div key={gpu.name} className="hm-row">
                    <div className="hm-row-top">
                      <span className="hm-row-label" title={gpu.name}>
                        {gpu.name}
                      </span>
                      <span className={`hm-row-val mono is-${gpuSev !== "normal" ? gpuSev : tempSev}`}>
                        {[
                          gpuPct !== null ? `${Math.round(gpuPct)}%` : null,
                          typeof gpu.temperatureC === "number" ? `${Math.round(gpu.temperatureC)}°C` : null,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    </div>
                    {gpuPct !== null ? (
                      <div className="hm-bar-track">
                        <div className={`hm-bar-fill is-${gpuSev}`} style={{ width: `${gpuPct}%` }} />
                      </div>
                    ) : null}
                    {vramPct !== null && typeof gpu.memoryTotalBytes === "number" ? (
                      <div className="hm-row-top">
                        <span className="hm-subline">显存 VRAM</span>
                        <span className="hm-subline mono">
                          {formatBytesPairCompact(gpu.memoryUsedBytes ?? 0, gpu.memoryTotalBytes)} ({Math.round(vramPct)}%)
                        </span>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
