/**
 * Single Source of Truth for verifying whether a live `hc` / `herdr` target agent
 * accepts programmatic input (`agent.operatorMessage`, `agent.peerMessage`, steer).
 *
 * Shift Left Layer 1 Invariant:
 * - Blocking checks trust ONLY the calibrated `live` Agent state (`live.status`,
 *   `live.interaction`, `live.subscreen`) produced after screen-verified false-block
 *   demotion (e.g., Antigravity `ctx · reviewing` + idle `>` composer).
 * - NEVER re-queries raw `HcAdapter.status(terminal) === "blocked"`, which would
 *   bypass calibration and falsely reject idle reviewing terminals.
 * - Distinctly separates foreground PID/terminal change (`foreground agent changed`)
 *   from genuinely blocked interaction (`agent is blocked awaiting user interaction`).
 */
import type { Agent } from "@herdr-pocket/protocol";
import type { HcTerminal } from "./hc.ts";

export type HcTargetGuardReason = "blocked" | "unknown" | "foreground_changed";

export interface AssertHcTargetOptions {
  /** Optional error factory (e.g., wrapping into `RpcFailure("conflict", msg)`). */
  readonly makeError?: (reason: HcTargetGuardReason, message: string) => Error;
  /** Whether to enforce foreground PID equality on `hc` targets (default: `true`). */
  readonly requireForegroundPid?: boolean;
}

export const HC_TARGET_BLOCKED_MESSAGE = "agent is blocked awaiting user interaction";
export const HC_TARGET_UNKNOWN_MESSAGE = "agent status is unknown";
export const HC_TARGET_FOREGROUND_CHANGED_MESSAGE = "foreground agent changed";

function buildError(
  reason: HcTargetGuardReason,
  message: string,
  makeError?: (reason: HcTargetGuardReason, message: string) => Error,
): Error {
  return makeError ? makeError(reason, message) : new Error(message);
}

/**
 * Verifies a calibrated live `Agent` and its current `HcTerminal` snapshot can accept input.
 * Throws a descriptive error distinguishing blocked state vs foreground PID change.
 */
export function assertHcTargetAcceptsInput(
  live: Pick<Agent, "source" | "status" | "interaction" | "subscreen" | "programPid">,
  terminal: Pick<HcTerminal, "foreground"> | undefined,
  opts?: AssertHcTargetOptions,
): void {
  if (live.status === "blocked" || live.interaction || live.subscreen) {
    throw buildError("blocked", HC_TARGET_BLOCKED_MESSAGE, opts?.makeError);
  }
  if (live.status === "unknown") {
    throw buildError("unknown", HC_TARGET_UNKNOWN_MESSAGE, opts?.makeError);
  }
  if (live.source === "hc" && opts?.requireForegroundPid !== false) {
    if (!terminal || !live.programPid || terminal.foreground?.pid !== live.programPid) {
      throw buildError("foreground_changed", HC_TARGET_FOREGROUND_CHANGED_MESSAGE, opts?.makeError);
    }
  }
}
