/**
 * Heavy subprocess probe isolation, adaptive background backoff, SWR bounded waiting,
 * and per-RPC slow-duration telemetry for `hostd`.
 *
 * Keeps interactive `127.0.0.1` RPCs (`session.events`, `terminal.send`, `acp.prompt`,
 * `agent.usage`, `agent.models`, `agent.commands`, `spaces.list`) responsive even while
 * external CLI probes (`opencode`, `omp`, `agy`, `osascript`, `gh`) or background polls run.
 */
import type { HostPressureLevel } from "./hostBackpressure.ts";

/** Maximum concurrent heavy CLI/AppleScript subprocess probes allowed across hostd. */
export const HEAVY_PROBE_MAX_CONCURRENT = 2;
/** Cooperative yield step (ms) when a background probe defers behind active foreground work. */
export const HEAVY_PROBE_BACKGROUND_YIELD_MS = 50;
/** Bounded yield cap so background probes cannot starve forever under steady foreground traffic. */
export const HEAVY_PROBE_MAX_BACKGROUND_YIELDS = 4;

/** Base refresh interval (ms) for desktop space/tab name polling right after a topology event. */
export const NAMES_REFRESH_BASE_MS = 10_000;
/** Maximum backed-off interval (ms) when space/tab names stay unchanged across repeated checks. */
export const NAMES_REFRESH_MAX_MS = 60_000;
/** Exponential backoff multiplier applied on unchanged or deferred name-refresh ticks. */
export const NAMES_REFRESH_BACKOFF_FACTOR = 2;

/** Stale-while-revalidate age ceiling (ms) for cached `hostd` read projections. */
export const HOST_SWR_STALE_WINDOW_MS = 10 * 60_000;
/** Interactive wait budget (ms) on revision bumps before serving last-good SWR while refreshing. */
export const HOST_SWR_REVISION_WAIT_MS = 250;
/** Usage cache TTLs (ms) for lite vs full `agent.usage` projections. */
export const HOST_USAGE_TTL_LITE_MS = 30_000;
export const HOST_USAGE_TTL_FULL_MS = 15_000;

/** Duration (ms) above which `hostd` emits a structured `perf.host_rpc` slow-RPC warning. */
export const HOST_SLOW_RPC_WARN_MS = 1_500;

/** Intentionally long-running RPCs excluded from routine `perf.host_rpc` slow-read alerts. */
export const HOST_SLOW_RPC_EXCLUDED_METHODS: ReadonlySet<string> = new Set([
  "tools.update",
  "acp.prompt",
  "actionChain.run",
  "browser.run",
  "cu.act",
  "host.migrateServer",
  "agent.create",
  "sessions.resume",
]);

export type ProbePriority = "high" | "background";

export interface ProbePressureState {
  pressure: HostPressureLevel;
  foregroundRpcs: number;
}

interface ProbeWaiter {
  priority: ProbePriority;
  resolve: (release: () => void) => void;
}

/**
 * Priority-aware bounded concurrency semaphore for heavy child-process probes.
 * High-priority interactive probes always jump ahead of background probes, and background probes
 * yield cooperatively while foreground RPCs or elevated/critical event-loop lag are active.
 */
export class ProbeConcurrencyGate {
  private readonly maxConcurrent: number;
  private readonly yieldMs: number;
  private readonly maxYields: number;
  private active = 0;
  private peak = 0;
  private readonly waiters: ProbeWaiter[] = [];
  private pressureReader: (() => ProbePressureState) | null = null;

  constructor(
    maxConcurrent = HEAVY_PROBE_MAX_CONCURRENT,
    opts?: { yieldMs?: number; maxYields?: number; readPressure?: () => ProbePressureState },
  ) {
    this.maxConcurrent = Math.max(1, Math.floor(maxConcurrent));
    this.yieldMs = Math.max(1, Math.floor(opts?.yieldMs ?? HEAVY_PROBE_BACKGROUND_YIELD_MS));
    this.maxYields = Math.max(0, Math.floor(opts?.maxYields ?? HEAVY_PROBE_MAX_BACKGROUND_YIELDS));
    this.pressureReader = opts?.readPressure ?? null;
  }

  setPressureReader(reader: (() => ProbePressureState) | null): void {
    this.pressureReader = reader;
  }

  get inFlight(): number {
    return this.active;
  }

