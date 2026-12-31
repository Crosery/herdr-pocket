/**
 * Event-loop-stall and OS-sleep aware heartbeat guard for the `hostd <-> relay` WebSocket
 * and `hc connect` subscription watchdog.
 *
 * In Node/libuv, the `timers` phase executes before the `poll` phase (socket I/O). After a
 * heavy local CPU/event-loop stall or brief OS sleep, a `setInterval` heartbeat fires overdue
 * before pending TCP `pong` / inbound frames in the kernel receive buffer are processed.
 * Treating that locally overdue tick as a relay timeout causes self-inflicted `ws.terminate()`
 * disconnect storms across all connected viewers.
 *
 * This guard grants a strictly bounded number of overrun grace probes (`maxOverrunGraces`)
 * when a tick wakes up late (or during a measured critical event-loop stall), while still
 * terminating genuinely unresponsive relays immediately once `missedPongLimit` consecutive
 * normal-cadence pings go unanswered.
 */

/** Minimum extra delay (ms) beyond `heartbeatMs` before classifying a tick as a local timer overrun. */
export const HEARTBEAT_OVERRUN_MIN_EXTRA_MS = 1_000;
/** Maximum extra delay (ms) beyond `heartbeatMs` before classifying a tick as a local timer overrun. */
export const HEARTBEAT_OVERRUN_MAX_EXTRA_MS = 5_000;
/** Fraction of `heartbeatMs` used to derive the timer overrun margin (clamped between min and max). */
export const HEARTBEAT_OVERRUN_MARGIN_RATIO = 0.25;
/** Default consecutive unanswered pings required before terminating a silent relay connection. */
export const HEARTBEAT_MISSED_PONG_LIMIT = 2;
/** Maximum consecutive timer-overrun grace probes before allowing termination on a stuck socket. */
export const HEARTBEAT_MAX_OVERRUN_GRACES = 2;

export interface RelayHeartbeatGuardOptions {
  now?: () => number;
  missedPongLimit?: number;
  maxOverrunGraces?: number;
  overrunExtraMs?: number;
}

export interface RelayHeartbeatTickResult {
  action: "ping" | "terminate";
  overrun: boolean;
  elapsedMs: number;
  missedPongs: number;
  overrunGracesUsed: number;
}

/** Computes the overdue margin (ms) above `intervalMs` that proves local event-loop/sleep delay rather than normal timer jitter. */
export function computeTimerOverrunExtraMs(intervalMs: number): number {
  const scaled = Math.round(Math.max(0, intervalMs) * HEARTBEAT_OVERRUN_MARGIN_RATIO);
  return Math.max(HEARTBEAT_OVERRUN_MIN_EXTRA_MS, Math.min(HEARTBEAT_OVERRUN_MAX_EXTRA_MS, scaled));
}

/** Returns true when a periodic watchdog callback fired significantly overdue due to local lag or OS sleep. */
export function isPeriodicTimerOverrun(elapsedMs: number, intervalMs: number, extraMs?: number): boolean {
  const margin = extraMs ?? computeTimerOverrunExtraMs(intervalMs);
  return elapsedMs >= intervalMs + margin;
}

export class RelayHeartbeatGuard {
  private readonly heartbeatMs: number;
  private readonly now: () => number;
  private readonly missedPongLimit: number;
  private readonly maxOverrunGraces: number;
  private readonly overrunExtraMs: number;
  private missedPongs = 0;
  private overrunGracesUsed = 0;
  private lastTickAt: number;

  constructor(heartbeatMs: number, opts: RelayHeartbeatGuardOptions = {}) {
    this.heartbeatMs = Math.max(1, heartbeatMs);
    this.now = opts.now ?? Date.now;
    this.missedPongLimit = Math.max(1, Math.floor(opts.missedPongLimit ?? HEARTBEAT_MISSED_PONG_LIMIT));
    this.maxOverrunGraces = Math.max(0, Math.floor(opts.maxOverrunGraces ?? HEARTBEAT_MAX_OVERRUN_GRACES));
    this.overrunExtraMs = opts.overrunExtraMs ?? computeTimerOverrunExtraMs(this.heartbeatMs);
    this.lastTickAt = this.now();
  }

  /** Call whenever a WebSocket `pong` or inbound relay frame arrives. */
  onInbound(now?: number): void {
    this.missedPongs = 0;
    this.overrunGracesUsed = 0;
    if (typeof now === "number" && Number.isFinite(now)) {
      this.lastTickAt = Math.max(this.lastTickAt, now);
    }
  }

  /** Resets tick reference when the socket transitions to `open`. */
  onOpen(now?: number): void {
    this.missedPongs = 0;
    this.overrunGracesUsed = 0;
    this.lastTickAt = typeof now === "number" && Number.isFinite(now) ? now : this.now();
  }

  /** Evaluates one heartbeat interval tick and decides whether to probe (`ping`) or drop (`terminate`). */
  onTick(opts?: { now?: number; localStall?: boolean }): RelayHeartbeatTickResult {
    const t = typeof opts?.now === "number" && Number.isFinite(opts.now) ? opts.now : this.now();
    const elapsedMs = Math.max(0, t - this.lastTickAt);
    this.lastTickAt = t;
    const overrun = isPeriodicTimerOverrun(elapsedMs, this.heartbeatMs, this.overrunExtraMs) || Boolean(opts?.localStall);

    if (overrun) {
      if (this.overrunGracesUsed < this.maxOverrunGraces) {
        this.overrunGracesUsed += 1;
        // Preserve a single strike and probe freshly so libuv's `poll` phase can drain pending TCP pongs.
        this.missedPongs = Math.min(Math.max(1, this.missedPongs), Math.max(1, this.missedPongLimit - 1));
        return {
          action: "ping",
          overrun: true,
          elapsedMs,
          missedPongs: this.missedPongs,
          overrunGracesUsed: this.overrunGracesUsed,
        };
      }
      if (this.missedPongs >= 1) {
        return {
          action: "terminate",
          overrun: false,
          elapsedMs,
          missedPongs: this.missedPongs,
          overrunGracesUsed: this.overrunGracesUsed,
        };
      }
    }

    if (this.missedPongs >= this.missedPongLimit) {
      return {
        action: "terminate",
        overrun: false,
        elapsedMs,
        missedPongs: this.missedPongs,
        overrunGracesUsed: this.overrunGracesUsed,
      };
    }

    this.missedPongs += 1;
    return {
      action: "ping",
      overrun: false,
      elapsedMs,
      missedPongs: this.missedPongs,
      overrunGracesUsed: this.overrunGracesUsed,
    };
  }
}
