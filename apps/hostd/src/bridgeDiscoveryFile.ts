/**
 * Single-Source Atomic Bridge Discovery File Manager (`hostd-browser.json` / `hostd-cu.json`)
 * and CLI Standalone-Fallback Recovery Helper.
 *
 * Structural Invariants (Shift-Left Layer 1):
 *   1. Live-Holder Protection: before writing a discovery file, verifies whether another live
 *      process holds the file (`isProcessAlive(pid)` + authenticated loopback `/v1/health` probe).
 *      Active holders are NEVER overwritten; secondary/test instances mark `ownsDiscoveryFile = false`.
 *   2. Exact-Owner Unlink Fence: `stop()` NEVER unlinks a discovery file unless this instance
 *      legitimately owns it (`ownsDiscoveryFile === true`) AND the on-disk `pid + token + instanceId`
 *      strictly match this instance.
 *   3. Atomic Persistence & Self-Heal: writes via same-directory `wx` temp file + `renameSync`
 *      (mode 0600, safe inside `--permission --allow-fs-write=<home>`). Re-entrant `start()` or
 *      periodic `ensure*Discovery()` heals externally deleted discovery files without spawning
 *      duplicate HTTP servers or leaking sockets.
 *   4. Honest CLI Standalone Fallback: formats explicit warnings, recovery guidance, and
 *      backward-compatible additive JSON metadata when CLI falls back to a short-lived process.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { dirname } from "node:path";

/** Authenticated zero-side-effect loopback health endpoint mounted by resident bridges. */
export const BRIDGE_HEALTH_ENDPOINT = "/v1/health";
/** Bounded loopback probe timeout when checking whether an existing bridge holder is alive. */
export const BRIDGE_HEALTH_PROBE_TIMEOUT_MS = 1_200;
/** Default low-frequency discovery self-heal watchdog interval for resident hostd bridges. */
export const DEFAULT_BRIDGE_SELF_HEAL_INTERVAL_MS = 30_000;
/** Short grace timeout before forcing idle/keep-alive socket teardown during bridge stop(). */
const SERVER_CLOSE_FORCE_GRACE_MS = 250;

export interface BridgeDiscoveryRecord {
  port: number;
  token: string;
  pid?: number;
  instanceId?: string;
  startedAt?: number;
  kind?: "hostd" | "desktop";
  upstream?: unknown;
}

export interface OwnedBridgeDiscoveryState {
  readonly path: string;
  readonly port: number;
  readonly token: string;
  readonly pid: number;
  readonly instanceId: string;
  readonly startedAt: number;
  readonly kind: "hostd" | "desktop";
  readonly extraFields?: Readonly<Record<string, unknown>>;
  /** True ONLY when this instance legitimately claimed/wrote the on-disk discovery file. */
  ownsDiscoveryFile: boolean;
}

export interface BridgeHolderCheckResult {
  readonly active: boolean;
  readonly reason:
    | "missing_or_invalid"
    | "same_instance"
    | "stale_holder_dead"
    | "live_holder_reachable"
    | "live_holder_busy"
    | "test_context_yields_to_live_pid";
  readonly holder?: BridgeDiscoveryRecord;
}

export interface BridgeDiscoveryCheckDeps {
  readonly isPidAliveFn?: (pid: number) => boolean;
  readonly probeReachableFn?: (record: BridgeDiscoveryRecord) => Promise<"reachable" | "refused" | "timeout">;
  readonly env?: NodeJS.ProcessEnv;
}

/** Returns true when executing inside Node's test runner or explicit test context. */
export function isBridgeTestContext(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.NODE_TEST_CONTEXT?.trim());
}

/** Probes whether a local OS PID is still alive without sending a fatal signal. */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: unknown })?.code === "EPERM";
  }
}

