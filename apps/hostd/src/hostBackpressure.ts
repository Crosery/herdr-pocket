/**
 * Adaptive event-loop backpressure, cooperative I/O slicing, and zero-clone snapshot diffing
 * for `hostd` under high agent concurrency (60+ active agents) and system load spikes.
 *
 * Ensures foreground interactive RPCs (`session.events`, `session.children`, `terminal.read`,
 * `acp.cancel`, local `127.0.0.1` calls) are never starved by background screen scans,
 * repeated full-roster snapshot serialization, or low-priority runtime polling.
 */
import { setImmediate as yieldToIO } from "node:timers/promises";
import {
  HOSTD_EVENT_LOOP_LAG_ERROR_MS,
  HOSTD_EVENT_LOOP_LAG_WARN_MS,
  type Agent,
} from "@herdr-pocket/protocol";

export type HostPressureLevel = "normal" | "elevated" | "critical";

/** Cooperative synchronous slice budget (ms) before yielding to I/O (~half a 60 Hz frame). */
export const EVENT_LOOP_SLICE_BUDGET_MS = 8;
/** Consecutive healthy event-loop samples required to step pressure down one tier (prevents oscillation). */
export const HOST_BACKPRESSURE_CLEAR_CONFIRM_SAMPLES = 2;
/** Maximum consecutive background poll deferrals before forcing one progress tick (prevents starvation). */
export const HOST_BACKPRESSURE_MAX_BG_DEFERRALS = 4;
/** Adaptive publish debounce intervals (ms) per pressure tier so 60-agent bursts coalesce cleanly. */
export const HOST_PUBLISH_DEBOUNCE_NORMAL_MS = 100;
export const HOST_PUBLISH_DEBOUNCE_ELEVATED_MS = 250;
export const HOST_PUBLISH_DEBOUNCE_CRITICAL_MS = 600;
/** Bounded terminal screen-scan concurrency per pressure tier (replaces unbounded Promise.all). */
export const HOST_SCREEN_SCAN_CONCURRENCY_NORMAL = 6;
export const HOST_SCREEN_SCAN_CONCURRENCY_ELEVATED = 3;
export const HOST_SCREEN_SCAN_CONCURRENCY_CRITICAL = 1;
/** Off-thread JSON worker threshold (bytes) when event loop is already under elevated/critical pressure. */
export const HOST_ELEVATED_JSON_WORKER_BYTES = 64 * 1024;

/** Foreground interactive RPC methods that must preempt low-priority background scans. */
export const FOREGROUND_INTERACTIVE_RPCS: ReadonlySet<string> = new Set([
  "session.events",
  "session.children",
  "terminal.read",
  "terminal.send",
  "terminal.keys",
  "terminal.interrupt",
  "terminal.resize",
  "agent.send",
  "acp.cancel",
  "acp.prompt",
  "acp.send",
  "portal.input",
  "files.read",
  "files.list",
]);

export interface HostLoadControllerOptions {
  warnLagMs?: number;
  criticalLagMs?: number;
  clearConfirmSamples?: number;
  maxBgDeferrals?: number;
}

/**
 * Deterministic event-loop pressure and foreground-priority controller.
 * Driven exclusively by measured lag samples and active foreground RPC counts (zero wall-clock guessing).
 */
export class HostLoadController {
  private readonly warnLagMs: number;
  private readonly criticalLagMs: number;
  private readonly clearConfirmSamples: number;
  private readonly maxBgDeferrals: number;
  private level: HostPressureLevel = "normal";
  private clearStreak = 0;
  private activeForegroundRpcs = 0;
  private readonly deferralCounts = new Map<string, number>();
  private lastLagMs = 0;

