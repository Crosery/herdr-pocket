import type {
  HostCpuMetrics,
  HostDiskMetrics,
  HostGpuMetrics,
  HostMemoryMetrics,
  HostMetrics,
  HostTemperatureSensor,
} from "./hostMeasurements.ts";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNonNeg(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function finitePositive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function clampedPct(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.min(100, value));
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function sanitizeCpu(raw: unknown): HostCpuMetrics {
  if (!isPlainRecord(raw)) return { cores: 0 };
  const coresRaw = finiteNonNeg(raw.cores);
  const cpu: HostCpuMetrics = {
    cores: coresRaw !== undefined ? Math.floor(coresRaw) : 0,
  };
  const model = nonEmptyString(raw.model);
  if (model !== undefined) cpu.model = model;
  const usagePct = clampedPct(raw.usagePct);
  if (usagePct !== undefined) cpu.usagePct = usagePct;
  if (Array.isArray(raw.loadAvg) && raw.loadAvg.length >= 3) {
    const l0 = raw.loadAvg[0];
    const l1 = raw.loadAvg[1];
    const l2 = raw.loadAvg[2];
    if (
      typeof l0 === "number" &&
      Number.isFinite(l0) &&
      typeof l1 === "number" &&
      Number.isFinite(l1) &&
      typeof l2 === "number" &&
      Number.isFinite(l2)
    ) {
      cpu.loadAvg = [l0, l1, l2];
    }
  }
  return cpu;
}

function sanitizeMemory(raw: unknown): HostMemoryMetrics {
  if (!isPlainRecord(raw)) {
    return { totalBytes: 0, usedBytes: 0, availableBytes: 0 };
  }
  const totalBytes = finiteNonNeg(raw.totalBytes) ?? 0;
  const usedBytes = finiteNonNeg(raw.usedBytes) ?? 0;
  const availableBytes = finiteNonNeg(raw.availableBytes) ?? Math.max(0, totalBytes - usedBytes);
  const memory: HostMemoryMetrics = { totalBytes, usedBytes, availableBytes };
  const swapTotalBytes = finiteNonNeg(raw.swapTotalBytes);
  if (swapTotalBytes !== undefined) memory.swapTotalBytes = swapTotalBytes;
  const swapUsedBytes = finiteNonNeg(raw.swapUsedBytes);
  if (swapUsedBytes !== undefined) memory.swapUsedBytes = swapUsedBytes;
  return memory;
}

function sanitizeDisks(raw: unknown): HostDiskMetrics[] {
  if (!Array.isArray(raw)) return [];
  const out: HostDiskMetrics[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    const mount = nonEmptyString(item.mount);
    if (!mount) continue;
    const totalBytes = finiteNonNeg(item.totalBytes) ?? 0;
    const usedBytes = finiteNonNeg(item.usedBytes) ?? 0;
    const availableBytes = finiteNonNeg(item.availableBytes) ?? Math.max(0, totalBytes - usedBytes);
    const derivedPct = totalBytes > 0 ? clampedPct((usedBytes / totalBytes) * 100) ?? 0 : 0;
    const usagePct = clampedPct(item.usagePct) ?? derivedPct;
    out.push({ mount, totalBytes, usedBytes, availableBytes, usagePct });
  }
  return out;
}

function sanitizeTemperatures(raw: unknown): HostTemperatureSensor[] {
  if (!Array.isArray(raw)) return [];
  const out: HostTemperatureSensor[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    const label = nonEmptyString(item.label);
    if (!label) continue;
    if (typeof item.celsius !== "number" || !Number.isFinite(item.celsius)) continue;
    out.push({ label, celsius: item.celsius });
  }
  return out;
}

function sanitizeGpus(raw: unknown): HostGpuMetrics[] {
  if (!Array.isArray(raw)) return [];
  const out: HostGpuMetrics[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    const name = nonEmptyString(item.name);
    if (!name) continue;
    const gpu: HostGpuMetrics = { name };
    const usagePct = clampedPct(item.usagePct);
    if (usagePct !== undefined) gpu.usagePct = usagePct;
    const memoryUsedBytes = finiteNonNeg(item.memoryUsedBytes);
    if (memoryUsedBytes !== undefined) gpu.memoryUsedBytes = memoryUsedBytes;
    const memoryTotalBytes = finiteNonNeg(item.memoryTotalBytes);
    if (memoryTotalBytes !== undefined) gpu.memoryTotalBytes = memoryTotalBytes;
    if (typeof item.temperatureC === "number" && Number.isFinite(item.temperatureC)) {
      gpu.temperatureC = item.temperatureC;
    }
    out.push(gpu);
  }
  return out;
}

/**
 * Defensively normalizes an arbitrary `host.metrics` RPC response (including partial payloads
 * such as `{ updatedAt }` or responses with missing/NaN subsystems) into a crash-safe `HostMetrics`.
 * Returns `null` only when `raw` is not a plain object.
 */
export function sanitizeHostMetrics(raw: unknown, fallbackSampledAtMs?: number): HostMetrics | null {
  if (!isPlainRecord(raw)) return null;
  const sampledAt =
    finitePositive(raw.sampledAt) ??
    finitePositive(raw.updatedAt) ??
    finitePositive(fallbackSampledAtMs) ??
    0;
  const uptimeSec = finiteNonNeg(raw.uptimeSec) ?? 0;
  const metrics: HostMetrics = {
    sampledAt,
    uptimeSec,
    cpu: sanitizeCpu(raw.cpu),
    memory: sanitizeMemory(raw.memory),
    disks: sanitizeDisks(raw.disks),
    temperatures: sanitizeTemperatures(raw.temperatures),
    gpus: sanitizeGpus(raw.gpus),
  };
  const batteryPct = clampedPct(raw.batteryPct);
  if (batteryPct !== undefined) metrics.batteryPct = batteryPct;
  const thermalState = nonEmptyString(raw.thermalState);
  if (thermalState !== undefined) metrics.thermalState = thermalState;
  return metrics;
}

/** True when `metrics.cpu` carries at least one populated CPU telemetry signal. */
export function hasHostCpuTelemetry(metrics: HostMetrics | null | undefined): boolean {
  if (!metrics?.cpu) return false;
  return (
    (typeof metrics.cpu.usagePct === "number" && Number.isFinite(metrics.cpu.usagePct)) ||
    Boolean(metrics.cpu.loadAvg) ||
    metrics.cpu.cores > 0 ||
    Boolean(metrics.cpu.model)
  );
}

/** True when `metrics.memory` carries valid total memory capacity (`totalBytes > 0`). */
export function hasHostMemoryTelemetry(metrics: HostMetrics | null | undefined): boolean {
  return Boolean(
    metrics?.memory &&
      typeof metrics.memory.totalBytes === "number" &&
      Number.isFinite(metrics.memory.totalBytes) &&
      metrics.memory.totalBytes > 0,
  );
}

/** True when at least one hardware telemetry subsystem is populated on `metrics`. */
export function hasAnyHostTelemetry(metrics: HostMetrics | null | undefined): boolean {
  if (!metrics) return false;
  return (
    hasHostCpuTelemetry(metrics) ||
    hasHostMemoryTelemetry(metrics) ||
    metrics.disks.length > 0 ||
    metrics.temperatures.length > 0 ||
    metrics.gpus.length > 0 ||
    typeof metrics.batteryPct === "number" ||
    Boolean(metrics.thermalState) ||
    metrics.uptimeSec > 0
  );
}
