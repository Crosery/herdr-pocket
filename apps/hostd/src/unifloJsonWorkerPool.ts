import { Worker } from "node:worker_threads";
import { queuedHostOperation } from "./hostStages.ts";

/**
 * Resident worker pool size for off-thread Uniflo JSON/SSE decoding.
 * 2 warm workers bound peak V8 isolate memory while doubling throughput during 3-split
 * concurrent page bursts without paying per-request `new Worker()` cold-start latency.
 */
export const UNIFLO_JSON_WORKER_POOL_MAX = 2;

/** Reap idle resident workers after 30s of inactivity so quiet hostd keeps zero extra isolate RAM. */
export const UNIFLO_JSON_WORKER_IDLE_MS = 30_000;

export type UnifloDecodePriority = "interactive" | "background";

export interface UnifloWorkerParseOptions { stream?: boolean; priority?: UnifloDecodePriority; signal: AbortSignal }
export interface UnifloWorkerPoolStats {
  totalWorkers: number; idleWorkers: number; busyWorkers: number;
  queuedInteractive: number; queuedBackground: number; spawns: number; completed: number;
}
interface WorkerResponse { id: number; ok: boolean; value?: unknown; error?: { name?: string; message?: string } }
interface PendingTask {
  id: number; buffer: ArrayBuffer; stream: boolean; priority: UnifloDecodePriority; signal: AbortSignal;
  resolve: (value: unknown) => void; reject: (err: unknown) => void;
  finishQueueMetric?: () => void; onQueuedAbort?: () => void;
}
interface PoolSlot {
  worker: Worker; busy: PendingTask | null; idleTimer: ReturnType<typeof setTimeout> | null;
  onActiveAbort: (() => void) | null; terminated: boolean;
}

function reconstructWorkerError(raw?: { name?: string; message?: string }): Error {
  const msg = raw?.message || "Uniflo JSON worker parse error";
  if (raw?.name === "SyntaxError") return new SyntaxError(msg);
  const err = new Error(msg);
  if (raw?.name) err.name = raw.name;
  return err;
}

/**
 * Resident, bounded, interactive-priority worker pool for large Uniflo JSON/SSE payloads.
 * Reuses warm workers across bursts, preserves `SyntaxError` without tearing down healthy
 * workers, immediately terminates a busy worker on `AbortSignal`, and unrefs idle workers.
 */
export class UnifloJsonWorkerPool {
  private readonly maxWorkers: number;
  private readonly idleMs: number;
  private readonly workerUrl: URL;
  private readonly slots = new Set<PoolSlot>();
  private readonly interactiveQueue: PendingTask[] = [];
  private readonly backgroundQueue: PendingTask[] = [];
  private nextId = 1;
  private spawnCount = 0;
  private completedCount = 0;

  constructor(opts?: { maxWorkers?: number; idleMs?: number; workerUrl?: URL }) {
    this.maxWorkers = Math.max(1, Math.floor(opts?.maxWorkers ?? UNIFLO_JSON_WORKER_POOL_MAX));
    this.idleMs = Math.max(50, Math.floor(opts?.idleMs ?? UNIFLO_JSON_WORKER_IDLE_MS));
    this.workerUrl = opts?.workerUrl ?? new URL("./unifloJsonWorker.ts", import.meta.url);
  }

  stats(): UnifloWorkerPoolStats {
    let idleWorkers = 0, busyWorkers = 0;
    for (const slot of this.slots) {
      if (slot.busy) busyWorkers++;
      else idleWorkers++;
    }
    return {
      totalWorkers: this.slots.size,
      idleWorkers,
      busyWorkers,
      queuedInteractive: this.interactiveQueue.length,
      queuedBackground: this.backgroundQueue.length,
      spawns: this.spawnCount,
      completed: this.completedCount,
    };
  }

  parse(buffer: ArrayBuffer, opts: UnifloWorkerParseOptions): Promise<unknown> {
    const { signal, stream = false, priority = "interactive" } = opts;
    if (signal.aborted) return Promise.reject(signal.reason);

    return new Promise((resolve, reject) => {
      const task: PendingTask = { id: this.nextId++, buffer, stream, priority, signal, resolve, reject };
      const slot = this.findIdleSlot() ?? (this.slots.size < this.maxWorkers ? this.spawnSlot() : null);
      if (slot) {
        this.assign(slot, task);
        return;
      }
      const queue = priority === "background" ? this.backgroundQueue : this.interactiveQueue;
      task.finishQueueMetric = queuedHostOperation("parserWait", this.interactiveQueue.length + this.backgroundQueue.length + 1);
      task.onQueuedAbort = () => {
        const idx = queue.indexOf(task);
        if (idx >= 0) queue.splice(idx, 1);
        task.finishQueueMetric?.();
        task.finishQueueMetric = undefined;
        reject(signal.reason);
      };
      queue.push(task);
      signal.addEventListener("abort", task.onQueuedAbort, { once: true });
    });
  }

