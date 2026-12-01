/**
 * When each foreground program started, for session matching.
 *
 * A terminal can outlive many programs: open it, run agy, quit, run codex days later. Matching by
 * harness + folder only looks at sessions from the agent's own lifetime, and that lifetime used to
 * start when the terminal was opened. In a five-day-old terminal every codex session of the folder
 * from those five days qualified, two of them made the guess ambiguous, and the chat stayed empty.
 * The program's own start time narrows it to the session it is writing.
 *
 * `ps -o etime` (elapsed `[[dd-]hh:]mm:ss`) is read with `LC_ALL=C`, the same on macOS and Linux.
 * Windows has no `ps`: there the terminal's own start is used as before.
 */
import { execFile } from "node:child_process";

/** Elapsed time `[[dd-]hh:]mm:ss` from `ps -o etime` in milliseconds, or undefined. */
export function parseEtime(raw: string): number | undefined {
  const m = /^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s*$/.exec(raw);
  if (!m) return undefined;
  const [, d, h, min, s] = m;
  return (((Number(d ?? 0) * 24 + Number(h ?? 0)) * 60 + Number(min)) * 60 + Number(s)) * 1000;
}

/** `pid -> started (ms)` from `ps -o pid=,etime=` output read at `now`. */
export function parsePsStarts(out: string, now: number): Map<number, number> {
  const starts = new Map<number, number>();
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\S+)\s*$/.exec(line);
    if (!m) continue;
    const elapsed = parseEtime(m[2]!);
    if (elapsed !== undefined) starts.set(Number(m[1]), now - elapsed);
  }
  return starts;
}

type RunPs = (pids: number[]) => Promise<string>;

const runPs: RunPs = (pids) =>
  new Promise((resolve, reject) => {
    execFile(
      "ps",
      ["-o", "pid=,etime=", "-p", pids.join(",")],
      { env: { ...process.env, LC_ALL: "C" }, timeout: 5_000 },
      // ps exits 1 when some of the pids are gone; what it printed for the others still holds.
      (err, stdout) => (stdout || !err ? resolve(stdout ?? "") : reject(err)),
    );
  });

export class ProcessStarts {
  private known = new Map<number, number>();
  /** Pids asked about and not found (gone, or no ps): not asked again. */
  private missing = new Set<number>();
  private inFlight = false;
  private readonly supported: boolean;
  private readonly onLearned: () => void;
  private readonly ps: RunPs;

  constructor(onLearned: () => void, ps: RunPs = runPs, platform: NodeJS.Platform = process.platform) {
    this.onLearned = onLearned;
    this.ps = ps;
    this.supported = platform !== "win32";
  }

  /** Start time of `pid` if already known; unknown pids are looked up in the background (`onLearned` then). */
  get(pid: number | undefined): number | undefined {
    return pid ? this.known.get(pid) : undefined;
  }

  /** Looks up the live pids not seen yet and forgets the gone ones. */
  observe(live: Set<number>): void {
    for (const pid of this.known.keys()) if (!live.has(pid)) this.known.delete(pid);
    for (const pid of this.missing) if (!live.has(pid)) this.missing.delete(pid);
    if (!this.supported || this.inFlight) return;
    const ask = [...live].filter((p) => !this.known.has(p) && !this.missing.has(p));
    if (!ask.length) return;
    this.inFlight = true;
    void this.ps(ask)
      .then((out) => {
        const found = parsePsStarts(out, Date.now());
        for (const pid of ask) {
          const at = found.get(pid);
          if (at === undefined) this.missing.add(pid);
          else this.known.set(pid, at);
        }
        if (found.size) this.onLearned();
      })
      .catch(() => {
        for (const pid of ask) this.missing.add(pid);
      })
      .finally(() => {
        this.inFlight = false;
      });
  }
}
