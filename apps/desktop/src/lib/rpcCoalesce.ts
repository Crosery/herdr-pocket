/**
 * Single-flight + slow-host cool-down for background read RPCs.
 *
 * v0.2.66 logs showed `slow rpc session.children` x2094, `spaces.list`, `herdr.doc.get`, `portal.list`,
 * `browser.status` and `agent.models` piling up behind one slow direct link until the relay socket missed
 * its pong ("pong timeout; reconnect in 0 ms") and `terminal.input` stalled. Those reads are issued from
 * many components and timers; this module guarantees:
 *
 * 1. Identical in-flight reads (same host, method, params) share one wire request.
 * 2. After a read times out or the host is offline, identical reads fail fast for a short, doubling
 *    cool-down (1 s .. 15 s) instead of queueing more work onto the stalled link. A success resets it.
 *
 * Writes and interactive calls (`terminal.input`, `portal.input`, ...) never pass through here.
 */

export const COALESCED_READ_METHODS: ReadonlySet<string> = new Set([
  "portal.list",
  "herdr.doc.get",
  "browser.status",
  "session.children",
  "spaces.list",
  "agent.runtime",
  "agent.process.detail",
  "palette.search",
  "agent.models",
  "agent.usage",
  "host.quotas",
  "host.usage",
  "agent.commands",
  "files.list",
  "files.read",
]);

const COOLDOWN_BASE_MS = 1_000;
const COOLDOWN_MAX_MS = 15_000;
/** Hard upper bound on retained RPC cool-down entries so 7x24h / 10M bursts stay strictly O(1) bounded. */
export const MAX_RPC_COOLDOWN_ENTRIES = 512;

export interface CoalescerError extends Error {
  code?: string;
}

function stableKey(to: string, method: string, params: unknown): string {
  let p = "";
  try {
    p = JSON.stringify(params ?? {}, (_k, v) =>
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
        : v,
    );
  } catch {
    p = String(Math.random());
  }
  return `${to}\u0000${method}\u0000${p}`;
}

function isBackoffError(err: unknown): boolean {
  const code = (err as CoalescerError | null)?.code;
  return code === "timeout" || code === "offline";
}

