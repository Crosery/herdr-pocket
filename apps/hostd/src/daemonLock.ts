import { closeSync, constants as fsConstants, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, unlinkSync, writeSync } from "node:fs";
import { dirname } from "node:path";

/** Grace window (ms) before treating an empty/corrupt lock file as stale (prevents racing a fresh creator). */
export const DAEMON_LOCK_CORRUPT_GRACE_MS = 2_000;
const DAEMON_LOCK_MAX_ATTEMPTS = 6;

export interface DaemonLockRecord {
  pid: number;
  startedAt: number;
}

export interface DaemonLockHandle {
  lockPath: string;
  pid: number;
  release: () => void;
}

export type DaemonLockResult =
  | { acquired: true; handle: DaemonLockHandle; reclaimedStalePid?: number }
  | { acquired: false; holderPid: number | null };

export interface DaemonLockOptions {
  pid?: number;
  now?: () => number;
  isPidAlive?: (pid: number) => boolean;
  /** Test-only hook invoked after inspecting a stale lock and immediately before attempting atomic reclaim. */
  onBeforeReclaim?: () => void;
}

/**
 * OS-level process liveness check (`kill(pid, 0)`).
 * Returns `true` for a busy/lagging daemon whose control socket RPC would time out,
 * and `false` only when the kernel reports `ESRCH` (process no longer exists).
 */
export function isOsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EPERM") return true;
    return false;
  }
}

