/**
 * Pure weak-network resilience, adaptive heartbeat, median RTT & JS-stall filtering,
 * read coalescing & Happy-Eyeballs IP ordering helpers for mobile clients (`apps/mobile`).
 *
 * Zero React Native imports so Node unit tests and mutation testing can verify every edge case.
 */

/** Sliding window sample count for median Relay RTT smoothing. */
export const RTT_MEDIAN_WINDOW = 3;
/** Event-loop drift probe interval (ms) active only while a ping is in flight. */
export const JS_LOOP_DRIFT_PROBE_TICK_MS = 100;
/** Hard wall-clock ceiling (ms) for a single drift probe chain so orphaned timers can never leak indefinitely. */
export const JS_LOOP_DRIFT_PROBE_MAX_MS = 9_000;
/** Event-loop drift threshold (ms) above which a local JS main-thread stall is detected. */
export const JS_LOOP_STALL_DRIFT_THRESHOLD_MS = 500;
/** Delay (ms) after welcome/first snapshot hydration before firing baseline Relay RTT ping. */
export const BASELINE_PING_POST_HYDRATION_DELAY_MS = 120;
/** Minimum confirmation probe timeout (ms) granted by probeFast after a local JS main-thread freeze. */
export const PROBE_FAST_JS_STALL_CONFIRM_MS = 1_000;
/** Recency window (ms) for treating a just-observed local JS stall as relevant to probeFast. */
export const JS_STALL_RECENCY_WINDOW_MS = 5_000;
/** Upper bound (ms) clamped on reported network RTT samples. */
export const RTT_MAX_CLAMP_MS = 9_999;

export interface MobileRttTrackerConfig {
  windowSize?: number;
  stallDriftThresholdMs?: number;
  probeTickMs?: number;
  maxProbeDurationMs?: number;
  stallRecencyWindowMs?: number;
  now?: () => number;
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
}

export interface MobileRttSampleOutcome {
  accepted: boolean;
  stalled: boolean;
  rawRttMs: number;
  maxJsDriftMs: number;
  medianRttMs: number | null;
  needsFollowupPing: boolean;
}

export interface MobileRttTracker {
  onPingSent: (sentAt?: number) => void;
  onPongReceived: (echoedT: number) => MobileRttSampleOutcome;
  /** Cancels any in-flight ping drift probe without touching samples or setting `lastJsStallAt`. */
  cancelPendingPing: () => void;
  hasRecentJsStall: () => boolean;
  getMedianRttMs: () => number | null;
  getSamples: () => readonly number[];
  reset: () => void;
}