  get queued(): number {
    return this.waiters.length;
  }

  get peakConcurrency(): number {
    return this.peak;
  }

  private isUnderForegroundPressure(): boolean {
    const state = this.pressureReader?.();
    if (!state) return false;
    return state.pressure === "critical" || state.foregroundRpcs > 0;
  }

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) {
        next.resolve(this.makeRelease());
        return;
      }
      this.active = Math.max(0, this.active - 1);
    };
  }

  private acquire(priority: ProbePriority): Promise<() => void> {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      if (this.active > this.peak) this.peak = this.active;
      return Promise.resolve(this.makeRelease());
    }
    return new Promise<() => void>((resolve) => {
      const waiter: ProbeWaiter = { priority, resolve };
      if (priority === "high") {
        const bgIndex = this.waiters.findIndex((w) => w.priority === "background");
        if (bgIndex >= 0) this.waiters.splice(bgIndex, 0, waiter);
        else this.waiters.push(waiter);
      } else {
        this.waiters.push(waiter);
      }
    });
  }

  async run<T>(fn: () => Promise<T>, priority: ProbePriority = "background"): Promise<T> {
    if (priority === "background") {
      let yields = 0;
      while (yields < this.maxYields && this.isUnderForegroundPressure()) {
        yields += 1;
        const stepMs = this.yieldMs;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, stepMs);
          timer.unref?.();
        });
      }
    }
    const release = await this.acquire(priority);
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

/** Shared daemon-wide concurrency gate bounding heavy CLI/AppleScript probes. */
export const sharedHeavyProbeGate = new ProbeConcurrencyGate(HEAVY_PROBE_MAX_CONCURRENT);

export function setSharedProbePressureReader(reader: (() => ProbePressureState) | null): void {
  sharedHeavyProbeGate.setPressureReader(reader);
}

/**
 * Races an in-flight refresh promise against a bounded interactive wait budget when a last-good
 * SWR value is available. Fast updates return fresh data; slow probes immediately degrade to SWR
 * while the single-flight refresh completes in the background.
 */
export async function raceSwrBounded<T>(
  flight: Promise<T>,
  staleValue: T,
  waitMs: number,
): Promise<{ value: T; servedStale: boolean }> {
  const budget = Math.max(0, Math.floor(waitMs));
  if (budget === 0) {
    void flight.catch(() => {});
    return { value: staleValue, servedStale: true };
  }
  const sentinel = Symbol("swr_budget_elapsed");
  let timer: NodeJS.Timeout | null = null;
  const timeoutPromise = new Promise<typeof sentinel>((resolve) => {
    timer = setTimeout(() => {
      timer = null;
      resolve(sentinel);
    }, budget);
    timer.unref?.();
  });
  const guardedFlight = flight.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  const outcome = await Promise.race([guardedFlight, timeoutPromise]);
  if (timer) clearTimeout(timer);
  if (outcome === sentinel) {
    return { value: staleValue, servedStale: true };
  }
  if (!outcome.ok) {
    return { value: staleValue, servedStale: true };
  }
  return { value: outcome.value, servedStale: false };
}

export interface AdaptiveBackoffSchedulerOptions {
  baseMs?: number;
  maxMs?: number;
  backoffFactor?: number;
  shouldDefer?: () => boolean;
  /** Runs one refresh cycle; returns `true` when observed state changed (resets backoff). */
  run: () => Promise<boolean>;
}

/**
 * Event-driven, single-flight adaptive backoff scheduler replacing fixed periodic polling loops
 * (such as 10s `osascript` space/tab name scans).
 */
export class AdaptiveBackoffScheduler {
  private readonly baseMs: number;
  private readonly maxMs: number;
  private readonly backoffFactor: number;
  private readonly shouldDefer: () => boolean;
  private readonly runFn: () => Promise<boolean>;
  private currentDelayMs: number;
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<boolean> | null = null;
  private started = false;
  private stopped = false;

  constructor(opts: AdaptiveBackoffSchedulerOptions) {
    this.baseMs = Math.max(1, Math.floor(opts.baseMs ?? NAMES_REFRESH_BASE_MS));
    this.maxMs = Math.max(this.baseMs, Math.floor(opts.maxMs ?? NAMES_REFRESH_MAX_MS));
    this.backoffFactor = Math.max(1, opts.backoffFactor ?? NAMES_REFRESH_BACKOFF_FACTOR);
    this.shouldDefer = opts.shouldDefer ?? (() => false);
    this.runFn = opts.run;
    this.currentDelayMs = this.baseMs;
  }

