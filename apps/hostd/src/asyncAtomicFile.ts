import { chmod, mkdir, open, rename, unlink } from "node:fs/promises";
import { chmodSync, closeSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Writes UTF-8 content atomically using `fs/promises` without blocking the Node.js event loop
 * on synchronous `fsyncSync`. Checks `shouldCommit()` immediately before `rename` so a stale
 * async write superseded by `bumpGeneration()` cleans up its temp file and never overwrites newer state.
 */
export async function writeAtomicFileAsync(
  targetPath: string,
  content: string,
  shouldCommit?: () => boolean,
): Promise<boolean> {
  await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
  const tmp = `${targetPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(tmp, "w", 0o600);
    await handle.writeFile(content, "utf8");
    await handle.close();
    handle = null;
    if (shouldCommit && !shouldCommit()) {
      try {
        await unlink(tmp);
      } catch {
        // ignore cleanup error
      }
      return false;
    }
    await rename(tmp, targetPath);
    try {
      await chmod(targetPath, 0o600);
    } catch {
      // ignore on Windows / restricted FS
    }
    return true;
  } catch (err) {
    if (handle !== null) {
      try {
        await handle.close();
      } catch {
        // ignore close error
      }
    }
    try {
      await unlink(tmp);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/**
 * Synchronous atomic write used only for explicit shutdown/test flushes (`stop()` / `flushSave(true)`).
 * Omits synchronous `fsyncSync` so even shutdown flushes avoid multi-second APFS stalls under heavy swap.
 */
export function writeAtomicFileSyncNoFsync(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
  const tmp = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  let fd: number | null = null;
  try {
    fd = openSync(tmp, "w", 0o600);
    writeFileSync(fd, content, "utf8");
    closeSync(fd);
    fd = null;
    renameSync(tmp, targetPath);
    try {
      chmodSync(targetPath, 0o600);
    } catch {
      // ignore on Windows / restricted FS
    }
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
    try {
      unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export interface CoalescedWriteOutcome {
  committed: boolean;
  superseded?: boolean;
  error?: Error;
}

export interface CoalescedWriteJob {
  content: string;
  backupPath?: string;
  onSuccess?: () => void;
  onError?: (err: Error) => void;
  onSettled?: (outcome: CoalescedWriteOutcome) => void;
}

interface QueuedWaiter {
  resolve: (outcome: CoalescedWriteOutcome) => void;
  onSuccess?: () => void;
  onError?: (err: Error) => void;
  onSettled?: (outcome: CoalescedWriteOutcome) => void;
}

function settleWaiters(waiters: QueuedWaiter[], outcome: CoalescedWriteOutcome): void {
  for (const w of waiters) {
    if (outcome.committed) w.onSuccess?.();
    else if (outcome.error) w.onError?.(outcome.error);
    w.onSettled?.(outcome);
    w.resolve(outcome);
  }
}

/**
 * Single-flight coalesced asynchronous file writer.
 * - At most one `fs/promises` atomic write executes at a time.
 * - Bursts arriving while a write is in flight collapse into a single trailing write carrying the
 *   newest snapshot, and EVERY superseded/coalesced waiter is guaranteed to settle cleanly (zero
 *   hanging promises on coalescing or `bumpGeneration()`).
 */
export class SingleFlightAtomicFileWriter {
  private readonly targetPath: string;
  private inFlight: Promise<void> | null = null;
  private inFlightWaiters: QueuedWaiter[] = [];
  private pending: { content: string; backupPath?: string } | null = null;
  private pendingWaiters: QueuedWaiter[] = [];
  private generation = 0;

  constructor(targetPath: string) {
    this.targetPath = targetPath;
  }

  /**
   * Advances the generation so any stale in-flight or queued async write cannot overwrite a newer
   * sync write, and immediately settles all superseded waiters with `{ committed: false, superseded: true }`.
   */
  bumpGeneration(): void {
    this.generation += 1;
    this.pending = null;
    const dropped = [...this.inFlightWaiters, ...this.pendingWaiters];
    this.inFlightWaiters = [];
    this.pendingWaiters = [];
    if (dropped.length > 0) {
      settleWaiters(dropped, { committed: false, superseded: true });
    }
  }

  enqueue(job: CoalescedWriteJob): Promise<CoalescedWriteOutcome> {
    return new Promise<CoalescedWriteOutcome>((resolve) => {
      this.pending = { content: job.content, backupPath: job.backupPath };
      this.pendingWaiters.push({
        resolve,
        onSuccess: job.onSuccess,
        onError: job.onError,
        onSettled: job.onSettled,
      });
      if (!this.inFlight) {
        this.inFlight = this.drain().finally(() => {
          this.inFlight = null;
        });
      }
    });
  }

  async waitIdle(): Promise<void> {
    if (this.inFlight) await this.inFlight;
  }

  isBusy(): boolean {
    return this.inFlight !== null || this.pending !== null;
  }

  private async drain(): Promise<void> {
    while (this.pending) {
      const job = this.pending;
      const waiters = this.pendingWaiters;
      this.pending = null;
      this.pendingWaiters = [];
      this.inFlightWaiters = waiters;
      const gen = this.generation;
      const isCurrent = () => gen === this.generation;

      try {
        if (!isCurrent()) {
          if (this.inFlightWaiters === waiters) this.inFlightWaiters = [];
          settleWaiters(waiters, { committed: false, superseded: true });
          continue;
        }
        const committed = await writeAtomicFileAsync(this.targetPath, job.content, isCurrent);
        if (!committed || !isCurrent()) {
          if (this.inFlightWaiters === waiters) {
            this.inFlightWaiters = [];
            settleWaiters(waiters, { committed: false, superseded: true });
          }
          continue;
        }
        if (job.backupPath) {
          try {
            await writeAtomicFileAsync(job.backupPath, job.content, isCurrent);
          } catch {
            // Best-effort backup; never fail primary persistence when disk is nearly full.
          }
        }
        if (this.inFlightWaiters === waiters) {
          this.inFlightWaiters = [];
          settleWaiters(waiters, isCurrent() ? { committed: true } : { committed: false, superseded: true });
        }
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        if (this.inFlightWaiters === waiters) {
          this.inFlightWaiters = [];
          settleWaiters(waiters, isCurrent() ? { committed: false, error } : { committed: false, superseded: true });
        }
      }
    }
  }
}
