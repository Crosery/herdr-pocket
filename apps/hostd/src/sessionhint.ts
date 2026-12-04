/**
 * The Uniflo session a running agent writes to, read from the process itself
 * rather than guessed from cwd and title:
 *
 * - Claude Code keeps `~/.claude/sessions/<pid>.json` with the live session id
 *   (it changes on /clear and /resume, the file follows). Some versions leave a
 *   stray `}` after the object when they rewrite it shorter, which strict
 *   parsers reject, so only the first object is read.
 * - A program started with `--resume <id>` / `--session-id <id>` names it on
 *   its command line (Claude Code, omp and others). Once `/clear` or `/new`
 *   resets the session, `markSessionReset()` suppresses that startup argv pin
 *   so it cannot pin the old session forever.
 */
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Parses the first JSON object in `s`, ignoring whatever follows it. */
export function firstJsonObject(s: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(s) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    /* fall through: trailing garbage */
  }
  let depth = 0;
  let inStr = false;
  let esc = false;
  const start = s.indexOf("{");
  if (start < 0) return undefined;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) {
      try {
        const parsed = JSON.parse(s.slice(start, i + 1)) as unknown;
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : undefined;
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

const ID = /^[0-9A-Za-z][0-9A-Za-z_-]{7,}$/;
const FLAGS = new Set(["--resume", "-r", "--session-id", "--session", "--continue-session"]);

/** Subcommands whose next word is a session id (`codex resume <id>`, `claude attach <short id>`). */
const SUBCOMMANDS = new Set(["resume", "attach"]);

/**
 * Session id named on a command line (`--resume <id>`, `--resume=<id>`,
 * `codex resume <id>`, `claude attach <id>`). May be a short prefix of the id.
 */
export function argvSessionId(argv: string[] | undefined): string | undefined {
  if (!argv?.length) return undefined;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    const eq = /^(--[\w-]+)=(.+)$/.exec(a);
    if (eq && FLAGS.has(eq[1]!) && ID.test(eq[2]!)) return eq[2];
    const next = argv[i + 1];
    if ((FLAGS.has(a) || (SUBCOMMANDS.has(a) && i === 1)) && next && ID.test(next)) return next;
  }
  return undefined;
}

interface ClaudePidCacheEntry {
  mtimeMs: number;
  size: number;
  ino: number;
  id: string;
}

interface IgnoredArgvPin {
  pid?: number;
  argvId?: string;
}

export interface SessionHintKeyOptions {
  agentKey?: string;
  ignoreArgvSessionPin?: boolean;
}

export class SessionHints {
  private cache = new Map<number, ClaudePidCacheEntry>();
  private ignoredArgvByAgent = new Map<string, IgnoredArgvPin>();
  private ignoredArgvByPid = new Map<number, string | undefined>();
  private home: string;
  constructor(home = homedir()) {
    this.home = home;
  }

  /** Forces the next `claudeSession(pid)` lookup to re-stat and re-read from disk. */
  invalidatePid(pid: number | undefined): void {
    if (pid) this.cache.delete(pid);
  }

  /**
   * Marks that an agent/process executed `/clear`, `/new`, `/reset`, or `/fresh`,
   * disabling stale startup `--resume <old>` argv pinning for that process lifetime.
   */
  markSessionReset(agentKey: string, pid?: number, argv?: string[]): void {
    const argvId = argvSessionId(argv);
    this.ignoredArgvByAgent.set(agentKey, { pid, argvId });
    if (pid) {
      this.ignoredArgvByPid.set(pid, argvId);
      this.cache.delete(pid);
    }
  }

  /** Clears a previously recorded argv-pin suppression for `agentKey`. */
  clearSessionReset(agentKey: string): void {
    const prev = this.ignoredArgvByAgent.get(agentKey);
    this.ignoredArgvByAgent.delete(agentKey);
    if (prev?.pid) this.ignoredArgvByPid.delete(prev.pid);
  }

  private isArgvPinIgnored(agentKey: string | undefined, pid: number | undefined, argvId: string | undefined): boolean {
    if (!argvId) return false;
    if (agentKey) {
      const rec = this.ignoredArgvByAgent.get(agentKey);
      if (rec) {
        // If a brand-new process replaced the old pid with a different argvId, lift suppression.
        if (rec.pid && pid && rec.pid !== pid && rec.argvId && rec.argvId !== argvId) {
          this.ignoredArgvByAgent.delete(agentKey);
        } else if (!rec.argvId || rec.argvId === argvId) {
          return true;
        }
      }
    }
    if (pid && this.ignoredArgvByPid.has(pid)) {
      const pinned = this.ignoredArgvByPid.get(pid);
      if (!pinned || pinned === argvId) return true;
    }
    return false;
  }

  /** Live Claude Code session id of process `pid`, from its registry file. */
  claudeSession(pid: number | undefined): string | undefined {
    if (!pid) return undefined;
    const file = join(this.home, ".claude", "sessions", `${pid}.json`);
    let mtimeMs: number;
    let size: number;
    let ino: number;
    try {
      const st = statSync(file);
      mtimeMs = st.mtimeMs;
      size = st.size;
      ino = st.ino;
    } catch {
      this.cache.delete(pid);
      return undefined;
    }
    const hit = this.cache.get(pid);
    if (hit && hit.mtimeMs === mtimeMs && hit.size === size && hit.ino === ino) return hit.id;
    let id: string | undefined;
    try {
      const j = firstJsonObject(readFileSync(file, "utf8"));
      // The file is keyed by pid, but pids get reused: trust it only for this process.
      if (j && (j.pid === undefined || j.pid === pid) && typeof j.sessionId === "string" && ID.test(j.sessionId)) {
        id = j.sessionId;
      }
    } catch {
      id = undefined;
    }
    // EB-12: never cache parse failures / mid-write truncation so the next read recovers immediately.
    if (id) {
      this.cache.set(pid, { mtimeMs, size, ino, id });
    } else {
      this.cache.delete(pid);
    }
    return id;
  }

  /**
   * Uniflo key (`<harness>:<id>`) for an agent, or undefined.
   * `harness` is the Uniflo harness id (claude, omp, codex…).
   */
  key(
    harness: string | undefined,
    argv: string[] | undefined,
    pid: number | undefined,
    opts?: SessionHintKeyOptions,
  ): string | undefined {
    if (!harness) return undefined;
    const liveClaude = harness === "claude" ? this.claudeSession(pid) : undefined;
    if (liveClaude) return `${harness}:${liveClaude}`;
    if (opts?.ignoreArgvSessionPin) return undefined;
    const argvId = argvSessionId(argv);
    if (!argvId || this.isArgvPinIgnored(opts?.agentKey, pid, argvId)) return undefined;
    return `${harness}:${argvId}`;
  }

  /** Drops entries of processes that are gone. */
  prune(live: Set<number>, liveAgentKeys?: Set<string>): void {
    for (const pid of this.cache.keys()) if (!live.has(pid)) this.cache.delete(pid);
    for (const pid of this.ignoredArgvByPid.keys()) if (!live.has(pid)) this.ignoredArgvByPid.delete(pid);
    for (const [agentKey, rec] of this.ignoredArgvByAgent.entries()) {
      const agentGone = liveAgentKeys ? !liveAgentKeys.has(agentKey) : false;
      const pidGone = typeof rec.pid === "number" && !live.has(rec.pid);
      if (agentGone || pidGone) this.ignoredArgvByAgent.delete(agentKey);
    }
  }
}
