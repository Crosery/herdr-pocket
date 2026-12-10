/**
 * The Uniflo session a running agent writes to, read from the process itself
 * rather than guessed from cwd and title:
 *
 * - Claude Code keeps `~/.claude/sessions/<pid>.json` with the live session id
 *   (it changes on /clear and /resume, the file follows). Some versions leave a
 *   stray `}` after the object when they rewrite it shorter, which strict
 *   parsers reject, so only the first object is read.
 * - On Linux, live `omp`, `codex`, and `claude` processes hold open file
 *   descriptors in `/proc/<pid>/fd` pointing at their active session lock or
 *   JSONL transcript (`~/.omp/run/session-owners/<id>.lock`,
 *   `~/.omp/agent/sessions/..._<id>.jsonl`, `~/.codex/sessions/..._<id>.jsonl`,
 *   `~/.claude/projects/.../<id>.jsonl`), allowing immediate binding even when
 *   launched interactively without `--resume` or after `/new` / `/resume`.
 * - A program started with `--resume <id>` / `--session-id <id>` names it on
 *   its command line (Claude Code, omp and others). Once `/clear` or `/new`
 *   resets the session, `markSessionReset()` suppresses that startup argv pin
 *   so it cannot pin the old session forever.
 */
import { execFile } from "node:child_process";
import { constants, existsSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { cleanTitle } from "./util.ts";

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
const CODEX_VALUE_FLAGS = new Set([
  "-c",
  "--config",
  "-m",
  "--model",
  "-C",
  "--cd",
  "-p",
  "--profile",
  "-s",
  "--sandbox",
  "-a",
  "--ask-for-approval",
  "-i",
  "--image",
  "--enable",
  "--disable",
  "--local-provider",
  "--add-dir",
  "--color",
]);
const CODEX_BOOL_FLAGS = new Set([
  "--full-auto",
  "--oss",
  "--search",
  "--yolo",
  "--dangerously-bypass-approvals-and-sandbox",
  "--no-alt-screen",
]);
const UUID_ONLY = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const SUFFIX_UUID_UNDERSCORE = /^.+_([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;
const SUFFIX_UUID_SEP = /^.+[_-]([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;
const ISO_TS_PREFIX_UNDERSCORE = /^\d{4}-\d{2}-\d{2}T[\d-]+Z_(.+)$/;
const CODEX_ROLLOUT_PREFIX = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}[_-](.+)$/;
const OMP_SESSION_DIR_SEG = /^\d{4}-\d{2}-\d{2}T[\d-]+Z_[0-9A-Za-z][0-9A-Za-z_-]{7,}$/;
const FILENAME_TS_RE = /(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})(?:-(\d{3}))?Z?/;
const DEFAULT_FD_CACHE_TTL_MS = 1_500;
const DEFAULT_FD_MISS_TTL_MS = 0;
const DEFAULT_DARWIN_FD_HIT_TTL_MS = 15_000;
const DEFAULT_DARWIN_FD_MISS_TTL_MS = 2_500;
const DARWIN_LSOF_TIMEOUT_MS = 4_000;
const DARWIN_LSOF_MAX_BUFFER = 8 * 1024 * 1024;
const MAX_FD_SCAN = 2048;
const MAX_LSOF_PATHS_PER_PID = 8_192;
const MAX_CODEX_INDEX_BYTES = 4 * 1024 * 1024;
const ANTIGRAVITY_CONVERSATION_DB_RE =
  /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.db(?:-(?:wal|shm))?$/;

/** Subcommands whose next word is a session id (`codex resume <id>`, `claude attach <short id>`). */
const SUBCOMMANDS = new Set(["resume", "attach"]);

function normalizeArgvHarness(harness: string | undefined, argv0: string | undefined): string | undefined {
  const fromArgv0 = argv0
    ? argv0.replace(/\\/g, "/").split("/").pop()?.replace(/\.(?:exe|cmd|bat)$/i, "")
    : undefined;
  const raw = (harness?.trim() || fromArgv0?.trim())?.toLowerCase();
  if (!raw) return undefined;
  if (raw === "codex") return "codex";
  if (raw === "opencode" || raw === "open-code" || raw === "opencode-cli") return "opencode";
  if (raw === "antigravity" || raw === "agy") return "antigravity";
  if (raw === "omp" || raw === "oh-my-pi") return "omp";
  return raw;
}

function skipCodexLeadingFlags(argv: readonly string[], startIdx: number): number {
  let idx = startIdx;
  while (idx < argv.length) {
    const tok = argv[idx]!;
    if (tok === "--") break;
    if (CODEX_VALUE_FLAGS.has(tok)) {
      idx += 2;
      continue;
    }
    if (CODEX_BOOL_FLAGS.has(tok)) {
      idx += 1;
      continue;
    }
    const eq = /^(--?[\w-]+)=/.exec(tok);
    if (eq && CODEX_VALUE_FLAGS.has(eq[1]!)) {
      idx += 1;
      continue;
    }
    break;
  }
  return idx;
}

/**
 * Session id named on a command line (`--resume <id>`, `--resume=<id>`,
 * `codex resume <id>`, `claude attach <id>`, `opencode -s <id>`). May be a short prefix of the id.
 */
export function argvSessionId(argv: readonly string[] | undefined, harness?: string): string | undefined {
  if (!argv?.length) return undefined;
  const effectiveHarness = normalizeArgvHarness(harness, argv[0]);
  // Recovery or user launches can place Codex global flags (`-c`, `--model`, `-C`, `-p`, `-s`, `-a`, …) before `resume`.
  let subcommandAt = 1;
  if (effectiveHarness === "codex") {
    subcommandAt = skipCodexLeadingFlags(argv, 1);
  }
  const isFlag = (flag: string) =>
    FLAGS.has(flag) ||
    (effectiveHarness === "antigravity" && flag === "--conversation") ||
    (effectiveHarness === "omp" && flag === "--restore") ||
    (effectiveHarness === "opencode" && flag === "-s");
  for (let i = subcommandAt; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") break;
    const eq = /^(--?[\w-]+)=(.+)$/.exec(a);
    if (eq && isFlag(eq[1]!) && ID.test(eq[2]!)) return eq[2];
    const next = argv[i + 1];
    if (isFlag(a) && next && ID.test(next)) return next;
    if (SUBCOMMANDS.has(a) && i === subcommandAt) {
      const targetIdx = effectiveHarness === "codex" ? skipCodexLeadingFlags(argv, i + 1) : i + 1;
      const cand = argv[targetIdx];
      if (cand && ID.test(cand)) return cand;
    }
  }
  return undefined;
}

type FdSupportedHarness = "omp" | "pi" | "codex" | "claude" | "antigravity";

interface FdSessionMatch {
  id: string;
  priority: number;
}

function normalizeFdHarness(harness: string | undefined): FdSupportedHarness | undefined {
  const h = harness?.trim().toLowerCase();
  if (h === "omp" || h === "oh-my-pi") return "omp";
  if (h === "pi" || h === "pi-mono" || h === "pi-coding-agent" || h === "pi-cli") return "pi";
  if (h === "codex") return "codex";
  if (h === "claude" || h === "claude-code") return "claude";
  if (h === "antigravity" || h === "agy") return "antigravity";
  return undefined;
}

export function isFdSupportedHarness(harness: string | undefined): boolean {
  return normalizeFdHarness(harness) !== undefined;
}

function findLastMarker(segs: string[], marker: readonly string[], minAfter: number): number {
  const lastStart = segs.length - minAfter - marker.length;
  for (let i = lastStart; i >= 0; i--) {
    let ok = true;
    for (let j = 0; j < marker.length; j++) {
      if (segs[i + j] !== marker[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  return -1;
}

function matchFdSessionPath(harness: string | undefined, targetPath: string | undefined): FdSessionMatch | undefined {
  const canon = normalizeFdHarness(harness);
  if (!canon || typeof targetPath !== "string" || !targetPath) return undefined;
  if (/[\0\r\n]/.test(targetPath) || targetPath.endsWith(" (deleted)")) return undefined;

  const norm = targetPath.replace(/\\/g, "/");
  let body: string;
  if (norm.startsWith("/")) body = norm.slice(1);
  else if (norm.startsWith("~/")) body = norm.slice(2);
  else if (/^[A-Za-z]:\//.test(norm)) body = norm.slice(3);
  else return undefined;

  if (!body || body.endsWith("/")) return undefined;
  const rawSegs = body.split("/");
  if (rawSegs.some((s) => s === "." || s === "..")) return undefined;
  const segs = rawSegs.filter((s) => s.length > 0);
  if (segs.length < 3) return undefined;

  const file = segs[segs.length - 1]!;

  if (canon === "omp" || canon === "pi") {
    const rootDir = canon === "omp" ? ".omp" : ".pi";
    // `~/.omp/run/session-owners/<id>.lock` (or `~/.pi/run/session-owners/<id>.lock`) — exclusive ownership lock (highest priority).
    if (
      segs.length >= 4 &&
      segs[segs.length - 4] === rootDir &&
      segs[segs.length - 3] === "run" &&
      segs[segs.length - 2] === "session-owners" &&
      file.endsWith(".lock")
    ) {
      const id = file.slice(0, -".lock".length);
      return ID.test(id) ? { id, priority: 2 } : undefined;
    }

    // `~/.omp/agent/sessions/..._<id>.jsonl` / `~/.pi/agent/sessions/..._<id>.jsonl` — root transcript file (never nested subagent transcripts).
    const idx = findLastMarker(segs, [rootDir, "agent", "sessions"], 1);
    if (idx >= 0 && file.endsWith(".jsonl")) {
      const mid = segs.slice(idx + 3, -1);
      if (mid.some((seg) => seg === "subagents" || OMP_SESSION_DIR_SEG.test(seg))) return undefined;
      const stem = file.slice(0, -".jsonl".length);
      const uuidHit = SUFFIX_UUID_UNDERSCORE.exec(stem)?.[1];
      if (uuidHit) return { id: uuidHit, priority: 1 };
      const isoHit = ISO_TS_PREFIX_UNDERSCORE.exec(stem)?.[1];
      if (isoHit && ID.test(isoHit)) return { id: isoHit, priority: 1 };
      const lastUnderscore = stem.lastIndexOf("_");
      if (lastUnderscore > 0) {
        const tail = stem.slice(lastUnderscore + 1);
        if (ID.test(tail)) return { id: tail, priority: 1 };
      }
    }
    return undefined;
  }

  if (canon === "codex") {
    // `~/.codex/sessions/..._<id>.jsonl` and `rollout-<timestamp>-<id>.jsonl`.
    const idx = findLastMarker(segs, [".codex", "sessions"], 1);
    if (idx >= 0 && file.endsWith(".jsonl")) {
      const mid = segs.slice(idx + 2, -1);
      if (mid.some((seg) => seg === "subagents")) return undefined;
      const stem = file.slice(0, -".jsonl".length);
      const uuidHit = SUFFIX_UUID_SEP.exec(stem)?.[1];
      if (uuidHit) return { id: uuidHit, priority: 1 };
      const rolloutHit = CODEX_ROLLOUT_PREFIX.exec(stem)?.[1];
      if (rolloutHit && ID.test(rolloutHit)) return { id: rolloutHit, priority: 1 };
      const isoHit = ISO_TS_PREFIX_UNDERSCORE.exec(stem)?.[1];
      if (isoHit && ID.test(isoHit)) return { id: isoHit, priority: 1 };
      const lastUnderscore = stem.lastIndexOf("_");
      if (lastUnderscore > 0) {
        const tail = stem.slice(lastUnderscore + 1);
        if (ID.test(tail)) return { id: tail, priority: 1 };
      }
      if (UUID_ONLY.test(stem)) return { id: stem, priority: 1 };
    }
    return undefined;
  }

  if (canon === "antigravity") {
    // `~/.gemini/antigravity-cli/presence/<uuid>.lock` — exclusive root conversation lock (highest priority).
    const isAgyRoot =
      segs.length >= 4 &&
      segs[segs.length - 4] === ".gemini" &&
      (segs[segs.length - 3] === "antigravity-cli" || segs[segs.length - 3] === "antigravity");
    if (isAgyRoot && segs[segs.length - 2] === "presence" && file.endsWith(".lock")) {
      const id = file.slice(0, -".lock".length);
      return UUID_ONLY.test(id) ? { id, priority: 3 } : undefined;
    }
    // `~/.gemini/antigravity-cli/conversations/<uuid>.db(.db-wal|.db-shm)` — low-priority fallback when unambiguous.
    if (isAgyRoot && segs[segs.length - 2] === "conversations") {
      const dbMatch = ANTIGRAVITY_CONVERSATION_DB_RE.exec(file);
      if (dbMatch?.[1]) return { id: dbMatch[1], priority: 1 };
    }
    return undefined;
  }

  // `canon === "claude"`: `~/.claude/projects/.../<id>.jsonl` (never `/subagents/`).
  const idx = findLastMarker(segs, [".claude", "projects"], 1);
  if (idx >= 0 && file.endsWith(".jsonl")) {
    const mid = segs.slice(idx + 2, -1);
    if (mid.some((seg) => seg === "subagents")) return undefined;
    const stem = file.slice(0, -".jsonl".length);
    if (ID.test(stem)) return { id: stem, priority: 1 };
  }
  return undefined;
}

export interface FdPathEntry {
  target: string;
  fdNum: number;
}

/**
 * Parses `lsof -nP -Fn -p <pids>` (or `-Ffn`) output into per-PID open path lists.
 */
export function parseLsofFdOutput(stdout: string): Map<number, FdPathEntry[]> {
  const byPid = new Map<number, FdPathEntry[]>();
  if (!stdout) return byPid;
  let currentPid: number | undefined;
  let currentList: FdPathEntry[] | undefined;
  let currentFdNum = -1;
  let seq = 0;
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line) continue;
    const tag = line[0];
    const value = line.slice(1);
    if (tag === "p") {
      const pid = Number.parseInt(value, 10);
      if (Number.isInteger(pid) && pid > 0) {
        currentPid = pid;
        currentList = byPid.get(pid);
        if (!currentList) {
          currentList = [];
          byPid.set(pid, currentList);
        }
      } else {
        currentPid = undefined;
        currentList = undefined;
      }
      currentFdNum = -1;
      seq = 0;
    } else if (tag === "f" && currentPid !== undefined) {
      currentFdNum = /^\d+$/.test(value) ? Number.parseInt(value, 10) : -1;
    } else if (tag === "n" && currentList !== undefined) {
      if (currentList.length < MAX_LSOF_PATHS_PER_PID && (value.startsWith("/") || value.startsWith("~/"))) {
        const fdNum = currentFdNum >= 0 ? currentFdNum : seq;
        currentList.push({ target: value, fdNum });
      }
      seq += 1;
      currentFdNum = -1;
    }
  }
  return byPid;
}

function selectBestFdSession(
  canon: FdSupportedHarness,
  entries: ReadonlyArray<FdPathEntry>,
  statFn: (path: string) => { mtimeMs: number },
): string | undefined {
  const matches: Array<FdSessionMatch & { target: string; fdNum: number }> = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const match = matchFdSessionPath(canon, entry.target);
    if (match) matches.push({ ...match, target: entry.target, fdNum: entry.fdNum });
  }
  if (!matches.length) return undefined;

  if (canon === "omp" || canon === "pi") {
    const rootTranscripts = new Set(matches.filter((m) => m.priority === 1).map((m) => m.id));
    for (const match of matches) {
      if (match.priority === 2 && rootTranscripts.has(match.id)) match.priority = 3;
    }
  }
  const topPriority = matches.reduce((top, m) => Math.max(top, m.priority), 0);
  const topMatches = matches.filter((m) => m.priority === topPriority);
  const distinctIds = new Set(topMatches.map((m) => m.id));
  if (distinctIds.size === 1) {
    return topMatches[0]!.id;
  }
  // Antigravity conversations/*.db fallback without a presence/<uuid>.lock must never guess
  // when multiple distinct conversation UUIDs (e.g. shared backend or subagent DBs) are open.
  if (canon === "antigravity" && topPriority < 3) {
    return undefined;
  }

  let best = topMatches[0]!;
  let bestMtime = -1;
  let bestTs = extractFilenameTimestampMs(best.target);
  try {
    const st = statFn(best.target);
    if (Number.isFinite(st.mtimeMs)) bestMtime = st.mtimeMs;
  } catch {
    bestMtime = -1;
  }
  for (let i = 1; i < topMatches.length; i++) {
    const cand = topMatches[i]!;
    let candMtime = -1;
    try {
      const st = statFn(cand.target);
      if (Number.isFinite(st.mtimeMs)) candMtime = st.mtimeMs;
    } catch {
      candMtime = -1;
    }
    const candTs = extractFilenameTimestampMs(cand.target);
    const better =
      candMtime !== bestMtime
        ? candMtime > bestMtime
        : candTs !== bestTs
          ? candTs > bestTs
          : cand.fdNum > best.fdNum;
    if (better) {
      best = cand;
      bestMtime = candMtime;
      bestTs = candTs;
    }
  }
  return best.id;
}

export type RunLsofFn = (pids: number[]) => Promise<string>;

/** macOS LaunchAgents omit `/usr/sbin` from PATH; resolve `/usr/sbin/lsof` directly when present. */
export function resolveDarwinLsofBin(): string {
  const full = "/usr/sbin/lsof";
  try {
    if (existsSync(full)) return full;
  } catch {
    // fall back to PATH lookup
  }
  return "lsof";
}

const defaultRunLsof: RunLsofFn = (pids) =>
  new Promise((resolve, reject) => {
    execFile(
      resolveDarwinLsofBin(),
      ["-O", "-b", "-w", "-nP", "-Fn", "-p", pids.join(",")],
      { env: { ...process.env, LC_ALL: "C" }, timeout: DARWIN_LSOF_TIMEOUT_MS, maxBuffer: DARWIN_LSOF_MAX_BUFFER },
      // lsof exits 1 when one of the PIDs exited mid-scan; stdout for surviving PIDs is still valid.
      (err, stdout) => (stdout || !err ? resolve(stdout ?? "") : reject(err)),
    );
  });

function extractFilenameTimestampMs(targetPath: string): number {
  const norm = targetPath.replace(/\\/g, "/");
  const base = norm.slice(norm.lastIndexOf("/") + 1);
  const m = FILENAME_TS_RE.exec(base);
  if (!m) return 0;
  const ts = Date.UTC(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6]),
    m[7] ? Number(m[7]) : 0,
  );
  return Number.isFinite(ts) ? ts : 0;
}

/**
 * Extracts a validated session id from a live process `/proc/<pid>/fd/<n>` symlink
 * target path for `omp`, `codex`, or `claude`. Returns `undefined` for non-matching,
 * cross-harness, subagent, deleted, or malformed/traversal paths.
 */
export function extractSessionIdFromFdPath(
  harness: string | undefined,
  targetPath: string | undefined,
): string | undefined {
  return matchFdSessionPath(harness, targetPath)?.id;
}

interface ClaudePidCacheEntry {
  mtimeMs: number;
  size: number;
  ino: number;
  id: string;
}

interface FdPidCacheEntry {
  harness: FdSupportedHarness;
  id: string | undefined;
  expiresAt: number;
  /** On darwin, cached async lsof hits remain warm SWR while background refresh re-probes after `expiresAt`. */
  swr?: boolean;
}

export interface DarwinFdProbeTarget {
  pid: number;
  harness: string | undefined;
}

interface IgnoredArgvPin {
  pid?: number;
  argvId?: string;
}

export interface SessionHintKeyOptions {
  agentKey?: string;
  ignoreArgvSessionPin?: boolean;
  screenSessionKey?: string;
}

export interface SessionHintsOptions {
  /** Override `process.platform` (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Override `/proc` root directory (defaults to `"/proc"`). */
  procRoot?: string;
  /** Injectable wall-clock function in ms (defaults to `Date.now`). */
  now?: () => number;
  /** Positive hit cache TTL for `/proc/<pid>/fd` scans in ms (defaults to `1500`). */
  fdCacheTtlMs?: number;
  /** Optional negative miss cache TTL in ms (defaults to `0`, never caching misses). */
  fdMissTtlMs?: number;
  /** Positive hit refresh interval for async macOS `lsof` scans in ms (defaults to `15000`). */
  darwinFdHitTtlMs?: number;
  /** Miss backoff interval for async macOS `lsof` scans in ms (defaults to `2500`). */
  darwinFdMissTtlMs?: number;
  /** Injectable `readdirSync` for deterministic cross-platform tests. */
  readdirSync?: (path: string) => string[];
  /** Injectable `readlinkSync` for deterministic cross-platform tests. */
  readlinkSync?: (path: string) => string;
  /** Injectable `statSync` for target mtime tie-breaking. */
  statSync?: (path: string) => { mtimeMs: number };
  /** Injectable macOS `lsof` runner for deterministic unit/fuzz tests. */
  runLsof?: RunLsofFn;
}

export class SessionHints {
  private cache = new Map<number, ClaudePidCacheEntry>();
  private fdCache = new Map<number, FdPidCacheEntry>();
  private darwinLsofInFlight: Promise<boolean> | null = null;
  private darwinLsofActivePids = new Set<number>();
  private darwinLsofQueued: { targets: Map<number, FdSupportedHarness>; force: boolean } | null = null;
  private ignoredArgvByAgent = new Map<string, IgnoredArgvPin>();
  private ignoredArgvByPid = new Map<number, string | undefined>();
  private home: string;
  private codexHome: string;
  private platform: NodeJS.Platform;
  private procRoot: string;
  private nowFn: () => number;
  private fdCacheTtlMs: number;
  private fdMissTtlMs: number;
  private darwinFdHitTtlMs: number;
  private darwinFdMissTtlMs: number;
  private readdirFn: (path: string) => string[];
  private readlinkFn: (path: string) => string;
  private fdStatFn: (path: string) => { mtimeMs: number };
  private runLsofFn: RunLsofFn;

  constructor(home?: string, opts?: SessionHintsOptions) {
    this.home = home ?? homedir();
    this.codexHome = (home === undefined && process.env.CODEX_HOME) || join(this.home, ".codex");
    this.platform = opts?.platform ?? process.platform;
    this.procRoot = opts?.procRoot ?? "/proc";
    this.nowFn = opts?.now ?? Date.now;
    this.fdCacheTtlMs = Math.max(0, opts?.fdCacheTtlMs ?? DEFAULT_FD_CACHE_TTL_MS);
    this.fdMissTtlMs = Math.max(0, opts?.fdMissTtlMs ?? DEFAULT_FD_MISS_TTL_MS);
    this.darwinFdHitTtlMs = Math.max(0, opts?.darwinFdHitTtlMs ?? DEFAULT_DARWIN_FD_HIT_TTL_MS);
    this.darwinFdMissTtlMs = Math.max(0, opts?.darwinFdMissTtlMs ?? DEFAULT_DARWIN_FD_MISS_TTL_MS);
    this.readdirFn = opts?.readdirSync ?? ((p) => readdirSync(p));
    this.readlinkFn = opts?.readlinkSync ?? ((p) => String(readlinkSync(p)));
    this.fdStatFn = opts?.statSync ?? ((p) => statSync(p));
    this.runLsofFn = opts?.runLsof ?? defaultRunLsof;
  }

  /** Forces the next `claudeSession(pid)` and `fdSession(..., pid)` lookups to re-read from OS/disk. */
  invalidatePid(pid: number | undefined): void {
    if (pid) {
      this.cache.delete(pid);
      this.fdCache.delete(pid);
    }
  }

  /**
   * Marks that an agent/process executed `/clear`, `/new`, `/reset`, or `/fresh`,
   * disabling stale startup `--resume <old>` argv pinning for that process lifetime.
   */
  markSessionReset(agentKey: string, pid?: number, argv?: string[], harness?: string): void {
    const argvId = argvSessionId(argv, harness);
    this.ignoredArgvByAgent.set(agentKey, { pid, argvId });
    if (pid) {
      this.ignoredArgvByPid.set(pid, argvId);
      this.cache.delete(pid);
      this.fdCache.delete(pid);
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
   * Live session id held open by process `pid` via Linux `/proc/<pid>/fd` symlinks
   * or macOS async `lsof` cache (`antigravity` `presence/<uuid>.lock` / `conversations/<uuid>.db`,
   * `omp` session-owner `.lock` or `.jsonl`, `codex` `.jsonl`, `claude` `.jsonl`).
   * On macOS this method is strictly synchronous cache-only (never scans `/proc`).
   */
  fdSession(harness: string | undefined, pid: number | undefined): string | undefined {
    const canon = normalizeFdHarness(harness);
    if (!canon || !pid || !Number.isInteger(pid) || pid <= 0) return undefined;

    const nowMs = this.nowFn();
    const cached = this.fdCache.get(pid);
    if (this.platform === "darwin") {
      if (cached && cached.harness === canon && (cached.swr || nowMs < cached.expiresAt)) {
        return cached.id;
      }
      return undefined;
    }
    if (this.platform !== "linux") return undefined;

    if (cached && cached.harness === canon && nowMs < cached.expiresAt) {
      return cached.id;
    }

    const fdDir = join(this.procRoot, String(pid), "fd");
    let rawEntries: string[];
    try {
      rawEntries = this.readdirFn(fdDir);
    } catch {
      if (this.fdMissTtlMs > 0) {
        this.fdCache.set(pid, { harness: canon, id: undefined, expiresAt: nowMs + this.fdMissTtlMs });
      } else {
        this.fdCache.delete(pid);
      }
      return undefined;
    }

    const fds = rawEntries
      .filter((entry) => /^\d+$/.test(entry))
      .map((entry) => ({ name: entry, num: Number.parseInt(entry, 10) }))
      .sort((a, b) => a.num - b.num);

    const limit = Math.min(fds.length, MAX_FD_SCAN);
    const entries: FdPathEntry[] = [];
    for (let i = 0; i < limit; i++) {
      const fd = fds[i]!;
      let target: string;
      try {
        target = this.readlinkFn(join(fdDir, fd.name));
      } catch {
        continue;
      }
      entries.push({ target, fdNum: fd.num });
    }
    const id = selectBestFdSession(canon, entries, this.fdStatFn);

    if (id) {
      if (this.fdCacheTtlMs > 0) {
        this.fdCache.set(pid, { harness: canon, id, expiresAt: nowMs + this.fdCacheTtlMs });
      } else {
        this.fdCache.delete(pid);
      }
    } else if (this.fdMissTtlMs > 0) {
      this.fdCache.set(pid, { harness: canon, id: undefined, expiresAt: nowMs + this.fdMissTtlMs });
    } else {
      this.fdCache.delete(pid);
    }
    return id;
  }

  /**
   * Async, non-blocking, single-flight batch macOS `lsof -nP -Fn -p <pids>` probe.
   * Populates `fdCache` with SWR hits so `key()` / `fdSession()` resolve immediately on the next publish.
   * Returns `true` when at least one PID's resolved session ID changed.
   */
  async refreshDarwinFds(
    targets: ReadonlyArray<DarwinFdProbeTarget>,
    opts?: { force?: boolean },
  ): Promise<boolean> {
    if (this.platform !== "darwin") return false;
    const force = Boolean(opts?.force);
    const nowMs = this.nowFn();
    const ask = new Map<number, FdSupportedHarness>();
    for (const t of targets) {
      const canon = normalizeFdHarness(t.harness);
      if (!canon || !Number.isInteger(t.pid) || t.pid <= 0) continue;
      if (!force) {
        const cached = this.fdCache.get(t.pid);
        if (cached && cached.harness === canon && nowMs < cached.expiresAt) continue;
      }
      ask.set(t.pid, canon);
    }
    if (!ask.size) {
      return this.darwinLsofInFlight ? this.darwinLsofInFlight : false;
    }

    if (this.darwinLsofInFlight) {
      const novelAsk = new Map<number, FdSupportedHarness>();
      for (const [pid, canon] of ask) {
        if (force || (!this.fdCache.has(pid) && !this.darwinLsofActivePids.has(pid))) {
          novelAsk.set(pid, canon);
        }
      }
      if (novelAsk.size > 0) {
        if (!this.darwinLsofQueued) {
          this.darwinLsofQueued = { targets: new Map(novelAsk), force };
        } else {
          for (const [pid, canon] of novelAsk) this.darwinLsofQueued.targets.set(pid, canon);
          if (force) this.darwinLsofQueued.force = true;
        }
        const firstChanged = await this.darwinLsofInFlight;
        // Wait for any follow-up queued probe that picked up our forced or newly arrived PIDs.
        const secondChanged = this.darwinLsofInFlight ? await this.darwinLsofInFlight : false;
        return firstChanged || secondChanged;
      }
      return this.darwinLsofInFlight;
    }

    const runBatch = async (batch: Map<number, FdSupportedHarness>): Promise<boolean> => {
      const pids = [...batch.keys()];
      this.darwinLsofActivePids = new Set(pids);
      let changed = false;
      try {
        const stdout = await this.runLsofFn(pids);
        const byPid = parseLsofFdOutput(stdout);
        const doneAt = this.nowFn();
        for (const [pid, canon] of batch) {
          const prev = this.fdCache.get(pid);
          const entries = byPid.get(pid) ?? [];
          const nextId = selectBestFdSession(canon, entries, this.fdStatFn);
          const prevId = prev?.harness === canon ? prev.id : undefined;
          if (nextId !== prevId) changed = true;
          if (nextId) {
            this.fdCache.set(pid, {
              harness: canon,
              id: nextId,
              expiresAt: doneAt + this.darwinFdHitTtlMs,
              swr: true,
            });
          } else {
            this.fdCache.set(pid, {
              harness: canon,
              id: undefined,
              expiresAt: doneAt + this.darwinFdMissTtlMs,
              swr: false,
            });
          }
        }
      } catch {
        const doneAt = this.nowFn();
        for (const [pid, canon] of batch) {
          const prev = this.fdCache.get(pid);
          if (prev && prev.harness === canon && prev.id) {
            // Preserve warm SWR hit on transient lsof error, re-probe after miss backoff.
            this.fdCache.set(pid, { ...prev, expiresAt: doneAt + this.darwinFdMissTtlMs, swr: true });
          } else {
            this.fdCache.set(pid, {
              harness: canon,
              id: undefined,
              expiresAt: doneAt + this.darwinFdMissTtlMs,
              swr: false,
            });
          }
        }
      }
      return changed;
    };

    const run = (async (): Promise<boolean> => {
      let anyChanged = await runBatch(ask);
      while (this.darwinLsofQueued) {
        const next = this.darwinLsofQueued;
        this.darwinLsofQueued = null;
        const more = await runBatch(next.targets);
        if (more) anyChanged = true;
      }
      return anyChanged;
    })().finally(() => {
      this.darwinLsofActivePids.clear();
      this.darwinLsofInFlight = null;
    });
    this.darwinLsofInFlight = run;
    return run;
  }

  /** Resolve the conversation shown in Codex's live footer using its local thread-name index. */
  async codexScreenSession(cwd: string, terminalTitle: string, screen: string): Promise<string | undefined> {
    const footer = screen.trimEnd().split("\n").slice(-2).map((line) => line.trim());
    const pathForm = (path: string) => path.replace(/\\/g, "/");
    const absolute = pathForm(cwd);
    const home = pathForm(this.home);
    const footerCwds = absolute.startsWith(`${home}/`) ? [cwd, absolute, `~${absolute.slice(home.length)}`] : [cwd, absolute];
    const parts = footer.at(-2)?.split(/\s+·\s+/) ?? [];
    const name = cleanTitle(parts.at(-1));
    const title = cleanTitle(terminalTitle);
    if (!footer.at(-1)?.startsWith("← for agents · ? for shortcuts") || !name || name.length < 6 || !title ||
        !footerCwds.includes(parts.at(-2) ?? "") || (title !== name && !title.startsWith(`${name} | `))) return undefined;

    const file = await open(join(this.codexHome, "session_index.jsonl"), constants.O_RDONLY | constants.O_NONBLOCK).catch(() => null);
    if (!file) return undefined;
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > MAX_CODEX_INDEX_BYTES) return undefined;
      const buffer = Buffer.alloc(info.size);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      const names = new Map<string, string>();
      for (const line of buffer.toString("utf8", 0, bytesRead).split("\n")) {
        if (!line.trim()) continue;
        let row: { id?: unknown; thread_name?: unknown };
        try {
          row = JSON.parse(line);
        } catch {
          return undefined; // A partial rewrite can hide a competing thread name. Retry when it settles.
        }
        if (typeof row?.id === "string" && UUID_ONLY.test(row.id) && typeof row.thread_name === "string") {
          names.set(row.id, row.thread_name);
        }
      }
      const ids = [...names].filter(([, threadName]) => cleanTitle(threadName) === name);
      return ids.length === 1 ? `codex:${ids[0]![0]}` : undefined;
    } catch {
      return undefined;
    } finally {
      await file.close();
    }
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
    const liveFd = this.fdSession(harness, pid);
    if (liveFd) return `${harness}:${liveFd}`;
    if (opts?.screenSessionKey) return opts.screenSessionKey;
    if (opts?.ignoreArgvSessionPin) return undefined;
    const argvId = argvSessionId(argv, harness);
    if (!argvId || this.isArgvPinIgnored(opts?.agentKey, pid, argvId)) return undefined;
    return `${harness}:${argvId}`;
  }

  /** Drops entries of processes that are gone. */
  prune(live: Set<number>, liveAgentKeys?: Set<string>): void {
    for (const pid of this.cache.keys()) if (!live.has(pid)) this.cache.delete(pid);
    for (const pid of this.fdCache.keys()) if (!live.has(pid)) this.fdCache.delete(pid);
    for (const pid of this.ignoredArgvByPid.keys()) if (!live.has(pid)) this.ignoredArgvByPid.delete(pid);
    for (const [agentKey, rec] of this.ignoredArgvByAgent.entries()) {
      const agentGone = liveAgentKeys ? !liveAgentKeys.has(agentKey) : false;
      const pidGone = typeof rec.pid === "number" && !live.has(rec.pid);
      if (agentGone || pidGone) this.ignoredArgvByAgent.delete(agentKey);
    }
  }
}
