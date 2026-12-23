/**
 * Priority-aware concurrency slot coordinator for personal assistant turns.
 *
 * Guarantees:
 * - Foreground user turns strictly preempt waiting background turns (`goal:*`, `routine:*`).
 * - Reserved foreground capacity prevents background workloads from starving interactive chat.
 * - Active turns awaiting human approval or external tool confirmation can explicitly `park()`
 *   to yield their slot so queued foreground/permitted turns make progress without deadlocking,
 *   then `resume()` to cleanly re-acquire a slot.
 * - Deterministic shutdown (`close()`) settles all pending waiters with zero leaked timers.
 */

export type TurnSlotPriority = "foreground" | "interactive" | "background";

export type TurnSlotLeaseState = "active" | "parked" | "released";

export const DEFAULT_MAX_TURN_SLOTS = 1;
export const DEFAULT_RESERVED_FOREGROUND_SLOTS = 0;
export const DEFAULT_FOREGROUND_IDLE_WAIT_MS = 45_000;

const PRIORITY_RANK: Record<TurnSlotPriority, number> = {
  foreground: 0,
  interactive: 1,
  background: 2,
};

/** Maps a mailbox channel name to its default turn-slot scheduling priority. */
export function priorityForMailboxChannel(channel: string): TurnSlotPriority {
  const clean = channel.trim().toLowerCase();
  if (!clean || clean === "main") return "foreground";
  if (clean.startsWith("im:")) return "interactive";
  return "background";
}

export class TurnSlotError extends Error {
  readonly code: "aborted" | "closed" | "invalid_state";

  constructor(code: "aborted" | "closed" | "invalid_state", message: string) {
    super(message);
    this.name = "TurnSlotError";
    this.code = code;
  }
}

export interface TurnSlotsOptions {
  /** Maximum concurrently active (non-parked) turn leases across all tiers. */
  maxSlots?: number;
  /** Number of slots reserved exclusively for `"foreground"` leases. */
  reservedForegroundSlots?: number;
  /** Injectable monotonic/wall clock for deterministic telemetry & tests. */
  now?: () => number;
}

export interface AcquireTurnSlotOptions {
  channel: string;
  priority?: TurnSlotPriority;
  label?: string;
  signal?: AbortSignal;
}

export interface ResumeTurnSlotOptions {
  priority?: TurnSlotPriority;
  signal?: AbortSignal;
}

export interface TurnSlotLeaseInfo {
  id: string;
  channel: string;
  priority: TurnSlotPriority;
  state: TurnSlotLeaseState;
  label?: string;
  parkReason?: string;
  acquiredAt: number;
  parkedAt?: number;
}

export interface TurnSlotsSnapshot {
  maxSlots: number;
  reservedForegroundSlots: number;
  activeCount: number;
  parkedCount: number;
  foregroundExclusive: boolean;
  queuedByPriority: Record<TurnSlotPriority, number>;
  activeLeases: TurnSlotLeaseInfo[];
  parkedLeases: TurnSlotLeaseInfo[];
}

interface InternalLeaseRecord {
  id: string;
  channel: string;
  priority: TurnSlotPriority;
  label?: string;
  state: TurnSlotLeaseState;
  parkReason?: string;
  acquiredAt: number;
  parkedAt?: number;
  pendingWaiter?: SlotWaiter;
}

interface SlotWaiter {
  id: number;
  priority: TurnSlotPriority;
  rank: number;
  settled: boolean;
  grant: () => void;
  fail: (err: Error) => void;
  cleanupAbort?: () => void;
}

export interface TurnSlotLease {
  readonly id: string;
  readonly channel: string;
  readonly priority: TurnSlotPriority;
  readonly state: TurnSlotLeaseState;
  readonly parkReason: string | undefined;
  /**
   * Explicitly yields this active slot while parked waiting for human approval or external
   * confirmation so queued foreground/permitted turns can proceed without deadlocking.
   */
  park(reason?: string): boolean;
  /** Re-acquires an active slot after parking, respecting priority order and abort signals. */
  resume(opts?: ResumeTurnSlotOptions): Promise<void>;
  /** Idempotently releases this lease from active, parked, or resuming states. */
  release(): void;
}