function readLockRecord(lockPath: string): DaemonLockRecord | null {
  try {
    const raw = readFileSync(lockPath, "utf8").trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DaemonLockRecord>;
    if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      return {
        pid: parsed.pid,
        startedAt: typeof parsed.startedAt === "number" && Number.isFinite(parsed.startedAt) ? parsed.startedAt : 0,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function tryCreateExclusiveLock(filePath: string, pid: number, startedAt: number): boolean {
  try {
    const fd = openSync(
      filePath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      0o600,
    );
    try {
      writeSync(fd, `${JSON.stringify({ pid, startedAt })}\n`, null, "utf8");
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") return false;
    throw err;
  }
}

function isStaleOrCorruptExpired(
  lockPath: string,
  myPid: number,
  now: () => number,
  aliveCheck: (pid: number) => boolean,
): { stale: boolean; stalePid?: number; livePid?: number | null } {
  const rec = readLockRecord(lockPath);
  if (rec) {
    if (rec.pid === myPid || aliveCheck(rec.pid)) {
      return { stale: false, livePid: rec.pid };
    }
    return { stale: true, stalePid: rec.pid };
  }
  try {
    const st = statSync(lockPath);
    const ageMs = Math.max(0, now() - st.mtimeMs);
    if (ageMs < DAEMON_LOCK_CORRUPT_GRACE_MS) {
      return { stale: false, livePid: null };
    }
    return { stale: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { stale: false, livePid: null };
    }
    return { stale: false, livePid: null };
  }
}

/**
 * Serializes stale-lock cleanup via an independent atomic `${lockPath}.reclaim` file (`O_CREAT | O_EXCL`),
 * re-checking `lockPath` AFTER acquiring the reclaim mutex so concurrent contenders can NEVER unlink
 * a live lock freshly acquired by another process (zero TOCTOU).
 */
function tryAtomicReclaimStaleLock(
  lockPath: string,
  myPid: number,
  now: () => number,
  aliveCheck: (pid: number) => boolean,
): { unlinked: boolean; stalePid?: number; liveHolderPid?: number | null } {
  const reclaimPath = `${lockPath}.reclaim`;
  let acquiredReclaim = tryCreateExclusiveLock(reclaimPath, myPid, now());
  if (!acquiredReclaim) {
    const reclaimState = isStaleOrCorruptExpired(reclaimPath, myPid, now, aliveCheck);
    if (reclaimState.stale) {
      try {
        unlinkSync(reclaimPath);
      } catch {
        // another contender removed it
      }
      acquiredReclaim = tryCreateExclusiveLock(reclaimPath, myPid, now());
    }
  }
  if (!acquiredReclaim) {
    return { unlinked: false };
  }

  try {
    // Re-read & re-verify under the exclusive reclaim mutex before unlinking.
    const recheck = isStaleOrCorruptExpired(lockPath, myPid, now, aliveCheck);
    if (!recheck.stale) {
      return { unlinked: false, liveHolderPid: recheck.livePid };
    }
    try {
      unlinkSync(lockPath);
      return { unlinked: true, stalePid: recheck.stalePid };
    } catch {
      return { unlinked: false };
    }
  } finally {
    try {
      const cur = readLockRecord(reclaimPath);
      if (!cur || cur.pid === myPid) unlinkSync(reclaimPath);
    } catch {
      // ignore cleanup race
    }
  }
}

/**
 * Atomically acquires an OS-level exclusive singleton lock (`O_CREAT | O_EXCL`) with PID liveness
 * verification and race-free stale-lock self-healing.
 *
 * Unlike `CONTROL_SOCKET` RPC probing, this never misclassifies a temporarily overloaded/frozen
 * `hostd` process as dead and therefore eliminates spurious `CONTROL_SOCKET` deletion and dual-daemon
 * `4000 (replaced)` kick loops.
 */
export function acquireDaemonLock(lockPath: string, opts?: DaemonLockOptions): DaemonLockResult {
  const myPid = opts?.pid ?? process.pid;
  const now = opts?.now ?? (() => Date.now());
  const aliveCheck = opts?.isPidAlive ?? isOsPidAlive;

  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  let reclaimedStalePid: number | undefined;

  for (let attempt = 0; attempt < DAEMON_LOCK_MAX_ATTEMPTS; attempt += 1) {
    if (tryCreateExclusiveLock(lockPath, myPid, now())) {
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        try {
          const cur = readLockRecord(lockPath);
          if (cur && cur.pid !== myPid) return;
          unlinkSync(lockPath);
        } catch {
          // already removed
        }
      };

      return {
        acquired: true,
        handle: { lockPath, pid: myPid, release },
        ...(reclaimedStalePid !== undefined ? { reclaimedStalePid } : {}),
      };
    }

    const inspect = isStaleOrCorruptExpired(lockPath, myPid, now, aliveCheck);
    if (!inspect.stale) {
      if (inspect.livePid !== undefined && inspect.livePid !== null) {
        return { acquired: false, holderPid: inspect.livePid };
      }
      // File may have vanished mid-check or be inside fresh creation grace: check once more.
      try {
        statSync(lockPath);
        return { acquired: false, holderPid: null };
      } catch {
        continue;
      }
    }

    opts?.onBeforeReclaim?.();
    const reclaim = tryAtomicReclaimStaleLock(lockPath, myPid, now, aliveCheck);
    if (reclaim.liveHolderPid !== undefined && reclaim.liveHolderPid !== null) {
      return { acquired: false, holderPid: reclaim.liveHolderPid };
    }
    if (reclaim.unlinked && reclaim.stalePid !== undefined) {
      reclaimedStalePid = reclaim.stalePid;
    }
  }

  const finalRec = readLockRecord(lockPath);
  return { acquired: false, holderPid: finalRec?.pid ?? null };
}

/** Acquires the singleton daemon lock, checks for a legacy running daemon socket, and clears stale sockets safely. */
export async function acquireSingletonDaemonLock(opts: {
  lockPath: string;
  controlSocket: string;
  isWindows: boolean;
  probeControl: () => Promise<unknown>;
  onConflict: (message: string) => never;
}): Promise<DaemonLockHandle> {
  const lockRes = acquireDaemonLock(opts.lockPath);
  if (!lockRes.acquired) {
    opts.onConflict(`hrp (herdr-pocket) is already running on this computer${lockRes.holderPid ? ` (pid ${lockRes.holderPid})` : ""}.`);
  }
  if (opts.isWindows || existsSync(opts.controlSocket)) {
    const alive = await opts.probeControl().catch(() => null);
    if (alive) {
      lockRes.handle.release();
      opts.onConflict("hrp (herdr-pocket) is already running on this computer.");
    }
    if (!opts.isWindows) rmSync(opts.controlSocket, { force: true });
  }
  return lockRes.handle;
}