export function createReadCoalescer(now: () => number = Date.now) {
  const inflight = new Map<string, Promise<unknown>>();
  const cooldown = new Map<string, { until: number; delay: number; err: unknown }>();
  const readEpochs = new Map<string, number>();
  let nextReadEpoch = 1;
  let minCooldownUntil = Number.POSITIVE_INFINITY;

  function pruneExpiredCooldowns(currentNow: number): void {
    if (cooldown.size === 0 || currentNow < minCooldownUntil) return;
    let nextMin = Number.POSITIVE_INFINITY;
    for (const [k, entry] of cooldown) {
      if (currentNow >= entry.until) {
        cooldown.delete(k);
      } else if (entry.until < nextMin) {
        nextMin = entry.until;
      }
    }
    minCooldownUntil = nextMin;
  }

  function recordCooldown(key: string, delay: number, err: unknown, currentNow: number): void {
    cooldown.delete(key);
    if (cooldown.size > 0 && currentNow >= minCooldownUntil) {
      pruneExpiredCooldowns(currentNow);
    }
    while (cooldown.size >= MAX_RPC_COOLDOWN_ENTRIES) {
      const oldest = cooldown.keys().next().value;
      if (oldest === undefined) break;
      cooldown.delete(oldest);
    }
    const until = currentNow + delay;
    cooldown.set(key, { until, delay, err });
    if (until < minCooldownUntil) {
      minCooldownUntil = until;
    }
  }

  function shouldCoalesce(method: string, params: unknown): boolean {
    if (COALESCED_READ_METHODS.has(method)) return true;
    // Paginated `session.events` pages with an explicit `before` cursor are immutable history reads.
    if (method === "session.events" && params && typeof params === "object") {
      const before = (params as { before?: unknown }).before;
      return typeof before === "string" && before.trim().length > 0;
    }
    return false;
  }

  function fencedReadsForWrite(method: string): readonly string[] | null {
    if (method === "space.delete" || method === "space.create" || method === "space.rename" || method === "space.sync" || method === "herdr.command" || method === "herdr.doc.set") {
      return ["spaces.list", "agents.list", "herdr.doc.get"];
    }
    if (method === "agent.create" || method === "agent.close" || method === "agent.delete" || method === "agent.kill" || method === "terminal.kill" || method === "terminal.close" || method === "session.rewind" || method === "restore.resume") {
      return ["agents.list", "spaces.list", "session.children"];
    }
    if (method === "agent.setModel") return ["agent.models"];
    if (method === "browser.create" || method === "browser.close" || method === "browser.delete") return ["browser.status"];
    return null;
  }

  function evictHostMethods(to: string, methods: readonly string[]): void {
    for (let i = 0; i < methods.length; i++) {
      const epochKey = `${to}\u0000${methods[i]}`;
      readEpochs.set(epochKey, nextReadEpoch++);
      const prefix = `${epochKey}\u0000`;
      for (const k of inflight.keys()) {
        if (k.startsWith(prefix)) inflight.delete(k);
      }
      for (const k of cooldown.keys()) {
        if (k.startsWith(prefix)) cooldown.delete(k);
      }
    }
    if (cooldown.size === 0) minCooldownUntil = Number.POSITIVE_INFINITY;
  }

  function readEpoch(to: string, method: string): number {
    return readEpochs.get(`${to}\u0000${method}`) ?? 0;
  }

  function run<T>(to: string, method: string, params: unknown, exec: () => Promise<T>): Promise<T> {
    if (!shouldCoalesce(method, params)) {
      const fenced = fencedReadsForWrite(method);
      if (fenced) {
        evictHostMethods(to, fenced);
        return exec().finally(() => evictHostMethods(to, fenced));
      }
      return exec();
    }
    const key = stableKey(to, method, params);
    const pending = inflight.get(key);
    if (pending) return pending as Promise<T>;
    const currentNow = now();
    const cd = cooldown.get(key);
    let prevDelay = 0;
    if (cd) {
      if (currentNow < cd.until) return Promise.reject(cd.err);
      // Cooldown expired: capture delay for consecutive retry doubling and immediately release the old Error.
      prevDelay = cd.delay;
      cooldown.delete(key);
    }
    if (cooldown.size > 0 && currentNow >= minCooldownUntil) {
      pruneExpiredCooldowns(currentNow);
    }
    let tracked!: Promise<T>;
    const p = exec().then(
      (res) => {
        if (inflight.get(key) === tracked) {
          cooldown.delete(key);
          if (cooldown.size === 0) minCooldownUntil = Number.POSITIVE_INFINITY;
        }
        return res;
      },
      (err: unknown) => {
        if (inflight.get(key) === tracked && isBackoffError(err)) {
          const prev = cooldown.get(key);
          const baseDelay = prev ? prev.delay : prevDelay;
          const delay = baseDelay > 0 ? Math.min(COOLDOWN_MAX_MS, baseDelay * 2) : COOLDOWN_BASE_MS;
          recordCooldown(key, delay, err, now());
        }
        throw err;
      },
    );
    tracked = p.finally(() => {
      if (inflight.get(key) === tracked) inflight.delete(key);
    });
    inflight.set(key, tracked);
    return tracked;
  }

  /** Forget cool-downs for a host (link came back online / network changed). */
  function resetHost(to: string): void {
    const prefix = `${to}\u0000`;
    for (const k of cooldown.keys()) {
      if (k.startsWith(prefix)) cooldown.delete(k);
    }
    if (cooldown.size === 0) minCooldownUntil = Number.POSITIVE_INFINITY;
  }

  /** Clears cool-down for `(host, method)` so explicit user-clicked retries fire immediately. */
  function clearMethod(to: string, method: string): void {
    const prefix = `${to}\u0000${method}\u0000`;
    for (const k of cooldown.keys()) {
      if (k.startsWith(prefix)) cooldown.delete(k);
    }
    if (cooldown.size === 0) minCooldownUntil = Number.POSITIVE_INFINITY;
  }

  return {
    run,
    resetHost,
    clearMethod,
    readEpoch,
    inflightCount: () => inflight.size,
    cooldownCount: () => cooldown.size,
    reset: () => {
      inflight.clear();
      cooldown.clear();
      minCooldownUntil = Number.POSITIVE_INFINITY;
    },
  };
}
