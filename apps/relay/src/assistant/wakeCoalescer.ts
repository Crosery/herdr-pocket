/**
 * Proactive Assistant Wake Storm Coalescer & Bounded Priority Queue (B-07).
 *
 * Root causes addressed:
 * 1. Under 50+ active agents, staggered stops/flickers (quota/host-lag/network blips) bypassed
 *    narrow batch windows and fired dozens of concurrent/backlogged `look()` calls, draining
 *    `wakeBudget` (164x limit_reached in 11.5h) and piling up 60s timeout cancellations.
 * 2. Unbounded `wakeQueue` let stale wakes sit behind slow calls even after the agent resumed
 *    working or foreground chat started, wasting wake budget and ACP slots.
 *
 * Invariants:
 * - Same-cause / rapid per-agent ambient stops debounce & coalesce without ever throttling
 *   explicit `user_delegated` reminders/commitments or newly-interacted turns.
 * - Bounded background queue deduplicates by key, lets `user_delegated` preempt ambient noise,
 *   and cleanly cancels superseded/stale waiters BEFORE they touch `wakeBudget` or the LLM.
 */

export type WakeQueuePriority = "user_delegated" | "background";

/** Max ambient background wakes allowed to wait behind active wake workers. */
export const DEFAULT_MAX_BACKGROUND_WAKE_QUEUE = 6;
/** Max concurrent LLM wakes executing in parallel. */
export const DEFAULT_WAKE_CONCURRENCY = 2;
/** Window for detecting same-cause ambient stop storms across multiple agents. */
export const DEFAULT_WAKE_STORM_WINDOW_MS = 15_000;
/** Number of distinct ambient agents sharing an error/quota/connectivity cause within the storm window to engage coalescing. */
export const DEFAULT_WAKE_STORM_THRESHOLD = 3;
/** Higher threshold for normal non-error ambient stop completions so sequential completions never false-positive. */
export const DEFAULT_AMBIENT_STOP_STORM_THRESHOLD = 6;
/** Base debounce cooldown after a suppressed/timed-out ambient wake on the same agent/cause. */
export const DEFAULT_AGENT_DEBOUNCE_BASE_MS = 15_000;
/** Maximum exponential backoff cap for noisy ambient agents with unchanged state. */
export const DEFAULT_AGENT_DEBOUNCE_MAX_MS = 5 * 60_000;
/** Maximum time an ambient background wake may wait in the queue before expiring stale. */
export const DEFAULT_BACKGROUND_QUEUE_WAIT_MS = 20_000;

export interface WakeCauseInput {
  deviceId: string;
  errored?: boolean;
  statusNote?: string;
  kind: "stop" | "block";
}

/** Classifies a stop/block event into a deterministic coarse cause key for storm coalescing. */
export function deriveWakeCauseKey(input: WakeCauseInput): string {
  const note = (input.statusNote ?? "").toLowerCase();
  if (/quota|rate[ _-]?limit|\b429\b|额度|限流|耗尽/.test(note)) {
    return `${input.deviceId}:quota`;
  }
  if (/offline|disconnect|econn|timeout|超时|离线|断连|network/.test(note)) {
    return `${input.deviceId}:connectivity`;
  }
  if (input.errored) {
    return `${input.deviceId}:error_${input.kind}`;
  }
  return `${input.deviceId}:ambient_${input.kind}`;
}

export interface WakeCoalescerCheckInput {
  agentKey: string;
  causeKey: string;
  interactionToken: string;
  lastEventId?: string;
  isUserDelegated: boolean;
}

export interface WakeCoalescerDecision {
  allow: boolean;
  reason?: "agent_debounce" | "same_cause_storm";
  retryAfterMs?: number;
  stormCount?: number;
}

interface AgentWakeCooldownState {
  lastOutcomeAt: number;
  consecutiveNoisy: number;
  interactionToken: string;
  lastEventId: string;
  causeKey: string;
}

export interface WakeStormCoalescerOptions {
  now?: () => number;
  stormWindowMs?: number;
  stormThreshold?: number;
  agentDebounceBaseMs?: number;
  agentDebounceMaxMs?: number;
}

/**
 * Tracks per-agent flicker cooldowns and cross-agent same-cause storms for ambient wakes.
 * Never blocks `user_delegated` wakes or turns where user interaction / event watermark advanced.
 */