export class TurnSlots {
  private readonly maxSlots: number;
  private readonly reservedForegroundSlots: number;
  private readonly now: () => number;
  private readonly active = new Map<string, InternalLeaseRecord>();
  private readonly parked = new Map<string, InternalLeaseRecord>();
  private readonly waiters: SlotWaiter[] = [];
  private readonly foregroundIdleWaiters: Array<() => void> = [];
  private foregroundExclusive = false;
  private nextLeaseSeq = 0;
  private nextWaiterSeq = 0;
  private closed = false;

  constructor(opts: TurnSlotsOptions = {}) {
    const rawMax = opts.maxSlots ?? DEFAULT_MAX_TURN_SLOTS;
    this.maxSlots = Math.max(1, Math.floor(Number.isFinite(rawMax) ? rawMax : DEFAULT_MAX_TURN_SLOTS));
    const rawReserved = opts.reservedForegroundSlots ?? DEFAULT_RESERVED_FOREGROUND_SLOTS;
    const boundedReserved = Math.max(0, Math.floor(Number.isFinite(rawReserved) ? rawReserved : 0));
    this.reservedForegroundSlots = Math.min(boundedReserved, Math.max(0, this.maxSlots - 1));
    this.now = opts.now ?? (() => Date.now());
  }

  /** Acquires an active turn slot, queuing with strict foreground-over-background priority if saturated. */
  async acquire(req: AcquireTurnSlotOptions): Promise<TurnSlotLease> {
    if (this.closed) {
      throw new TurnSlotError("closed", "turn slot coordinator is closed");
    }
    if (req.signal?.aborted) {
      throw new TurnSlotError("aborted", "turn slot acquisition aborted");
    }
    const priority = req.priority ?? priorityForMailboxChannel(req.channel);
    const id = `slot_${++this.nextLeaseSeq}`;
    const record: InternalLeaseRecord = {
      id,
      channel: req.channel,
      priority,
      ...(req.label ? { label: req.label } : {}),
      state: "active",
      acquiredAt: this.now(),
    };

    if (this.canGrantImmediately(priority)) {
      this.active.set(id, record);
      return this.wrapLease(record);
    }

    await this.enqueueWaiter(priority, req.signal, (waiter) => {
      record.pendingWaiter = waiter;
    });
    record.pendingWaiter = undefined;
    if (this.closed) {
      throw new TurnSlotError("closed", "turn slot coordinator is closed");
    }
    record.state = "active";
    record.acquiredAt = this.now();
    this.active.set(id, record);
    return this.wrapLease(record);
  }

  /**
   * Parks `lease` with `reason`, awaits `waitFn()` (e.g. human confirmation or external callback),
   * and cleanly re-acquires a slot before returning.
   */
  async withYieldedSlot<T>(
    lease: TurnSlotLease,
    reason: string,
    waitFn: () => Promise<T>,
    resumeOpts?: ResumeTurnSlotOptions,
  ): Promise<T> {
    lease.park(reason);
    try {
      return await waitFn();
    } finally {
      if (!this.closed && lease.state === "parked") {
        await lease.resume(resumeOpts);
      }
    }
  }

  /** Tracks whether a foreground turn holds exclusive device/browser/ACP state. */
  setForegroundExclusive(exclusive: boolean): void {
    this.foregroundExclusive = exclusive;
    if (!exclusive && this.foregroundIdleWaiters.length > 0) {
      const pending = this.foregroundIdleWaiters.splice(0);
      for (const resolve of pending) resolve();
    }
  }

  isForegroundExclusive(): boolean {
    return this.foregroundExclusive;
  }

