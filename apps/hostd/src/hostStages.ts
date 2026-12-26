/** One process, one JS event loop. Aggregate only fixed stage identifiers and
 * numbers. Neither an argument, a response nor an exception is retained.
 * Timings overlap when nested; do not sum them to estimate loop blockage.
 * Queue waits are elapsed wait, NOT main-thread time. */
const stages = [
  "collect", "snapshotJSON", "sendJSON", "usageIdentity", "usageRead",
  "pageDecode", "pageProject", "streamDecode", "streamApply", "workerCopy",
] as const;
type Stage = typeof stages[number];
export type QueueStage = "httpWait" | "parserWait";
type Metric = Stage | QueueStage;
type Counter = { count: number; totalMs: number; maxMs: number; maxDepth?: number; maxKiB?: number };
type Window = Partial<Record<Metric, Counter>>;
const allowed = new Set<Metric>([...stages, "httpWait", "parserWait"]);
const windows = new Set<{ data?: Window }>();

export function openHostStageWindow() {
  const slot: { data?: Window } = {};
  windows.add(slot);
  return {
    drain() {
      const result = slot.data;
      slot.data = undefined;
      return result;
    },
    stop() { windows.delete(slot); slot.data = undefined; },
  };
}

function record(name: Metric, start: number, bytes?: number, depth?: number): void {
  if (!allowed.has(name)) return;
  const ms = Math.max(0, performance.now() - start);
  if (!Number.isFinite(ms)) return;
  for (const slot of windows) {
    const data = slot.data ??= {};
    const c = data[name] ??= { count: 0, totalMs: 0, maxMs: 0 };
    c.count++;
    c.totalMs += ms;
    c.maxMs = Math.max(c.maxMs, ms);
    if (depth && Number.isSafeInteger(depth)) c.maxDepth = Math.max(c.maxDepth ?? 0, depth);
    if (bytes && Number.isSafeInteger(bytes) && bytes > (c.maxKiB ?? 0) * 1024) {
      c.maxKiB = 2 ** Math.ceil(Math.log2(Math.ceil(bytes / 1024)));
    }
  }
}

/** A synchronous section only. Preserve the result and the original error. */
export function measureHostStage<T>(name: Stage, fn: () => T, bytes?: number): T {
  if (!windows.size) return fn();
  const start = performance.now();
  try { return fn(); }
  finally { record(name, start, bytes); }
}

export function queuedHostOperation(name: QueueStage, depth: number): () => void {
  if (!windows.size) return () => {};
  const start = performance.now();
  return () => record(name, start, undefined, depth);
}
