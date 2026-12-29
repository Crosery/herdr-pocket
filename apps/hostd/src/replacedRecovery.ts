import { readFileSync } from "node:fs";
import { HOST_WS_CLOSE_REPLACED_CODE, type DirectLocalBootstrapFile } from "@herdr-pocket/protocol";

/**
 * Polite bounded recovery delays (ms) when Relay closes a daemon socket with `4000 (replaced)`
 * even though no competing live local `hostd` process owns `hostd-direct.json` (e.g., transient
 * reconnect race, stale half-open Relay socket after event-loop lag, or ephemeral takeover).
 */
export const REPLACED_RECOVERY_DELAYS_MS = [15_000, 30_000, 60_000] as const;

/** Lower jitter bound for polite `4000 (replaced)` recovery backoff so retries stay within `[85%, 100%]`. */
export const REPLACED_RECOVERY_JITTER_MIN = 0.85;

/** Minimum stable `welcome` duration (ms) before resetting the consecutive `4000 (replaced)` counter. */
export const REPLACED_STABLE_RESET_MS = 30_000;

export interface ReplacedEventInfo {
  reason: string;
  ownerPid?: number;
}

export type LocalBootstrapOwnerState =
  | { status: "unconfigured" }
  | { status: "missing_or_unreadable" }
  | { status: "self"; pid: number }
  | { status: "other_alive"; pid: number }
  | { status: "other_dead"; pid: number };

export type ReplacedCloseDecision =
  | { action: "stop"; owner: LocalBootstrapOwnerState; logMessage: string }
  | { action: "stop_and_exit"; owner: { status: "other_alive"; pid: number }; logMessage: string }
  | {
      action: "retry";
      owner: LocalBootstrapOwnerState;
      delayMs: number;
      nextConsecutiveReplaced: number;
      logMessage: string;
    };

export interface ReplacedDecisionInput {
  closeReason: string;
  bootstrapPath: string | null | undefined;
  consecutiveReplaced: number;
  selfPid?: number;
  isPidAlive?: (pid: number) => boolean;
  rng?: () => number;
  delaysMs?: readonly number[];
}

/**
 * Checks whether a local OS PID is currently alive using `process.kill(pid, 0)`.
 * `EPERM` means the process exists under another privilege context; `ESRCH` means gone.
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/**
 * Inspects `hostd-direct.json` (`localBootstrapPath`) to determine whether this process still
 * owns the local daemon singleton or whether a different live `hostd` PID has taken over.
 */
export function inspectLocalBootstrapOwner(
  bootstrapPath: string | null | undefined,
  selfPid = process.pid,
  isPidAlive: (pid: number) => boolean = isProcessAlive,
): LocalBootstrapOwnerState {
  if (!bootstrapPath) return { status: "unconfigured" };
  let parsed: Partial<DirectLocalBootstrapFile>;
  try {
    parsed = JSON.parse(readFileSync(bootstrapPath, "utf8")) as Partial<DirectLocalBootstrapFile>;
  } catch {
    return { status: "missing_or_unreadable" };
  }
  const pid = parsed?.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return { status: "missing_or_unreadable" };
  }
  if (pid === selfPid) return { status: "self", pid: selfPid };
  return isPidAlive(pid) ? { status: "other_alive", pid } : { status: "other_dead", pid };
}

/**
 * Computes a bounded jittered polite backoff delay from `REPLACED_RECOVERY_DELAYS_MS`
 * (`15s -> 30s -> 60s` max, with jitter inside `[85%, 100%]` of each step).
 */
export function computeReplacedBackoffMs(
  consecutiveReplaced: number,
  rng: () => number = Math.random,
  delaysMs: readonly number[] = REPLACED_RECOVERY_DELAYS_MS,
): number {
  const ladder = delaysMs.length > 0 ? delaysMs : REPLACED_RECOVERY_DELAYS_MS;
  const idx = Math.min(Math.max(0, Math.floor(consecutiveReplaced)), ladder.length - 1);
  const step = Math.max(1, ladder[idx]!);
  const raw = rng();
  const unit = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0.5;
  const factor = REPLACED_RECOVERY_JITTER_MIN + (1 - REPLACED_RECOVERY_JITTER_MIN) * unit;
  return Math.max(1, Math.round(step * factor));
}

/**
 * Pure decision function for Relay WebSocket close code `4000 (replaced)`:
 * - Unconfigured `bootstrapPath` (embedded/test hosts): stop immediately to preserve strict takeover contract.
 * - Another live local PID owns `hostd-direct.json`: stop AND signal process exit so no zombie holds port/socket.
 * - Otherwise (we still own `hostd-direct.json`, other PID is dead, or file missing): schedule polite bounded recovery.
 */
