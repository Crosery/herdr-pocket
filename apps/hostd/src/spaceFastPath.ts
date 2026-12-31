import { execFile } from "node:child_process";

/**
 * Fast-path budgets, SWR fallback helpers, and atomic doc-fallback orchestration for
 * `space.rename`, `spaces.list`, and `agent.create` (`space.new` / `tab.new`).
 *
 * Prevents slow or hung `Herdr.app` GUI IPC (17–20s stalls under heavy CPU load) from
 * freezing desktop/mobile space creation or renaming, while keeping live window sync
 * intact when `Herdr.app` responds promptly.
 */

/** Maximum wait (ms) for `herdr-app do space.rename` before falling back to atomic doc+label rename. */
export const HERDR_APP_RENAME_TIMEOUT_MS = 800;
/** Maximum wait (ms) for `herdr-app do space.new` / `tab.new` before falling back to `hc.spawnTerminal` + doc write. */
export const HERDR_APP_CREATE_TIMEOUT_MS = 2_000;
/** Default timeout (ms) for other `herdr-app do` commands. */
export const HERDR_APP_DEFAULT_COMMAND_TIMEOUT_MS = 20_000;
/** SWR wait budget (ms) for cold `herdr-app ls` when `docs.json` already has spaces on disk. */
export const HERDR_APP_SPACES_SWR_BUDGET_MS = 120;
/** SWR wait budget (ms) for `herdr.refreshWorkspaces()` when `spaces.list` has no core spaces yet. */
export const HERDR_WORKSPACES_SWR_BUDGET_MS = 250;

export class HerdrCommandTimeoutError extends Error {
  readonly command: string;
  readonly timeoutMs: number;
  constructor(command: string, timeoutMs: number) {
    super(`桌面 herdr 响应超时（${command} > ${timeoutMs}ms）`);
    this.name = "HerdrCommandTimeoutError";
    this.command = command;
    this.timeoutMs = timeoutMs;
  }
}

export function isHerdrCommandTimeoutError(err: unknown): err is HerdrCommandTimeoutError {
  if (err instanceof HerdrCommandTimeoutError) return true;
  if (!err || typeof err !== "object") return false;
  const rec = err as { name?: unknown; code?: unknown; killed?: unknown; message?: unknown };
  if (rec.name === "HerdrCommandTimeoutError" || rec.code === "ETIMEDOUT" || rec.killed === true) return true;
  return typeof rec.message === "string" && /响应超时|ETIMEDOUT|timed?\s*out/i.test(rec.message);
}

export function resolveCommandTimeoutMs(cmd: string): number {
  if (cmd === "space.rename") return HERDR_APP_RENAME_TIMEOUT_MS;
  if (cmd === "space.new" || cmd === "tab.new") return HERDR_APP_CREATE_TIMEOUT_MS;
  return HERDR_APP_DEFAULT_COMMAND_TIMEOUT_MS;
}

/**
 * Races an async call against `timeoutMs`. Rejects with `HerdrCommandTimeoutError` if the
 * deadline expires first, attaching a noop catch so late rejections never go unhandled.
 */
export function runFastViaApp<T>(
  command: string,
  work: () => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return work();
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new HerdrCommandTimeoutError(command, timeoutMs));
    }, timeoutMs);
    timer.unref?.();
    work().then(
      (val) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          resolve(val);
        }
      },
      (err) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(err);
        }
      },
    );
  });
}

/**
 * Races `work()` against `budgetMs`, returning `fallback()` immediately if `work()` stalls
 * while allowing `work()` to complete silently in the background to populate SWR caches.
 */
export function raceSwrWithFallback<T>(
  work: () => Promise<T>,
  budgetMs: number,
  fallback: () => T,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(fallback());
    }, budgetMs);
    timer.unref?.();
    work().then(
      (val) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          resolve(val);
        }
      },
      (err) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(err);
        }
      },
    );
  });
}

/**
 * Executes `space.rename` with sub-second worst-case latency:
 * - If the desktop app window is in closed/slow backoff, skips `herdr-app do` completely and
 *   atomically updates the `"herdr-app"` doc + `hc.label` (`< 20ms`).
 * - Otherwise races `herdr-app do space.rename` against `timeoutMs` (default 800ms); on
 *   window-closed or timeout, marks backoff and immediately runs the atomic doc+label rename.
 */