  get delayMs(): number {
    return this.currentDelayMs;
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.scheduleNext();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** Resets backoff to `baseMs` when an upstream topology/document event signals likely changes. */
  notifyEvent(): void {
    if (this.stopped) return;
    this.currentDelayMs = this.baseMs;
    if (this.started && this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
      this.scheduleNext();
    }
  }

  /** Single-flight immediate refresh coalescing concurrent callers into one probe execution. */
  refreshNow(): Promise<boolean> {
    if (this.stopped) return Promise.resolve(false);
    if (this.inFlight) return this.inFlight;
    const promise = Promise.resolve()
      .then(() => this.runFn())
      .then((changed) => {
        if (changed) this.currentDelayMs = this.baseMs;
        else this.currentDelayMs = Math.min(this.maxMs, Math.round(this.currentDelayMs * this.backoffFactor));
        return changed;
      })
      .catch(() => {
        this.currentDelayMs = Math.min(this.maxMs, Math.round(this.currentDelayMs * this.backoffFactor));
        return false;
      })
      .finally(() => {
        if (this.inFlight === promise) this.inFlight = null;
      });
    this.inFlight = promise;
    return promise;
  }

  private scheduleNext(): void {
    if (this.stopped || this.timer) return;
    const delay = this.currentDelayMs;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.stopped) return;
      if (this.shouldDefer()) {
        this.currentDelayMs = Math.min(this.maxMs, Math.round(this.currentDelayMs * this.backoffFactor));
        this.scheduleNext();
        return;
      }
      void this.refreshNow().finally(() => {
        if (!this.stopped) this.scheduleNext();
      });
    }, delay);
    this.timer.unref?.();
  }
}

export interface HostRpcPulseSummary {
  rpcCount: number;
  slowRpcCount: number;
  rpcMaxMs: number;
  slowestRpc?: string;
}

export interface HostRpcPerfRecord {
  method: string;
  ms: number;
  ok: boolean;
  pressure: HostPressureLevel;
  fgRpcs: number;
}

/**
 * Tracks per-RPC execution latency on `hostd`, emitting structured `perf.host_rpc` warnings for
 * slow handlers and summarizing each telemetry pulse window for `sys.host_pulse`.
 */
export class HostRpcPerfTracker {
  private readonly warnMs: number;
  private readonly emitSlow: (msg: string, data: Record<string, unknown>) => void;
  private rpcCount = 0;
  private slowRpcCount = 0;
  private rpcMaxMs = 0;
  private slowestRpc = "";

  constructor(opts: {
    warnMs?: number;
    emitSlow: (msg: string, data: Record<string, unknown>) => void;
  }) {
    this.warnMs = Math.max(1, Math.floor(opts.warnMs ?? HOST_SLOW_RPC_WARN_MS));
    this.emitSlow = opts.emitSlow;
  }

  record(sample: HostRpcPerfRecord): void {
    const ms = Number.isFinite(sample.ms) && sample.ms >= 0 ? Math.round(sample.ms) : 0;
    this.rpcCount += 1;
    if (ms > this.rpcMaxMs) {
      this.rpcMaxMs = ms;
      this.slowestRpc = sample.method;
    }
    if (ms >= this.warnMs && !HOST_SLOW_RPC_EXCLUDED_METHODS.has(sample.method)) {
      this.slowRpcCount += 1;
      this.emitSlow(`slow host rpc ${sample.method} (${ms}ms)`, {
        method: sample.method,
        ms,
        ok: sample.ok,
        pressure: sample.pressure,
        fgRpcs: sample.fgRpcs,
      });
    }
  }

  drainPulseSummary(): HostRpcPulseSummary {
    const summary: HostRpcPulseSummary = {
      rpcCount: this.rpcCount,
      slowRpcCount: this.slowRpcCount,
      rpcMaxMs: this.rpcMaxMs,
      ...(this.slowestRpc ? { slowestRpc: this.slowestRpc } : {}),
    };
    this.rpcCount = 0;
    this.slowRpcCount = 0;
    this.rpcMaxMs = 0;
    this.slowestRpc = "";
    return summary;
  }
}