/** Parses a bridge discovery JSON file defensively; returns null on missing/corrupted content. */
export function readBridgeDiscoveryFile(bridgePath: string): BridgeDiscoveryRecord | null {
  if (!bridgePath || !existsSync(bridgePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(bridgePath, "utf8")) as Partial<BridgeDiscoveryRecord>;
    const port = Number(raw.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    if (typeof raw.token !== "string" || !raw.token.trim()) return null;
    return {
      port,
      token: raw.token.trim(),
      ...(typeof raw.pid === "number" && Number.isInteger(raw.pid) && raw.pid > 0 ? { pid: raw.pid } : {}),
      ...(typeof raw.instanceId === "string" && raw.instanceId.trim() ? { instanceId: raw.instanceId.trim() } : {}),
      ...(typeof raw.startedAt === "number" && Number.isFinite(raw.startedAt) ? { startedAt: raw.startedAt } : {}),
      ...(raw.kind === "hostd" || raw.kind === "desktop" ? { kind: raw.kind } : {}),
      ...(raw.upstream !== undefined ? { upstream: raw.upstream } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Probes an existing loopback bridge holder using its Bearer token against `/v1/health`.
 * - HTTP 200: current-version live holder confirmed.
 * - HTTP 404 (not 401): older-version live holder confirmed (Bearer token accepted, route absent).
 * - HTTP 401 or ECONNREFUSED: port reused by unrelated server or bridge exited -> `"refused"`.
 * - Timeout/abort: server may be busy -> `"timeout"`.
 */
export async function probeLoopbackBridgeHolder(
  record: BridgeDiscoveryRecord,
  timeoutMs = BRIDGE_HEALTH_PROBE_TIMEOUT_MS,
): Promise<"reachable" | "refused" | "timeout"> {
  try {
    const res = await fetch(`http://127.0.0.1:${record.port}${BRIDGE_HEALTH_ENDPOINT}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${record.token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    void res.body?.cancel?.().catch(() => {});
    if (res.status === 200 || res.status === 404) return "reachable";
    return "refused";
  } catch (err) {
    const stack: unknown[] = [err];
    const seen = new Set<unknown>();
    while (stack.length > 0) {
      const cur = stack.pop();
      if (!cur || typeof cur !== "object" || seen.has(cur)) continue;
      seen.add(cur);
      const rec = cur as { code?: unknown; name?: unknown; cause?: unknown; errors?: unknown };
      if (rec.code === "ECONNREFUSED" || rec.code === "EHOSTUNREACH" || rec.code === "ENETUNREACH") {
        return "refused";
      }
      if (rec.name === "TimeoutError" || rec.name === "AbortError" || rec.code === "ETIMEDOUT") {
        return "timeout";
      }
      if (rec.cause) stack.push(rec.cause);
      if (Array.isArray(rec.errors)) stack.push(...rec.errors);
    }
    return "refused";
  }
}

/** Atomically writes a bridge discovery JSON file (mode 0600, temp file in same directory + rename). */
export function writeBridgeDiscoveryFileAtomic(
  bridgePath: string,
  payload: Record<string, unknown>,
): void {
  const dir = dirname(bridgePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${bridgePath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
      flush: true,
    });
    renameSync(tmpPath, bridgePath);
    if (process.platform !== "win32") {
      try {
        chmodSync(bridgePath, 0o600);
      } catch {
        // ignore chmod errors on restricted filesystems
      }
    }
  } finally {
    rmSync(tmpPath, { force: true });
  }
}

/** Creates an `OwnedBridgeDiscoveryState` descriptor for a newly bound loopback bridge server. */
export function createBridgeDiscoveryState(input: {
  path: string;
  port: number;
  token: string;
  kind?: "hostd" | "desktop";
  extraFields?: Readonly<Record<string, unknown>>;
}): OwnedBridgeDiscoveryState {
  return {
    path: input.path,
    port: input.port,
    token: input.token,
    pid: process.pid,
    instanceId: `br_${process.pid}_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
    startedAt: Date.now(),
    kind: input.kind ?? "hostd",
    ...(input.extraFields ? { extraFields: input.extraFields } : {}),
    ownsDiscoveryFile: false,
  };
}

function serializeDiscoveryState(state: OwnedBridgeDiscoveryState): Record<string, unknown> {
  return {
    port: state.port,
    token: state.token,
    pid: state.pid,
    instanceId: state.instanceId,
    startedAt: state.startedAt,
    kind: state.kind,
    ...(state.extraFields ?? {}),
  };
}

/** Checks whether another live holder currently owns `bridgePath`. */
export async function checkActiveOtherBridgeHolder(
  bridgePath: string,
  self: { pid: number; token: string; instanceId?: string },
  deps?: BridgeDiscoveryCheckDeps,
): Promise<BridgeHolderCheckResult> {
  const existing = readBridgeDiscoveryFile(bridgePath);
  if (!existing) return { active: false, reason: "missing_or_invalid" };

  const samePid = existing.pid === self.pid;
  const sameToken = existing.token === self.token;
  const sameInstance = !self.instanceId || !existing.instanceId || existing.instanceId === self.instanceId;
  if (samePid && sameToken && sameInstance) {
    return { active: false, reason: "same_instance", holder: existing };
  }

  const checkAlive = deps?.isPidAliveFn ?? isProcessAlive;
  const pidAlive = typeof existing.pid === "number" ? checkAlive(existing.pid) : false;
  const probeFn = deps?.probeReachableFn ?? probeLoopbackBridgeHolder;
  const reachability = await probeFn(existing);

  if (reachability === "reachable") {
    return { active: true, reason: "live_holder_reachable", holder: existing };
  }
  if (pidAlive && isBridgeTestContext(deps?.env)) {
    return { active: true, reason: "test_context_yields_to_live_pid", holder: existing };
  }
  if (pidAlive && reachability === "timeout") {
    return { active: true, reason: "live_holder_busy", holder: existing };
  }
  return { active: false, reason: "stale_holder_dead", holder: existing };
}

/**
 * Claims ownership of `state.path` by writing it atomically ONLY if no other live holder exists.
 * If another live holder is active, yields cleanly (`state.ownsDiscoveryFile = false`) without
 * overwriting or corrupting the live holder's discovery file.
 */
export async function claimOrYieldBridgeDiscoveryFile(
  state: OwnedBridgeDiscoveryState,
  deps?: BridgeDiscoveryCheckDeps,
): Promise<{ claimed: boolean; holderCheck: BridgeHolderCheckResult }> {
  const holderCheck = await checkActiveOtherBridgeHolder(
    state.path,
    { pid: state.pid, token: state.token, instanceId: state.instanceId },
    deps,
  );
  if (holderCheck.active) {
    state.ownsDiscoveryFile = false;
    return { claimed: false, holderCheck };
  }
  writeBridgeDiscoveryFileAtomic(state.path, serializeDiscoveryState(state));
  state.ownsDiscoveryFile = true;
  return { claimed: true, holderCheck };
}

/**
 * Synchronous integrity check:
 * - Returns `true` for non-owners (`ownsDiscoveryFile === false`, which deliberately yielded).
 * - For owners (`ownsDiscoveryFile === true`), returns `true` ONLY if the on-disk discovery file
 *   still exists and matches this instance's exact `pid + port + token + instanceId`.
 */
export function isBridgeDiscoveryFileIntactForOwner(state: OwnedBridgeDiscoveryState | null): boolean {
  if (!state) return false;
  if (!state.ownsDiscoveryFile) return true;
  const cur = readBridgeDiscoveryFile(state.path);
  if (!cur) return false;
  return (
    cur.pid === state.pid &&
    cur.port === state.port &&
    cur.token === state.token &&
    (!cur.instanceId || cur.instanceId === state.instanceId)
  );
}

/**
 * Self-heals a missing/corrupted discovery file while this resident bridge server is still listening,
 * without overwriting another live holder or spawning duplicate servers.
 */
export async function ensureBridgeDiscoveryFileSelfHeal(
  state: OwnedBridgeDiscoveryState | null,
  serverListening: boolean,
  deps?: BridgeDiscoveryCheckDeps,
): Promise<{ healed: boolean; ownsDiscoveryFile: boolean }> {
  if (!state || !serverListening) {
    return { healed: false, ownsDiscoveryFile: false };
  }
  if (state.ownsDiscoveryFile && isBridgeDiscoveryFileIntactForOwner(state)) {
    return { healed: false, ownsDiscoveryFile: true };
  }
  const { claimed } = await claimOrYieldBridgeDiscoveryFile(state, deps);
  return { healed: claimed, ownsDiscoveryFile: state.ownsDiscoveryFile };
}

/**
 * Safely removes the discovery file on `stop()` ONLY when this instance owns it AND the
 * current on-disk `pid + token + instanceId` still strictly match this instance.
 */
export function releaseBridgeDiscoveryFileIfOwned(state: OwnedBridgeDiscoveryState | null): boolean {
  if (!state || !state.ownsDiscoveryFile || !existsSync(state.path)) return false;
  try {
    const cur = readBridgeDiscoveryFile(state.path);
    if (!cur) return false;
    const matches =
      cur.pid === state.pid &&
      cur.token === state.token &&
      (!cur.instanceId || cur.instanceId === state.instanceId);
    if (!matches) return false;
    unlinkSync(state.path);
    return true;
  } catch {
    return false;
  }
}

/** Starts a low-frequency `.unref()` watchdog that restores externally deleted discovery files. */
export function startBridgeDiscoverySelfHealWatchdog(
  onTick: () => Promise<void> | void,
  opts?: { intervalMs?: number; env?: NodeJS.ProcessEnv },
): NodeJS.Timeout | null {
  if (opts?.intervalMs === 0) return null;
  if (opts?.intervalMs === undefined && isBridgeTestContext(opts?.env)) return null;
  const intervalMs = Math.max(1_000, Math.floor(opts?.intervalMs ?? DEFAULT_BRIDGE_SELF_HEAL_INTERVAL_MS));
  const timer = setInterval(() => {
    void Promise.resolve(onTick()).catch(() => {});
  }, intervalMs);
  timer.unref?.();
  return timer;
}

/** Closes a loopback HTTP server cleanly without stalling on idle HTTP/1.1 keep-alive sockets. */
export async function closeBridgeHttpServer(srv: Server | null): Promise<void> {
  if (!srv) return;
  srv.closeIdleConnections?.();
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(forceTimer);
      resolve();
    };
    const forceTimer = setTimeout(() => {
      srv.closeAllConnections?.();
      done();
    }, SERVER_CLOSE_FORCE_GRACE_MS);
    forceTimer.unref?.();
    srv.close(() => done());
  });
}

// ---------------------------------------------------------------------------
// CLI Standalone Fallback Warning & Recovery Guidance (Zero Silent Space Loss)
// ---------------------------------------------------------------------------

/** Returns a concise, actionable recovery hint when browser CLI falls back to a short-lived process. */
export function buildBrowserStandaloneRecoveryHint(prefix: string): string {
  return `请先启动或恢复常驻 hostd（运行 herdr-pocket hostd 或打开桌面端），再用「${prefix} status」确认 resident=yes；若需无常驻桥单次运行多步流程，请改用「${prefix} open <url> --snapshot-after」或「${prefix} run -e '...'」。`;
}

/** Formats warning text when `open` / `--new-space` ran in an ephemeral standalone CLI process. */
export function formatBrowserStandaloneEphemeralWarning(opts: {
  op: string;
  spaceId?: string;
  isNewSpace?: boolean;
  prefix: string;
}): string {
  const spaceNote = opts.spaceId
    ? `本次在临时独立进程中${opts.isNewSpace ? "新建" : "打开"}的浏览器空间 "${opts.spaceId}" 会在命令退出后立即销毁，后续「${opts.prefix} snapshot --space ${opts.spaceId}」将找不到该空间。`
    : `当前命令 "${opts.op}" 运行在临时独立进程中，命令退出后不会保留浏览器空间。`;
  return `未检测到运行中的 hostd 常驻浏览器桥（hostd-browser.json 缺失或不可达，resident=false）。${spaceNote}${buildBrowserStandaloneRecoveryHint(opts.prefix)}`;
}

/** Enriches `not_found` errors (e.g. `snapshot --space ai-1`) when CLI fell back to standalone mode. */
export function enrichBrowserStandaloneError(
  err: unknown,
  opts: { op: string; spaceId?: string; prefix: string; usedStandalone: boolean },
): string {
  const baseMsg = err instanceof Error ? err.message : String(err);
  if (!opts.usedStandalone) return baseMsg;
  const isSpaceLookup = Boolean(opts.spaceId) || /浏览器空间.*不存在|空间.*不存在/.test(baseMsg);
  if (!isSpaceLookup) return baseMsg;
  return `${baseMsg}（原因：未检测到 hostd 常驻浏览器桥 hostd-browser.json，当前 CLI 已回退到临时短命独立进程，先前命令创建的空间已在退出时销毁。${buildBrowserStandaloneRecoveryHint(opts.prefix)}）`;
}

/** Formats missing-space CLI message when `resolveCliSpace` finds no active space. */
export function formatBrowserNoSpaceError(prefix: string, resident: boolean): string {
  if (resident) {
    return `还没有浏览器空间：先运行 ${prefix} open <url>，或用 --space <id> 指定。`;
  }
  return `未检测到常驻 hostd 浏览器桥（resident=false），当前临时独立进程内没有可复用的浏览器空间。${buildBrowserStandaloneRecoveryHint(prefix)}`;
}

/** Adds strictly backward-compatible standalone fallback metadata to CLI `--json` payloads. */
export function decorateBrowserStandaloneJson<T extends Record<string, unknown>>(
  res: T,
  opts: { op: string; isNewSpace?: boolean; prefix: string; usedStandalone: boolean },
): T & { resident?: false; ephemeral?: true; warning?: string; recoveryHint?: string } {
  if (!opts.usedStandalone) return res;
  const spaceId = typeof res.spaceId === "string" ? res.spaceId : undefined;
  return {
    ...res,
    resident: false,
    ephemeral: true,
    warning: formatBrowserStandaloneEphemeralWarning({
      op: opts.op,
      spaceId,
      isNewSpace: opts.isNewSpace,
      prefix: opts.prefix,
    }),
    recoveryHint: buildBrowserStandaloneRecoveryHint(opts.prefix),
  };
}
