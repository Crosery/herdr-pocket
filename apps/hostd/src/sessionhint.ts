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
import { constants, existsSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { shouldPreserveBoundFdOnEmptyLsofResult } from "./darwinLsofGuard.ts";
import { cleanTitle } from "./util.ts";

import {
  ID, firstJsonObject, readRegistrySync, readRegistry, boundedMap, readDescriptors, descriptorNumbers, ThreadNameIndex, LocalProbeQueue,
  type RegistryEntry,
} from "./sessionHintFiles.ts";
export { firstJsonObject };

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
/** Minimum cleaned thread-name length required before matching a Codex footer against `session_index.jsonl`. */
const MIN_CODEX_THREAD_NAME_LEN = 6;
/** Maximum same-name `session_index.jsonl` entries eligible for deterministic disambiguation. */
const MAX_CODEX_DISAMBIG_CANDIDATES = 16;
/** Opening bytes read from a Codex rollout `.jsonl` file to parse its `session_meta` header (~6 KiB in practice). */
const CODEX_ROLLOUT_HEADER_BYTES = 64 * 1024;
/** Tail bytes read from a Codex rollout `.jsonl` file when matching live terminal dialogue anchors. */
const CODEX_ROLLOUT_TAIL_BYTES = 64 * 1024;
/** Maximum opening JSONL lines inspected in a rollout header buffer to locate `session_meta`. */
const MAX_CODEX_HEADER_LINES = 5;
/** Maximum directory depth under `~/.codex/sessions` (`YYYY/MM/DD/rollout-*.jsonl`). */
const MAX_CODEX_SESSION_SCAN_DEPTH = 4;
/** Maximum filesystem entries inspected during a single `~/.codex/sessions` lookup walk. */
const MAX_CODEX_SESSION_SCAN_ENTRIES = 8_192;
/** Maximum cached Codex session-id to rollout-file path entries retained per `SessionHints` instance. */
const MAX_CODEX_ROLLOUT_PATH_CACHE = 512;
/** Maximum lines above the Codex footer scanned when extracting terminal dialogue anchors. */
const MAX_CODEX_SCREEN_SCAN_LINES = 80;
/** Maximum distinct recent dialogue anchors extracted from a Codex terminal screen. */
const MAX_CODEX_SCREEN_ANCHORS = 6;
/** Minimum non-whitespace character count for a Codex screen line to qualify as a dialogue anchor. */
const MIN_CODEX_ANCHOR_NON_WS_LEN = 12;
/** Codex footer hint marker shared by single-agent (`? for shortcuts`) and multi-agent (`← for agents · ? for shortcuts`) modes. */
const CODEX_FOOTER_SHORTCUT_HINT = "? for shortcuts";
const CODEX_ANSI_ESCAPE_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;
const CODEX_SEPARATOR_LINE_RE = /^[─━═┄┈┌┐└┘├┤┬┴┼│┃\-_=~*·•\s]+$/;
const CODEX_TREE_OUTPUT_LINE_RE = /^[└├│]\s/;
const CODEX_DIALOGUE_PREFIX_RE = /^(?:[•●⏺›❯>]\s+)+/;
const CODEX_PROMPT_PLACEHOLDER_RE =
  /^(?:›|❯|>)\s*(?:$|Ask\s+Codex\s+to\s+do\s+anything\b|Find\s+and\s+fix\s+a\s+bug\b|Explain\s+this\s+codebase\b|Summarize\s+recent\s+commits\b|Write\s+tests\s+for\b)/i;
const CODEX_FOOTER_CHROME_RE = /\?\s+for\s+shortcuts\b|←\s*for\s+agents\b/i;
const CODEX_NON_DIALOGUE_CHROME_RE =
  /\b\d+%\s+context\s+left\b|\besc\s+to\s+interrupt\b|\bf2\s+to\s+view\b|^[▸▾▶▼]\s*Worked\s+for\b|^■\s|^OpenAI\s+Codex\b|^To\s+get\s+started,\s+describe\s+a\s+task\b|^Tip:\s/i;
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
  if (raw === "claude" || raw === "claude-code") return "claude";
  if (raw === "opencode" || raw === "open-code" || raw === "opencode-cli") return "opencode";
  if (raw === "antigravity" || raw === "agy") return "antigravity";
  if (raw === "omp" || raw === "oh-my-pi") return "omp";
  if (raw === "pi" || raw === "pi-mono" || raw === "pi-coding-agent" || raw === "pi-cli") return "pi";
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

type FdMatch = FdSessionMatch & FdPathEntry;

function topFdMatches(canon: FdSupportedHarness, entries: readonly FdPathEntry[]): FdMatch[] | string | undefined {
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

  return topMatches;
}

function chooseFdTie(topMatches: FdMatch[], statFn: (path: string) => { mtimeMs: number }): string {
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

interface LocalOwner {
  harness: FdSupportedHarness;
  agentKey?: string;
  processStartedAt?: number;
  expiresAt?: number;
  pending?: Promise<boolean>;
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
  processStartedAt?: number;
  ignoreArgvSessionPin?: boolean;
  screenSessionKey?: string;
}

export interface SessionHintsOptions {
  /** Snapshot publishers opt into background disk probes and cache-only synchronous reads. */
  onLocalHintsChanged?: () => void;
  /** Optional OS boundary for an asynchronous descriptor scan. */
  localDescriptors?: typeof readDescriptors;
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

export interface CodexCandidateMeta {
  /** Session working directory (normalized before comparison). */
  cwd?: string;
  /** Parent session key if this session is a subagent (`UnifloSession.parent`). */
  parent?: string;
  /** Local rollout JSONL transcript path (`UnifloSession.source`). */
  source?: string;
  /** Optional recent dialogue text snippets used alongside the rollout tail window. */
  tailTexts?: readonly string[];
}

export interface CodexScreenSessionOptions {
  /** Session keys (`codex:<id>`) or bare session ids blocked by a recent `/clear` or `/new` reset. */
  blockedSessionKeys?: ReadonlySet<string>;
  /**
   * Optional candidate metadata resolver (e.g. backed by `UnifloAdapter.getSessionMeta`).
   * Returning `null`/`undefined` means metadata is unavailable, NOT that the candidate is ineligible.
   */
  resolveCandidate?: (sessionKey: string) => Promise<CodexCandidateMeta | null | undefined>;
  /**
   * Optional fallback dialogue-tail loader invoked only when screen anchors exist and a candidate
   * has no readable local rollout file or inline `tailTexts`.
   */
  resolveCandidateTailTexts?: (sessionKey: string) => Promise<readonly string[] | null | undefined>;
}

interface CodexRolloutHeader {
  cwd?: string;
  forkedFromId?: string;
  isSubagent: boolean;
  source?: string;
}

function stripCodexScreenAnsi(screen: string): string {
  return screen.replace(/\r\n?/g, "\n").replace(CODEX_ANSI_ESCAPE_RE, "");
}

function normalizeCodexPath(path: string): string {
  const slashed = path.trim().replace(/\\/g, "/");
  if (slashed === "/") return "/";
  if (/^[A-Za-z]:\/$/.test(slashed)) return slashed;
  return slashed.replace(/\/+$/, "");
}

function buildCodexFooterCwdForms(cwd: string, home: string): Set<string> {
  const forms = new Set<string>();
  const raw = cwd.trim();
  if (raw) forms.add(raw);
  const normCwd = normalizeCodexPath(cwd);
  if (normCwd) forms.add(normCwd);
  const normHome = normalizeCodexPath(home);
  if (normHome && normCwd) {
    if (normCwd === normHome) {
      forms.add("~");
    } else if (normCwd.startsWith(`${normHome}/`)) {
      forms.add(`~${normCwd.slice(normHome.length)}`);
    }
  }
  return forms;
}

function matchesCodexTitle(title: string, candidate: string | undefined): candidate is string {
  return Boolean(
    candidate &&
      candidate.length >= MIN_CODEX_THREAD_NAME_LEN &&
      (title === candidate || title.startsWith(`${candidate} | `)),
  );
}

/**
 * Extracts the active Codex thread name from the live two-line terminal footer when
 * the status bar matches `cwd` and `terminalTitle`.
 * Supports classic single-agent footers (`... · <cwd> · <name>` + `? for shortcuts`)
 * as well as multi-agent footers (`... · <cwd> · <name> · Main [default]` + `← for agents · ? for shortcuts`).
 */
export function parseCodexFooterThreadName(
  cwd: string,
  terminalTitle: string,
  screen: string,
  home: string,
): string | undefined {
  if (!cwd || !terminalTitle || !screen) return undefined;
  const title = cleanTitle(terminalTitle);
  if (!title) return undefined;
  const lines = stripCodexScreenAnsi(screen).trimEnd().split("\n");
  if (lines.length < 2) return undefined;
  const hintLine = lines.at(-1)?.trim() ?? "";
  if (!hintLine.includes(CODEX_FOOTER_SHORTCUT_HINT)) return undefined;
  const statusLine = lines.at(-2)?.trim() ?? "";
  if (!statusLine) return undefined;
  const parts = statusLine
    .split(/\s+·\s+/)
    .map((seg) => seg.trim())
    .filter(Boolean);
  if (parts.length < 2) return undefined;
  const footerCwds = buildCodexFooterCwdForms(cwd, home);
  const cwdIdx = parts.findIndex((seg) => footerCwds.has(seg) || footerCwds.has(normalizeCodexPath(seg)));
  if (cwdIdx < 0 || cwdIdx >= parts.length - 1) return undefined;

  const tailParts = parts.slice(cwdIdx + 1);
  for (const rawSeg of tailParts) {
    const direct = cleanTitle(rawSeg);
    if (matchesCodexTitle(title, direct)) return direct;
    if (/\s{2,}/.test(rawSeg)) {
      const leading = cleanTitle(rawSeg.split(/\s{2,}/)[0]);
      if (matchesCodexTitle(title, leading)) return leading;
    }
  }
  // Handle thread names that themselves contain " · " separators (e.g. "P0 · Fix · App · Main [default]").
  for (let start = 0; start < tailParts.length; start += 1) {
    for (let end = tailParts.length; end > start + 1; end -= 1) {
      const joined = cleanTitle(tailParts.slice(start, end).join(" · "));
      if (matchesCodexTitle(title, joined)) return joined;
    }
  }
  return undefined;
}

function normalizeCodexAnchorText(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/__|~~|[`*]+/g, "")
    .replace(/\s+/g, "")
    .toLowerCase();
}

/**
 * Extracts up to `MAX_CODEX_SCREEN_ANCHORS` distinct recent dialogue lines from a Codex
 * terminal screen (excluding the two-line footer, separator bars, bare prompts, and UI chrome).
 * Returned anchors are ordered most-recent first, preferring explicit `• ` / `› ` dialogue lines.
 */
export function extractCodexScreenAnchors(screen: string): string[] {
  if (!screen) return [];
  const rawLines = stripCodexScreenAnsi(screen).trimEnd().split("\n");
  if (rawLines.length === 0) return [];
  const lastLine = rawLines.at(-1)?.trim() ?? "";
  const bodyLines =
    lastLine.includes(CODEX_FOOTER_SHORTCUT_HINT) || /\b\d+%\s+context\s+left\b/i.test(lastLine)
      ? rawLines.slice(0, Math.max(0, rawLines.length - 2))
      : rawLines;
  const windowLines = bodyLines.slice(-MAX_CODEX_SCREEN_SCAN_LINES);

  const primary: string[] = [];
  const secondary: string[] = [];
  const seen = new Set<string>();

  for (let i = windowLines.length - 1; i >= 0; i -= 1) {
    const trimmed = windowLines[i]!.trim();
    if (!trimmed) continue;
    if (CODEX_SEPARATOR_LINE_RE.test(trimmed)) continue;
    if (CODEX_TREE_OUTPUT_LINE_RE.test(trimmed)) continue;
    if (CODEX_PROMPT_PLACEHOLDER_RE.test(trimmed)) continue;
    if (CODEX_FOOTER_CHROME_RE.test(trimmed)) continue;

    const isMarkedDialogue = CODEX_DIALOGUE_PREFIX_RE.test(trimmed);
    if (!isMarkedDialogue && CODEX_NON_DIALOGUE_CHROME_RE.test(trimmed)) continue;

    const cleaned = trimmed
      .replace(CODEX_DIALOGUE_PREFIX_RE, "")
      .replace(/…+$/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!cleaned) continue;
    const norm = normalizeCodexAnchorText(cleaned);
    if (norm.length < MIN_CODEX_ANCHOR_NON_WS_LEN || seen.has(norm)) continue;
    seen.add(norm);
    if (isMarkedDialogue) {
      primary.push(cleaned);
    } else {
      secondary.push(cleaned);
    }
    if (primary.length >= MAX_CODEX_SCREEN_ANCHORS) break;
  }

  const out = primary.slice(0, MAX_CODEX_SCREEN_ANCHORS);
  for (const item of secondary) {
    if (out.length >= MAX_CODEX_SCREEN_ANCHORS) break;
    out.push(item);
  }
  return out;
}

function isCodexCandidateBlocked(
  sessionKey: string,
  id: string,
  blocked: ReadonlySet<string> | undefined,
): boolean {
  if (!blocked || blocked.size === 0) return false;
  return blocked.has(sessionKey) || blocked.has(id);
}

function parseCodexSessionMetaRow(row: unknown): CodexRolloutHeader | null {
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  const rec = row as Record<string, unknown>;
  if (rec.type !== "session_meta") return null;
  const meta =
    rec.payload && typeof rec.payload === "object" && !Array.isArray(rec.payload)
      ? (rec.payload as Record<string, unknown>)
      : rec;
  const cwd = typeof meta.cwd === "string" && meta.cwd.trim() ? meta.cwd.trim() : undefined;
  const forkedFromId =
    typeof meta.forked_from_id === "string" && meta.forked_from_id.trim() ? meta.forked_from_id.trim() : undefined;
  const sourceObj =
    meta.source && typeof meta.source === "object" && !Array.isArray(meta.source)
      ? (meta.source as Record<string, unknown>)
      : undefined;
  const threadSourceObj =
    meta.thread_source && typeof meta.thread_source === "object" && !Array.isArray(meta.thread_source)
      ? (meta.thread_source as Record<string, unknown>)
      : undefined;
  const isSubagent = Boolean(
    (typeof meta.parent_thread_id === "string" && meta.parent_thread_id.trim()) ||
      (typeof meta.parent === "string" && meta.parent.trim()) ||
      (sourceObj && ("subagent" in sourceObj || "thread_spawn" in sourceObj)) ||
      (threadSourceObj && ("subagent" in threadSourceObj || "thread_spawn" in threadSourceObj)) ||
      (typeof meta.source === "string" && meta.source.trim().toLowerCase() === "subagent"),
  );
  const source = typeof meta.source === "string" ? meta.source : undefined;
  return { cwd, forkedFromId, isSubagent, source };
}

async function readCodexRolloutHeader(
  filePath: string,
): Promise<{ header: CodexRolloutHeader | null; missing: boolean }> {
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return { header: null, missing: code === "ENOENT" || code === "ENOTDIR" };
  }
  try {
    const info = await fh.stat();
    if (!info.isFile() || info.size <= 0) return { header: null, missing: false };
    const readLen = Math.min(info.size, CODEX_ROLLOUT_HEADER_BYTES);
    const buffer = Buffer.allocUnsafe(readLen);
    const { bytesRead } = await fh.read(buffer, 0, readLen, 0);
    if (bytesRead <= 0) return { header: null, missing: false };
    const lines = buffer.toString("utf8", 0, bytesRead).split("\n");
    let inspected = 0;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      inspected += 1;
      try {
        const parsed = parseCodexSessionMetaRow(JSON.parse(trimmed));
        if (parsed) return { header: parsed, missing: false };
      } catch {
        // Ignore truncated or non-JSON line.
      }
      if (inspected >= MAX_CODEX_HEADER_LINES) break;
    }
    return { header: null, missing: false };
  } catch {
    return { header: null, missing: false };
  } finally {
    await fh.close().catch(() => {});
  }
}

function collectCodexContentTexts(content: unknown, out: string[]): void {
  if (typeof content === "string") {
    if (content.trim()) out.push(content);
    return;
  }
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (typeof block === "string") {
      if (block.trim()) out.push(block);
    } else if (block && typeof block === "object" && !Array.isArray(block)) {
      const text = (block as Record<string, unknown>).text;
      if (typeof text === "string" && text.trim()) out.push(text);
    }
  }
}

function extractCodexRolloutDialogueTexts(row: unknown): string[] {
  if (!row || typeof row !== "object" || Array.isArray(row)) return [];
  const rec = row as Record<string, unknown>;
  const topType = typeof rec.type === "string" ? rec.type : "";
  if (
    topType === "session_meta" ||
    topType === "turn_context" ||
    topType === "token_usage_record" ||
    topType === "world_state"
  ) {
    return [];
  }
  const out: string[] = [];
  const payload =
    rec.payload && typeof rec.payload === "object" && !Array.isArray(rec.payload)
      ? (rec.payload as Record<string, unknown>)
      : undefined;

  if (topType === "response_item" && payload) {
    if (payload.type === "message" && (payload.role === "user" || payload.role === "assistant")) {
      collectCodexContentTexts(payload.content, out);
    }
    return out;
  }

  if (topType === "event_msg" && payload) {
    const pType = typeof payload.type === "string" ? payload.type : "";
    if (pType === "user_message" || pType === "agent_message" || pType === "assistant_message") {
      if (typeof payload.message === "string" && payload.message.trim()) out.push(payload.message);
      if (typeof payload.text === "string" && payload.text.trim()) out.push(payload.text);
      collectCodexContentTexts(payload.content, out);
    } else if (pType === "task_complete") {
      if (typeof payload.last_agent_message === "string" && payload.last_agent_message.trim()) {
        out.push(payload.last_agent_message);
      }
    } else if (pType === "item_completed" && payload.item && typeof payload.item === "object" && !Array.isArray(payload.item)) {
      const item = payload.item as Record<string, unknown>;
      if (item.type === "AgentMessage" || item.type === "UserMessage") {
        if (typeof item.text === "string" && item.text.trim()) out.push(item.text);
        collectCodexContentTexts(item.content, out);
      }
    }
    return out;
  }

  if (rec.role === "user" || rec.role === "assistant") {
    collectCodexContentTexts(rec.content, out);
    if (typeof rec.text === "string" && rec.text.trim()) out.push(rec.text);
    if (typeof rec.message === "string" && rec.message.trim()) out.push(rec.message);
    return out;
  }

  if (topType === "user_message" || topType === "agent_message" || topType === "assistant_message") {
    if (typeof rec.text === "string" && rec.text.trim()) out.push(rec.text);
    if (typeof rec.message === "string" && rec.message.trim()) out.push(rec.message);
    collectCodexContentTexts(rec.content, out);
  }
  return out;
}

async function readCodexRolloutTailTexts(filePath: string): Promise<string[]> {
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    return [];
  }
  try {
    const info = await fh.stat();
    if (!info.isFile() || info.size <= 0) return [];
    const readLen = Math.min(info.size, CODEX_ROLLOUT_TAIL_BYTES);
    const offset = info.size - readLen;
    const buffer = Buffer.allocUnsafe(readLen);
    const { bytesRead } = await fh.read(buffer, 0, readLen, offset);
    if (bytesRead <= 0) return [];
    let chunk = buffer.toString("utf8", 0, bytesRead);
    if (offset > 0) {
      const firstNl = chunk.indexOf("\n");
      if (firstNl < 0) return [];
      chunk = chunk.slice(firstNl + 1);
    }
    const texts: string[] = [];
    for (const line of chunk.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        const extracted = extractCodexRolloutDialogueTexts(parsed);
        for (const t of extracted) texts.push(t);
      } catch {
        // Skip incomplete trailing JSON line if Codex is actively flushing.
      }
    }
    return texts;
  } catch {
    return [];
  } finally {
    await fh.close().catch(() => {});
  }
}

function extractCodexRolloutFilenameUuid(filename: string): string | undefined {
  if (!filename.endsWith(".jsonl")) return undefined;
  const stem = filename.slice(0, -".jsonl".length);
  const suffixed = SUFFIX_UUID_SEP.exec(stem)?.[1];
  if (suffixed) return suffixed.toLowerCase();
  if (UUID_ONLY.test(stem)) return stem.toLowerCase();
  return undefined;
}

async function findCodexRolloutFiles(
  sessionsRoot: string,
  targetIds: ReadonlySet<string>,
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  if (targetIds.size === 0) return found;
  const wantLowerToOrig = new Map<string, string>();
  for (const id of targetIds) wantLowerToOrig.set(id.toLowerCase(), id);

  let inspected = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (found.size >= targetIds.size || depth > MAX_CODEX_SESSION_SCAN_DEPTH || inspected >= MAX_CODEX_SESSION_SCAN_ENTRIES) {
      return;
    }
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    // Traverse newest YYYY/MM/DD directories first so active sessions resolve immediately.
    entries.sort((a, b) => b.name.localeCompare(a.name));
    const subdirs: string[] = [];
    for (const entry of entries) {
      if (found.size >= targetIds.size || inspected >= MAX_CODEX_SESSION_SCAN_ENTRIES) return;
      inspected += 1;
      if (entry.isDirectory()) {
        if (entry.name !== "subagents" && depth < MAX_CODEX_SESSION_SCAN_DEPTH) {
          subdirs.push(join(dir, entry.name));
        }
        continue;
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      const uuidLower = extractCodexRolloutFilenameUuid(entry.name);
      if (!uuidLower) continue;
      const origId = wantLowerToOrig.get(uuidLower);
      if (origId && !found.has(origId)) {
        found.set(origId, join(dir, entry.name));
      }
    }
    for (const sub of subdirs) {
      if (found.size >= targetIds.size || inspected >= MAX_CODEX_SESSION_SCAN_ENTRIES) return;
      await walk(sub, depth + 1);
    }
  };

  await walk(sessionsRoot, 0);
  return found;
}

export class SessionHints {
  private cache = new Map<number, RegistryEntry>();
  private readonly owners = new Map<number, LocalOwner>();
  private readonly localQueue?: LocalProbeQueue;
  private readonly localDescriptors: typeof readDescriptors;
  private readonly asyncStat: (path: string) => Promise<{ mtimeMs: number }>;
  private readonly threadNames: ThreadNameIndex;
  private fdCache = new Map<number, FdPidCacheEntry>();
  private codexRolloutPathCache = new Map<string, string>();
  private darwinLsofInFlight: Promise<boolean> | null = null;
  private darwinLsofActive: Map<number, FdSupportedHarness> | null = null;
  private darwinLsofActiveForced = new Set<number>();
  private darwinLsofQueued = new Map<number, FdSupportedHarness>();
  private darwinLsofQueuedForced = new Set<number>();
  private darwinLsofInvalidated = new Set<number>();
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
    this.threadNames = new ThreadNameIndex(join(this.codexHome, "session_index.jsonl"), UUID_ONLY);
    if (opts?.onLocalHintsChanged) this.localQueue = new LocalProbeQueue(opts.onLocalHintsChanged);
    this.localDescriptors = opts?.localDescriptors ?? readDescriptors;
    this.asyncStat = opts?.statSync ? async path => opts.statSync!(path) : path => stat(path);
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
      this.owners.delete(pid);
      this.cache.delete(pid);
      this.fdCache.delete(pid);
      this.darwinLsofQueued.delete(pid);
      this.darwinLsofQueuedForced.delete(pid);
      if (this.darwinLsofActive?.has(pid)) {
        this.darwinLsofInvalidated.add(pid);
      }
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
      this.invalidatePid(pid);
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
    if (this.localQueue) return this.cache.get(pid)?.value;
    const entry = readRegistrySync(join(this.home, ".claude", "sessions", `${pid}.json`), pid, this.cache.get(pid));
    if (entry) this.cache.set(pid, entry); else this.cache.delete(pid);
    return entry?.value;
  }

  private async selectFd(canon: FdSupportedHarness, entries: readonly FdPathEntry[]): Promise<string | undefined> {
    const hit = topFdMatches(canon, entries);
    if (!Array.isArray(hit)) return hit;
    const times = new Map<string, number>();
    await boundedMap([...new Set(hit.map(m => m.target))], async path => {
      const info = await this.asyncStat(path).catch(() => undefined);
      times.set(path, info?.mtimeMs ?? -1);
    });
    return chooseFdTie(hit, path => ({ mtimeMs: times.get(path) ?? -1 }));
  }

  /** A replacement owner always gets a fresh token, even if the OS recycles a PID. */
  refreshLocalHint(harness: string | undefined, pid: number | undefined, opts?: SessionHintKeyOptions): Promise<boolean> {
    if (!this.localQueue || !pid || !Number.isInteger(pid) || pid <= 0) return Promise.resolve(false);
    const canon = normalizeFdHarness(harness);
    let owner = this.owners.get(pid);
    if (owner && (owner.harness !== canon || (opts?.agentKey && owner.agentKey && owner.agentKey !== opts.agentKey)
      || (opts?.processStartedAt && owner.processStartedAt && owner.processStartedAt !== opts.processStartedAt))) {
      this.invalidatePid(pid);
      owner = undefined;
    }
    if (!canon) return Promise.resolve(false);
    if (!owner) this.owners.set(pid, owner = { harness: canon });
    if (opts?.agentKey) owner.agentKey = opts.agentKey;
    if (opts?.processStartedAt) owner.processStartedAt = opts.processStartedAt;
    if (this.platform !== "linux" && canon !== "claude") return Promise.resolve(false);
    if (owner.pending) return owner.pending;
    if (owner.expiresAt !== undefined && this.nowFn() < owner.expiresAt) return Promise.resolve(false);
    const token = owner;
    const flight = this.localQueue.enqueue(() => this.readLocal(pid, token)).finally(() => { token.pending = undefined; });
    token.pending = flight;
    return flight;
  }

  private async readLocal(pid: number, token: LocalOwner): Promise<boolean> {
    const current = () => this.owners.get(pid) === token;
    if (!current()) return false;
    const canon = token.harness;
    const previous = this.cache.get(pid)?.value ?? this.fdCache.get(pid)?.id;
    const registry = canon === "claude"
      ? await readRegistry(join(this.home, ".claude", "sessions", `${pid}.json`), pid, this.cache.get(pid)) : undefined;
    if (!current()) return false;
    let fd: string | undefined;
    if (this.platform === "linux" && !registry) {
      const entries = await this.localDescriptors(join(this.procRoot, String(pid), "fd"), MAX_FD_SCAN, current).catch(() => []);
      if (!current()) return false;
      fd = await this.selectFd(canon, entries);
    }
    if (!current()) return false;
    if (registry) this.cache.set(pid, registry); else this.cache.delete(pid);
    if (this.platform === "linux") {
      if (fd) this.fdCache.set(pid, { harness: canon, id: fd, expiresAt: this.nowFn() + this.fdCacheTtlMs });
      else this.fdCache.delete(pid);
    }
    const next = registry?.value ?? this.fdCache.get(pid)?.id;
    token.expiresAt = this.nowFn() + (registry || fd ? this.fdCacheTtlMs : this.fdMissTtlMs);
    return next !== previous;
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
    if (this.localQueue) return cached?.harness === canon ? cached.id : undefined;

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

    const fds = descriptorNumbers(rawEntries, MAX_FD_SCAN);
    const entries: FdPathEntry[] = [];
    for (const fd of fds) {
      let target: string;
      try {
        target = this.readlinkFn(join(fdDir, fd.name));
      } catch {
        continue;
      }
      entries.push({ target, fdNum: fd.num });
    }
    const hit = topFdMatches(canon, entries);
    const id = Array.isArray(hit) ? chooseFdTie(hit, this.fdStatFn) : hit;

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
    for (const t of targets) {
      const canon = normalizeFdHarness(t.harness);
      if (!canon || !Number.isInteger(t.pid) || t.pid <= 0) continue;
      if (!force) {
        const cached = this.fdCache.get(t.pid);
        if (cached && cached.harness === canon && nowMs < cached.expiresAt) continue;
        // Only an active probe for the same owner can cover a due PID. An
        // expired cache entry or a reused PID still needs a follow-up.
        if (
          this.darwinLsofActive?.get(t.pid) === canon &&
          !this.darwinLsofQueued.has(t.pid) &&
          !this.darwinLsofInvalidated.has(t.pid)
        ) {
          continue;
        }
      } else if (
        this.darwinLsofActive?.get(t.pid) === canon &&
        this.darwinLsofActiveForced.has(t.pid) &&
        !this.darwinLsofInvalidated.has(t.pid)
      ) {
        // Coalesce duplicate forced bursts onto the active forced probe instead of livelocking.
        continue;
      }
      this.darwinLsofQueued.set(t.pid, canon);
      if (force) this.darwinLsofQueuedForced.add(t.pid);
    }
    if (this.darwinLsofInFlight) return this.darwinLsofInFlight;
    if (!this.darwinLsofQueued.size) return false;

    // Claim the flight before invoking the runner, even if it re-enters us.
    let complete!: (changed: boolean) => void;
    let fail!: (error: unknown) => void;
    const flight = new Promise<boolean>((resolve, reject) => {
      complete = resolve;
      fail = reject;
    });
    this.darwinLsofInFlight = flight;
    try {
      let changed = false;
      while (this.darwinLsofQueued.size) {
        const batch = this.darwinLsofQueued;
        const batchForced = this.darwinLsofQueuedForced;
        this.darwinLsofActive = batch;
        this.darwinLsofActiveForced = batchForced;
        this.darwinLsofQueued = new Map();
        this.darwinLsofQueuedForced = new Set();
        for (const pid of batch.keys()) this.darwinLsofInvalidated.delete(pid);
        if (await this.probeDarwinFds(batch)) changed = true;
      }
      complete(changed);
    } catch (error) {
      fail(error);
    } finally {
      // The empty-queue check and release must be in the same turn. A separate
      // Promise.finally would leave a gap where a new request could be stranded.
      this.darwinLsofActive = null;
      this.darwinLsofActiveForced = new Set();
      this.darwinLsofQueuedForced = new Set();
      this.darwinLsofInvalidated.clear();
      this.darwinLsofInFlight = null;
    }
    return flight;
  }

  private async probeDarwinFds(batch: ReadonlyMap<number, FdSupportedHarness>): Promise<boolean> {
    const pids = [...batch.keys()];
    let changed = false;
    try {
      const stdout = await this.runLsofFn(pids);
      const byPid = parseLsofFdOutput(stdout);
      const doneAt = this.nowFn();
      for (const [pid, canon] of batch) {
        if (this.darwinLsofInvalidated.has(pid)) continue;
        const entries = byPid.get(pid) ?? [];
        const nextId = await this.selectFd(canon, entries);
        if (this.darwinLsofInvalidated.has(pid) || (this.darwinLsofQueued.has(pid) && this.darwinLsofQueued.get(pid) !== canon)) continue;
        const prev = this.fdCache.get(pid);
        if (!nextId && shouldPreserveBoundFdOnEmptyLsofResult(prev, entries.length, canon)) {
          this.fdCache.set(pid, { ...prev!, expiresAt: doneAt + this.darwinFdMissTtlMs, swr: true });
          continue;
        }
        const prevId = prev?.harness === canon ? prev.id : undefined;
        if (nextId !== prevId) changed = true;
        if (nextId) {
          this.fdCache.set(pid, { harness: canon, id: nextId, expiresAt: doneAt + this.darwinFdHitTtlMs, swr: true });
        } else {
          this.fdCache.set(pid, { harness: canon, id: undefined, expiresAt: doneAt + this.darwinFdMissTtlMs, swr: false });
        }
      }
    } catch {
      const doneAt = this.nowFn();
      for (const [pid, canon] of batch) {
        if (this.darwinLsofInvalidated.has(pid)) continue;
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
  }

  private rememberCodexRolloutPath(id: string, filePath: string): void {
    this.codexRolloutPathCache.delete(id);
    this.codexRolloutPathCache.set(id, filePath);
    while (this.codexRolloutPathCache.size > MAX_CODEX_ROLLOUT_PATH_CACHE) {
      const oldest = this.codexRolloutPathCache.keys().next().value;
      if (oldest === undefined) break;
      this.codexRolloutPathCache.delete(oldest);
    }
  }

  private async disambiguateCodexCandidates(
    cwd: string,
    screen: string,
    ids: readonly string[],
    opts?: CodexScreenSessionOptions,
  ): Promise<string | undefined> {
    const metas = await Promise.all(
      ids.map(async (id) => {
        if (!opts?.resolveCandidate) return null;
        try {
          return (await opts.resolveCandidate(`codex:${id}`)) ?? null;
        } catch {
          return null;
        }
      }),
    );

    const rolloutPaths: Array<string | undefined> = ids.map((id, idx) => {
      const fromMeta = metas[idx]?.source?.trim();
      if (fromMeta) {
        this.rememberCodexRolloutPath(id, fromMeta);
        return fromMeta;
      }
      return this.codexRolloutPathCache.get(id);
    });

    const missingIds = new Set<string>();
    for (let i = 0; i < ids.length; i += 1) {
      if (!rolloutPaths[i]) missingIds.add(ids[i]!);
    }
    if (missingIds.size > 0) {
      const discovered = await findCodexRolloutFiles(join(this.codexHome, "sessions"), missingIds);
      for (let i = 0; i < ids.length; i += 1) {
        const id = ids[i]!;
        if (!rolloutPaths[i]) {
          const hit = discovered.get(id);
          if (hit) {
            rolloutPaths[i] = hit;
            this.rememberCodexRolloutPath(id, hit);
          }
        }
      }
    }

    const headerResults = await Promise.all(
      rolloutPaths.map(async (filePath, idx) => {
        if (!filePath) return null;
        const res = await readCodexRolloutHeader(filePath);
        if (res.missing) {
          this.codexRolloutPathCache.delete(ids[idx]!);
          rolloutPaths[idx] = undefined;
          return null;
        }
        return res.header;
      }),
    );

    const records = ids.map((id, idx) => {
      const sessionKey = `codex:${id}`;
      const meta = metas[idx] ?? null;
      const header = headerResults[idx] ?? null;
      return {
        id,
        sessionKey,
        blocked: isCodexCandidateBlocked(sessionKey, id, opts?.blockedSessionKeys),
        knownCwd: header?.cwd ?? meta?.cwd,
        knownParentOrSubagent: Boolean(meta?.parent) || Boolean(header?.isSubagent),
        knownForkedFrom: header?.forkedFromId,
        hasHeader: Boolean(header),
        rolloutPath: rolloutPaths[idx],
        tailTexts: meta?.tailTexts,
      };
    });

    const normTargetCwd = normalizeCodexPath(cwd);
    const scopeCandidates = records.filter(
      (c) =>
        !c.knownParentOrSubagent &&
        (c.knownCwd === undefined || normalizeCodexPath(c.knownCwd) === normTargetCwd),
    );
    if (scopeCandidates.length === 0) return undefined;
    if (scopeCandidates.length === 1) {
      return scopeCandidates[0]!.blocked ? undefined : scopeCandidates[0]!.sessionKey;
    }

    const anchors = extractCodexScreenAnchors(screen);
    const normalizedAnchors = anchors
      .map(normalizeCodexAnchorText)
      .filter((a) => a.length >= MIN_CODEX_ANCHOR_NON_WS_LEN);

    if (normalizedAnchors.length > 0) {
      const scored = await Promise.all(
        scopeCandidates.map(async (candidate) => {
          const texts: string[] = [];
          if (candidate.rolloutPath) {
            const fromFile = await readCodexRolloutTailTexts(candidate.rolloutPath);
            for (const t of fromFile) texts.push(t);
          }
          if (candidate.tailTexts?.length) {
            for (const t of candidate.tailTexts) {
              if (typeof t === "string" && t.trim()) texts.push(t);
            }
          }
          if (texts.length === 0 && opts?.resolveCandidateTailTexts) {
            try {
              const fallback = await opts.resolveCandidateTailTexts(candidate.sessionKey);
              if (fallback?.length) {
                for (const t of fallback) {
                  if (typeof t === "string" && t.trim()) texts.push(t);
                }
              }
            } catch {
              // Ignore fallback tail errors; candidate simply yields 0 hits.
            }
          }
          const normalizedCorpus = texts.map(normalizeCodexAnchorText).filter(Boolean);
          let hits = 0;
          if (normalizedCorpus.length > 0) {
            for (const anchor of normalizedAnchors) {
              if (normalizedCorpus.some((msg) => msg.includes(anchor))) {
                hits += 1;
              }
            }
          }
          return { candidate, hits };
        }),
      );

      let maxHits = 0;
      for (const s of scored) {
        if (s.hits > maxHits) maxHits = s.hits;
      }
      if (maxHits === 0) return undefined;
      const best = scored.filter((s) => s.hits === maxHits);
      if (best.length !== 1) return undefined;
      return best[0]!.candidate.blocked ? undefined : best[0]!.candidate.sessionKey;
    }

    // No concrete dialogue anchors visible above the footer: never guess if any candidate was cleared,
    // or if more than one non-fork (or any unverified candidate) remains in this cwd.
    if (scopeCandidates.some((c) => c.blocked)) return undefined;
    const nonForks = scopeCandidates.filter((c) => !c.knownForkedFrom);
    if (
      nonForks.length === 1 &&
      nonForks[0]!.hasHeader &&
      nonForks[0]!.knownCwd !== undefined &&
      normalizeCodexPath(nonForks[0]!.knownCwd) === normTargetCwd &&
      scopeCandidates.every((c) => c === nonForks[0] || Boolean(c.knownForkedFrom))
    ) {
      return nonForks[0]!.sessionKey;
    }
    return undefined;
  }

  /**
   * Resolve the conversation shown in Codex's live footer using its local thread-name index,
   * with deterministic cwd/fork/screen-anchor disambiguation when multiple threads share a name.
   */
  async codexScreenSession(
    cwd: string,
    terminalTitle: string,
    screen: string,
    opts?: CodexScreenSessionOptions,
  ): Promise<string | undefined> {
    const name = parseCodexFooterThreadName(cwd, terminalTitle, screen, this.home);
    if (!name) return undefined;

    const ids = await this.threadNames.ids(name);
    if (!ids || ids.length === 0) return undefined;
    if (ids.length === 1) {
      const soleId = ids[0]!;
      const soleKey = `codex:${soleId}`;
      return isCodexCandidateBlocked(soleKey, soleId, opts?.blockedSessionKeys) ? undefined : soleKey;
    }
    if (ids.length > MAX_CODEX_DISAMBIG_CANDIDATES) return undefined;

    return this.disambiguateCodexCandidates(cwd, screen, ids, opts);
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
    if (this.localQueue && pid) void this.refreshLocalHint(harness, pid, opts);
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
    for (const pid of this.owners.keys()) if (!live.has(pid)) this.invalidatePid(pid);
    for (const pid of this.darwinLsofActive?.keys() ?? []) if (!live.has(pid)) this.invalidatePid(pid);
    for (const pid of this.darwinLsofQueued.keys()) if (!live.has(pid)) this.invalidatePid(pid);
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