  constructor(opts: HostLoadControllerOptions = {}) {
    this.warnLagMs = opts.warnLagMs ?? HOSTD_EVENT_LOOP_LAG_WARN_MS;
    this.criticalLagMs = opts.criticalLagMs ?? HOSTD_EVENT_LOOP_LAG_ERROR_MS;
    this.clearConfirmSamples = Math.max(1, Math.floor(opts.clearConfirmSamples ?? HOST_BACKPRESSURE_CLEAR_CONFIRM_SAMPLES));
    this.maxBgDeferrals = Math.max(1, Math.floor(opts.maxBgDeferrals ?? HOST_BACKPRESSURE_MAX_BG_DEFERRALS));
  }

  get pressure(): HostPressureLevel {
    return this.level;
  }

  get foregroundRpcs(): number {
    return this.activeForegroundRpcs;
  }

  get latestLagMs(): number {
    return this.lastLagMs;
  }

  beginForegroundRpc(): () => void {
    this.activeForegroundRpcs += 1;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.activeForegroundRpcs = Math.max(0, this.activeForegroundRpcs - 1);
    };
  }

  /** Updates pressure level from an event-loop sampler reading with deterministic step-down hysteresis. */
  observeLag(lagMs: number): HostPressureLevel {
    const cleanLag = Number.isFinite(lagMs) && lagMs > 0 ? lagMs : 0;
    this.lastLagMs = cleanLag;
    if (cleanLag >= this.criticalLagMs) {
      this.level = "critical";
      this.clearStreak = 0;
      return this.level;
    }
    if (cleanLag >= this.warnLagMs) {
      if (this.level === "critical") {
        this.clearStreak += 1;
        if (this.clearStreak >= this.clearConfirmSamples) {
          this.level = "elevated";
          this.clearStreak = 0;
        }
      } else {
        this.level = "elevated";
        this.clearStreak = 0;
      }
      return this.level;
    }
    if (this.level === "normal") {
      this.clearStreak = 0;
      return this.level;
    }
    this.clearStreak += 1;
    if (this.clearStreak >= this.clearConfirmSamples) {
      this.level = this.level === "critical" ? "elevated" : "normal";
      this.clearStreak = 0;
    }
    return this.level;
  }

  /** Current debounce delay for coalescing agent roster publishes. */
  publishDebounceMs(): number {
    if (this.level === "critical") return HOST_PUBLISH_DEBOUNCE_CRITICAL_MS;
    if (this.level === "elevated" || this.activeForegroundRpcs > 0) return HOST_PUBLISH_DEBOUNCE_ELEVATED_MS;
    return HOST_PUBLISH_DEBOUNCE_NORMAL_MS;
  }

  /** Bounded concurrency cap for background terminal screen scans. */
  screenScanConcurrency(): number {
    if (this.level === "critical") return HOST_SCREEN_SCAN_CONCURRENCY_CRITICAL;
    if (this.level === "elevated" || this.activeForegroundRpcs > 0) return HOST_SCREEN_SCAN_CONCURRENCY_ELEVATED;
    return HOST_SCREEN_SCAN_CONCURRENCY_NORMAL;
  }

  /** Off-thread JSON decode threshold: drops to 64 KiB under pressure so main loop stays responsive. */
  jsonWorkerOffloadBytes(defaultBytes: number): number {
    return this.level === "normal" && this.activeForegroundRpcs === 0
      ? defaultBytes
      : Math.min(defaultBytes, HOST_ELEVATED_JSON_WORKER_BYTES);
  }

  /**
   * Decides whether a periodic background task (ports/runtime/names/routine screen poll) should defer
   * this tick so active foreground RPCs or a saturated event loop can drain first.
   * Guarantees bounded deferral via `maxBgDeferrals` so background work never starves permanently.
   */
  shouldDeferBackground(taskKey: string): boolean {
    const busy = this.level === "critical" || (this.activeForegroundRpcs > 0 && this.level !== "normal") || this.activeForegroundRpcs >= 2;
    if (!busy) {
      this.deferralCounts.delete(taskKey);
      return false;
    }
    const skipped = (this.deferralCounts.get(taskKey) ?? 0) + 1;
    if (skipped > this.maxBgDeferrals) {
      this.deferralCounts.set(taskKey, 0);
      return false;
    }
    this.deferralCounts.set(taskKey, skipped);
    return true;
  }
}

