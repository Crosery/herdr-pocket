import { arch, cpus, freemem, loadavg, release, totalmem } from "node:os";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import type { LogLevel } from "@herdr-pocket/protocol";
import { startHostEventLoopMonitor, type HostEventLoopSample } from "./eventLoopMonitor.ts";
import type { PortalRuntimeStats } from "./portal/cdpIdleLifecycle.ts";
import type { HostRpcPulseSummary } from "./rpcProbeIsolation.ts";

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

export function collectHostResourcePulse(stats: HostTelemetryStats) {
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
    ...(stats.portal ? { ...stats.portal } : {}),
    ...(stats.rpc ? { ...stats.rpc } : {}),
  };
}

/** High-resolution histogram cadence (ms) kept unchanged during active streams/peers for percentile comparability. */
export const EVENT_LOOP_HISTOGRAM_RESOLUTION_MS = 20;

export interface HostTelemetryStats {
  agentCount: number;
  activeStreams: number;
  directPeers: number;
  portal?: PortalRuntimeStats;
  rpc?: HostRpcPulseSummary;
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

export interface HostTelemetryOptions {
  /** Monotonic millisecond clock used for idle overrun math (defaults to `performance.now()`). */
  monotonicNowMs?: () => number;
  /** Optional hook receiving each event-loop sample for adaptive backpressure control. */
  onEventLoopSample?: (sample: HostEventLoopSample) => void;
  /** Optional pulse-only hook draining per-window RPC latency stats (never called by `readStats`). */
  drainRpcPulse?: () => HostRpcPulseSummary;
}

export interface HostTelemetryController {
  (): void;
  /**
   * Synchronizes the 20ms event-loop histogram immediately when stream/peer activity changes so
   * short sessions (< 60s) start sampling immediately instead of waiting for the next pulse tick.
   */
  notifyActivity: () => void;
  /** Inspects whether the 20ms event-loop histogram is currently enabled. */
  isHistogramEnabled: () => boolean;
}

export function startHostTelemetry(
  emit: (level: LogLevel, kind: string, msg: string, data: Record<string, unknown>) => void,
  readStats: () => HostTelemetryStats,
  intervalMs = 60_000,
  opts: HostTelemetryOptions = {},
): HostTelemetryController {
  const boot = collectHostSystemProfile();
  emit("info", "sys.host_boot", `hostd ${boot.os} (${boot.arch}, ${boot.displayServer})`, { ...boot });

  const monotonicNowMs = opts.monotonicNowMs ?? (() => performance.now());
  const eventLoopMonitor = startHostEventLoopMonitor({
    emit,
    onSample: opts.onEventLoopSample,
    readActiveOps: () => {
      const s = readStats();
      return s.activeStreams + s.directPeers;
    },
    monotonicNowMs,
  });
  const histogram = monitorEventLoopDelay({ resolution: EVENT_LOOP_HISTOGRAM_RESOLUTION_MS });
  let stopped = false;
  let histogramEnabled = shouldEnableEventLoopHistogram(readStats());
  let hadActiveWindow = histogramEnabled;
  if (histogramEnabled) {
    histogram.enable();
  }
  let lastTickAt = monotonicNowMs();

  const syncHistogramState = (): void => {
    if (stopped) return;
    const active = shouldEnableEventLoopHistogram(readStats());
    if (active && !histogramEnabled) {
      if (!hadActiveWindow) {
        histogram.reset();
      }
      histogram.enable();
      histogramEnabled = true;
      hadActiveWindow = true;
    } else if (!active && histogramEnabled) {
      // Disable immediately to return to 0 idle wakeups/s, but preserve collected samples
      // until the next pulse emits and resets them so sub-minute active sessions are reported.
      histogram.disable();
      histogramEnabled = false;
    }
  };

  const timer = setInterval(() => {
    const now = monotonicNowMs();
    const overrunMs = Math.max(0, now - lastTickAt - intervalMs);
    lastTickAt = now;

    const stats = readStats();
    const rpc = opts.drainRpcPulse?.();
    const pulse = collectHostResourcePulse(rpc ? { ...stats, rpc } : stats);
    const active = shouldEnableEventLoopHistogram(stats);

    let elMeanMs = 0;
    let elP99Ms = 0;
    let elMaxMs = 0;
    let elExcessP99Ms = 0;
    const reportActiveHistogram = histogramEnabled || hadActiveWindow || histogram.count > 0;
    const elSampleMode: "active" | "idle" = reportActiveHistogram ? "active" : "idle";

    if (reportActiveHistogram) {
      const hasSamples = histogram.count > 0;
      elMeanMs = hasSamples ? roundDelayMs(histogram.mean) : 0;
      elP99Ms = hasSamples ? roundDelayMs(histogram.percentile(99)) : 0;
      elMaxMs = hasSamples ? roundDelayMs(histogram.max) : 0;
      elExcessP99Ms = hasSamples ? roundMs(Math.max(0, elP99Ms - EVENT_LOOP_HISTOGRAM_RESOLUTION_MS)) : 0;
      histogram.reset();
    } else if (overrunMs > 0) {
      // Monotonic zero-wakeup idle stall fallback: immune to +/-24h wall-clock steps.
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
    }
    hadActiveWindow = histogramEnabled;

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

  const stop = (() => {
    stopped = true;
    clearInterval(timer);
    eventLoopMonitor.stop();
    if (histogramEnabled) {
      histogram.disable();
      histogramEnabled = false;
    }
    hadActiveWindow = false;
  }) as HostTelemetryController;
  stop.notifyActivity = syncHistogramState;
  stop.isHistogramEnabled = () => histogramEnabled;
  return stop;
}