export function decideReplacedCloseAction(input: ReplacedDecisionInput): ReplacedCloseDecision {
  const reason = input.closeReason || "replaced";
  const owner = inspectLocalBootstrapOwner(input.bootstrapPath, input.selfPid, input.isPidAlive);
  if (owner.status === "unconfigured") {
    return {
      action: "stop",
      owner,
      logMessage: `relay closed socket with code ${HOST_WS_CLOSE_REPLACED_CODE} (${reason}): another hostd instance took over this device; stopping reconnect loop.`,
    };
  }
  if (owner.status === "other_alive") {
    return {
      action: "stop_and_exit",
      owner,
      logMessage: `relay closed socket with code ${HOST_WS_CLOSE_REPLACED_CODE} (${reason}): newer local hostd (pid ${owner.pid}) took over this device; stopping reconnect loop and exiting.`,
    };
  }
  const delayMs = computeReplacedBackoffMs(input.consecutiveReplaced, input.rng, input.delaysMs);
  const nextConsecutiveReplaced = input.consecutiveReplaced + 1;
  const ownerDetail =
    owner.status === "self"
      ? `this process (pid ${owner.pid}) still owns local bootstrap`
      : owner.status === "other_dead"
        ? `previous bootstrap owner pid ${owner.pid} is no longer alive`
        : "no competing live local hostd owns local bootstrap";
  return {
    action: "retry",
    owner,
    delayMs,
    nextConsecutiveReplaced,
    logMessage: `relay closed socket with code ${HOST_WS_CLOSE_REPLACED_CODE} (${reason}), but ${ownerDetail} (transient race or stale socket); scheduling polite recovery reconnect #${nextConsecutiveReplaced} in ${(delayMs / 1000).toFixed(1)}s.`,
  };
}

const WS_CONNECTING = 0;
const WS_OPEN = 1;

/**
 * Cleanly terminates a still-CONNECTING or still-OPEN previous Relay socket before opening a new one,
 * preventing `hostd` from self-racing into a `4000 (replaced)` close.
 */
export function detachPreviousRelaySocket(prev: { readyState: number; terminate: () => void } | null): void {
  if (!prev) return;
  if (prev.readyState === WS_CONNECTING || prev.readyState === WS_OPEN) {
    try {
      prev.terminate();
    } catch {
      // socket already tearing down
    }
  }
}

/**
 * Stateful tracker for `4000 (replaced)` recovery attempts and the 30s stable-welcome reset window.
 */
export class ReplacedRecoveryTracker {
  private consecutiveReplaced = 0;
  private stableTimer: NodeJS.Timeout | null = null;

  get attempts(): number {
    return this.consecutiveReplaced;
  }

  noteWelcomed(isCurrentSocket: () => boolean, stableResetMs = REPLACED_STABLE_RESET_MS): void {
    this.clearStableTimer();
    if (this.consecutiveReplaced === 0) return;
    const waitMs = Math.max(1, stableResetMs);
    this.stableTimer = setTimeout(() => {
      this.stableTimer = null;
      if (isCurrentSocket()) this.consecutiveReplaced = 0;
    }, waitMs);
    this.stableTimer.unref?.();
  }

  clearStableTimer(): void {
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
  }

  evaluateClose(input: Omit<ReplacedDecisionInput, "consecutiveReplaced">): ReplacedCloseDecision {
    this.clearStableTimer();
    const decision = decideReplacedCloseAction({ ...input, consecutiveReplaced: this.consecutiveReplaced });
    if (decision.action === "retry") {
      this.consecutiveReplaced = decision.nextConsecutiveReplaced;
    }
    return decision;
  }

  checkBeforeReconnect(
    bootstrapPath: string | null | undefined,
    selfPid = process.pid,
    isPidAlive: (pid: number) => boolean = isProcessAlive,
  ): LocalBootstrapOwnerState {
    return inspectLocalBootstrapOwner(bootstrapPath, selfPid, isPidAlive);
  }

  /**
   * Handles a `4000 (replaced)` Relay socket close end-to-end: logs the decision, either stops
   * (calling `onReplaced` when another live local PID owns `hostd-direct.json`) or schedules a
   * polite bounded recovery reconnect that re-verifies bootstrap ownership right before dialing.
   */
  handleClose(opts: {
    closeReason: string;
    bootstrapPath: string | null | undefined;
    isPidAlive?: (pid: number) => boolean;
    delaysMs?: readonly number[];
    isStopped: () => boolean;
    log: (msg: string) => void;
    stopHost: () => void;
    onReplaced?: (info: ReplacedEventInfo) => void;
    scheduleReconnect: (delayMs: number, fn: () => void) => void;
    reconnect: () => void;
  }): void {
    const reason = opts.closeReason || "replaced";
    const dec = this.evaluateClose({
      closeReason: opts.closeReason,
      bootstrapPath: opts.bootstrapPath,
      isPidAlive: opts.isPidAlive,
      delaysMs: opts.delaysMs,
    });
    opts.log(dec.logMessage);
    if (dec.action === "retry") {
      opts.scheduleReconnect(dec.delayMs, () => {
        if (opts.isStopped()) return;
        const owner = this.checkBeforeReconnect(opts.bootstrapPath, process.pid, opts.isPidAlive);
        if (owner.status === "other_alive") {
          opts.log(
            `aborting polite ${HOST_WS_CLOSE_REPLACED_CODE} recovery: newer local hostd (pid ${owner.pid}) now owns local bootstrap; stopping reconnect loop.`,
          );
          opts.stopHost();
          opts.onReplaced?.({ reason, ownerPid: owner.pid });
          return;
        }
        opts.reconnect();
      });
      return;
    }
    opts.stopHost();
    if (dec.action === "stop_and_exit") {
      opts.onReplaced?.({ reason, ownerPid: dec.owner.pid });
    }
  }
}
