/**
 * Priority-aware concurrency slot coordinator for personal assistant turns.
 *
 * Guarantees:
 * - Foreground user turns strictly preempt waiting background turns (`goal:*`, `routine:*`).
 * - Reserved foreground capacity prevents background workloads from starving interactive chat.
 * - `pump()` synchronously transfers slot ownership into `this.active` BEFORE resolving promises,
 *   making oversubscription mathematically impossible even under concurrent same-tick wakeups.
 * - Aborted / released waiters are skipped without stalling `pump()`.
 * - Active turns awaiting human approval or external tool confirmation can explicitly `park()`
 *   to yield their slot and re-acquire via `resume()` with re-entrant `"resuming"` deduplication.
 * - Deterministic shutdown (`close()`) settles all pending waiters with zero leaked timers.
 */

export type TurnSlotPriority = "foreground" | "interactive" | "background";

export type TurnSlotLeaseState = "active" | "parked" | "resuming" | "released";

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
  resumePromise?: Promise<void>;
}

interface SlotWaiter {
  id: number;
  record: InternalLeaseRecord;
  priority: TurnSlotPriority;
  rank: number;
  signal?: AbortSignal;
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
  /** Re-acquires an active slot after parking, deduplicating re-entrant calls cleanly. */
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

    record.state = "resuming";
    await this.enqueueWaiter(record, priority, req.signal);
    if (this.closed || (record.state as TurnSlotLeaseState) === "released") {
      this.active.delete(record.id);
      throw new TurnSlotError("closed", "turn slot coordinator is closed");
    }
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
      if (!this.closed && (lease.state === "parked" || lease.state === "resuming")) {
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
      if (!w.settled && !w.signal?.aborted && w.record.state !== "released") {
        queuedByPriority[w.priority] += 1;
      }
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
      waiter.record.pendingWaiter = undefined;
      waiter.record.resumePromise = undefined;
      waiter.record.state = "released";
      waiter.fail(err);
    }
    for (const rec of this.active.values()) rec.state = "released";
    for (const rec of this.parked.values()) rec.state = "released";
    this.active.clear();
    this.parked.clear();
  }

  private canGrantImmediately(priority: TurnSlotPriority): boolean {
    if (!this.hasCapacityFor(priority)) return false;
    const myRank = PRIORITY_RANK[priority];
    for (const waiter of this.waiters) {
      if (!waiter.settled && !waiter.signal?.aborted && waiter.record.state !== "released" && waiter.rank <= myRank) {
        return false;
      }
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
    record: InternalLeaseRecord,
    priority: TurnSlotPriority,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const waiter: SlotWaiter = {
        id: ++this.nextWaiterSeq,
        record,
        priority,
        rank: PRIORITY_RANK[priority],
        signal,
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
          if (record.pendingWaiter === waiter) record.pendingWaiter = undefined;
          waiter.fail(new TurnSlotError("aborted", "turn slot wait aborted"));
          this.pump();
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanupAbort = () => signal.removeEventListener("abort", onAbort);
      }
      record.pendingWaiter = waiter;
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

  private activateRecordSync(record: InternalLeaseRecord, priority: TurnSlotPriority): void {
    this.parked.delete(record.id);
    record.pendingWaiter = undefined;
    record.resumePromise = undefined;
    record.priority = priority;
    record.state = "active";
    record.parkReason = undefined;
    record.parkedAt = undefined;
    record.acquiredAt = this.now();
    this.active.set(record.id, record);
  }

  /**
   * Synchronously assigns available capacity to eligible highest-priority waiters, skipping any
   * already aborted/released/settled entries and inserting into `this.active` BEFORE resolving.
   */
  private pump(): void {
    if (this.closed || this.waiters.length === 0) return;
    let i = 0;
    while (i < this.waiters.length && this.active.size < this.maxSlots) {
      const waiter = this.waiters[i]!;
      if (waiter.settled || waiter.signal?.aborted || waiter.record.state === "released") {
        this.waiters.splice(i, 1);
        if (!waiter.settled) {
          if (waiter.record.pendingWaiter === waiter) waiter.record.pendingWaiter = undefined;
          waiter.fail(
            new TurnSlotError(
              waiter.signal?.aborted ? "aborted" : "closed",
              waiter.signal?.aborted ? "turn slot wait aborted" : "turn slot lease already released",
            ),
          );
        }
        continue;
      }
      if (!this.hasCapacityFor(waiter.priority)) {
        i += 1;
        continue;
      }
      this.waiters.splice(i, 1);
      // Synchronous active registration BEFORE resolving eliminates same-tick oversubscription.
      this.activateRecordSync(waiter.record, waiter.priority);
      waiter.grant();
    }
  }

  private wrapLease(record: InternalLeaseRecord): TurnSlotLease {
    const self = this;
    return {
      get id() { return record.id; },
      get channel() { return record.channel; },
      get priority() { return record.priority; },
      get state() { return record.state; },
      get parkReason() { return record.parkReason; },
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
      resume(opts?: ResumeTurnSlotOptions): Promise<void> {
        if (self.closed) {
          return Promise.reject(new TurnSlotError("closed", "turn slot coordinator is closed"));
        }
        if (record.state === "active") return Promise.resolve();
        // Re-entrant resume deduplication: join the in-flight waiter instead of creating a ghost waiter.
        if (record.state === "resuming" && record.resumePromise) {
          return record.resumePromise;
        }
        if (record.state !== "parked") {
          return Promise.reject(new TurnSlotError("invalid_state", `cannot resume slot lease in state ${record.state}`));
        }
        if (opts?.signal?.aborted) {
          return Promise.reject(new TurnSlotError("aborted", "turn slot resume aborted"));
        }
        const effectivePriority = opts?.priority ?? record.priority;
        if (self.canGrantImmediately(effectivePriority)) {
          self.activateRecordSync(record, effectivePriority);
          return Promise.resolve();
        }
        record.state = "resuming";
        const p = self.enqueueWaiter(record, effectivePriority, opts?.signal).catch((err) => {
          if (!self.closed && (record.state as TurnSlotLeaseState) === "resuming") {
            record.state = "parked";
            record.pendingWaiter = undefined;
          }
          if (record.resumePromise === p) record.resumePromise = undefined;
          throw err;
        });
        record.resumePromise = p;
        return p;
      },
      release(): void {
        if (record.state === "released") return;
        const wasActive = record.state === "active";
        record.state = "released";
        record.parkReason = undefined;
        record.parkedAt = undefined;
        record.resumePromise = undefined;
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