function computeMedian(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

/**
 * Tracks a sliding median of valid Relay RTT samples while running a lightweight local
 * JS event-loop drift probe during each in-flight ping. When a local JS main-thread freeze
 * inflates `Date.now() - echoedT`, the spike is excluded from `medianRttMs` and a single clean
 * follow-up ping is requested instead of polluting network latency UI.
 */
export function createMobileRttTracker(cfg?: MobileRttTrackerConfig): MobileRttTracker {
  const windowSize = Math.max(1, Math.floor(cfg?.windowSize ?? RTT_MEDIAN_WINDOW));
  const stallDriftThresholdMs = Math.max(50, cfg?.stallDriftThresholdMs ?? JS_LOOP_STALL_DRIFT_THRESHOLD_MS);
  const probeTickMs = Math.max(20, cfg?.probeTickMs ?? JS_LOOP_DRIFT_PROBE_TICK_MS);
  const maxProbeDurationMs = Math.max(probeTickMs, cfg?.maxProbeDurationMs ?? JS_LOOP_DRIFT_PROBE_MAX_MS);
  const stallRecencyWindowMs = Math.max(stallDriftThresholdMs, cfg?.stallRecencyWindowMs ?? JS_STALL_RECENCY_WINDOW_MS);
  const nowFn = cfg?.now ?? (() => Date.now());
  const setTimer = cfg?.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = cfg?.clearTimeoutFn ?? ((id) => clearTimeout(id));

  const samples: number[] = [];
  let driftTimer: ReturnType<typeof setTimeout> | null = null;
  let probeExpectedAt = 0;
  let probeStartedAt = 0;
  let maxObservedDriftMs = 0;
  let lastJsStallAt = 0;
  let followupPendingForStall = false;

  const stopDriftProbe = () => {
    if (driftTimer !== null) {
      clearTimer(driftTimer);
      driftTimer = null;
    }
    probeExpectedAt = 0;
    probeStartedAt = 0;
  };

  const armDriftProbe = () => {
    if (driftTimer !== null) {
      clearTimer(driftTimer);
      driftTimer = null;
    }
    const tickStart = nowFn();
    if (probeStartedAt > 0 && tickStart - probeStartedAt >= maxProbeDurationMs) {
      probeExpectedAt = 0;
      probeStartedAt = 0;
      return;
    }
    const expected = tickStart + probeTickMs;
    probeExpectedAt = expected;
    driftTimer = setTimer(() => {
      driftTimer = null;
      const tickNow = nowFn();
      const drift = Math.max(0, tickNow - expected);
      if (drift > maxObservedDriftMs) maxObservedDriftMs = drift;
      if (drift >= stallDriftThresholdMs) {
        lastJsStallAt = tickNow;
      }
      if (probeStartedAt > 0 && tickNow - probeStartedAt >= maxProbeDurationMs) {
        probeExpectedAt = 0;
        probeStartedAt = 0;
        return;
      }
      armDriftProbe();
    }, probeTickMs);
  };

  const onPingSent = (sentAt?: number) => {
    maxObservedDriftMs = 0;
    probeStartedAt = typeof sentAt === "number" && Number.isFinite(sentAt) ? sentAt : nowFn();
    armDriftProbe();
  };

  const cancelPendingPing = () => {
    stopDriftProbe();
    maxObservedDriftMs = 0;
  };

  const onPongReceived = (echoedT: number): MobileRttSampleOutcome => {
    const receivedAt = nowFn();
    const trailingDrift = probeExpectedAt > 0 ? Math.max(0, receivedAt - probeExpectedAt) : 0;
    stopDriftProbe();
    const effectiveDrift = Math.max(maxObservedDriftMs, trailingDrift);
    maxObservedDriftMs = 0;

    const rawRttMs = Math.max(0, Math.min(RTT_MAX_CLAMP_MS, Math.round(receivedAt - echoedT)));
    const stalled = effectiveDrift >= stallDriftThresholdMs && rawRttMs >= stallDriftThresholdMs;
    if (stalled) {
      lastJsStallAt = receivedAt;
      const needsFollowupPing = !followupPendingForStall;
      followupPendingForStall = true;
      return {
        accepted: false,
        stalled: true,
        rawRttMs,
        maxJsDriftMs: effectiveDrift,
        medianRttMs: computeMedian(samples),
        needsFollowupPing,
      };
    }

    followupPendingForStall = false;
    samples.push(rawRttMs);
    while (samples.length > windowSize) samples.shift();
    return {
      accepted: true,
      stalled: false,
      rawRttMs,
      maxJsDriftMs: effectiveDrift,
      medianRttMs: computeMedian(samples),
      needsFollowupPing: false,
    };
  };

  const hasRecentJsStall = () => {
    const cur = nowFn();
    if (probeExpectedAt > 0 && cur - probeExpectedAt >= stallDriftThresholdMs) {
      lastJsStallAt = cur;
      return true;
    }
    return lastJsStallAt > 0 && cur - lastJsStallAt <= stallRecencyWindowMs;
  };

  const reset = () => {
    stopDriftProbe();
    maxObservedDriftMs = 0;
    followupPendingForStall = false;
    lastJsStallAt = 0;
    samples.length = 0;
  };

  return {
    onPingSent,
    onPongReceived,
    cancelPendingPing,
    hasRecentJsStall,
    getMedianRttMs: () => computeMedian(samples),
    getSamples: () => [...samples],
    reset,
  };
}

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
  jsStallDriftThresholdMs?: number;
  hasRecentJsStall?: () => boolean;
  now?: () => number;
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
 * - `probeFast` detects local JS main-thread long freezes (timer overrun or recent event-loop stall)
 *   and grants 1 real short confirmation probe before killing a healthy WebSocket.
 */
export function createMobileHeartbeatPolicy(cfg: MobileHeartbeatConfig): MobileHeartbeatController {
  const pongWaitMs = Math.max(1_000, cfg.pongWaitMs ?? 9_000);
  const maxMissedPongs = Math.max(1, cfg.maxMissedPongs ?? 2);
  const jsStallThresholdMs = Math.max(50, cfg.jsStallDriftThresholdMs ?? JS_LOOP_STALL_DRIFT_THRESHOLD_MS);
  const nowFn = cfg.now ?? (() => Date.now());
  const setTimer = cfg.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = cfg.clearTimeoutFn ?? ((id) => clearTimeout(id));

  let pongTimer: ReturnType<typeof setTimeout> | null = null;
  let missedPongs = 0;
  let fastProbeConfirmedAfterStall = false;

  const clearPending = () => {
    if (pongTimer !== null) {
      clearTimer(pongTimer);
      pongTimer = null;
    }
  };

  const reset = () => {
    clearPending();
    missedPongs = 0;
    fastProbeConfirmedAfterStall = false;
  };

  const onInboundActivity = () => {
    clearPending();
    missedPongs = 0;
    fastProbeConfirmedAfterStall = false;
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
    fastProbeConfirmedAfterStall = false;
    // Reuse an already in-flight ping by tightening its deadline instead of emitting a duplicate ping frame.
    if (!hadInFlightProbe && !cfg.sendPing()) {
      cfg.onDead();
      return;
    }
    const boundedWaitMs = Math.max(250, Math.round(waitMs));
    const dueAt = nowFn() + boundedWaitMs;
    const armFastTimer = (timeoutMs: number, expectedDueAt: number) => {
      pongTimer = setTimer(() => {
        pongTimer = null;
        const firedAt = nowFn();
        const timerDriftMs = Math.max(0, firedAt - expectedDueAt);
        const jsStalled =
          timerDriftMs >= jsStallThresholdMs || Boolean(cfg.hasRecentJsStall?.());
        if (jsStalled && !fastProbeConfirmedAfterStall) {
          fastProbeConfirmedAfterStall = true;
          if (!cfg.sendPing()) {
            missedPongs = 0;
            cfg.onDead();
            return;
          }
          const confirmWaitMs = Math.max(PROBE_FAST_JS_STALL_CONFIRM_MS, boundedWaitMs);
          armFastTimer(confirmWaitMs, firedAt + confirmWaitMs);
          return;
        }
        missedPongs = 0;
        fastProbeConfirmedAfterStall = false;
        cfg.onDead();
      }, timeoutMs);
    };
    armFastTimer(boundedWaitMs, dueAt);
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
  "accounts.list",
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

  function fencedReadsForWrite(method: string): readonly string[] | null {
    if (method === "space.delete" || method === "space.create" || method === "space.rename" || method === "space.sync" || method === "herdr.command" || method === "herdr.doc.set") {
      return ["spaces.list", "agents.list"];
    }
    if (method === "agent.create" || method === "agent.close" || method === "agent.delete" || method === "agent.kill" || method === "terminal.kill" || method === "terminal.close" || method === "session.rewind" || method === "restore.resume") {
      return ["agents.list", "spaces.list", "session.children"];
    }
    if (method === "agent.setModel") return ["agent.models"];
    if (method === "accounts.switch" || method === "accounts.capture" || method === "accounts.remove" || method === "accounts.rename") {
      return ["accounts.list", "host.quotas"];
    }
    if (method === "browser.create" || method === "browser.close" || method === "browser.delete") return ["browser.status"];
    return null;
  }

  function evictHostMethods(to: string, methods: readonly string[]): void {
    for (let i = 0; i < methods.length; i++) {
      const prefix = `${to}\u0000${methods[i]}\u0000`;
      for (const k of inflight.keys()) {
        if (k.startsWith(prefix)) inflight.delete(k);
      }
    }
  }

  function run<T>(to: string, method: string, params: unknown, exec: () => Promise<T>): Promise<T> {
    if (!MOBILE_COALESCED_READ_METHODS.has(method)) {
      const fenced = fencedReadsForWrite(method);
      if (fenced) {
        evictHostMethods(to, fenced);
        return exec().finally(() => evictHostMethods(to, fenced));
      }
      return exec();
    }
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
  "accounts.list",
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
