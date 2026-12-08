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
import { readdir } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Agent, RpcResult, SessionHit } from "@herdr-pocket/protocol";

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
  if (activeSearches >= PALETTE_SEARCH_MAX_CONCURRENT) {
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

async function listFilesFallbackJs(root: string): Promise<string[]> {
  const out: string[] = [];
  const queue: Array<{ dir: string; relPrefix: string; depth: number }> = [
    { dir: root, relPrefix: "", depth: 0 },
  ];
  while (queue.length > 0 && out.length < PALETTE_SEARCH_MAX_FD_FILES) {
    const cur = queue.shift()!;
    let entries;
    try {
      entries = await readdir(cur.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (out.length >= PALETTE_SEARCH_MAX_FD_FILES) break;
      const name = ent.name;
      if (!name || IGNORED_DIR_NAMES.has(name)) continue;
      const rel = cur.relPrefix ? `${cur.relPrefix}/${name}` : name;
      if (ent.isDirectory()) {
        if (cur.depth < PALETTE_SEARCH_JS_WALK_MAX_DEPTH) {
          queue.push({ dir: join(cur.dir, name), relPrefix: rel, depth: cur.depth + 1 });
        }
      } else if (ent.isFile()) {
        out.push(rel);
      }
    }
  }
  return out;
}

export async function searchWorkspaceFiles(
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
          let rank = 0;
          for (const line of lines) {
            const rel = sanitizeRelPath(root, line);
            if (!rel) continue;
            const fuzzy = scoreFuzzyPath(query, rel);
            // Preserve fzf's exact ranking order while still allowing cross-root comparison.
            const score = Math.max(fuzzy, 1) + Math.max(0, 500 - rank * 8);
            allHits.push({
              agentKey,
              root,
              relPath: rel,
              name: basename(rel),
              score,
              engine: "fd+fzf",
            });
            rank += 1;
            if (rank >= limit) break;
          }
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
        candidateFiles = await listFilesFallbackJs(root);
        engineForRoot = "js";
      }

      const scored: PaletteSearchFileHit[] = [];
      for (const raw of candidateFiles) {
        const rel = sanitizeRelPath(root, raw);
        if (!rel) continue;
        const score = scoreFuzzyPath(query, rel);
        if (score < 0) continue;
        scored.push({
          agentKey,
          root,
          relPath: rel,
          name: basename(rel),
          score,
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
