import type { Device, HostDiskMetrics, HostMetrics } from "@herdr-pocket/protocol";
import {
  HOST_METRIC_THRESHOLDS,
  clampPct,
  computeMemoryUsagePct,
  computeSwapUsagePct,
  evaluateMetricSeverity,
  evaluatePctSeverity,
  hasAnyHostTelemetry,
  hasHostCpuTelemetry,
  hasHostMemoryTelemetry,
  thermalStateLabel,
  type HostMetricSeverity,
} from "./hostMetricsFormat";
import type { MobileDeviceAvailability } from "./mobileDeviceAvailability";

const PLATFORM_LABEL: Record<string, string> = {
  darwin: "macOS", macos: "macOS",
  linux: "Linux",
  win32: "Windows", windows: "Windows",
};

export interface HostMetricsNetworkTileModel {
  value: string;
  sub: string;
}

export interface HostMetricsBannerNotice {
  tone: "error" | "warn";
  text: string;
  showRetry: boolean;
}

/**
 * Formats the sheet subheader (`主机名 · 平台 · 真实状态`) using verified route availability
 * so a disconnected relay never displays `"在线"` alongside an error body.
 */
export function formatHostMetricsSheetSub(
  host: Pick<Device, "name" | "platform"> | null,
  availability: MobileDeviceAvailability | null,
): string | undefined {
  if (!host || !availability) return undefined;
  const platform = PLATFORM_LABEL[host.platform ?? ""] ?? host.platform ?? "未知平台";
  const status =
    availability.state === "online_direct"
      ? availability.relayDisconnected
        ? "直连在线"
        : "在线 · 直连"
      : availability.state === "online_relay"
        ? "在线"
        : availability.state === "relay_disconnected"
          ? "连接已断开，状态未知"
          : "离线";
  return `${host.name} · ${platform} · ${status}`;
}

/**
 * Computes the Network Latency hero tile so stale relay RTT (`2ms`) is never shown
 * after the relay connection drops, while active direct routes continue displaying direct RTT.
 */
export function buildHostMetricsNetworkTile(opts: {
  availability: MobileDeviceAvailability;
  transportIsDirect: boolean;
  transportRttMs: number | null;
  relayRttMs: number | null;
  sampleClock: string;
}): HostMetricsNetworkTileModel {
  const { availability, transportIsDirect, transportRttMs, relayRttMs, sampleClock } = opts;

  if (availability.isDirect && transportIsDirect) {
    const validRtt = typeof transportRttMs === "number" && Number.isFinite(transportRttMs) ? transportRttMs : null;
    const netLabel = availability.relayDisconnected ? "直连（中继已断开）" : "直连";
    return {
      value: validRtt !== null ? `${validRtt}ms` : "直连",
      sub: sampleClock ? `${netLabel} · 采样 ${sampleClock}` : netLabel,
    };
  }

  if (availability.relayDisconnected) {
    return {
      value: "—",
      sub: sampleClock ? `中继已断开 · 上次采样 ${sampleClock}` : "中继已断开",
    };
  }

  if (availability.state === "offline") {
    return {
      value: "—",
      sub: "主机离线",
    };
  }

  const validRelayRtt = typeof relayRttMs === "number" && Number.isFinite(relayRttMs) ? relayRttMs : null;
  return {
    value: validRelayRtt !== null ? `${validRelayRtt}ms` : "中继",
    sub: sampleClock ? `中继 · 采样 ${sampleClock}` : "中继",
  };
}

/**
 * Builds an explicit inline notice rendered above cached telemetry tiles whenever
 * either the relay link is disconnected or the latest refresh failed — ensuring errors
 * are never silently hidden behind stale cached metrics.
 */
export function buildHostMetricsCachedNotice(opts: {
  availability: MobileDeviceAvailability;
  error: string | null;
}): HostMetricsBannerNotice | null {
  const { availability, error } = opts;
  if (availability.relayDisconnected && !availability.isDirect) {
    const suffix = error ? `（刷新失败：${error}）` : "";
    return {
      tone: error ? "error" : "warn",
      text: `与服务器连接已断开，以下为上次缓存数据，重连后自动恢复刷新${suffix}`,
      showRetry: false,
    };
  }
  if (error) {
    return {
      tone: "error",
      text: `刷新失败：${error}（以下为上次缓存数据）`,
      showRetry: true,
    };
  }
  return null;
}

/**
 * Honest body copy when a host cannot currently be polled and no cached telemetry is available.
 */
export function buildHostMetricsUnavailableMessage(
  hostName: string,
  availability: MobileDeviceAvailability,
): string {
  if (availability.relayDisconnected && !availability.isDirect) {
    return `与服务器连接已断开，暂时无法读取 ${hostName} 的实时硬件状态，重连后将自动恢复。`;
  }
  return `${hostName} 当前离线，电脑上线后可查看实时硬件状态。`;
}

export function formatHostMetricsClock(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export interface HostMetricsHeroViewModel {
  hasCpu: boolean;
  hasMem: boolean;
  hasTelemetry: boolean;
  overall: HostMetricSeverity;
  cpuPct: number | null;
  cpuSev: HostMetricSeverity;
  cpuSub: string;
  memPct: number | null;
  memSev: HostMetricSeverity;
  primaryDisk: HostDiskMetrics | null;
  diskPct: number | null;
  diskSev: HostMetricSeverity;
  swapPct: number | null;
  thermalText: string | null;
  sampleClock: string;
}

export function buildHostMetricsHeroViewModel(safeMetrics: HostMetrics): HostMetricsHeroViewModel {
  const hasCpu = hasHostCpuTelemetry(safeMetrics);
  const hasMem = hasHostMemoryTelemetry(safeMetrics);
  const hasTelemetry = hasAnyHostTelemetry(safeMetrics);
  const overall = evaluateMetricSeverity(safeMetrics);
  const cpuPct = typeof safeMetrics.cpu.usagePct === "number" ? clampPct(safeMetrics.cpu.usagePct) : null;
  const cpuSev =
    cpuPct !== null
      ? evaluatePctSeverity(cpuPct, HOST_METRIC_THRESHOLDS.cpuWarnPct, HOST_METRIC_THRESHOLDS.cpuHotPct)
      : "normal";
  const memPct = hasMem ? computeMemoryUsagePct(safeMetrics.memory) : null;
  const memSev =
    memPct !== null
      ? evaluatePctSeverity(memPct, HOST_METRIC_THRESHOLDS.memoryWarnPct, HOST_METRIC_THRESHOLDS.memoryHotPct)
      : "normal";
  const primaryDisk = safeMetrics.disks.find((d) => d.mount === "/") ?? safeMetrics.disks[0] ?? null;
  const diskPct = primaryDisk ? clampPct(primaryDisk.usagePct) : null;
  const diskSev =
    diskPct !== null
      ? evaluatePctSeverity(diskPct, HOST_METRIC_THRESHOLDS.diskWarnPct, HOST_METRIC_THRESHOLDS.diskHotPct)
      : "normal";
  const cpuSub =
    [
      safeMetrics.cpu.cores > 0 ? `${safeMetrics.cpu.cores} 核` : null,
      safeMetrics.cpu.loadAvg ? `负载 ${safeMetrics.cpu.loadAvg[0].toFixed(1)}` : null,
    ]
      .filter(Boolean)
      .join(" · ") || "暂缺";
  return {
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
    swapPct: computeSwapUsagePct(safeMetrics.memory),
    thermalText: thermalStateLabel(safeMetrics.thermalState),
    sampleClock: formatHostMetricsClock(safeMetrics.sampledAt),
  };
}
