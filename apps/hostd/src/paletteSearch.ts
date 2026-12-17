/**
 * Ultra-fast Cmd+K Palette Deep Search engine for `hostd`:
 * - Workspace file search: `fd` piped into `fzf --filter` (no shell, strict timeout & bounds)
 *   with automatic pure-JS bounded directory walk + fuzzy fallback when `fd`/`fzf` are absent.
 * - Conversation content search: parallel `rg --fixed-strings` over live agents' transcript files
 *   (~10-25ms) combined with scoped Uniflo FTS5 (`filter=since:7d`, ~100ms).
 *
 * Security & resource guardrails:
 * - Zero shell interpolation (`spawn(..., { shell: false })`, `--` option terminators everywhere).
 * - Bounded concurrency semaphore so rapid typing bursts never fork-bomb the host.
 * - Workspace results strictly validated inside each root (no `..` escape, excludes `.git`/`node_modules`/build dirs).
 */

import { spawn } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import { open, readdir, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Agent, RpcResult, SessionHit } from "@herdr-pocket/protocol";
import { inside, isPrivateAgentCredentialsPath, isPrivateName, looksBinary } from "./files.ts";

export const PALETTE_SEARCH_MAX_QUERY_CHARS = 200;
export const PALETTE_SEARCH_DEFAULT_LIMIT = 12;
export const PALETTE_SEARCH_MAX_LIMIT = 30;
export const PALETTE_SEARCH_MAX_ROOTS = 6;
export const PALETTE_SEARCH_CMD_TIMEOUT_MS = 1_500;
export const PALETTE_SEARCH_MAX_FD_FILES = 2_000;
export const PALETTE_SEARCH_MAX_LIVE_TRANSCRIPTS = 16;
export const PALETTE_SEARCH_MAX_RG_MATCHES_PER_FILE = 3;
export const PALETTE_SEARCH_MAX_RG_COLUMNS = 600;
export const PALETTE_SEARCH_MAX_SNIPPET_CHARS = 220;
export const PALETTE_SEARCH_MAX_STDOUT_BYTES = 2 * 1024 * 1024;
export const PALETTE_SEARCH_MAX_CONCURRENT = 4;
export const PALETTE_SEARCH_JS_WALK_MAX_DEPTH = 6;
export const PALETTE_SEARCH_UNIFLO_PRIMARY_FILTER = "since:7d";
export const PALETTE_SEARCH_UNIFLO_FALLBACK_FILTER = "since:30d";
export const PALETTE_SEARCH_UNIFLO_FALLBACK_MIN_LEN = 3;

export const WORKSPACE_SEARCH_DEFAULT_LIMIT = 50;
export const WORKSPACE_SEARCH_MAX_LIMIT = 200;
export const WORKSPACE_SEARCH_MAX_FILES = 20_000;
export const WORKSPACE_SEARCH_MAX_CONTENT_FILE_BYTES = 2 * 1024 * 1024;
export const WORKSPACE_SEARCH_MAX_MATCHES_PER_FILE = 50;
export const WORKSPACE_SEARCH_MAX_SNIPPET_CHARS = 240;
export const WORKSPACE_SEARCH_JS_WALK_MAX_DEPTH = 12;
export const WORKSPACE_SEARCH_TIMEOUT_MS = 4_000;
const WORKSPACE_EXACT_NAME_SCORE_BASE = 1_000_000;
const WORKSPACE_PREFIX_NAME_SCORE_BASE = 500_000;
const WORKSPACE_SUBSTR_NAME_SCORE_BASE = 250_000;
const WORKSPACE_BINARY_SNIFF_BYTES = 8_192;

const IGNORED_DIR_NAMES = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "target",
  ".next",
  ".turbo",
  ".cache",
  ".venv",
  "__pycache__",
  "Pods",
  ".gradle",
]);

const EXTRA_BIN_DIRS = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];

export type PaletteSearchResult = RpcResult<"palette.search">;
export type PaletteSearchContentHit = PaletteSearchResult["contentHits"][number];
export type PaletteSearchFileHit = PaletteSearchResult["fileHits"][number];

export interface PaletteSearchToolPaths {
  fd: string | null;
  fzf: string | null;
  rg: string | null;
}

export interface PaletteSearchLiveTranscript {
  agentKey: string;
  sessionKey: string;
  harness: string;
  title?: string;
  cwd?: string;
  filePath: string;
}

export interface PaletteSearchRoot {
  agentKey: string;
  root: string;
}

export interface PaletteSearchOptions {
  q: string;
  scope?: "all" | "content" | "files";
  limit?: number;
  roots: readonly PaletteSearchRoot[];
  liveTranscripts: readonly PaletteSearchLiveTranscript[];
  liveBySessionKey: ReadonlyMap<string, Agent>;
  unifloSearch?: (q: string, limit: number, filter?: string) => Promise<{ total: number; results: SessionHit[] }>;
  tools?: PaletteSearchToolPaths;
  timeoutMs?: number;
}