export class WakeStormCoalescer {
  private readonly now: () => number;
  private readonly stormWindowMs: number;
  private readonly stormThreshold: number;
  private readonly agentDebounceBaseMs: number;
  private readonly agentDebounceMaxMs: number;
  private readonly perAgent = new Map<string, AgentWakeCooldownState>();
  private readonly stormByCause = new Map<string, Map<string, number>>();
  private readonly stormCooldownUntil = new Map<string, number>();

  constructor(opts: WakeStormCoalescerOptions = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.stormWindowMs = Math.max(1_000, opts.stormWindowMs ?? DEFAULT_WAKE_STORM_WINDOW_MS);
    this.stormThreshold = Math.max(2, opts.stormThreshold ?? DEFAULT_WAKE_STORM_THRESHOLD);
    this.agentDebounceBaseMs = Math.max(0, opts.agentDebounceBaseMs ?? DEFAULT_AGENT_DEBOUNCE_BASE_MS);
    this.agentDebounceMaxMs = Math.max(this.agentDebounceBaseMs, opts.agentDebounceMaxMs ?? DEFAULT_AGENT_DEBOUNCE_MAX_MS);
  }

  /** Evaluates whether an ambient wake should proceed or be debounced/coalesced. */
  check(input: WakeCoalescerCheckInput): WakeCoalescerDecision {
    if (input.isUserDelegated) return { allow: true };
    const t = this.now();

    // 1. Per-agent debounce after suppressed bare-stopped / timed-out / cancelled wakes
    const prev = this.perAgent.get(input.agentKey);
    if (prev && prev.consecutiveNoisy > 0) {
      const stateAdvanced =
        t < prev.lastOutcomeAt ||
        prev.interactionToken !== input.interactionToken ||
        (Boolean(input.lastEventId) && Boolean(prev.lastEventId) && input.lastEventId !== prev.lastEventId);
      if (stateAdvanced) {
        this.perAgent.delete(input.agentKey);
      } else {
        const backoffMs = Math.min(
          this.agentDebounceMaxMs,
          this.agentDebounceBaseMs * 2 ** Math.min(prev.consecutiveNoisy - 1, 5),
        );
        const remaining = prev.lastOutcomeAt + backoffMs - t;
        if (remaining > 0) {
          return { allow: false, reason: "agent_debounce", retryAfterMs: remaining };
        }
      }
    }

    // 2. Cross-agent same-cause storm gate (stricter for quota/connectivity/error storms; wider for healthy ambient stops)
    const isFailureCause =
      input.causeKey.endsWith(":quota") ||
      input.causeKey.endsWith(":connectivity") ||
      input.causeKey.includes(":error_");
    const effectiveThreshold = isFailureCause
      ? this.stormThreshold
      : Math.max(this.stormThreshold, DEFAULT_AMBIENT_STOP_STORM_THRESHOLD);

    const activeStormUntil = this.stormCooldownUntil.get(input.causeKey) ?? 0;
    if (activeStormUntil > t && activeStormUntil - t <= this.stormWindowMs) {
      const seen = this.recordCauseSighting(input.causeKey, input.agentKey, t);
      return {
        allow: false,
        reason: "same_cause_storm",
        retryAfterMs: activeStormUntil - t,
        stormCount: seen,
      };
    }

    const seenCount = this.recordCauseSighting(input.causeKey, input.agentKey, t);
    if (seenCount >= effectiveThreshold) {
      // Engage brief same-cause coalescing window so the burst merges cleanly rather than firing N LLM calls.
      this.stormCooldownUntil.set(input.causeKey, t + this.stormWindowMs);
      return {
        allow: false,
        reason: "same_cause_storm",
        retryAfterMs: this.stormWindowMs,
        stormCount: seenCount,
      };
    }

    return { allow: true };
  }