  /** Terminates all currently idle workers without disturbing in-flight parses. */
  drainIdle(): void {
    for (const slot of [...this.slots]) {
      if (!slot.busy) this.destroySlot(slot);
    }
  }

  /** Terminates every worker and rejects queued waiters. */
  close(): void {
    for (const queue of [this.interactiveQueue, this.backgroundQueue]) {
      while (queue.length > 0) {
        const task = queue.shift()!;
        if (task.onQueuedAbort) task.signal.removeEventListener("abort", task.onQueuedAbort);
        task.finishQueueMetric?.();
        task.reject(new Error("Uniflo JSON worker pool closed"));
      }
    }
    for (const slot of [...this.slots]) {
      const busy = slot.busy;
      this.destroySlot(slot);
      if (busy) busy.reject(new Error("Uniflo JSON worker pool closed"));
    }
  }

  private findIdleSlot(): PoolSlot | null {
    for (const slot of this.slots) {
      if (!slot.busy && !slot.terminated) return slot;
    }
    return null;
  }

  private spawnSlot(): PoolSlot {
    this.spawnCount++;
    const worker = new Worker(this.workerUrl, { execArgv: [], env: {} });
    const slot: PoolSlot = { worker, busy: null, idleTimer: null, onActiveAbort: null, terminated: false };
    this.slots.add(slot);

    worker.on("message", (msg: WorkerResponse) => {
      const task = slot.busy;
      if (!task || task.id !== msg?.id) return;
      this.detachTask(slot);
      this.completedCount++;
      if (msg.ok) task.resolve(msg.value);
      else task.reject(reconstructWorkerError(msg.error));
      this.dispatchOrPark(slot);
    });
    const failSlot = (err: unknown) => {
      const task = slot.busy;
      this.destroySlot(slot);
      if (task) task.reject(err);
      this.pumpQueue();
    };
    worker.on("error", failSlot);
    worker.on("exit", () => failSlot(new Error("Uniflo JSON worker exited without a response")));
    return slot;
  }

  private assign(slot: PoolSlot, task: PendingTask): void {
    if (task.signal.aborted) {
      task.reject(task.signal.reason);
      this.dispatchOrPark(slot);
      return;
    }
    if (slot.idleTimer) { clearTimeout(slot.idleTimer); slot.idleTimer = null; }
    slot.worker.ref();
    slot.busy = task;
    const onAbort = () => {
      if (slot.busy !== task) return;
      this.destroySlot(slot);
      task.reject(task.signal.reason);
      this.pumpQueue();
    };
    slot.onActiveAbort = onAbort;
    task.signal.addEventListener("abort", onAbort, { once: true });
    try {
      slot.worker.postMessage({ id: task.id, buffer: task.buffer, stream: task.stream }, [task.buffer]);
    } catch (err) {
      this.destroySlot(slot);
      task.reject(err);
      this.pumpQueue();
    }
  }

  private detachTask(slot: PoolSlot): void {
    if (slot.busy && slot.onActiveAbort) slot.busy.signal.removeEventListener("abort", slot.onActiveAbort);
    slot.busy = null;
    slot.onActiveAbort = null;
  }

  private dequeueNext(): PendingTask | null {
    const task = this.interactiveQueue.shift() ?? this.backgroundQueue.shift() ?? null;
    if (!task) return null;
    if (task.onQueuedAbort) { task.signal.removeEventListener("abort", task.onQueuedAbort); task.onQueuedAbort = undefined; }
    task.finishQueueMetric?.();
    task.finishQueueMetric = undefined;
    return task;
  }

  private dispatchOrPark(slot: PoolSlot): void {
    if (slot.terminated || !this.slots.has(slot)) return;
    const next = this.dequeueNext();
    if (next) { this.assign(slot, next); return; }
    slot.worker.unref();
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    slot.idleTimer = setTimeout(() => { if (!slot.busy) this.destroySlot(slot); }, this.idleMs);
    slot.idleTimer.unref?.();
  }

  private pumpQueue(): void {
    while (this.slots.size < this.maxWorkers && (this.interactiveQueue.length > 0 || this.backgroundQueue.length > 0)) {
      const next = this.dequeueNext();
      if (!next) break;
      this.assign(this.findIdleSlot() ?? this.spawnSlot(), next);
    }
  }

  private destroySlot(slot: PoolSlot): void {
    if (slot.terminated) return;
    slot.terminated = true;
    this.detachTask(slot);
    if (slot.idleTimer) { clearTimeout(slot.idleTimer); slot.idleTimer = null; }
    this.slots.delete(slot);
    void slot.worker.terminate().catch(() => {});
  }
}

export const defaultUnifloWorkerPool = new UnifloJsonWorkerPool();