let cachedTools: PaletteSearchToolPaths | null = null;

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findBinaryOnPath(names: readonly string[]): string | null {
  const pathEnv = process.env.PATH ?? "";
  const dirs = [
    ...pathEnv.split(process.platform === "win32" ? ";" : ":").filter(Boolean),
    ...(process.platform === "win32" ? [] : EXTRA_BIN_DIRS),
  ];
  const seen = new Set<string>();
  for (const dir of dirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    for (const name of names) {
      const candidate = join(dir, process.platform === "win32" && !name.endsWith(".exe") ? `${name}.exe` : name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

export function detectPaletteSearchTools(): PaletteSearchToolPaths {
  if (cachedTools) return cachedTools;
  cachedTools = {
    fd: findBinaryOnPath(["fd", "fdfind"]),
    fzf: findBinaryOnPath(["fzf"]),
    rg: findBinaryOnPath(["rg"]),
  };
  return cachedTools;
}

/** Bounded semaphore preventing rapid Cmd+K typing storms from spawning unbounded child processes. */
let activeSearches = 0;
const searchWaiters: Array<() => void> = [];

async function withSearchSlot<T>(fn: () => Promise<T>): Promise<T> {
  while (activeSearches >= PALETTE_SEARCH_MAX_CONCURRENT) {
    await new Promise<void>((resolveWait) => {
      searchWaiters.push(resolveWait);
    });
  }
  activeSearches += 1;
  try {
    return await fn();
  } finally {
    activeSearches = Math.max(0, activeSearches - 1);
    const next = searchWaiters.shift();
    next?.();
  }
}

/** Deterministic subsequence + boundary fuzzy scorer for JS fallback & ranking normalization. */
export function scoreFuzzyPath(query: string, candidate: string): number {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return 0;
  const norm = candidate.replace(/\\/g, "/");
  const lower = norm.toLowerCase();
  const baseStart = lower.lastIndexOf("/") + 1;
  let total = 0;
  for (const tok of tokens) {
    const exactIdx = lower.indexOf(tok);
    if (exactIdx >= 0) {
      let pts = 60 + tok.length * 8;
      if (exactIdx >= baseStart) pts += 35;
      if (exactIdx === baseStart) pts += 25;
      if (exactIdx === 0 || "/._- ".includes(lower[exactIdx - 1]!)) pts += 15;
      total += pts;
      continue;
    }
    let qi = 0;
    let prev = -2;
    let pts = 0;
    for (let i = 0; i < lower.length && qi < tok.length; i++) {
      if (lower[i] === tok[qi]) {
        pts += 10;
        if (i === prev + 1) pts += 12;
        if (i >= baseStart) pts += 6;
        if (i === 0 || "/._- ".includes(lower[i - 1]!)) pts += 14;
        prev = i;
        qi += 1;
      }
    }
    if (qi < tok.length) return -1;
    total += pts;
  }
  return Math.max(1, total - Math.min(40, Math.floor(norm.length / 4)));
}

function sanitizeRelPath(root: string, raw: string): string | null {
  const trimmed = raw.trim().replace(/^\.\//, "").replace(/^\.\\/, "");
  if (!trimmed || trimmed.includes("\0")) return null;
  const resolvedRoot = resolve(root);
  const abs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(resolvedRoot, trimmed);
  const rel = relative(resolvedRoot, abs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  const posix = rel.split(sep).join("/");
  if (posix.split("/").some((seg) => seg === ".." || seg === ".git")) return null;
  return posix;
}

function collectBoundedStdout(
  cmd: string,
  args: readonly string[],
  opts: { cwd?: string; timeoutMs: number; input?: string },
): Promise<{ stdout: string; code: number | null }> {
  return new Promise((resolveOut) => {
    let stdout = "";
    let bytes = 0;
    let settled = false;
    const child = spawn(cmd, [...args], {
      cwd: opts.cwd,
      shell: false,
      stdio: [opts.input !== undefined ? "pipe" : "ignore", "pipe", "ignore"],
    });
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveOut({ stdout, code });
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish(null);
    }, opts.timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (bytes >= PALETTE_SEARCH_MAX_STDOUT_BYTES) return;
      const room = PALETTE_SEARCH_MAX_STDOUT_BYTES - bytes;
      const slice = chunk.length > room ? chunk.subarray(0, room) : chunk;
      bytes += slice.length;
      stdout += slice.toString("utf8");
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(code));
    if (opts.input !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(opts.input);
    }
  });
}

async function runFdFzfPipeline(
  fdBin: string,
  fzfBin: string,
  root: string,
  query: string,
  timeoutMs: number,
): Promise<string[] | null> {
  return new Promise((resolveLines) => {
    let settled = false;
    let out = "";
    let bytes = 0;

    const fdArgs = [
      "--type",
      "f",
      "--hidden",
      "--color",
      "never",
      "--max-results",
      String(PALETTE_SEARCH_MAX_FD_FILES),
    ];
    for (const dir of IGNORED_DIR_NAMES) {
      fdArgs.push("--exclude", dir);
    }
    fdArgs.push(".", ".");

    const fdProc = spawn(fdBin, fdArgs, {
      cwd: root,
      shell: false,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const fzfProc = spawn(fzfBin, ["--filter", query, "--no-color", "--scheme=path"], {
      cwd: root,
      shell: false,
      stdio: ["pipe", "pipe", "ignore"],
    });

    const killAll = () => {
      try {
        fdProc.kill("SIGKILL");
      } catch {
        // ignore
      }
      try {
        fzfProc.kill("SIGKILL");
      } catch {
        // ignore
      }
    };

    const finish = (lines: string[] | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveLines(lines);
    };

    const timer = setTimeout(() => {
      killAll();
      finish(out ? out.split(/\r?\n/).filter(Boolean) : []);
    }, timeoutMs);
    timer.unref?.();

    fdProc.on("error", () => {
      killAll();
      finish(null);
    });
    fzfProc.on("error", () => {
      killAll();
      finish(null);
    });
    fzfProc.stdin?.on("error", () => {});
    fdProc.stdout?.pipe(fzfProc.stdin!);

    fzfProc.stdout?.on("data", (chunk: Buffer) => {
      if (bytes >= PALETTE_SEARCH_MAX_STDOUT_BYTES) return;
      const room = PALETTE_SEARCH_MAX_STDOUT_BYTES - bytes;
      const slice = chunk.length > room ? chunk.subarray(0, room) : chunk;
      bytes += slice.length;
      out += slice.toString("utf8");
    });

    fzfProc.on("close", (code) => {
      // fzf exits 0 on matches, 1 on no matches, 2 on error
      if (code === 2) {
        finish(null);
        return;
      }
      finish(out.split(/\r?\n/).filter(Boolean));
    });
  });
}

function isSafeWorkspaceRelPath(relPosix: string, absPath: string, realPrivates: readonly string[]): boolean {
  const segs = relPosix.split("/").filter(Boolean);
  if (segs.length === 0) return false;
  if (segs.some((seg) => seg === ".." || seg === ".git" || isPrivateName(seg))) return false;
  if (isPrivateAgentCredentialsPath(absPath)) return false;
  if (realPrivates.some((priv) => inside(priv, absPath))) return false;
  return true;
}

function rankWorkspaceFileCandidate(
  queryRaw: string,
  relPath: string,
  baseScoreHint = 0,
): { score: number; exact: boolean } | null {
  const qTrim = queryRaw.trim();
  const qLower = qTrim.toLowerCase();
  if (!qLower) return null;
  const name = basename(relPath);
  const nameLower = name.toLowerCase();
  const fuzzy = scoreFuzzyPath(qTrim, relPath);

  if (nameLower === qLower) {
    const exactCaseBonus = name === qTrim ? 10_000 : 0;
    const lenBonus = Math.max(0, 5_000 - Math.min(5_000, relPath.length));
    return {
      exact: true,
      score: WORKSPACE_EXACT_NAME_SCORE_BASE + exactCaseBonus + lenBonus + Math.max(fuzzy, 0) + baseScoreHint,
    };
  }
  if (nameLower.startsWith(qLower)) {
    const lenBonus = Math.max(0, 5_000 - Math.min(5_000, name.length));
    return {
      exact: false,
      score: WORKSPACE_PREFIX_NAME_SCORE_BASE + lenBonus + Math.max(fuzzy, 0) + baseScoreHint,
    };
  }
  if (nameLower.includes(qLower)) {
    return {
      exact: false,
      score: WORKSPACE_SUBSTR_NAME_SCORE_BASE + Math.max(fuzzy, 0) + baseScoreHint,
    };
  }
  if (fuzzy >= 0) {
    return { exact: false, score: Math.max(1, fuzzy) + baseScoreHint };
  }
  if (baseScoreHint > 0) {
    return { exact: false, score: baseScoreHint };
  }
  return null;
}

function trimContentSnippet(
  rawLine: string,
  matchStart: number,
  matchEnd: number,
): { text: string; column: number; matchStart: number; matchEnd: number } {
  const safeStart = Math.max(0, Math.min(matchStart, rawLine.length));
  const safeEnd = Math.max(safeStart, Math.min(matchEnd, rawLine.length));
  const column = safeStart + 1;
  if (rawLine.length <= WORKSPACE_SEARCH_MAX_SNIPPET_CHARS) {
    return { text: rawLine, column, matchStart: safeStart, matchEnd: safeEnd };
  }
  const lead = Math.max(0, safeStart - Math.floor(WORKSPACE_SEARCH_MAX_SNIPPET_CHARS / 3));
  const end = Math.min(rawLine.length, lead + WORKSPACE_SEARCH_MAX_SNIPPET_CHARS);
  const hasPrefix = lead > 0;
  const hasSuffix = end < rawLine.length;
  const slice = rawLine.slice(lead, end);
  const text = `${hasPrefix ? "…" : ""}${slice}${hasSuffix ? "…" : ""}`;
  const prefixOffset = hasPrefix ? 1 : 0;
  const adjStart = prefixOffset + Math.max(0, Math.min(safeStart - lead, slice.length));
  const adjEnd = prefixOffset + Math.max(adjStart - prefixOffset, Math.min(safeEnd - lead, slice.length));
  return { text, column, matchStart: adjStart, matchEnd: adjEnd };
}

function utf8ByteOffsetToUtf16Index(text: string, byteOffset: number): number {
  if (byteOffset <= 0) return 0;
  const buf = Buffer.from(text, "utf8");
  const clamped = Math.min(byteOffset, buf.length);
  return buf.subarray(0, clamped).toString("utf8").length;
}

async function listFilesFallbackJs(
  root: string,
  opts?: { maxFiles?: number; maxDepth?: number; includeHidden?: boolean; realPrivates?: readonly string[] },
): Promise<{ files: string[]; truncated: boolean }> {
  const maxFiles = opts?.maxFiles ?? PALETTE_SEARCH_MAX_FD_FILES;
  const maxDepth = opts?.maxDepth ?? PALETTE_SEARCH_JS_WALK_MAX_DEPTH;
  const includeHidden = opts?.includeHidden ?? true;
  const realPrivates = opts?.realPrivates ?? [];
  const out: string[] = [];
  let truncated = false;
  const queue: Array<{ dir: string; relPrefix: string; depth: number }> = [
    { dir: root, relPrefix: "", depth: 0 },
  ];
  while (queue.length > 0 && out.length < maxFiles) {
    const cur = queue.shift()!;
    let entries;
    try {
      entries = await readdir(cur.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (out.length >= maxFiles) {
        truncated = true;
        break;
      }
      const name = ent.name;
      if (!name || IGNORED_DIR_NAMES.has(name) || isPrivateName(name)) continue;
      if (!includeHidden && name.startsWith(".")) continue;
      const full = join(cur.dir, name);
      if (isPrivateAgentCredentialsPath(full) || realPrivates.some((p) => inside(p, full))) continue;
      const rel = cur.relPrefix ? `${cur.relPrefix}/${name}` : name;
      if (ent.isDirectory()) {
        if (cur.depth < maxDepth) {
          queue.push({ dir: full, relPrefix: rel, depth: cur.depth + 1 });
        }
      } else if (ent.isFile()) {
        out.push(rel);
      }
    }
  }
  return { files: out, truncated };
}

export interface WorkspaceFileSearchOptions {
  root: string;
  query: string;
  mode: "files" | "content";
  limit?: number;
  caseSensitive?: boolean;
  includeHidden?: boolean;
  tools?: PaletteSearchToolPaths;
  timeoutMs?: number;
  privateDirs?: string[];
}

export type WorkspaceSearchResult = RpcResult<"files.search">;
type WorkspaceContentHit = NonNullable<WorkspaceSearchResult["contentHits"]>[number];
type WorkspaceFileHit = NonNullable<WorkspaceSearchResult["fileHits"]>[number];

async function searchWorkspaceContentWithRg(
  rgBin: string,
  realRoot: string,
  query: string,
  limit: number,
  caseSensitive: boolean,
  includeHidden: boolean,
  timeoutMs: number,
  realPrivates: readonly string[],
): Promise<{ hits: WorkspaceContentHit[]; truncated: boolean } | null> {
  const args = [
    "--json",
    "--line-number",
    "--column",
    "--fixed-strings",
    caseSensitive ? "--case-sensitive" : "--ignore-case",
    "--max-count",
    String(WORKSPACE_SEARCH_MAX_MATCHES_PER_FILE),
    "--max-filesize",
    "2M",
    "--glob",
    "!.git",
    "--glob",
    "!node_modules",
  ];
  if (includeHidden) args.push("--hidden");
  args.push("--", query, ".");

  const res = await collectBoundedStdout(rgBin, args, { cwd: realRoot, timeoutMs });
  // rg exits 0 on matches, 1 on no matches, 2 on error
  if (res.code === 2 || (res.code === null && !res.stdout)) return null;

  const hits: WorkspaceContentHit[] = [];
  let truncated = false;
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    if (!rawLine || !rawLine.startsWith("{")) continue;
    let parsed: {
      type?: string;
      data?: {
        path?: { text?: string };
        lines?: { text?: string };
        line_number?: number;
        submatches?: Array<{ start?: number; end?: number }>;
      };
    };
    try {
      parsed = JSON.parse(rawLine) as typeof parsed;
    } catch {
      continue;
    }
    if (parsed.type !== "match" || !parsed.data?.path?.text) continue;
    const rel = sanitizeRelPath(realRoot, parsed.data.path.text);
    if (!rel) continue;
    const absPath = resolve(realRoot, rel);
    if (!isSafeWorkspaceRelPath(rel, absPath, realPrivates)) continue;

    if (hits.length >= limit) {
      truncated = true;
      break;
    }
    const lineText = (parsed.data.lines?.text ?? "").replace(/\r?\n$/, "");
    const sub = parsed.data.submatches?.[0];
    const startUtf16 = typeof sub?.start === "number" ? utf8ByteOffsetToUtf16Index(lineText, sub.start) : 0;
    const endUtf16 = typeof sub?.end === "number" ? utf8ByteOffsetToUtf16Index(lineText, sub.end) : startUtf16;
    const snippet = trimContentSnippet(lineText, startUtf16, endUtf16);
    hits.push({
      relPath: rel,
      absPath,
      name: basename(rel),
      line: parsed.data.line_number ?? 1,
      column: snippet.column,
      text: snippet.text,
      matchStart: snippet.matchStart,
      matchEnd: snippet.matchEnd,
    });
  }
  return { hits, truncated };
}

async function searchWorkspaceContentFallbackJs(
  realRoot: string,
  query: string,
  limit: number,
  caseSensitive: boolean,
  includeHidden: boolean,
  realPrivates: readonly string[],
): Promise<{ hits: WorkspaceContentHit[]; truncated: boolean }> {
  const { files, truncated: walkTruncated } = await listFilesFallbackJs(realRoot, {
    maxFiles: WORKSPACE_SEARCH_MAX_FILES,
    maxDepth: WORKSPACE_SEARCH_JS_WALK_MAX_DEPTH,
    includeHidden,
    realPrivates,
  });
  const needle = caseSensitive ? query : query.toLowerCase();
  const hits: WorkspaceContentHit[] = [];
  let truncated = walkTruncated;

  for (const rel of files) {
    if (hits.length >= limit) {
      truncated = true;
      break;
    }
    const absPath = resolve(realRoot, rel);
    if (!isSafeWorkspaceRelPath(rel, absPath, realPrivates)) continue;
    const st = await stat(absPath).catch(() => null);
    if (!st || !st.isFile() || st.size === 0 || st.size > WORKSPACE_SEARCH_MAX_CONTENT_FILE_BYTES) continue;

    let fh;
    try {
      fh = await open(absPath, "r");
    } catch {
      continue;
    }
    try {
      const sniffLen = Math.min(st.size, WORKSPACE_BINARY_SNIFF_BYTES);
      const sniffBuf = Buffer.alloc(sniffLen);
      const { bytesRead: sniffRead } = await fh.read(sniffBuf, 0, sniffLen, 0);
      if (looksBinary(sniffBuf.subarray(0, sniffRead))) continue;

      let fullText: string;
      if (st.size <= sniffRead) {
        fullText = sniffBuf.subarray(0, sniffRead).toString("utf8");
      } else {
        const restBuf = Buffer.alloc(st.size);
        sniffBuf.copy(restBuf, 0, 0, sniffRead);
        const { bytesRead: tailRead } = await fh.read(restBuf, sniffRead, st.size - sniffRead, sniffRead);
        fullText = restBuf.subarray(0, sniffRead + tailRead).toString("utf8");
      }

      const lines = fullText.split(/\r?\n/);
      let fileMatches = 0;
      for (let li = 0; li < lines.length; li += 1) {
        const lineText = lines[li]!;
        const haystack = caseSensitive ? lineText : lineText.toLowerCase();
        const idx = haystack.indexOf(needle);
        if (idx < 0) continue;
        if (hits.length >= limit) {
          truncated = true;
          break;
        }
        const snippet = trimContentSnippet(lineText, idx, idx + needle.length);
        hits.push({
          relPath: rel,
          absPath,
          name: basename(rel),
          line: li + 1,
          column: snippet.column,
          text: snippet.text,
          matchStart: snippet.matchStart,
          matchEnd: snippet.matchEnd,
        });
        fileMatches += 1;
        if (fileMatches >= WORKSPACE_SEARCH_MAX_MATCHES_PER_FILE) break;
      }
    } finally {
      await fh.close().catch(() => {});
    }
  }
  return { hits, truncated };
}

async function searchWorkspaceFilesSingleRoot(opts: WorkspaceFileSearchOptions): Promise<WorkspaceSearchResult> {
  const startedAt = Date.now();
  const cleanQuery = opts.query.trim().slice(0, PALETTE_SEARCH_MAX_QUERY_CHARS);
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? WORKSPACE_SEARCH_DEFAULT_LIMIT), 1), WORKSPACE_SEARCH_MAX_LIMIT);
  const includeHidden = Boolean(opts.includeHidden);
  const caseSensitive = Boolean(opts.caseSensitive);
  const timeoutMs = opts.timeoutMs ?? WORKSPACE_SEARCH_TIMEOUT_MS;
  const tools = opts.tools ?? detectPaletteSearchTools();

  const resolvedInput = resolve(opts.root);
  const realRoot = await realpath(resolvedInput).catch(() => resolvedInput);
  const realPrivates = await Promise.all((opts.privateDirs ?? []).map((d) => realpath(d).catch(() => resolve(d))));
  const rootSegs = realRoot.split(/[\\/]+/).filter(Boolean);
  if (
    rootSegs.some(isPrivateName) ||
    isPrivateAgentCredentialsPath(realRoot) ||
    realPrivates.some((p) => inside(p, realRoot))
  ) {
    throw new Error("不能搜索受保护的目录");
  }

  if (!cleanQuery) {
    return {
      mode: opts.mode,
      root: realRoot,
      engine: "js",
      tookMs: 0,
      truncated: false,
      ...(opts.mode === "files" ? { fileHits: [] } : { contentHits: [] }),
    };
  }

  return withSearchSlot(async () => {
    if (opts.mode === "content") {
      if (tools.rg) {
        const rgRes = await searchWorkspaceContentWithRg(
          tools.rg,
          realRoot,
          cleanQuery,
          limit,
          caseSensitive,
          includeHidden,
          timeoutMs,
          realPrivates,
        );
        if (rgRes !== null) {
          rgRes.hits.sort((a, b) => a.relPath.localeCompare(b.relPath) || a.line - b.line || a.column - b.column);
          return {
            mode: "content",
            root: realRoot,
            engine: "rg",
            tookMs: Math.max(1, Date.now() - startedAt),
            truncated: rgRes.truncated,
            contentHits: rgRes.hits.slice(0, limit),
          };
        }
      }
      const jsRes = await searchWorkspaceContentFallbackJs(
        realRoot,
        cleanQuery,
        limit,
        caseSensitive,
        includeHidden,
        realPrivates,
      );
      jsRes.hits.sort((a, b) => a.relPath.localeCompare(b.relPath) || a.line - b.line || a.column - b.column);
      return {
        mode: "content",
        root: realRoot,
        engine: "js",
        tookMs: Math.max(1, Date.now() - startedAt),
        truncated: jsRes.truncated,
        contentHits: jsRes.hits.slice(0, limit),
      };
    }

    // mode === "files": exact filename ALWAYS promoted to top, then prefix, then fuzzy score.
    let engine: "fd+fzf" | "fd" | "js" = "js";
    let truncated = false;
    const hits: WorkspaceFileHit[] = [];

    if (tools.fd && tools.fzf) {
      const fdArgs = [
        "--type",
        "f",
        "--color",
        "never",
        "--max-results",
        String(WORKSPACE_SEARCH_MAX_FILES),
      ];
      if (includeHidden) fdArgs.push("--hidden");
      for (const dir of IGNORED_DIR_NAMES) {
        fdArgs.push("--exclude", dir);
      }
      fdArgs.push(".");
      const lines = await runFdFzfPipelineWithArgs(tools.fd, fdArgs, tools.fzf, realRoot, cleanQuery, timeoutMs);
      if (lines !== null) {
        engine = "fd+fzf";
        let rank = 0;
        for (const line of lines) {
          const rel = sanitizeRelPath(realRoot, line);
          if (!rel) continue;
          const absPath = resolve(realRoot, rel);
          if (!isSafeWorkspaceRelPath(rel, absPath, realPrivates)) continue;
          const rankHint = Math.max(1, 500 - rank * 4);
          const ranked = rankWorkspaceFileCandidate(cleanQuery, rel, rankHint);
          if (!ranked) continue;
          hits.push({
            relPath: rel,
            absPath,
            name: basename(rel),
            score: ranked.score,
            ...(ranked.exact ? { exact: true } : {}),
          });
          rank += 1;
        }
      }
    }

    if (engine === "js") {
      let candidates: string[] = [];
      if (tools.fd) {
        const fdArgs = [
          "--type",
          "f",
          "--color",
          "never",
          "--max-results",
          String(WORKSPACE_SEARCH_MAX_FILES),
        ];
        if (includeHidden) fdArgs.push("--hidden");
        for (const dir of IGNORED_DIR_NAMES) {
          fdArgs.push("--exclude", dir);
        }
        fdArgs.push(".");
        const res = await collectBoundedStdout(tools.fd, fdArgs, { cwd: realRoot, timeoutMs });
        if (res.code === 0 || res.stdout.length > 0) {
          candidates = res.stdout.split(/\r?\n/).filter(Boolean);
          engine = "fd";
          if (candidates.length >= WORKSPACE_SEARCH_MAX_FILES) truncated = true;
        }
      }
      if (engine === "js") {
        const walked = await listFilesFallbackJs(realRoot, {
          maxFiles: WORKSPACE_SEARCH_MAX_FILES,
          maxDepth: WORKSPACE_SEARCH_JS_WALK_MAX_DEPTH,
          includeHidden,
          realPrivates,
        });
        candidates = walked.files;
        truncated = walked.truncated;
      }
      for (const raw of candidates) {
        const rel = sanitizeRelPath(realRoot, raw);
        if (!rel) continue;
        const absPath = resolve(realRoot, rel);
        if (!isSafeWorkspaceRelPath(rel, absPath, realPrivates)) continue;
        const ranked = rankWorkspaceFileCandidate(cleanQuery, rel, 0);
        if (!ranked) continue;
        hits.push({
          relPath: rel,
          absPath,
          name: basename(rel),
          score: ranked.score,
          ...(ranked.exact ? { exact: true } : {}),
        });
      }
    }

    hits.sort(
      (a, b) =>
        Number(Boolean(b.exact)) - Number(Boolean(a.exact)) ||
        b.score - a.score ||
        a.relPath.length - b.relPath.length ||
        a.relPath.localeCompare(b.relPath),
    );
    if (hits.length > limit) truncated = true;

    return {
      mode: "files",
      root: realRoot,
      engine,
      tookMs: Math.max(1, Date.now() - startedAt),
      truncated,
      fileHits: hits.slice(0, limit),
    };
  });
}

async function runFdFzfPipelineWithArgs(
  fdBin: string,
  fdArgs: readonly string[],
  fzfBin: string,
  root: string,
  query: string,
  timeoutMs: number,
): Promise<string[] | null> {
  return new Promise((resolveLines) => {
    let settled = false;
    let out = "";
    let bytes = 0;

    const fdProc = spawn(fdBin, [...fdArgs], {
      cwd: root,
      shell: false,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const fzfProc = spawn(fzfBin, ["--filter", query, "--no-color", "--scheme=path"], {
      cwd: root,
      shell: false,
      stdio: ["pipe", "pipe", "ignore"],
    });

    const killAll = () => {
      try {
        fdProc.kill("SIGKILL");
      } catch {
        // ignore
      }
      try {
        fzfProc.kill("SIGKILL");
      } catch {
        // ignore
      }
    };

    const finish = (lines: string[] | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveLines(lines);
    };

    const timer = setTimeout(() => {
      killAll();
      finish(out ? out.split(/\r?\n/).filter(Boolean) : []);
    }, timeoutMs);
    timer.unref?.();

    fdProc.on("error", () => {
      killAll();
      finish(null);
    });
    fzfProc.on("error", () => {
      killAll();
      finish(null);
    });
    fzfProc.stdin?.on("error", () => {});
    fdProc.stdout?.pipe(fzfProc.stdin!);

    fzfProc.stdout?.on("data", (chunk: Buffer) => {
      if (bytes >= PALETTE_SEARCH_MAX_STDOUT_BYTES) return;
      const room = PALETTE_SEARCH_MAX_STDOUT_BYTES - bytes;
      const slice = chunk.length > room ? chunk.subarray(0, room) : chunk;
      bytes += slice.length;
      out += slice.toString("utf8");
    });

    fzfProc.on("close", (code) => {
      if (code === 2) {
        finish(null);
        return;
      }
      finish(out.split(/\r?\n/).filter(Boolean));
    });
  });
}

export async function searchWorkspaceFiles(
  opts: WorkspaceFileSearchOptions,
): Promise<WorkspaceSearchResult>;
export async function searchWorkspaceFiles(
  roots: readonly PaletteSearchRoot[],
  query: string,
  limit: number,
  tools: PaletteSearchToolPaths,
  timeoutMs: number,
): Promise<{ hits: PaletteSearchFileHit[]; engine: "fd+fzf" | "fd" | "js" }>;
export async function searchWorkspaceFiles(
  first: WorkspaceFileSearchOptions | readonly PaletteSearchRoot[],
  query?: string,
  limit?: number,
  tools?: PaletteSearchToolPaths,
  timeoutMs?: number,
): Promise<WorkspaceSearchResult | { hits: PaletteSearchFileHit[]; engine: "fd+fzf" | "fd" | "js" }> {
  if (!Array.isArray(first)) {
    return searchWorkspaceFilesSingleRoot(first as WorkspaceFileSearchOptions);
  }
  return searchPaletteWorkspaceRoots(
    first,
    query ?? "",
    limit ?? PALETTE_SEARCH_DEFAULT_LIMIT,
    tools ?? detectPaletteSearchTools(),
    timeoutMs ?? PALETTE_SEARCH_CMD_TIMEOUT_MS,
  );
}

async function searchPaletteWorkspaceRoots(
  roots: readonly PaletteSearchRoot[],
  query: string,
  limit: number,
  tools: PaletteSearchToolPaths,
  timeoutMs: number,
): Promise<{ hits: PaletteSearchFileHit[]; engine: "fd+fzf" | "fd" | "js" }> {
  const dedupRoots: PaletteSearchRoot[] = [];
  const seenRoot = new Set<string>();
  for (const r of roots) {
    const norm = resolve(r.root);
    if (seenRoot.has(norm)) continue;
    seenRoot.add(norm);
    dedupRoots.push({ agentKey: r.agentKey, root: norm });
    if (dedupRoots.length >= PALETTE_SEARCH_MAX_ROOTS) break;
  }
  if (dedupRoots.length === 0) return { hits: [], engine: "js" };

  let usedEngine: "fd+fzf" | "fd" | "js" = tools.fd && tools.fzf ? "fd+fzf" : tools.fd ? "fd" : "js";
  const allHits: PaletteSearchFileHit[] = [];

  await Promise.all(
    dedupRoots.map(async ({ agentKey, root }) => {
      if (tools.fd && tools.fzf) {
        const lines = await runFdFzfPipeline(tools.fd, tools.fzf, root, query, timeoutMs);
        if (lines !== null) {
          const rootHits: PaletteSearchFileHit[] = [];
          let rank = 0;
          for (const line of lines) {
            const rel = sanitizeRelPath(root, line);
            if (!rel) continue;
            const absPath = resolve(root, rel);
            if (!isSafeWorkspaceRelPath(rel, absPath, [])) continue;
            const ranked = rankWorkspaceFileCandidate(query, rel, Math.max(0, 500 - rank * 8));
            if (!ranked) continue;
            rootHits.push({
              agentKey,
              root,
              relPath: rel,
              name: basename(rel),
              score: ranked.score,
              engine: "fd+fzf",
            });
            rank += 1;
          }
          rootHits.sort((a, b) => b.score - a.score || a.relPath.length - b.relPath.length || a.relPath.localeCompare(b.relPath));
          allHits.push(...rootHits.slice(0, limit));
          return;
        }
        usedEngine = tools.fd ? "fd" : "js";
      }

      let candidateFiles: string[] = [];
      let engineForRoot: "fd" | "js" = "js";
      if (tools.fd) {
        const fdArgs = [
          "--type",
          "f",
          "--hidden",
          "--color",
          "never",
          "--max-results",
          String(PALETTE_SEARCH_MAX_FD_FILES),
        ];
        for (const dir of IGNORED_DIR_NAMES) {
          fdArgs.push("--exclude", dir);
        }
        fdArgs.push(".", ".");
        const res = await collectBoundedStdout(tools.fd, fdArgs, { cwd: root, timeoutMs });
        if (res.code === 0 || res.stdout.length > 0) {
          candidateFiles = res.stdout.split(/\r?\n/).filter(Boolean);
          engineForRoot = "fd";
        }
      }
      if (candidateFiles.length === 0) {
        candidateFiles = (await listFilesFallbackJs(root)).files;
        engineForRoot = "js";
      }

      const scored: PaletteSearchFileHit[] = [];
      for (const raw of candidateFiles) {
        const rel = sanitizeRelPath(root, raw);
        if (!rel) continue;
        const absPath = resolve(root, rel);
        if (!isSafeWorkspaceRelPath(rel, absPath, [])) continue;
        const ranked = rankWorkspaceFileCandidate(query, rel, 0);
        if (!ranked) continue;
        scored.push({
          agentKey,
          root,
          relPath: rel,
          name: basename(rel),
          score: ranked.score,
          engine: engineForRoot,
        });
      }
      scored.sort((a, b) => b.score - a.score || a.relPath.length - b.relPath.length || a.relPath.localeCompare(b.relPath));
      allHits.push(...scored.slice(0, limit));
    }),
  );

  allHits.sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath));
  return { hits: allHits.slice(0, limit), engine: usedEngine };
}

/** Pulls clean readable prose out of a raw JSONL transcript line matched by `rg`. */
export function extractReadableTranscriptSnippet(rawLine: string, query: string): { snippet: string; eventKind?: string; ts?: number } {
  const trimmed = rawLine.trim();
  let candidateText = trimmed;
  let eventKind: string | undefined;
  let ts: number | undefined;

  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof parsed.type === "string") eventKind = parsed.type;
      else if (typeof parsed.role === "string") eventKind = parsed.role;
      else if (typeof parsed.kind === "string") eventKind = parsed.kind;
      if (typeof parsed.ts === "number") ts = parsed.ts;
      else if (typeof parsed.timestamp === "string") {
        const ms = Date.parse(parsed.timestamp);
        if (Number.isFinite(ms)) ts = ms;
      }

      const strings: string[] = [];
      const collectStrings = (val: unknown, depth: number) => {
        if (depth > 5 || strings.length >= 24) return;
        if (typeof val === "string") {
          const clean = val.replace(/\s+/g, " ").trim();
          if (clean.length >= 2) strings.push(clean);
          return;
        }
        if (Array.isArray(val)) {
          for (const item of val) collectStrings(item, depth + 1);
          return;
        }
        if (val && typeof val === "object") {
          for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
            if (k === "signature" || k === "encrypted_content" || k === "base64" || k === "data") continue;
            collectStrings(v, depth + 1);
          }
        }
      };
      collectStrings(parsed, 0);
      const qLower = query.trim().toLowerCase();
      const hitStr = strings.find((s) => s.toLowerCase().includes(qLower)) ?? strings[0];
      if (hitStr) candidateText = hitStr;
    } catch {
      // Keep raw line fallback when truncated by rg --max-columns
    }
  }

  const normalized = candidateText.replace(/[\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim();
  if (normalized.length <= PALETTE_SEARCH_MAX_SNIPPET_CHARS) {
    return { snippet: normalized, ...(eventKind ? { eventKind } : {}), ...(ts ? { ts } : {}) };
  }
  const idx = normalized.toLowerCase().indexOf(query.trim().toLowerCase());
  if (idx < 0) {
    return {
      snippet: `${normalized.slice(0, PALETTE_SEARCH_MAX_SNIPPET_CHARS - 1)}…`,
      ...(eventKind ? { eventKind } : {}),
      ...(ts ? { ts } : {}),
    };
  }
  const lead = Math.max(0, idx - Math.floor(PALETTE_SEARCH_MAX_SNIPPET_CHARS * 0.35));
  const end = Math.min(normalized.length, lead + PALETTE_SEARCH_MAX_SNIPPET_CHARS);
  const prefix = lead > 0 ? "…" : "";
  const suffix = end < normalized.length ? "…" : "";
  return {
    snippet: `${prefix}${normalized.slice(lead, end).trim()}${suffix}`,
    ...(eventKind ? { eventKind } : {}),
    ...(ts ? { ts } : {}),
  };
}

async function searchLiveTranscriptsWithRg(
  rgBin: string,
  transcripts: readonly PaletteSearchLiveTranscript[],
  query: string,
  limit: number,
  timeoutMs: number,
): Promise<PaletteSearchContentHit[]> {
  const valid = transcripts.filter((t) => t.filePath && isAbsolute(t.filePath)).slice(0, PALETTE_SEARCH_MAX_LIVE_TRANSCRIPTS);
  if (valid.length === 0) return [];
  const byPath = new Map<string, PaletteSearchLiveTranscript>();
  for (const t of valid) byPath.set(resolve(t.filePath), t);

  const filePaths = [...byPath.keys()];
  const args = [
    "--no-heading",
    "--with-filename",
    "--line-number",
    "--ignore-case",
    "--fixed-strings",
    "--max-count",
    String(PALETTE_SEARCH_MAX_RG_MATCHES_PER_FILE),
    "--max-columns",
    String(PALETTE_SEARCH_MAX_RG_COLUMNS),
    "--max-columns-preview",
    "--",
    query,
    ...filePaths,
  ];
  const res = await collectBoundedStdout(rgBin, args, { timeoutMs });
  if (!res.stdout) return [];

  const hits: PaletteSearchContentHit[] = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line) continue;
    // Match `<filePath>:<lineNum>:<content>` using known resolved path prefixes (safe even if path has colons on Windows).
    let matchedPath: string | null = null;
    for (const fp of filePaths) {
      if (line.startsWith(`${fp}:`)) {
        matchedPath = fp;
        break;
      }
    }
    if (!matchedPath) continue;
    const meta = byPath.get(matchedPath);
    if (!meta) continue;
    const rest = line.slice(matchedPath.length + 1);
    const colonIdx = rest.indexOf(":");
    if (colonIdx < 0) continue;
    const lineNo = rest.slice(0, colonIdx);
    const content = rest.slice(colonIdx + 1);
    const extracted = extractReadableTranscriptSnippet(content, query);
    if (!extracted.snippet) continue;
    hits.push({
      sessionKey: meta.sessionKey,
      agentKey: meta.agentKey,
      harness: meta.harness,
      ...(meta.title ? { title: meta.title } : {}),
      ...(meta.cwd ? { cwd: meta.cwd } : {}),
      eventId: `rg:${lineNo}`,
      ...(extracted.eventKind ? { eventKind: extracted.eventKind } : {}),
      snippet: extracted.snippet,
      ...(extracted.ts ? { ts: extracted.ts } : {}),
      score: 180,
      source: "live_rg",
    });
    if (hits.length >= limit) break;
  }
  return hits;
}

