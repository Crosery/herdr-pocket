import { arch, cpus, freemem, loadavg, release, totalmem } from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { LogLevel } from "@herdr-pocket/protocol";

export interface HostSystemProfile {
  os: string;
  arch: string;
  cpuModel: string;
  cpuCores: number;
  totalRamMb: number;
  displayServer: string;
  nodeVersion: string;
}

export function detectHostDisplayServer(
  plat: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (plat === "darwin") return "quartz";
  if (plat === "win32") return "win32";
  if (env.WAYLAND_DISPLAY) return "wayland";
  if (env.DISPLAY) return "x11";
  return "headless";
}

export function collectHostSystemProfile(): HostSystemProfile {
  const cpuList = cpus();
  const cpuModel = (cpuList[0]?.model ?? "unknown").trim().slice(0, 120);
  return {
    os: `${process.platform} ${release()}`,
    arch: arch(),
    cpuModel,
    cpuCores: cpuList.length || 1,
    totalRamMb: Math.round(totalmem() / (1024 * 1024)),
    displayServer: detectHostDisplayServer(),
    nodeVersion: process.version,
  };
}

export function collectHostResourcePulse(stats: { agentCount: number; activeStreams: number; directPeers: number }) {
  const mem = process.memoryUsage();
  const loads = loadavg();
  return {
    rssMb: Math.round(mem.rss / (1024 * 1024)),
    heapUsedMb: Math.round(mem.heapUsed / (1024 * 1024)),
    freeMemMb: Math.round(freemem() / (1024 * 1024)),
    load1m: Math.round((loads[0] ?? 0) * 100) / 100,
    agentCount: stats.agentCount,
    activeStreams: stats.activeStreams,
    directPeers: stats.directPeers,
  };
}

/** High-resolution histogram cadence (ms) kept unchanged during active streams/peers for percentile comparability. */
export const EVENT_LOOP_HISTOGRAM_RESOLUTION_MS = 20;

export interface HostTelemetryStats {
  agentCount: number;
  activeStreams: number;
  directPeers: number;
}

/**
 * Pure policy deciding whether the high-frequency `monitorEventLoopDelay` sampler should be enabled.
 * Keeping `monitorEventLoopDelay({ resolution: 20 })` enabled while completely idle causes ~93
 * interrupt wakeups/s in Node.js; disabling it when `activeStreams === 0 && directPeers === 0`
 * drops idle wakeups to ~0/s while preserving exact 20ms active-path stall histograms.
 */
export function shouldEnableEventLoopHistogram(stats: Pick<HostTelemetryStats, "activeStreams" | "directPeers">): boolean {
  return stats.activeStreams > 0 || stats.directPeers > 0;
}

function roundDelayMs(ns: number): number {
  return Number.isFinite(ns) && ns > 0 ? Math.round((ns / 1e6) * 10) / 10 : 0;
}

function roundMs(ms: number): number {
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms * 10) / 10 : 0;
}

export function startHostTelemetry(
  emit: (level: LogLevel, kind: string, msg: string, data: Record<string, unknown>) => void,
  readStats: () => HostTelemetryStats,
  intervalMs = 60_000,
): () => void {
  const boot = collectHostSystemProfile();
  emit("info", "sys.host_boot", `hostd ${boot.os} (${boot.arch}, ${boot.displayServer})`, { ...boot });

  const histogram = monitorEventLoopDelay({ resolution: EVENT_LOOP_HISTOGRAM_RESOLUTION_MS });
  let histogramEnabled = shouldEnableEventLoopHistogram(readStats());
  if (histogramEnabled) {
    histogram.enable();
  }
  let lastTickAt = Date.now();

  const timer = setInterval(() => {
    const now = Date.now();
    const overrunMs = Math.max(0, now - lastTickAt - intervalMs);
    lastTickAt = now;

    const stats = readStats();
    const pulse = collectHostResourcePulse(stats);
    const active = shouldEnableEventLoopHistogram(stats);

    let elMeanMs = 0;
    let elP99Ms = 0;
    let elMaxMs = 0;
    let elExcessP99Ms = 0;
    let elSampleMode: "active" | "idle" = histogramEnabled ? "active" : "idle";

    if (histogramEnabled) {
      const hasSamples = histogram.count > 0;
      elMeanMs = hasSamples ? roundDelayMs(histogram.mean) : 0;
      elP99Ms = hasSamples ? roundDelayMs(histogram.percentile(99)) : 0;
      elMaxMs = hasSamples ? roundDelayMs(histogram.max) : 0;
      elExcessP99Ms = hasSamples ? roundMs(Math.max(0, elP99Ms - EVENT_LOOP_HISTOGRAM_RESOLUTION_MS)) : 0;
      histogram.reset();
    } else if (overrunMs > 0) {
      // Zero-wakeup idle stall fallback: reports coarse timer overrun if the event loop actually stalled while idle.
      elMeanMs = roundMs(overrunMs);
      elP99Ms = roundMs(overrunMs);
      elMaxMs = roundMs(overrunMs);
      elExcessP99Ms = roundMs(overrunMs);
    }

    if (active && !histogramEnabled) {
      histogram.reset();
      histogram.enable();
      histogramEnabled = true;
    } else if (!active && histogramEnabled) {
      histogram.disable();
      histogram.reset();
      histogramEnabled = false;
      elSampleMode = "active";
    }

    emit("info", "sys.host_pulse", `hostd rss=${pulse.rssMb}MB load=${pulse.load1m} elP99=${elP99Ms}ms`, {
      ...pulse,
      elMeanMs,
      elP99Ms,
      elMaxMs,
      elExcessP99Ms,
      elResolutionMs: elSampleMode === "active" ? EVENT_LOOP_HISTOGRAM_RESOLUTION_MS : 0,
      elSampleMode,
    });
  }, intervalMs);
  timer.unref?.();

  return () => {
    clearInterval(timer);
    if (histogramEnabled) {
      histogram.disable();
      histogramEnabled = false;
    }
  };
}
