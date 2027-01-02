/**
 * Continuous WKWebView RAF long-frame detector & normal RPC latency distribution sampler.
 *
 * Closes two verified production observability blind spots (#20 P1-A & #23):
 * 1. macOS WKWebView does not support `PerformanceObserver("longtask")` (`longTaskSupported=false`
 *    in 87.6% of desktop telemetry windows). Periodic 5s/30s sampling left 83.3% of active time
 *    unobserved. `startContinuousRafLongFrameDetector` runs a zero-allocation RAF gap detector
 *    (`>=50ms`, `>=100ms`, `>=250ms`) whenever the window is visible, focused, and recently active.
 * 2. Slow-only RPC warnings (`>2000ms`) hid normal p50/p95 RPC latency distributions and per-method
 *    bottlenecks. `summarizeNormalRpcWindow` captures both normal and slow RPC percentiles + top methods.
 */

/** Maximum RAF delta (ms) counted as a real jank frame; larger jumps indicate OS sleep or tab suspension. */
export const CONTINUOUS_RAF_SLEEP_JUMP_GUARD_MS = 4_000;
/** Inter-frame RAF threshold (ms) matching Web Performance Long Task definition. */
export const CONTINUOUS_RAF_LONG_50_MS = 50;
/** Severe inter-frame RAF threshold (ms) representing >=6 dropped 60Hz frames. */
export const CONTINUOUS_RAF_LONG_100_MS = 100;
/** Critical freeze-adjacent inter-frame RAF threshold (ms). */
export const CONTINUOUS_RAF_LONG_250_MS = 250;
/** Maximum number of per-method RPC summaries included in each periodic `perf.rpc` window payload. */
export const MAX_RPC_METHOD_SUMMARY_ENTRIES = 6;
/** Threshold (ms) distinguishing normal vs slow RPCs for distribution accounting. */
export const NORMAL_RPC_LATENCY_CEILING_MS = 2_000;

export interface ContinuousLongFrameSnapshot {
  continuousLongFrames50ms: number;
  continuousLongFrames100ms: number;
  continuousLongFrames250ms: number;
  continuousMaxFrameMs: number;
  continuousActiveMs: number;
  continuousSampledFrames: number;
}

export interface ContinuousRafLongFrameDetector {
  drain: () => ContinuousLongFrameSnapshot;
  stop: () => void;
  /** Pure step helper exposed for deterministic unit tests without wall-clock sleeps. */
  recordDeltaMs: (deltaMs: number) => void;
}

export interface ContinuousRafDetectorDeps {
  isActive: () => boolean;
  requestFrame?: (cb: (ts: number) => void) => number;
  cancelFrame?: (id: number) => void;
}

/**
 * Starts a lightweight continuous RAF-gap detector that accumulates `>=50ms`, `>=100ms`,
 * and `>=250ms` frames across the full active window while pausing cleanly when hidden/blurred/idle.
 */
export function startContinuousRafLongFrameDetector(
  deps: ContinuousRafDetectorDeps,
): ContinuousRafLongFrameDetector {
  let frames50 = 0;
  let frames100 = 0;
  let frames250 = 0;
  let maxFrameMs = 0;
  let activeMs = 0;
  let sampledFrames = 0;
  let prevTs = 0;
  let rafId = 0;
  let stopped = false;

  const reqFrame =
    deps.requestFrame ??
    (typeof requestAnimationFrame === "function" ? (cb: (ts: number) => void) => requestAnimationFrame(cb) : null);
  const cancelFrame =
    deps.cancelFrame ??
    (typeof cancelAnimationFrame === "function" ? (id: number) => cancelAnimationFrame(id) : null);

  const recordDeltaMs = (deltaMs: number): void => {
    if (!Number.isFinite(deltaMs) || deltaMs <= 0) return;
    if (deltaMs >= CONTINUOUS_RAF_SLEEP_JUMP_GUARD_MS) return;
    sampledFrames += 1;
    activeMs += deltaMs;
    if (deltaMs > maxFrameMs) maxFrameMs = deltaMs;
    if (deltaMs >= CONTINUOUS_RAF_LONG_50_MS) frames50 += 1;
    if (deltaMs >= CONTINUOUS_RAF_LONG_100_MS) frames100 += 1;
    if (deltaMs >= CONTINUOUS_RAF_LONG_250_MS) frames250 += 1;
  };

  const step = (now: number) => {
    rafId = 0;
    if (stopped) return;
    if (!deps.isActive()) {
      prevTs = 0;
      return;
    }
    if (prevTs > 0) {
      recordDeltaMs(now - prevTs);
    }
    prevTs = now;
    if (reqFrame) rafId = reqFrame(step);
  };

  const kick = () => {
    if (stopped || rafId !== 0 || !reqFrame || !deps.isActive()) return;
    prevTs = 0;
    rafId = reqFrame(step);
  };

  const pause = () => {
    prevTs = 0;
    if (rafId !== 0 && cancelFrame) {
      cancelFrame(rafId);
      rafId = 0;
    }
  };

  const onVisibilityOrFocus = () => {
    if (deps.isActive()) kick();
    else pause();
  };

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("focus", onVisibilityOrFocus);
    window.addEventListener("blur", pause);
    window.addEventListener("pointerdown", kick, { capture: true, passive: true });
    window.addEventListener("keydown", kick, { capture: true, passive: true });
  }
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", onVisibilityOrFocus);
  }
  kick();

  return {
    recordDeltaMs,
    drain: (): ContinuousLongFrameSnapshot => {
      const snap: ContinuousLongFrameSnapshot = {
        continuousLongFrames50ms: frames50,
        continuousLongFrames100ms: frames100,
        continuousLongFrames250ms: frames250,
        continuousMaxFrameMs: Math.round(maxFrameMs * 10) / 10,
        continuousActiveMs: Math.round(activeMs),
        continuousSampledFrames: sampledFrames,
      };
      frames50 = 0;
      frames100 = 0;
      frames250 = 0;
      maxFrameMs = 0;
      activeMs = 0;
      sampledFrames = 0;
      return snap;
    },
    stop: () => {
      stopped = true;
      pause();
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("focus", onVisibilityOrFocus);
        window.removeEventListener("blur", pause);
        window.removeEventListener("pointerdown", kick, true);
        window.removeEventListener("keydown", kick, true);
      }
      if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
        document.removeEventListener("visibilitychange", onVisibilityOrFocus);
      }
    },
  };
}