export async function runPaletteSearch(opts: PaletteSearchOptions): Promise<PaletteSearchResult> {
  const startedAt = Date.now();
  const cleanQuery = opts.q.trim().slice(0, PALETTE_SEARCH_MAX_QUERY_CHARS);
  if (!cleanQuery) {
    return { contentHits: [], fileHits: [], engine: "empty", tookMs: 0 };
  }
  const scope = opts.scope ?? "all";
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? PALETTE_SEARCH_DEFAULT_LIMIT), 1), PALETTE_SEARCH_MAX_LIMIT);
  const timeoutMs = opts.timeoutMs ?? PALETTE_SEARCH_CMD_TIMEOUT_MS;
  const tools = opts.tools ?? detectPaletteSearchTools();

  return withSearchSlot(async () => {
    const wantContent = scope === "all" || scope === "content";
    const wantFiles = scope === "all" || scope === "files";
    const engines: string[] = [];

    const [rgHits, unifloHits, fileSearch] = await Promise.all([
      wantContent && tools.rg && opts.liveTranscripts.length > 0
        ? searchLiveTranscriptsWithRg(tools.rg, opts.liveTranscripts, cleanQuery, limit, timeoutMs).catch(() => [])
        : Promise.resolve<PaletteSearchContentHit[]>([]),
      wantContent && opts.unifloSearch
        ? (async (): Promise<PaletteSearchContentHit[]> => {
            try {
              let res = await opts.unifloSearch!(cleanQuery, limit, PALETTE_SEARCH_UNIFLO_PRIMARY_FILTER);
              if (res.results.length === 0 && cleanQuery.length >= PALETTE_SEARCH_UNIFLO_FALLBACK_MIN_LEN) {
                res = await opts.unifloSearch!(cleanQuery, limit, PALETTE_SEARCH_UNIFLO_FALLBACK_FILTER);
              }
              const out: PaletteSearchContentHit[] = [];
              for (const r of res.results) {
                const liveAgent = opts.liveBySessionKey.get(r.session);
                for (const h of r.hits.slice(0, 2)) {
                  const snippet = h.snippet.trim().slice(0, PALETTE_SEARCH_MAX_SNIPPET_CHARS);
                  if (!snippet) continue;
                  out.push({
                    sessionKey: r.session,
                    ...(liveAgent ? { agentKey: liveAgent.key } : {}),
                    harness: liveAgent?.harness || r.harness,
                    ...(liveAgent?.title || r.title ? { title: liveAgent?.title || r.title } : {}),
                    ...(liveAgent?.cwd || r.cwd ? { cwd: liveAgent?.cwd || r.cwd } : {}),
                    ...(h.event ? { eventId: h.event } : {}),
                    ...(h.kind ? { eventKind: h.kind } : {}),
                    snippet,
                    ...(typeof h.ts === "number" ? { ts: h.ts } : r.updatedAt ? { ts: r.updatedAt } : {}),
                    score: liveAgent ? 150 : 110,
                    source: "uniflo",
                  });
                }
              }
              return out;
            } catch {
              return [];
            }
          })()
        : Promise.resolve<PaletteSearchContentHit[]>([]),
      wantFiles
        ? searchWorkspaceFiles(opts.roots, cleanQuery, limit, tools, timeoutMs).catch(() => ({
            hits: [] as PaletteSearchFileHit[],
            engine: "js" as const,
          }))
        : Promise.resolve<{ hits: PaletteSearchFileHit[]; engine: "fd+fzf" | "fd" | "js" }>({
            hits: [],
            engine: "js",
          }),
    ]);

    if (wantFiles) engines.push(fileSearch.engine);
    if (wantContent && rgHits.length > 0) engines.push("rg");
    if (wantContent && opts.unifloSearch) engines.push("uniflo");

    // Merge & deduplicate content hits (live rg beats uniflo for the same session+normalized snippet).
    const mergedContent: PaletteSearchContentHit[] = [];
    const seenSnippet = new Set<string>();
    for (const hit of [...rgHits, ...unifloHits]) {
      const dedupKey = `${hit.sessionKey}\0${hit.snippet.toLowerCase().slice(0, 80)}`;
      if (seenSnippet.has(dedupKey)) continue;
      seenSnippet.add(dedupKey);
      mergedContent.push(hit);
      if (mergedContent.length >= limit) break;
    }
    mergedContent.sort((a, b) => b.score - a.score || (b.ts ?? 0) - (a.ts ?? 0));

    return {
      contentHits: mergedContent.slice(0, limit),
      fileHits: fileSearch.hits.slice(0, limit),
      engine: engines.join("+") || "none",
      tookMs: Math.max(1, Date.now() - startedAt),
    };
  });
}
