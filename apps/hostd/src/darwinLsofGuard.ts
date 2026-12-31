/**
 * Minimum cooldown (ms) between consecutive non-forced macOS `lsof` FD probes.
 * Prevents high-load `publishNow()` bursts from launching back-to-back `lsof` sweeps
 * that amplify CPU/kernel lock contention.
 */
export const DARWIN_LSOF_MIN_COOLDOWN_MS = 1_500;

/**
 * Returns true when an empty `lsof` result (`entries.length === 0`) for a previously bound PID
 * should preserve its existing warm binding rather than wiping it to `undefined`.
 *
 * Under heavy macOS system load (`loadAverage > 100`), `lsof -nP -Fn -p <pids>` frequently
 * drops/skips busy PIDs without exiting non-zero. Wiping `prev.id` on an empty FD list caused
 * `3 <-> 12` binding flapping and continuous full `publish()` storms.
 */
export function shouldPreserveBoundFdOnEmptyLsofResult(
  prev: { harness: string; id?: string } | undefined,
  entriesLength: number,
  canonHarness: string,
): boolean {
  return entriesLength === 0 && Boolean(prev && prev.harness === canonHarness && prev.id);
}

/**
 * Lightweight cooldown gate for non-forced `refreshDarwinFdHints` invocations in `Host`.
 * Forced probes (e.g. explicit `/clear`, `/resume`, or `probeUnboundAgentsNow`) always bypass.
 */
export class DarwinLsofCooldownGate {
  private readonly minCooldownMs: number;
  private readonly nowFn: () => number;
  private lastCompletedAt = 0;

  constructor(minCooldownMs = DARWIN_LSOF_MIN_COOLDOWN_MS, nowFn: () => number = () => Date.now()) {
    this.minCooldownMs = minCooldownMs;
    this.nowFn = nowFn;
  }

  shouldDefer(force: boolean): boolean {
    if (force) return false;
    if (this.lastCompletedAt <= 0) return false;
    return this.nowFn() - this.lastCompletedAt < this.minCooldownMs;
  }

  markCompleted(): void {
    this.lastCompletedAt = this.nowFn();
  }
}