/**
 * Runs async work over `items` with strictly bounded concurrency and cooperative `setImmediate`
 * event-loop yields whenever synchronous processing crosses `sliceBudgetMs`.
 */
export async function runBoundedWithYield<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
  opts?: {
    sliceBudgetMs?: number;
    shouldStop?: () => boolean;
    now?: () => number;
    yieldFn?: () => Promise<void>;
  },
): Promise<void> {
  if (items.length === 0) return;
  const width = Math.max(1, Math.min(items.length, Math.floor(concurrency)));
  const budgetMs = Math.max(1, opts?.sliceBudgetMs ?? EVENT_LOOP_SLICE_BUDGET_MS);
  const now = opts?.now ?? (() => performance.now());
  const yieldFn = opts?.yieldFn ?? (() => yieldToIO());
  let cursor = 0;
  let sliceStart = now();

  const lane = async (): Promise<void> => {
    for (;;) {
      if (opts?.shouldStop?.()) return;
      const idx = cursor++;
      if (idx >= items.length) return;
      if (now() - sliceStart >= budgetMs) {
        await yieldFn();
        sliceStart = now();
        if (opts?.shouldStop?.()) return;
      }
      await worker(items[idx]!, idx);
      if (now() - sliceStart >= budgetMs) {
        await yieldFn();
        sliceStart = now();
      }
    }
  };

  await Promise.all(Array.from({ length: width }, () => lane()));
}

/**
 * Zero-clone incremental comparison key for `agents` roster publishes.
 * Replaces `JSON.stringify(published.map(a => ({ ...a, updatedAt: 0 })))` — avoids allocating
 * N shallow-cloned Agent objects on every publish and caches per-object canonical strings by
 * WeakMap identity so unchanged agent objects cost O(1) lookup instead of re-serialization.
 */
export class AgentSnapshotDiffer {
  private readonly itemCache = new WeakMap<Agent, string>();
  private lastDigest = "";

  private serializeWithoutUpdatedAt(agent: Agent): string {
    const cached = this.itemCache.get(agent);
    if (cached !== undefined) return cached;
    const serialized = JSON.stringify(agent, (key, value) => (key === "updatedAt" ? 0 : value));
    this.itemCache.set(agent, serialized);
    return serialized;
  }

  /**
   * Computes canonical roster signature (ignoring `updatedAt`) and returns `true` only if the
   * published roster meaningfully changed since the previous publish.
   */
  hasChanged(agents: readonly Agent[]): boolean {
    let digest = "[";
    for (let i = 0; i < agents.length; i += 1) {
      if (i > 0) digest += ",";
      digest += this.serializeWithoutUpdatedAt(agents[i]!);
    }
    digest += "]";
    if (digest === this.lastDigest) return false;
    this.lastDigest = digest;
    return true;
  }

  reset(): void {
    this.lastDigest = "";
  }
}

/**
 * Adaptive debounce timer whose delay is read dynamically from `getDelayMs()` on each schedule,
 * coalescing rapid state bursts under event-loop pressure without losing the trailing publish.
 */
export class AdaptiveDebouncer {
  private timer: NodeJS.Timeout | null = null;
  private readonly fn: () => void;
  private readonly getDelayMs: () => number;

  constructor(fn: () => void, getDelayMs: () => number) {
    this.fn = fn;
    this.getDelayMs = getDelayMs;
  }

  schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    const delay = Math.max(0, Math.floor(this.getDelayMs()));
    this.timer = setTimeout(() => {
      this.timer = null;
      this.fn();
    }, delay);
    this.timer.unref?.();
  }

  cancel(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
