import type { HcTerminal } from "./hc.ts";

/**
 * Bounded backoff delays (ms) for retrying auto-recovery after transient reboot / `hc`-restart PTY races.
 * Matches `herdr-core`'s post-reboot shell re-spawn settle window and caps total retry span (4.5s) well
 * below `ABANDONED_SHELL_RETIRE_MS` (60s) so retries converge rapidly and never loop indefinitely.
 */
export const TRANSIENT_RECOVERY_RETRY_DELAYS_MS: readonly number[] = [1_500, 3_000];

/** Pre-send foreground race error emitted by `HcAdapter.sendShell` before writing PTY bytes. */
export const SHELL_FOREGROUND_CHANGED_MSG = "shell foreground changed";

export type PreparedLaunch<TEntry, TTier extends string> =
  | {
      kind: "modeA";
      entry: TEntry;
      tier: TTier;
      genKey: string;
      prevResumeKey?: string;
      initial: HcTerminal;
      lockKeys: string[];
      rootKey?: string;
      entryCanonId?: string;
      cmd: string;
      resolveMs: number;
      verifyMs: number;
    }
  | {
      kind: "modeB";
      entry: TEntry;
      tier: TTier;
      respawnKey: string;
      lockKeys: string[];
      rootKey?: string;
      entryCanonId?: string;
      resolved: { argv: string[]; cwd?: string };
      resolveMs: number;
      verifyMs: number;
    };

/**
 * Returns true only when `sendShell` failed strictly BEFORE any PTY bytes were written.
 * Checking `beforeSend === true` prevents double-sending after a partial write.
 */
export function isPreSendShellChangedError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { message?: unknown; beforeSend?: unknown };
  return e.beforeSend === true && e.message === SHELL_FOREGROUND_CHANGED_MSG;
}

/**
 * Rolls back a speculatively persisted `lastResumeKey` only if `sendToTerminal` aborted
 * strictly before writing any bytes to the shell PTY.
 */
export function rollbackPreSendModeAFailure(
  entry: { lastResumeKey?: string },
  genKey: string,
  prevResumeKey: string | undefined,
  err: unknown,
): boolean {
  if (!isPreSendShellChangedError(err)) return false;
  if (entry.lastResumeKey !== genKey) return false;
  if (prevResumeKey === undefined) delete entry.lastResumeKey;
  else entry.lastResumeKey = prevResumeKey;
  return true;
}

/**
 * Returns true iff a Mode-A wave verification skip reflects a transient bare-shell
 * PID/generation race (not recovery disabled, entry dismissed/exited, mode switch,
 * or a finished terminal) that warrants a bounded retry pass.
 */
export function isTransientModeAShellRace(opts: {
  recoveryEnabled: boolean;
  entryStillTracked: boolean;
  exitedToShellAt: number | undefined;
  tier: string;
  autoResumeMode: string | undefined;
  launchKind: "modeA" | "modeB";
  initial: HcTerminal | undefined;
  current: HcTerminal | undefined;
}): boolean {
  if (!opts.recoveryEnabled || !opts.entryStillTracked || opts.exitedToShellAt != null) return false;
  if (opts.tier === "background" && opts.autoResumeMode === "working_only") return false;
  if (opts.launchKind !== "modeA" || !opts.initial) return false;
  if (opts.current?.state === "finished") return false;
  return (
    !opts.current ||
    opts.current.pid !== opts.initial.pid ||
    opts.current.created_ms !== opts.initial.created_ms
  );
}

/**
 * Per-pass transient skip accumulator bound to a `TransientRecoveryRetry` controller.
 * Preserves transiently skipped `working` addresses in `bootWorkingAddrs` across scheduled retries
 * so `working_only` mode and auto-continuation are never lost when a working shell races on pass 1.
 */
export interface TransientPassTracker {
  readonly count: number;
  noteSkip(address: string, tier: string): void;
  finish(
    rebooted: boolean,
    bootWorkingAddrs: Set<string>,
    entries: Record<string, { exitedToShellAt?: number } | undefined>,
  ): number | null;
}

/**
 * Bounded retry state for transient reboot/hc-restart races (`replaced`, bare-shell
 * `changed`, and pre-send `shell foreground changed`). Preserves the 24h reboot age
 * window across retries without holding `previousBootBucket`/`previousBootId` stale.
 */
export class TransientRecoveryRetry {
  private attempts = 0;
  private preserveReboot = false;
  private readonly delays: readonly number[];

  constructor(delays: readonly number[] = TRANSIENT_RECOVERY_RETRY_DELAYS_MS) {
    this.delays = delays;
  }

  getAttempts(): number {
    return this.attempts;
  }

  isRebootHintActive(): boolean {
    return this.preserveReboot;
  }

  beginPass(): TransientPassTracker {
    let transientSkips = 0;
    const workingAddrs = new Set<string>();
    return {
      get count() {
        return transientSkips;
      },
      noteSkip: (address: string, tier: string) => {
        transientSkips += 1;
        if (tier === "working") workingAddrs.add(address);
      },
      finish: (rebooted, bootWorkingAddrs, entries) => {
        const delayMs = this.recordPass({ transientSkips, rebooted });
        if (delayMs !== null) {
          for (const addr of workingAddrs) {
            const entry = entries[addr];
            if (entry && entry.exitedToShellAt == null) bootWorkingAddrs.add(addr);
          }
        }
        return delayMs;
      },
    };
  }

  recordPass(opts: { transientSkips: number; rebooted: boolean }): number | null {
    if (opts.transientSkips > 0 && this.attempts < this.delays.length) {
      const delay = this.delays[this.attempts]!;
      this.attempts += 1;
      this.preserveReboot = this.preserveReboot || opts.rebooted;
      return delay;
    }
    this.reset();
    return null;
  }

  reset(): void {
    this.attempts = 0;
    this.preserveReboot = false;
  }
}
