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
  "agent.commands",
  "files.list",
  "files.read",
]);

const COOLDOWN_BASE_MS = 1_000;
const COOLDOWN_MAX_MS = 15_000;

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

  function run<T>(to: string, method: string, params: unknown, exec: () => Promise<T>): Promise<T> {
    if (!COALESCED_READ_METHODS.has(method)) return exec();
    const key = stableKey(to, method, params);
    const pending = inflight.get(key);
    if (pending) return pending as Promise<T>;
    const cd = cooldown.get(key);
    if (cd && now() < cd.until) return Promise.reject(cd.err);
    const p = exec().then(
      (res) => {
        cooldown.delete(key);
        return res;
      },
      (err: unknown) => {
        if (isBackoffError(err)) {
          const prev = cooldown.get(key);
          const delay = prev ? Math.min(COOLDOWN_MAX_MS, prev.delay * 2) : COOLDOWN_BASE_MS;
          cooldown.set(key, { until: now() + delay, delay, err });
        }
        throw err;
      },
    );
    const tracked = p.finally(() => {
      if (inflight.get(key) === tracked) inflight.delete(key);
    });
    inflight.set(key, tracked);
    return tracked;
  }

  /** Forget cool-downs for a host (link came back online / network changed). */
  function resetHost(to: string): void {
    const prefix = `${to}\u0000`;
    for (const k of [...cooldown.keys()]) if (k.startsWith(prefix)) cooldown.delete(k);
  }

  return {
    run,
    resetHost,
    inflightCount: () => inflight.size,
    reset: () => {
      inflight.clear();
      cooldown.clear();
    },
  };
}