export async function runFastSpaceRename(opts: {
  readonly id: string;
  readonly name: string;
  readonly windowClosedUntil: number;
  readonly timeoutMs?: number;
  readonly isWindowClosedError: (err: unknown) => boolean;
  readonly viaAppCommand: () => Promise<unknown>;
  readonly viaDocRename: () => Promise<{ id: string; name: string }>;
  readonly onWindowSlowOrClosed: () => void;
  readonly onWindowHealthy: () => void;
}): Promise<unknown> {
  if (Date.now() < opts.windowClosedUntil) {
    return opts.viaDocRename();
  }
  const budget = opts.timeoutMs ?? HERDR_APP_RENAME_TIMEOUT_MS;
  try {
    const res = await runFastViaApp("space.rename", opts.viaAppCommand, budget);
    opts.onWindowHealthy();
    return res;
  } catch (err) {
    if (opts.isWindowClosedError(err) || isHerdrCommandTimeoutError(err)) {
      opts.onWindowSlowOrClosed();
      return opts.viaDocRename();
    }
    throw err;
  }
}

/** Runs `herdr-app do` with command-specific fast timeout budgets and structured timeout errors. */
export function execHerdrDoCommand(
  bin: string,
  cmd: string,
  args: Record<string, unknown>,
  notInstalled: (err: unknown) => boolean,
  onNotInstalled: () => Error,
): Promise<string> {
  const timeout = resolveCommandTimeoutMs(cmd);
  return new Promise((resolve, reject) => {
    execFile(bin, ["do", cmd, JSON.stringify(args)], { timeout, encoding: "utf8", windowsHide: true }, (err, stdout, stderr) => {
      if (stdout.trim() || !err) return resolve(stdout);
      if (notInstalled(err)) return reject(onNotInstalled());
      if (isHerdrCommandTimeoutError(err)) return reject(new HerdrCommandTimeoutError(cmd, timeout));
      const msg = String(stderr || err?.message || "").trim();
      reject(new Error(/no herdr window|no window|not running/i.test(msg) ? "桌面 herdr 没有打开，先在电脑上打开它" : `桌面 herdr：${msg.slice(0, 200)}`));
    });
  });
}

/**
 * Resolves `HerdrApp.spaces()` with SWR fallback: when `herdr-app ls` stalls past
 * `HERDR_APP_SPACES_SWR_BUDGET_MS` and a warm snapshot or `docs.json` fallback is available,
 * returns the fallback immediately while letting `ls` finish in the background to refresh cache.
 * Preserves immediate rejection (e.g. `NoDesktopApp` / closed window) when `ls` fails quickly
 * or when no fallback exists.
 */
export async function resolveSpacesWithSwr<TLs, TSpace>(opts: {
  readonly loadLs: () => Promise<TLs>;
  readonly mapLs: (ls: TLs) => TSpace[];
  readonly lastSnapshot: TSpace[] | null;
  readonly docFallback: () => TSpace[];
  readonly onLiveSnapshot: (spaces: TSpace[]) => void;
}): Promise<TSpace[]> {
  const liveWork = () =>
    opts.loadLs().then((ls) => {
      const mapped = opts.mapLs(ls);
      opts.onLiveSnapshot(mapped);
      return mapped;
    });
  const fallback = opts.lastSnapshot && opts.lastSnapshot.length > 0 ? opts.lastSnapshot : opts.docFallback();
  if (fallback.length === 0) return liveWork();
  return raceSwrWithFallback(liveWork, HERDR_APP_SPACES_SWR_BUDGET_MS, () => fallback);
}

/** Runs the fast `space.rename` RPC flow, updating cached names immediately and refreshing asynchronously. */
export async function executeFastSpaceRenameRpc(opts: {
  readonly id: string;
  readonly name: string;
  readonly windowClosedUntil: number;
  readonly isWindowClosedError: (err: unknown) => boolean;
  readonly viaAppCommand: () => Promise<unknown>;
  readonly viaDocRename: () => Promise<{ id: string; name: string }>;
  readonly onWindowSlowOrClosed: () => void;
  readonly onWindowHealthy: () => void;
  readonly onRenamed: (resolvedName: string) => void;
  readonly onBackgroundRefresh: () => void;
  readonly wrapError: (err: unknown) => Error;
}): Promise<{ ok: true; result: unknown }> {
  let result: unknown;
  try {
    result = await runFastSpaceRename(opts);
  } catch (err) {
    throw opts.wrapError(err);
  }
  const resolved =
    result && typeof result === "object" && "name" in result && typeof (result as { name?: unknown }).name === "string"
      ? (result as { name: string }).name
      : opts.name;
  opts.onRenamed(resolved);
  opts.onBackgroundRefresh();
  return { ok: true as const, result: result ?? undefined };
}
