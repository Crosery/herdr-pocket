/**
 * Pure weak-network resilience, adaptive heartbeat, read coalescing & Happy-Eyeballs IP ordering
 * helpers for mobile clients (`apps/mobile`).
 *
 * Zero React Native imports so Node unit tests and mutation testing can verify every edge case.
 */

export interface MobileBackoffOptions {
  baseMs?: number;
  maxMs?: number;
  rng?: () => number;
}

/**
 * Equal-jitter exponential backoff starting fast (`350ms` -> `30s` cap) so cellular handoffs
 * recover immediately without thundering-herd reconnect storms after a relay restart.
 */
export function computeMobileBackoffMs(attempt: number, opts?: MobileBackoffOptions): number {
  const base = Math.max(100, opts?.baseMs ?? 400);
  const cap = Math.max(base, opts?.maxMs ?? 30_000);
  const exp = Math.min(cap, base * 2 ** Math.max(0, Math.min(16, Math.floor(attempt))));
  const half = exp / 2;
  const rawRand = opts?.rng ? opts.rng() : Math.random();
  const r = Number.isFinite(rawRand) ? Math.min(1, Math.max(0, rawRand)) : 0.5;
  return Math.round(half + r * half);
}

export interface MobileHeartbeatConfig {
  pongWaitMs?: number;
  maxMissedPongs?: number;
  sendPing: () => boolean;
  onDead: () => void;
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
}

export interface MobileHeartbeatController {
  ping: () => void;
  /** Single-shot fast liveness probe used right after foreground resume to catch half-open sockets quickly. */
  probeFast: (waitMs: number) => void;
  onInboundActivity: () => void;
  clearPending: () => void;
  reset: () => void;
  getMissedPongs: () => number;
}

/**
 * Adaptive multi-miss mobile heartbeat controller:
 * - ANY inbound frame (`pong`, `stream_event`, `rpc_result`, `agents`, ...) proves the TCP link
 *   is alive, cancelling any pending pong timeout and resetting `missedPongs = 0`.
 * - A single slow/dropped pong on 4G/5G immediately fires a retry probe instead of killing the
 *   entire socket; only `maxMissedPongs` (default 2) consecutive unanswered probes declare dead.
 */
export function createMobileHeartbeatPolicy(cfg: MobileHeartbeatConfig): MobileHeartbeatController {
  const pongWaitMs = Math.max(1_000, cfg.pongWaitMs ?? 9_000);
  const maxMissedPongs = Math.max(1, cfg.maxMissedPongs ?? 2);
  const setTimer = cfg.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = cfg.clearTimeoutFn ?? ((id) => clearTimeout(id));

  let pongTimer: ReturnType<typeof setTimeout> | null = null;
  let missedPongs = 0;

  const clearPending = () => {
    if (pongTimer !== null) {
      clearTimer(pongTimer);
      pongTimer = null;
    }
  };

  const reset = () => {
    clearPending();
    missedPongs = 0;
  };

  const onInboundActivity = () => {
    clearPending();
    missedPongs = 0;
  };

  const ping = () => {
    if (pongTimer !== null) return;
    if (!cfg.sendPing()) return;
    pongTimer = setTimer(() => {
      pongTimer = null;
      missedPongs += 1;
      if (missedPongs < maxMissedPongs) {
        ping();
        return;
      }
      missedPongs = 0;
      cfg.onDead();
    }, pongWaitMs);
  };

  const probeFast = (waitMs: number) => {
    const hadInFlightProbe = pongTimer !== null;
    clearPending();
    missedPongs = 0;
    // Reuse an already in-flight ping by tightening its deadline instead of emitting a duplicate ping frame.
    if (!hadInFlightProbe && !cfg.sendPing()) {
      cfg.onDead();
      return;
    }
    const boundedWaitMs = Math.max(250, Math.round(waitMs));
    pongTimer = setTimer(() => {
      pongTimer = null;
      missedPongs = 0;
      cfg.onDead();
    }, boundedWaitMs);
  };

  return {
    ping,
    probeFast,
    onInboundActivity,
    clearPending,
    reset,
    getMissedPongs: () => missedPongs,
  };
}

function directAddrPriority(addr: string, lastGoodAddr: string | null | undefined): number {
  const h = addr.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (lastGoodAddr && h === lastGoodAddr.trim().toLowerCase().replace(/^\[|\]$/g, "")) return 0;
  if (h === "127.0.0.1" || h === "::1" || h === "localhost") return 1;
  // Private RFC1918 LAN IPv4 (fastest local Wi-Fi direct link)
  if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return 2;
  // Tailscale CGNAT IPv4 / ULA IPv6
  const m = /^100\.(\d+)\.\d+\.\d+$/.exec(h);
  if (m && Number(m[1]) >= 64 && Number(m[1]) <= 127) return 3;
  if (h.startsWith("fd7a:115c:a1e0:")) return 4;
  // Link-local IPv6 last (frequently fails on iOS/Android without scope id)
  if (h.startsWith("fe80:")) return 9;
  return 5;
}

/** Orders direct offer addresses with last-known-good first, then LAN -> Tailscale -> fallbacks. */
export function orderDirectOfferAddrs(
  addrs: readonly string[],
  lastGoodAddr?: string | null,
): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const raw of addrs) {
    const clean = raw.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    unique.push(clean);
  }
  return unique.sort((a, b) => directAddrPriority(a, lastGoodAddr) - directAddrPriority(b, lastGoodAddr));
}

export const MOBILE_COALESCED_READ_METHODS: ReadonlySet<string> = new Set([
  "agents.list",
  "spaces.list",
  "host.info",
  "portal.list",
  "browser.status",
  "session.events",
  "session.children",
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

function stableReadKey(to: string, method: string, params: unknown): string {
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

/** Single-flight coalescer for mobile read-only RPCs so weak 4G/5G never floods duplicate reads. */
export function createMobileReadCoalescer() {
  const inflight = new Map<string, Promise<unknown>>();

  function run<T>(to: string, method: string, params: unknown, exec: () => Promise<T>): Promise<T> {
    if (!MOBILE_COALESCED_READ_METHODS.has(method)) return exec();
    const key = stableReadKey(to, method, params);
    const pending = inflight.get(key);
    if (pending) return pending as Promise<T>;
    const p = exec().finally(() => {
      if (inflight.get(key) === p) inflight.delete(key);
    });
    inflight.set(key, p);
    return p;
  }

  return {
    run,
    inflightCount: () => inflight.size,
  };
}

export const MOBILE_SAFE_RETRY_METHODS: ReadonlySet<string> = new Set([
  "agents.list",
  "spaces.list",
  "host.info",
  "terminal.read",
  "session.events",
  "session.children",
  "sessions.list",
  "sessions.search",
  "sessions.read",
  "sessions.usage",
  "harness.icons",
  "herdr.layout",
  "folders.list",
  "files.list",
  "files.read",
  "files.readChunk",
  "portal.list",
  "portal.frame",
  "browser.status",
  "browser.net",
  "restore.list",
  "agent.seen",
  "agent.ports", "agent.runtime", "agent.process.detail", "palette.search",
  "agent.models",
  "agent.usage",
  "host.quotas",
  "host.usage",
  "agent.commands",
]);

/** True only for strictly idempotent read RPCs interrupted by a transient network/timeout error. */
export function isTransientRetryableRpc(
  method: string,
  err: { code?: string } | null | undefined,
): boolean {
  if (!MOBILE_SAFE_RETRY_METHODS.has(method)) return false;
  const code = err?.code;
  return code === "offline" || code === "timeout";
}