  /** Waits until foreground exclusive state clears or `maxWaitMs` elapses. */
  async waitForForegroundIdle(maxWaitMs = DEFAULT_FOREGROUND_IDLE_WAIT_MS): Promise<void> {
    if (!this.foregroundExclusive || this.closed) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, maxWaitMs);
      timer.unref?.();
      this.foregroundIdleWaiters.push(done);
    });
  }

  snapshot(): TurnSlotsSnapshot {
    const queuedByPriority: Record<TurnSlotPriority, number> = {
      foreground: 0,
      interactive: 0,
      background: 0,
    };
    for (const w of this.waiters) {
      if (!w.settled) queuedByPriority[w.priority] += 1;
    }
    return {
      maxSlots: this.maxSlots,
      reservedForegroundSlots: this.reservedForegroundSlots,
      activeCount: this.active.size,
      parkedCount: this.parked.size,
      foregroundExclusive: this.foregroundExclusive,
      queuedByPriority,
      activeLeases: [...this.active.values()].map(toLeaseInfo),
      parkedLeases: [...this.parked.values()].map(toLeaseInfo),
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.foregroundExclusive = false;
    for (const resolve of this.foregroundIdleWaiters.splice(0)) resolve();
    const err = new TurnSlotError("closed", "turn slot coordinator closed");
    for (const waiter of this.waiters.splice(0)) {
      if (waiter.settled) continue;
      waiter.settled = true;
      waiter.cleanupAbort?.();
      waiter.fail(err);
    }
    for (const rec of this.active.values()) rec.state = "released";
    for (const rec of this.parked.values()) rec.state = "released";
    this.active.clear();
    this.parked.clear();
  }

  private canGrantImmediately(priority: TurnSlotPriority): boolean {
    if (!this.hasCapacityFor(priority)) return false;
    // Never let a lower-priority arrival jump ahead of an already-queued higher-or-equal waiter.
    const myRank = PRIORITY_RANK[priority];
    for (const waiter of this.waiters) {
      if (!waiter.settled && waiter.rank <= myRank) return false;
    }
    return true;
  }

  private hasCapacityFor(priority: TurnSlotPriority): boolean {
    if (this.active.size >= this.maxSlots) return false;
    if (priority === "foreground") return true;
    const freeSlots = this.maxSlots - this.active.size;
    return freeSlots > this.reservedForegroundSlots;
  }

  private enqueueWaiter(
    priority: TurnSlotPriority,
    signal: AbortSignal | undefined,
    onCreated?: (waiter: SlotWaiter) => void,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const waiter: SlotWaiter = {
        id: ++this.nextWaiterSeq,
        priority,
        rank: PRIORITY_RANK[priority],
        settled: false,
        grant: () => {
          if (waiter.settled) return;
          waiter.settled = true;
          waiter.cleanupAbort?.();
          resolve();
        },
        fail: (err) => {
          if (waiter.settled) return;
          waiter.settled = true;
          waiter.cleanupAbort?.();
          reject(err);
        },
      };
      if (signal) {
        const onAbort = () => {
          this.removeWaiter(waiter);
          waiter.fail(new TurnSlotError("aborted", "turn slot wait aborted"));
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanupAbort = () => signal.removeEventListener("abort", onAbort);
      }
      onCreated?.(waiter);
      this.insertWaiterByPriority(waiter);
    });
  }

  private insertWaiterByPriority(waiter: SlotWaiter): void {
    // Strictly ordered by priority rank (foreground < interactive < background), FIFO within rank.
    let idx = this.waiters.length;
    for (let i = 0; i < this.waiters.length; i += 1) {
      if (this.waiters[i]!.rank > waiter.rank) {
        idx = i;
        break;
      }
    }
    this.waiters.splice(idx, 0, waiter);
  }

  private removeWaiter(waiter: SlotWaiter): void {
    const idx = this.waiters.indexOf(waiter);
    if (idx >= 0) this.waiters.splice(idx, 1);
  }

  private pump(): void {
    if (this.closed || this.waiters.length === 0) return;
    while (this.active.size < this.maxSlots && this.waiters.length > 0) {
      const nextIdx = this.waiters.findIndex((w) => !w.settled && this.hasCapacityFor(w.priority));
      if (nextIdx < 0) break;
      const [next] = this.waiters.splice(nextIdx, 1);
      if (!next || next.settled) continue;
      // Reserve capacity synchronously before resolving promise to prevent double-grant races.
      next.grant();
      // Caller synchronously inserts into `this.active` inside microtask; stop if only 1 free slot
      // remains so concurrent grants never exceed `maxSlots`.
      break;
    }
  }

  private wrapLease(record: InternalLeaseRecord): TurnSlotLease {
    const self = this;
    return {
      get id() {
        return record.id;
      },
      get channel() {
        return record.channel;
      },
      get priority() {
        return record.priority;
      },
      get state() {
        return record.state;
      },
      get parkReason() {
        return record.parkReason;
      },
      park(reason?: string): boolean {
        if (record.state !== "active") return false;
        self.active.delete(record.id);
        record.state = "parked";
        record.parkReason = reason?.trim() || "awaiting_confirmation";
        record.parkedAt = self.now();
        self.parked.set(record.id, record);
        self.pump();
        return true;
      },
      async resume(opts?: ResumeTurnSlotOptions): Promise<void> {
        if (self.closed) {
          throw new TurnSlotError("closed", "turn slot coordinator is closed");
        }
        if (record.state === "active") return;
        if (record.state !== "parked") {
          throw new TurnSlotError("invalid_state", `cannot resume slot lease in state ${record.state}`);
        }
        if (opts?.signal?.aborted) {
          throw new TurnSlotError("aborted", "turn slot resume aborted");
        }
        const effectivePriority = opts?.priority ?? record.priority;
        if (self.canGrantImmediately(effectivePriority)) {
          self.parked.delete(record.id);
          record.priority = effectivePriority;
          record.state = "active";
          record.parkReason = undefined;
          record.parkedAt = undefined;
          record.acquiredAt = self.now();
          self.active.set(record.id, record);
          return;
        }
        await self.enqueueWaiter(effectivePriority, opts?.signal, (waiter) => {
          record.pendingWaiter = waiter;
        });
        record.pendingWaiter = undefined;
        if (self.closed || (record.state as TurnSlotLeaseState) === "released") {
          throw new TurnSlotError("closed", "turn slot lease was released while resuming");
        }
        self.parked.delete(record.id);
        record.priority = effectivePriority;
        record.state = "active";
        record.parkReason = undefined;
        record.parkedAt = undefined;
        record.acquiredAt = self.now();
        self.active.set(record.id, record);
        self.pump();
      },
      release(): void {
        if (record.state === "released") return;
        const wasActive = record.state === "active";
        record.state = "released";
        record.parkReason = undefined;
        record.parkedAt = undefined;
        self.active.delete(record.id);
        self.parked.delete(record.id);
        if (record.pendingWaiter) {
          const w = record.pendingWaiter;
          record.pendingWaiter = undefined;
          self.removeWaiter(w);
          w.fail(new TurnSlotError("aborted", "turn slot lease released"));
        }
        if (wasActive) {
          self.pump();
        }
      },
    };
  }
}

function toLeaseInfo(r: InternalLeaseRecord): TurnSlotLeaseInfo {
  return {
    id: r.id,
    channel: r.channel,
    priority: r.priority,
    state: r.state,
    ...(r.label ? { label: r.label } : {}),
    ...(r.parkReason ? { parkReason: r.parkReason } : {}),
    acquiredAt: r.acquiredAt,
    ...(r.parkedAt !== undefined ? { parkedAt: r.parkedAt } : {}),
  };
}