  /** Notes a suppressed/timed-out/cancelled/empty ambient wake to engage per-agent backoff. */
  recordSuppressedOrFailed(input: {
    agentKey: string;
    causeKey: string;
    interactionToken: string;
    lastEventId?: string;
  }): void {
    const t = this.now();
    const prev = this.perAgent.get(input.agentKey);
    const sameState =
      prev &&
      prev.interactionToken === input.interactionToken &&
      (!input.lastEventId || !prev.lastEventId || prev.lastEventId === input.lastEventId);
    this.perAgent.set(input.agentKey, {
      lastOutcomeAt: t,
      consecutiveNoisy: sameState ? prev.consecutiveNoisy + 1 : 1,
      interactionToken: input.interactionToken,
      lastEventId: input.lastEventId ?? "",
      causeKey: input.causeKey,
    });
    this.pruneStale(t);
  }

  /** Resets per-agent backoff when a substantive wake was delivered or the agent resumed working. */
  recordProgress(agentKey: string): void {
    this.perAgent.delete(agentKey);
  }

  /** Clears a same-cause storm window after a coalesced batch wake runs for that cause. */
  clearCauseStorm(causeKey: string): void {
    this.stormCooldownUntil.delete(causeKey);
    this.stormByCause.delete(causeKey);
  }

  private recordCauseSighting(causeKey: string, agentKey: string, t: number): number {
    let agents = this.stormByCause.get(causeKey);
    if (!agents) {
      agents = new Map<string, number>();
      this.stormByCause.set(causeKey, agents);
    }
    for (const [k, ts] of agents.entries()) {
      if (t - ts > this.stormWindowMs) agents.delete(k);
    }
    agents.set(agentKey, t);
    return agents.size;
  }

  private pruneStale(t: number): void {
    if (this.perAgent.size > 256) {
      for (const [k, v] of this.perAgent.entries()) {
        if (t - v.lastOutcomeAt > this.agentDebounceMaxMs * 2) this.perAgent.delete(k);
      }
    }
    if (this.stormByCause.size > 128) {
      for (const [k, m] of this.stormByCause.entries()) {
        if (m.size === 0) this.stormByCause.delete(k);
      }
    }
  }
}

export type WakeSlotAcquireStatus = "acquired" | "dropped_overflow" | "superseded" | "cancelled" | "queue_timeout";

export interface WakeSlotLease {
  readonly status: WakeSlotAcquireStatus;
  readonly release: () => void;
}

interface QueuedWakeWaiter {
  key: string;
  priority: WakeQueuePriority;
  resolve: (status: WakeSlotAcquireStatus) => void;
  timer?: ReturnType<typeof setTimeout>;
  settled: boolean;
}

/**
 * Bounded, priority-aware, cancellable concurrency gate for proactive LLM wakes.
 * - `user_delegated` wakes jump ahead of `background` waiters and are never dropped by ambient floods.
 * - Duplicate queued keys supersede the older waiter cleanly.
 * - Ambient background queue overflow drops the oldest ambient waiter instead of growing unbounded.
 */
export class WakeQueueManager {
  private readonly concurrency: number;
  private readonly maxBackgroundQueue: number;
  private readonly backgroundQueueWaitMs: number;
  private running = 0;
  private readonly queue: QueuedWakeWaiter[] = [];
  private readonly activeAborts = new Map<string, Set<AbortController>>();

  constructor(opts?: {
    concurrency?: number;
    maxBackgroundQueue?: number;
    backgroundQueueWaitMs?: number;
  }) {
    this.concurrency = Math.max(1, opts?.concurrency ?? DEFAULT_WAKE_CONCURRENCY);
    this.maxBackgroundQueue = Math.max(1, opts?.maxBackgroundQueue ?? DEFAULT_MAX_BACKGROUND_WAKE_QUEUE);
    this.backgroundQueueWaitMs = Math.max(0, opts?.backgroundQueueWaitMs ?? DEFAULT_BACKGROUND_QUEUE_WAIT_MS);
  }

