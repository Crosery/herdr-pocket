import type {
  Device,
  HostDiskMetrics,
  HostMetrics,
  HostTemperatureSensor,
} from "@herdr-pocket/protocol";
import {
  hasAnyHostTelemetry,
  hasHostCpuTelemetry,
  hasHostMemoryTelemetry,
  sanitizeHostMetrics,
} from "../../../../packages/protocol/src/hostMetricsSanitizer.ts";

export {
  hasAnyHostTelemetry,
  hasHostCpuTelemetry,
  hasHostMemoryTelemetry,
  sanitizeHostMetrics,
};

/** On-demand visible-only telemetry polling cadence for live host hardware cards/sheets. */
export const HOST_METRICS_POLL_INTERVAL_MS = 2_500;

/** RPC timeout for a single `host.metrics` sample. */
export const HOST_METRICS_RPC_TIMEOUT_MS = 6_000;

/** Default screen target for direct host Remote Desktop (Issue #56). */
export const DIRECT_REMOTE_DESKTOP_WINDOW_ID = "screen:0";

/** Honest notice displayed when a paired host runs an older `hostd` without `host.metrics`. */
export const LEGACY_HOST_METRICS_NOTICE = "主机版本较旧，升级 hostd 后可查看实时硬件状态";

export type HostMetricSeverity = "unknown" | "normal" | "warn" | "hot";

/** Centralized health thresholds for whole-host hardware severity evaluation. */
export const HOST_METRIC_THRESHOLDS = {
  cpuWarnPct: 75,
  cpuHotPct: 85,
  memoryWarnPct: 80,
  memoryHotPct: 88,
  diskWarnPct: 82,
  diskHotPct: 90,
  tempWarnC: 72,
  tempHotC: 80,
  gpuWarnPct: 85,
  gpuHotPct: 95,
  gpuTempWarnC: 75,
  gpuTempHotC: 85,
} as const;

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB", "PB"] as const;
const BYTE_UNIT_BASE = 1024;
const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3_600;
const SECONDS_PER_DAY = 86_400;

const UNSUPPORTED_METRICS_ERROR_RE =
  /unknown method|method not found|not found|unsupported|not implemented|暂不支持|未知方法/i;

const NON_LEGACY_ERROR_CODES = new Set(["offline", "timeout", "unauthorized", "forbidden", "busy"]);
const LEGACY_ERROR_CODES = new Set(["unsupported", "not_found", "method_not_found"]);

export function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

function chooseByteUnitIndex(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  let idx = 0;
  let val = bytes;
  while (val >= BYTE_UNIT_BASE && idx < BYTE_UNITS.length - 1) {
    val /= BYTE_UNIT_BASE;
    idx += 1;
  }
  return idx;
}

function formatScaledValue(value: number, forceOneDecimalForNonZero = false): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value >= 100) return String(Math.round(value));
  if (forceOneDecimalForNonZero) return value.toFixed(1);
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/** Formats a byte count into a compact human-readable label (e.g. `512 MB`, `18.0 GB`, `1.2 TB`). */
export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const idx = chooseByteUnitIndex(bytes);
  const scaled = bytes / BYTE_UNIT_BASE ** idx;
  if (idx === 0) return `${Math.round(scaled)} B`;
  return `${formatScaledValue(scaled)} ${BYTE_UNITS[idx]}`;
}

/**
 * Formats a `used / total` byte pair compactly, sharing a single unit suffix when both values
 * scale cleanly in the same unit (e.g. `18.0/36 GB`), or using separate units otherwise.
 */
export function formatBytesPairCompact(usedBytes: number, totalBytes: number): string {
  const safeTotal = Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes : 0;
  const safeUsed = Number.isFinite(usedBytes) && usedBytes > 0 ? Math.min(usedBytes, safeTotal || usedBytes) : 0;
  if (safeTotal <= 0) return formatBytesCompact(safeUsed);
  const totalIdx = chooseByteUnitIndex(safeTotal);
  const usedScaledInTotalUnit = safeUsed / BYTE_UNIT_BASE ** totalIdx;
  if (totalIdx > 0 && (safeUsed === 0 || usedScaledInTotalUnit >= 0.1)) {
    const totalScaled = safeTotal / BYTE_UNIT_BASE ** totalIdx;
    const usedText = usedScaledInTotalUnit < 100 ? usedScaledInTotalUnit.toFixed(1) : String(Math.round(usedScaledInTotalUnit));
    const totalText = formatScaledValue(totalScaled, false);
    return `${usedText}/${totalText} ${BYTE_UNITS[totalIdx]}`;
  }
  return `${formatBytesCompact(safeUsed)}/${formatBytesCompact(safeTotal)}`;
}

