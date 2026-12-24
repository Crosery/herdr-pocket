import type { HcTerminal } from "./hc.ts";

/** Bounded backoff delays (ms) for retrying auto-recovery after transient PTY races. */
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