  async acquire(opts: {
    key: string;
    priority: WakeQueuePriority;
    waitMs?: number;
  }): Promise<WakeSlotLease> {
    if (this.running < this.concurrency) {
      this.running += 1;
      return this.makeLease();
    }

    // Deduplicate same-key queued waiters (latest snapshot supersedes older queued check).
    for (let i = this.queue.length - 1; i >= 0; i -= 1) {
      if (this.queue[i]!.key === opts.key) {
        const old = this.queue.splice(i, 1)[0]!;
        this.settleWaiter(old, "superseded");
      }
    }

    if (opts.priority === "background") {
      const bgCount = this.queue.filter((w) => w.priority === "background").length;
      if (bgCount >= this.maxBackgroundQueue) {
        // Evict oldest ambient waiter to preserve freshness and bound backlog.
        const oldestBgIdx = this.queue.findIndex((w) => w.priority === "background");
        if (oldestBgIdx >= 0) {
          const dropped = this.queue.splice(oldestBgIdx, 1)[0]!;
          this.settleWaiter(dropped, "dropped_overflow");
        }
      }
    }

    const status = await new Promise<WakeSlotAcquireStatus>((resolve) => {
      const waiter: QueuedWakeWaiter = {
        key: opts.key,
        priority: opts.priority,
        resolve,
        settled: false,
      };
      const waitLimit = opts.waitMs ?? (opts.priority === "background" ? this.backgroundQueueWaitMs : 0);
      if (waitLimit > 0) {
        waiter.timer = setTimeout(() => {
          const idx = this.queue.indexOf(waiter);
          if (idx >= 0) this.queue.splice(idx, 1);
          this.settleWaiter(waiter, "queue_timeout");
        }, waitLimit);
        waiter.timer.unref?.();
      }
      if (opts.priority === "user_delegated") {
        // Place ahead of ambient background waiters while preserving FIFO among user_delegated.
        const firstBgIdx = this.queue.findIndex((w) => w.priority === "background");
        if (firstBgIdx >= 0) this.queue.splice(firstBgIdx, 0, waiter);
        else this.queue.push(waiter);
      } else {
        this.queue.push(waiter);
      }
    });

    if (status !== "acquired") {
      return { status, release: () => {} };
    }
    return this.makeLease();
  }

  trackActiveAbort(key: string, ac: AbortController): () => void {
    let set = this.activeAborts.get(key);
    if (!set) {
      set = new Set();
      this.activeAborts.set(key, set);
    }
    set.add(ac);
    return () => {
      set?.delete(ac);
      if (set && set.size === 0) this.activeAborts.delete(key);
    };
  }

  /** Cancels any queued AND running wakes for a specific agent/key (e.g. when agent resumes working). */
  cancelKey(key: string): number {
    let cancelled = 0;
    for (let i = this.queue.length - 1; i >= 0; i -= 1) {
      if (this.queue[i]!.key === key) {
        const w = this.queue.splice(i, 1)[0]!;
        this.settleWaiter(w, "cancelled");
        cancelled += 1;
      }
    }
    const active = this.activeAborts.get(key);
    if (active) {
      for (const ac of active) {
        ac.abort();
        cancelled += 1;
      }
    }
    return cancelled;
  }

  /** Cancels all queued waiters and aborts all active wakes (e.g. user started foreground chat or shutdown). */
  cancelAll(): number {
    let cancelled = 0;
    while (this.queue.length > 0) {
      const w = this.queue.shift()!;
      this.settleWaiter(w, "cancelled");
      cancelled += 1;
    }
    for (const set of this.activeAborts.values()) {
      for (const ac of set) {
        ac.abort();
        cancelled += 1;
      }
    }
    return cancelled;
  }

  stats(): { running: number; queued: number; queuedBackground: number; queuedUserDelegated: number } {
    let queuedBackground = 0;
    let queuedUserDelegated = 0;
    for (const w of this.queue) {
      if (w.priority === "user_delegated") queuedUserDelegated += 1;
      else queuedBackground += 1;
    }
    return {
      running: this.running,
      queued: this.queue.length,
      queuedBackground,
      queuedUserDelegated,
    };
  }

  private settleWaiter(w: QueuedWakeWaiter, status: WakeSlotAcquireStatus): void {
    if (w.settled) return;
    w.settled = true;
    if (w.timer) {
      clearTimeout(w.timer);
      w.timer = undefined;
    }
    w.resolve(status);
  }

  private makeLease(): WakeSlotLease {
    let released = false;
    return {
      status: "acquired",
      release: () => {
        if (released) return;
        released = true;
        this.running = Math.max(0, this.running - 1);
        this.pumpNext();
      },
    };
  }

  private pumpNext(): void {
    while (this.running < this.concurrency && this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (next.settled) continue;
      this.running += 1;
      this.settleWaiter(next, "acquired");
    }
  }
}