/** Formats uptime seconds into a compact string (e.g. `45s`, `18m`, `3h 12m`, `4d 6h`). */
export function formatUptimeCompact(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return "<1m";
  const whole = Math.floor(sec);
  if (whole < SECONDS_PER_MINUTE) return `${whole}s`;
  if (whole < SECONDS_PER_HOUR) return `${Math.floor(whole / SECONDS_PER_MINUTE)}m`;
  if (whole < SECONDS_PER_DAY) {
    const hours = Math.floor(whole / SECONDS_PER_HOUR);
    const mins = Math.floor((whole % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE);
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  }
  const days = Math.floor(whole / SECONDS_PER_DAY);
  const hours = Math.floor((whole % SECONDS_PER_DAY) / SECONDS_PER_HOUR);
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}

export function computeMemoryUsagePct(mem: HostMetrics["memory"] | null | undefined): number {
  if (!mem || typeof mem.totalBytes !== "number" || !Number.isFinite(mem.totalBytes) || mem.totalBytes <= 0) return 0;
  const used = typeof mem.usedBytes === "number" && Number.isFinite(mem.usedBytes) ? mem.usedBytes : 0;
  return clampPct((used / mem.totalBytes) * 100);
}

export function computeSwapUsagePct(mem: HostMetrics["memory"] | null | undefined): number | null {
  if (
    !mem ||
    typeof mem.swapTotalBytes !== "number" ||
    !Number.isFinite(mem.swapTotalBytes) ||
    mem.swapTotalBytes <= 0
  ) {
    return null;
  }
  const used = typeof mem.swapUsedBytes === "number" && Number.isFinite(mem.swapUsedBytes) ? mem.swapUsedBytes : 0;
  return clampPct((used / mem.swapTotalBytes) * 100);
}

/** Picks the primary disk for the one-line summary (`/` or `C:`, falling back to the busiest disk). */
export function pickPrimaryDisk(disks: readonly HostDiskMetrics[] | null | undefined): HostDiskMetrics | null {
  if (!Array.isArray(disks) || !disks.length) return null;
  const valid = disks.filter((d): d is HostDiskMetrics => Boolean(d && typeof d.mount === "string"));
  if (!valid.length) return null;
  const root = valid.find((d) => d.mount === "/" || /^C:[\\/]?$/i.test(d.mount));
  if (root) return root;
  return [...valid].sort((a, b) => clampPct(b.usagePct) - clampPct(a.usagePct))[0] ?? null;
}

/** Picks the highest valid temperature sensor across system sensors (and optionally GPUs). */
export function findPeakTemperature(
  temperatures: readonly HostTemperatureSensor[] | null | undefined,
  gpus?: HostMetrics["gpus"] | null,
): { label: string; celsius: number } | null {
  let peak: { label: string; celsius: number } | null = null;
  if (Array.isArray(temperatures)) {
    for (const s of temperatures) {
      if (!s || typeof s.celsius !== "number" || !Number.isFinite(s.celsius)) continue;
      if (!peak || s.celsius > peak.celsius) peak = { label: s.label, celsius: s.celsius };
    }
  }
  if (!peak && Array.isArray(gpus)) {
    for (const g of gpus) {
      if (!g || typeof g.temperatureC !== "number" || !Number.isFinite(g.temperatureC)) continue;
      if (!peak || g.temperatureC > peak.celsius) peak = { label: g.name, celsius: g.temperatureC };
    }
  }
  return peak;
}

/** Formats a concise single-line summary, e.g. `CPU 24% · 内存 18.0/36 GB · 磁盘 62% · 52°C`. */
export function formatMetricsSummaryLine(m: HostMetrics | null | undefined): string {
  const safe = sanitizeHostMetrics(m);
  if (!safe) return "";
  const parts: string[] = [];
  if (typeof safe.cpu.usagePct === "number" && Number.isFinite(safe.cpu.usagePct)) {
    parts.push(`CPU ${Math.round(clampPct(safe.cpu.usagePct))}%`);
  } else if (safe.cpu.loadAvg && Number.isFinite(safe.cpu.loadAvg[0])) {
    parts.push(`负载 ${safe.cpu.loadAvg[0].toFixed(2)}`);
  } else if (safe.cpu.cores > 0) {
    parts.push(`${safe.cpu.cores} 核`);
  }

  if (Number.isFinite(safe.memory.totalBytes) && safe.memory.totalBytes > 0) {
    parts.push(`内存 ${formatBytesPairCompact(safe.memory.usedBytes, safe.memory.totalBytes)}`);
  }

  const primaryDisk = pickPrimaryDisk(safe.disks);
  if (primaryDisk) {
    parts.push(`磁盘 ${Math.round(clampPct(primaryDisk.usagePct))}%`);
  }

  const peakTemp = findPeakTemperature(safe.temperatures, safe.gpus);
  if (peakTemp) {
    parts.push(`${Math.round(peakTemp.celsius)}°C`);
  }

  return parts.join(" · ");
}

function elevateSeverity(cur: HostMetricSeverity, next: HostMetricSeverity): HostMetricSeverity {
  if (cur === "hot" || next === "hot") return "hot";
  if (cur === "warn" || next === "warn") return "warn";
  return "normal";
}

export function evaluatePctSeverity(pct: number, warnAt: number, hotAt: number): HostMetricSeverity {
  if (!Number.isFinite(pct)) return "normal";
  if (pct >= hotAt) return "hot";
  if (pct >= warnAt) return "warn";
  return "normal";
}

export function evaluateTempSeverity(
  celsius: number,
  warnAt: number = HOST_METRIC_THRESHOLDS.tempWarnC,
  hotAt: number = HOST_METRIC_THRESHOLDS.tempHotC,
): HostMetricSeverity {
  if (!Number.isFinite(celsius)) return "normal";
  if (celsius >= hotAt) return "hot";
  if (celsius >= warnAt) return "warn";
  return "normal";
}

/** True when `metrics` contains at least one load, capacity, disk, GPU, or thermal health reading. */
export function hasHostHealthTelemetry(m: HostMetrics | null | undefined): boolean {
  const safe = sanitizeHostMetrics(m);
  if (!safe) return false;
  return (
    (typeof safe.cpu.usagePct === "number" && Number.isFinite(safe.cpu.usagePct)) ||
    hasHostMemoryTelemetry(safe) ||
    safe.disks.length > 0 ||
    safe.temperatures.length > 0 ||
    safe.gpus.some((g) => typeof g.usagePct === "number" || typeof g.temperatureC === "number") ||
    Boolean((safe.thermalState ?? "").trim())
  );
}

/** Evaluates overall host hardware health (`"unknown" | "normal" | "warn" | "hot"`). */
export function evaluateMetricSeverity(m: HostMetrics | null | undefined): HostMetricSeverity {
  const safe = sanitizeHostMetrics(m);
  if (!safe || !hasHostHealthTelemetry(safe)) return "unknown";
  let level: HostMetricSeverity = "normal";

  if (typeof safe.cpu.usagePct === "number" && Number.isFinite(safe.cpu.usagePct)) {
    level = elevateSeverity(
      level,
      evaluatePctSeverity(safe.cpu.usagePct, HOST_METRIC_THRESHOLDS.cpuWarnPct, HOST_METRIC_THRESHOLDS.cpuHotPct),
    );
  }

  const memPct = computeMemoryUsagePct(safe.memory);
  level = elevateSeverity(
    level,
    evaluatePctSeverity(memPct, HOST_METRIC_THRESHOLDS.memoryWarnPct, HOST_METRIC_THRESHOLDS.memoryHotPct),
  );

  for (const disk of safe.disks) {
    level = elevateSeverity(
      level,
      evaluatePctSeverity(disk.usagePct, HOST_METRIC_THRESHOLDS.diskWarnPct, HOST_METRIC_THRESHOLDS.diskHotPct),
    );
  }

  for (const sensor of safe.temperatures) {
    level = elevateSeverity(
      level,
      evaluateTempSeverity(sensor.celsius, HOST_METRIC_THRESHOLDS.tempWarnC, HOST_METRIC_THRESHOLDS.tempHotC),
    );
  }

  for (const gpu of safe.gpus) {
    if (typeof gpu.usagePct === "number") {
      level = elevateSeverity(
        level,
        evaluatePctSeverity(gpu.usagePct, HOST_METRIC_THRESHOLDS.gpuWarnPct, HOST_METRIC_THRESHOLDS.gpuHotPct),
      );
    }
    if (typeof gpu.temperatureC === "number") {
      level = elevateSeverity(
        level,
        evaluateTempSeverity(gpu.temperatureC, HOST_METRIC_THRESHOLDS.gpuTempWarnC, HOST_METRIC_THRESHOLDS.gpuTempHotC),
      );
    }
  }

  const thermal = (safe.thermalState ?? "").trim().toLowerCase();
  if (thermal === "critical") {
    level = elevateSeverity(level, "hot");
  } else if (thermal === "serious" || thermal === "fair") {
    level = elevateSeverity(level, "warn");
  }

  return level;
}

export function severityLabel(severity: HostMetricSeverity): string {
  if (severity === "hot") return "高负载告警";
  if (severity === "warn") return "负载偏高";
  if (severity === "unknown") return "暂无硬件指标";
  return "运行正常";
}

export function thermalStateLabel(state?: string): string | null {
  const s = (state ?? "").trim().toLowerCase();
  if (!s || s === "nominal") return null;
  if (s === "fair") return "温热";
  if (s === "serious") return "高温降频";
  if (s === "critical") return "过热告警";
  return state ?? null;
}

/**
 * Returns true when an RPC error indicates a legacy `hostd` that does not implement `host.metrics`.
 * Transient network/auth failures (`offline`, `timeout`, `unauthorized`, `forbidden`) return false.
 */
export function isUnsupportedMetricsError(err: unknown): boolean {
  if (!err) return false;
  if (typeof err === "string") {
    return UNSUPPORTED_METRICS_ERROR_RE.test(err);
  }
  const obj = err as { code?: unknown; message?: unknown };
  const code = typeof obj.code === "string" ? obj.code.trim().toLowerCase() : "";
  if (code && NON_LEGACY_ERROR_CODES.has(code)) return false;
  if (code && LEGACY_ERROR_CODES.has(code)) return true;
  const msg = typeof obj.message === "string" ? obj.message : err instanceof Error ? err.message : "";
  return UNSUPPORTED_METRICS_ERROR_RE.test(msg);
}

/** Pure zero-idle polling gate used by both Desktop & Mobile hardware monitors. */
export function shouldPollHostMetrics(opts: {
  visible: boolean;
  hostOnline: boolean;
  unsupported: boolean;
  paused?: boolean;
}): boolean {
  return Boolean(opts.visible && opts.hostOnline && !opts.unsupported && !opts.paused);
}

/** Builds the `portal.open` payload for direct host Remote Desktop without requiring an active Agent. */
export function buildDirectRemoteDesktopOpenParams(host: Pick<Device, "id" | "name">): {
  kind: "window";
  windowId: string;
  title: string;
} {
  const label = host.name.trim() || host.id;
  return {
    kind: "window",
    windowId: DIRECT_REMOTE_DESKTOP_WINDOW_ID,
    title: `${label} · 主屏幕`,
  };
}

export interface HostMetricsSnapshotHost {
  id: string;
  online: boolean;
  version?: string;
}

export interface HostMetricsRequestToken {
  hostId: string;
  gen: number;
  reqId: number;
  verSig: string;
}

/**
 * Per-host monotonic generation & active-request fence for `host.metrics` polling.
 * Reconciling host presence bumps generation and clears the inflight slot whenever a host
 * goes offline, reconnects, changes version, or disappears—so hung responses from a prior
 * connection can never overwrite fresher telemetry, poison `unsupported`, or suppress polls.
 */
export class HostMetricsRequestFence {
  private seq = 0;
  private genByHost = new Map<string, number>();
  private lastHostState = new Map<string, { online: boolean; verSig: string }>();
  private inflightByHost = new Map<string, HostMetricsRequestToken>();

  /** Reconciles latest host list; returns host IDs whose cached metrics/unsupported state must be evicted. */
  reconcile(hosts: readonly HostMetricsSnapshotHost[]): string[] {
    const invalidated: string[] = [];
    const seen = new Set<string>();
    for (const h of hosts) {
      seen.add(h.id);
      const verSig = `${h.id}:${h.version ?? ""}`;
      const prev = this.lastHostState.get(h.id);
      if (!prev) {
        this.lastHostState.set(h.id, { online: h.online, verSig });
        if (!this.genByHost.has(h.id)) this.genByHost.set(h.id, 1);
        if (!h.online) invalidated.push(h.id);
        continue;
      }
      if (prev.online !== h.online || prev.verSig !== verSig) {
        this.lastHostState.set(h.id, { online: h.online, verSig });
        this.bump(h.id);
        invalidated.push(h.id);
      }
    }
    for (const hostId of [...this.lastHostState.keys()]) {
      if (!seen.has(hostId)) {
        this.lastHostState.delete(hostId);
        this.bump(hostId);
        invalidated.push(hostId);
      }
    }
    return invalidated;
  }

  /** Invalidates any in-flight request for `hostId` and releases its inflight slot. */
  bump(hostId: string): number {
    const next = (this.genByHost.get(hostId) ?? 0) + 1;
    this.genByHost.set(hostId, next);
    this.inflightByHost.delete(hostId);
    return next;
  }

  /** Starts a request for `hostId` unless one in the current generation is already in flight (unless `force`). */
  begin(hostId: string, verSig: string, force = false): HostMetricsRequestToken | null {
    const gen = this.genByHost.get(hostId) ?? 1;
    this.genByHost.set(hostId, gen);
    const existing = this.inflightByHost.get(hostId);
    if (!force && existing && existing.gen === gen) {
      return null;
    }
    const token: HostMetricsRequestToken = { hostId, gen, reqId: ++this.seq, verSig };
    this.inflightByHost.set(hostId, token);
    return token;
  }

  /** True only when `token` matches the host's current generation, active request, and live online/version state. */
  isCurrent(token: HostMetricsRequestToken, currentHost?: HostMetricsSnapshotHost | null): boolean {
    if ((this.genByHost.get(token.hostId) ?? 0) !== token.gen) return false;
    const active = this.inflightByHost.get(token.hostId);
    if (!active || active.reqId !== token.reqId) return false;
    if (currentHost !== undefined) {
      if (!currentHost || !currentHost.online) return false;
      const curSig = `${currentHost.id}:${currentHost.version ?? ""}`;
      if (curSig !== token.verSig) return false;
    }
    return true;
  }

  /** Releases the inflight slot ONLY if `token` is still the active request for `token.hostId`. */
  finish(token: HostMetricsRequestToken): boolean {
    const active = this.inflightByHost.get(token.hostId);
    if (active && active.reqId === token.reqId) {
      this.inflightByHost.delete(token.hostId);
      return true;
    }
    return false;
  }
}

/**
 * Resolves the live target host for `HostMetricsSheet`.
 * When an explicit `host` is provided and subsequently removed from `devices` (`device_removed`),
 * returns `{ activeHost: null, removedExplicitHost: true }` instead of reusing the stale online
 * prop or switching to a different host.
 */
export function resolveActiveMetricsSheetHost(
  explicitHost: Device | null | undefined,
  devices: Record<string, Device>,
  hostList: readonly Device[],
  pickedId: string,
): { activeHost: Device | null; removedExplicitHost: boolean } {
  if (explicitHost) {
    const live = devices[explicitHost.id];
    if (!live || live.kind !== "host") {
      return { activeHost: null, removedExplicitHost: true };
    }
    return { activeHost: live, removedExplicitHost: false };
  }
  const activeHost = hostList.find((h) => h.id === pickedId) ?? hostList[0] ?? null;
  return { activeHost, removedExplicitHost: false };
}