export interface RpcWindowSampleLike {
  method: string;
  ms: number;
  direct: boolean;
  ok: boolean;
}

export interface RpcMethodDistribution {
  method: string;
  count: number;
  p50Ms: number;
  p95Ms: number;
  errors: number;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function sortedQuantile(sortedAsc: readonly number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.floor((sortedAsc.length - 1) * p)));
  return sortedAsc[idx]!;
}

/**
 * Summarizes ALL client RPCs in a telemetry window (normal + slow), reporting full
 * p50/p95/avg latency and per-method breakdown so normal RPC performance is never obscured
 * by slow-tail (`>2000ms`) warning filters.
 */
export function summarizeNormalRpcWindow(batch: readonly RpcWindowSampleLike[]): Record<string, unknown> {
  if (batch.length === 0) {
    return { rpcCount: 0, rpcNormalCount: 0, rpcSlowCount: 0, rpcErrors: 0 };
  }
  const sortedMs = batch.map((s) => s.ms).sort((a, b) => a - b);
  let totalMs = 0;
  let directCount = 0;
  let errorCount = 0;
  let normalCount = 0;
  let slowCount = 0;
  let slowest = batch[0]!;
  const byMethod = new Map<string, { latencies: number[]; errors: number }>();

  for (const s of batch) {
    totalMs += s.ms;
    if (s.direct) directCount += 1;
    if (!s.ok) errorCount += 1;
    if (s.ms <= NORMAL_RPC_LATENCY_CEILING_MS) normalCount += 1;
    else slowCount += 1;
    if (s.ms > slowest.ms) slowest = s;
    let bucket = byMethod.get(s.method);
    if (!bucket) {
      bucket = { latencies: [], errors: 0 };
      byMethod.set(s.method, bucket);
    }
    bucket.latencies.push(s.ms);
    if (!s.ok) bucket.errors += 1;
  }

  const methodSummaries: RpcMethodDistribution[] = [...byMethod.entries()]
    .map(([method, entry]) => {
      entry.latencies.sort((a, b) => a - b);
      return {
        method,
        count: entry.latencies.length,
        p50Ms: round1(sortedQuantile(entry.latencies, 0.5)),
        p95Ms: round1(sortedQuantile(entry.latencies, 0.95)),
        errors: entry.errors,
      };
    })
    .sort((a, b) => b.count - a.count || b.p95Ms - a.p95Ms)
    .slice(0, MAX_RPC_METHOD_SUMMARY_ENTRIES);

  return {
    rpcCount: batch.length,
    rpcNormalCount: normalCount,
    rpcSlowCount: slowCount,
    rpcDirectRatio: Math.round((directCount / batch.length) * 100) / 100,
    rpcAvgMs: round1(totalMs / batch.length),
    rpcP50Ms: round1(sortedQuantile(sortedMs, 0.5)),
    rpcP95Ms: round1(sortedQuantile(sortedMs, 0.95)),
    rpcMaxMs: Math.round(slowest.ms),
    slowestRpc: slowest.method,
    rpcErrors: errorCount,
    rpcByMethod: methodSummaries,
  };
}
