/**
 * Bounded deadline, single-pass multi-suffix BFS, and fast-stat `not_found` guardrails
 * for `files.read` and `smartResolveFile` (`B-06`).
 *
 * Eliminates the O(worktrees × suffixes × entries) unbounded recursive walk that previously
 * stalled `files.read` `not_found` requests for 416s–7.65h under 40+ git worktrees.
 */
import { readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { setImmediate as yieldToIO } from "node:timers/promises";

/** Hard end-to-end deadline (ms) for interactive `files.read` RPC so previews never hang for minutes. */
export const FILES_READ_HARD_DEADLINE_MS = 8_000;
/** Hard wall-clock budget (ms) for fallback recursive suffix search inside `smartResolveFile`. */
export const SMART_RESOLVE_SEARCH_DEADLINE_MS = 1_500;
/** Shared total directory/entry visit cap across ALL fallback BFS passes of a single resolve call. */
export const SMART_RESOLVE_TOTAL_ENTRIES_BUDGET = 6_000;
/** Maximum BFS directory depth for workspace suffix fallback. */
export const SMART_RESOLVE_BFS_MAX_DEPTH = 6;
/** Maximum sibling git worktrees eligible for recursive BFS fallback (O(1) direct join probes still check all). */
export const SMART_RESOLVE_MAX_SIBLING_WORKTREES_BFS = 4;
/** Yield cadence (visited entries) during fallback BFS so file lookups never block the Node event loop. */
export const SMART_RESOLVE_YIELD_EVERY_ENTRIES = 128;

export class FileReadDeadlineError extends Error {
  readonly code = "timeout" as const;
  readonly deadlineMs: number;
  constructor(deadlineMs: number, message = `读取文件超时（超过 ${deadlineMs}ms）`) {
    super(message);
    this.name = "FileReadDeadlineError";
    this.deadlineMs = deadlineMs;
  }
}

/**
 * Enforces a hard wall-clock deadline around a `files.read` operation, signaling cancellation
 * via `AbortSignal` so background search loops stop immediately upon timeout.
 */
export async function withFileReadDeadline<T>(
  deadlineMs: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const effectiveMs = Math.max(1, Math.floor(deadlineMs));
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      const err = new FileReadDeadlineError(effectiveMs);
      controller.abort(err);
      reject(err);
    }, effectiveMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([run(controller.signal), timeoutPromise]);
  } catch (err) {
    if (timedOut && !(err instanceof FileReadDeadlineError)) {
      throw new FileReadDeadlineError(effectiveMs);
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface SearchBudget {
  readonly signal?: AbortSignal;
  readonly deadlineAt: number;
  visited: number;
  readonly maxEntries: number;
  sinceYield: number;
  isExhausted: () => boolean;
  step: () => boolean;
  maybeYield: () => Promise<void>;
}

export function createSearchBudget(opts?: {
  deadlineMs?: number;
  maxEntries?: number;
  signal?: AbortSignal;
  now?: () => number;
}): SearchBudget {
  const now = opts?.now ?? (() => performance.now());
  const deadlineAt = now() + Math.max(1, opts?.deadlineMs ?? SMART_RESOLVE_SEARCH_DEADLINE_MS);
  const maxEntries = Math.max(1, Math.floor(opts?.maxEntries ?? SMART_RESOLVE_TOTAL_ENTRIES_BUDGET));
  const budget: SearchBudget = {
    signal: opts?.signal,
    deadlineAt,
    visited: 0,
    maxEntries,
    sinceYield: 0,
    isExhausted: () => Boolean(opts?.signal?.aborted) || budget.visited >= maxEntries || now() >= deadlineAt,
    step: () => {
      budget.visited += 1;
      budget.sinceYield += 1;
      return !budget.isExhausted();
    },
    maybeYield: async () => {
      if (budget.sinceYield >= SMART_RESOLVE_YIELD_EVERY_ENTRIES) {
        budget.sinceYield = 0;
        await yieldToIO();
      }
    },
  };
  return budget;
}

export interface MultiSuffixRootSearchOptions {
  readonly realRoot: string;
  readonly suffixes: readonly string[];
  readonly realPrivates: readonly string[];
  readonly ignoredDirs: ReadonlySet<string>;
  readonly secondaryOutputDirs: ReadonlySet<string>;
  readonly allowOutputDirs: boolean;
  readonly isPrivateName: (name: string) => boolean;
  readonly isPrivateCredentials: (fullPath: string) => boolean;
  readonly inside: (base: string, target: string) => boolean;
  readonly compareNames: (a: string, b: string) => number;
  readonly budget: SearchBudget;
  readonly maxDepth?: number;
}

/**
 * Single-pass multi-suffix BFS across ONE directory tree.
 * Evaluates every candidate suffix simultaneously in one walk (eliminating `O(suffixes)` repeated traversals),
 * respects the shared `SearchBudget` deadline + entry ceiling, and yields periodically to keep hostd responsive.
 */
export async function searchRootMultiSuffix(
  opts: MultiSuffixRootSearchOptions,
): Promise<{ realRoot: string; real: string; rel: string } | null> {
  const { realRoot, realPrivates, ignoredDirs, secondaryOutputDirs, allowOutputDirs, budget } = opts;
  if (budget.isExhausted()) return null;

  const parsedSuffixes: Array<{ priority: number; clean: string; lower: string; startsHidden: boolean }> = [];
  for (let i = 0; i < opts.suffixes.length; i += 1) {
    const rawRel = opts.suffixes[i]!;
    if (!rawRel || rawRel.length > 4096 || rawRel.includes("\0")) continue;
    const parts = rawRel.replace(/\\/g, "/").split("/").filter((p) => p && p !== ".");
    if (!parts.length || parts.includes("..") || parts.some(opts.isPrivateName)) continue;
    const clean = parts.join("/");
    parsedSuffixes.push({
      priority: i,
      clean,
      lower: clean.toLowerCase(),
      startsHidden: parts[0]!.startsWith("."),
    });
  }
  if (!parsedSuffixes.length) return null;

  const anyStartsHidden = parsedSuffixes.some((s) => s.startsHidden);
  const allowHiddenDirs = anyStartsHidden || allowOutputDirs;
  const maxDepth = Math.min(SMART_RESOLVE_BFS_MAX_DEPTH, opts.maxDepth ?? SMART_RESOLVE_BFS_MAX_DEPTH);

  let exactBest: { priority: number; depth: number; rel: string; real: string } | null = null;
  let ciBest: { priority: number; depth: number; rel: string; real: string } | null = null;
  const queue: Array<{ dir: string; relPrefix: string; depth: number }> = [{ dir: realRoot, relPrefix: "", depth: 0 }];

  while (queue.length > 0 && !budget.isExhausted()) {
    const cur = queue.shift()!;
    let dirents;
    try {
      dirents = await readdir(cur.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of dirents) {
      if (!budget.step()) break;
      if (opts.isPrivateName(d.name)) continue;
      const rel = cur.relPrefix ? `${cur.relPrefix}/${d.name}` : d.name;
      const full = join(cur.dir, d.name);
      if (d.isDirectory()) {
        if (cur.depth + 1 >= maxDepth) continue;
        if (ignoredDirs.has(d.name) && !(allowOutputDirs && secondaryOutputDirs.has(d.name))) continue;
        if (!allowHiddenDirs && d.name.startsWith(".")) continue;
        if (allowOutputDirs && d.name.startsWith(".") && !secondaryOutputDirs.has(d.name) && !anyStartsHidden) {
          continue;
        }
        queue.push({ dir: full, relPrefix: rel, depth: cur.depth + 1 });
        continue;
      }
      if (!d.isFile()) continue;
      const relLower = rel.toLowerCase();
      let matchedPriority = -1;
      let matchedExact = false;
      for (const sfx of parsedSuffixes) {
        if (rel === sfx.clean || rel.endsWith(`/${sfx.clean}`)) {
          matchedPriority = sfx.priority;
          matchedExact = true;
          break;
        }
        if (matchedPriority < 0 && (relLower === sfx.lower || relLower.endsWith(`/${sfx.lower}`))) {
          matchedPriority = sfx.priority;
        }
      }
      if (matchedPriority < 0) continue;
      const real = await realpath(full).catch(() => null);
      if (!real || !opts.inside(realRoot, real)) continue;
      const realParts = relative(realRoot, real).split(sep).filter(Boolean);
      if (realParts.some(opts.isPrivateName) || opts.isPrivateCredentials(real)) continue;
      if (realPrivates.some((dir) => opts.inside(dir, real))) continue;
      const depth = rel.split("/").length - 1;
      const better = (prev: { priority: number; depth: number; rel: string } | null) =>
        !prev ||
        matchedPriority < prev.priority ||
        (matchedPriority === prev.priority &&
          (depth < prev.depth || (depth === prev.depth && opts.compareNames(rel, prev.rel) < 0)));
      if (matchedExact) {
        if (better(exactBest)) exactBest = { priority: matchedPriority, depth, rel, real };
      } else if (better(ciBest)) {
        ciBest = { priority: matchedPriority, depth, rel, real };
      }
      // Best-priority exact hit at shallowest BFS level can stop scanning once verified.
      if (exactBest && exactBest.priority === 0 && exactBest.depth <= 1) {
        return { realRoot, real: exactBest.real, rel: exactBest.rel };
      }
    }
    await budget.maybeYield();
  }

  const pick = exactBest ?? ciBest;
  return pick ? { realRoot, real: pick.real, rel: pick.rel } : null;
}

/**
 * Selects at most `SMART_RESOLVE_MAX_SIBLING_WORKTREES_BFS` most recently modified sibling worktrees
 * for bounded recursive fallback (O(1) direct join probes still check every discovered worktree).
 */
export async function rankRecentSiblingWorktreesForBfs(
  siblingWorktrees: readonly string[],
  cap = SMART_RESOLVE_MAX_SIBLING_WORKTREES_BFS,
): Promise<string[]> {
  if (siblingWorktrees.length <= cap) return [...siblingWorktrees];
  const ranked = await Promise.all(
    siblingWorktrees.map(async (dir) => {
      const st = await stat(dir).catch(() => null);
      return { dir, mtimeMs: st?.mtimeMs ?? 0 };
    }),
  );
  ranked.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return ranked.slice(0, cap).map((r) => r.dir);
}

/**
 * Fast-stat `not_found` check: when the caller provided an explicit concrete absolute path
 * whose parent directory ALREADY exists inside an allowed root (e.g. `/tmp/missing-screenshot.png`
 * or `<workspace>/assets/deleted.png`), and direct O(1) joins across workspace + sibling worktrees
 * + artifact roots all missed, skip expensive recursive workspace BFS and fail fast in milliseconds.
 */
export async function isExplicitMissingConcretePath(
  cleanPath: string,
  allowedRoots: readonly string[],
  inside: (base: string, target: string) => boolean,
): Promise<boolean> {
  if (!isAbsolute(cleanPath)) return false;
  const parent = dirname(cleanPath);
  if (!parent || parent === cleanPath) return false;
  const realParent = await realpath(parent).catch(() => null);
  if (!realParent) return false;
  if (!allowedRoots.some((root) => inside(root, realParent))) return false;
  const st = await stat(join(realParent, basename(cleanPath))).catch(() => null);
  return !st;
}
