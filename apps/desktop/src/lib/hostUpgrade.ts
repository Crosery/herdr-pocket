import {
  compareVersions, runToolUpdate, supportsGuardedUpdates, TOOL_UPDATE_TIMEOUT_MS,
  type Device, type GuardedUpdateMode, type HostToolId, type HostTools,
  type ToolUpdateJobSnapshot, type ToolUpdateOutcome, type ToolUpdateRpc,
} from "@herdr-pocket/protocol";
import { appVersion, isTauri } from "./bridge";
import { clientConfigStore } from "./config";
import { localHostIdStore } from "./fonts";
import { logger } from "./log";
import { native, type LocalHostdUpgradeResult } from "./native";
import { suspendHostPortalWatcher } from "./portalClient";
import { rpcCall } from "./relay";
import {
  extractFailedNonHostdTargets, formatHostdUpgradeErrorDetail, isLegacyUnsupervisedHostdRejection,
  isSnapshotLegacyUnsupervisedHostd, localNativeUpgradeRunningMessage, retryFailedNonHostdAfterLocalRescue,
} from "./hostUpgradeRecovery";
import { createStore, liveStore } from "./store";

export type HostUpgradePhase = "starting" | "running" | "restarting" | "done" | "failed" | "deferred";

export interface HostUpgradeEntry {
  hostId: string;
  hostName: string;
  phase: HostUpgradePhase;
  fromVersion?: string;
  targetVersion?: string;
  message: string;
  startedAt: number;
  updatedAt: number;
  sawOffline: boolean;
  reconnectedOldAt?: number;
  jobId?: string;
  /** The shared job tracker owns these entries. A relay snapshot cannot confirm a guarded install. */
  guarded?: boolean;
  handoffId?: string;
  /** Monotonic inventory sequence assigned when this upgrade reached a terminal phase. */
  settledSeq?: number;
}

export interface HostUpgradeState {
  byHost: Record<string, HostUpgradeEntry>;
  /** Increments once per second while any upgrade is active so elapsed-time UI stays fresh. */
  tick: number;
}

export const HOST_UPGRADE_TIMEOUT_MS = TOOL_UPDATE_TIMEOUT_MS;
const RECONNECT_SAME_VERSION_GRACE_MS = 12_000;
const DONE_BANNER_LINGER_MS = 8_000;
/** Brief settle window (ms) after closing the local portal watcher so relay & legacy hostd observe disconnect before retrying. */
export const LEGACY_PORTAL_CLOSE_SETTLE_MS = 350;
const LEGACY_BUSY_ERROR_RE = /当前有活跃任务或操控会话|误判为繁忙/;

export { isLegacyUnsupervisedHostdRejection };
export function isLegacyBusyRejection(raw: string | undefined): boolean {
  return Boolean(raw && LEGACY_BUSY_ERROR_RE.test(raw));
}

export function resolveUpgradeChannel(targetVersion?: string): "beta" | "stable" {
  const probe = bareVersion(targetVersion) || bareVersion(appVersion());
  return /-(?:beta|alpha|rc)\b/i.test(probe) ? "beta" : "stable";
}

function isSnapshotLegacyBusyHostd(snap: ToolUpdateJobSnapshot | undefined): boolean {
  const item = snap?.completed?.find((c) => c.id === "hostd");
  if (!item) return false;
  return (!item.ok || item.status === "failed" || item.status === "deferred") && isLegacyBusyRejection(item.message);
}

export const hostUpgradeStore = createStore<HostUpgradeState>({ byHost: {}, tick: 0 });

let hostInventorySeq = 0;

/**
 * Monotonic logical sequence shared across host inventory RPC dispatches (`host.info` / `tools.check`),
 * relay device-version observations, and update settlement records so late older reads can never
 * overwrite or supersede newer authoritative state.
 */
export function nextHostInventorySeq(): number {
  hostInventorySeq += 1;
  return hostInventorySeq;
}

export function bareVersion(raw: string | undefined): string {
  if (!raw) return "";
  return raw.match(/\d+(?:\.\d+)+(?:-[\w.]+)?/)?.[0] ?? raw.trim().replace(/^v/i, "");
}

export function formatHostdUpgradeError(raw: string, fromVersion?: string): string {
  return formatHostdUpgradeErrorDetail(raw, fromVersion);
}

export function isHostUpgradeActive(entry: HostUpgradeEntry | undefined | null): boolean {
  if (!entry) return false;
  return entry.phase === "starting" || entry.phase === "running" || entry.phase === "restarting";
}

export interface HostUpgradeEvaluation {
  next: HostUpgradeEntry;
  toast?: { text: string; isError?: boolean };
}

/**
 * Pure state-machine transition evaluated whenever the host's `liveStore.devices[hostId]` snapshot
 * changes or the periodic tick runs while an upgrade is in flight.
 */
export function evaluateHostUpgradeDevice(
  entry: HostUpgradeEntry,
  device: Pick<Device, "online" | "version"> | undefined,
  now: number,
): HostUpgradeEvaluation | null {
  if (!isHostUpgradeActive(entry) || entry.guarded || entry.phase === "starting") return null;

  const fromBare = bareVersion(entry.fromVersion);
  const targetBare = bareVersion(entry.targetVersion);
  const liveBare = bareVersion(device?.version);

  if (device?.online && liveBare) {
    const newerThanFrom = Boolean(fromBare && compareVersions(liveBare, fromBare) > 0);
    const reachedTarget = Boolean(targetBare && compareVersions(liveBare, targetBare) >= 0 && (!fromBare || compareVersions(liveBare, fromBare) > 0));
    if (newerThanFrom || reachedTarget) {
      const next: HostUpgradeEntry = {
        ...entry,
        phase: "done",
        targetVersion: liveBare,
        message: `已升级至 v${liveBare} 并重新上线`,
        updatedAt: now,
      };
      return { next, toast: { text: `${entry.hostName} hostd 已升级至 v${liveBare}` } };
    }

    if (entry.phase === "restarting" && entry.sawOffline) {
      if (!entry.reconnectedOldAt) {
        return {
          next: {
            ...entry,
            reconnectedOldAt: now,
            message: `已重连，正在确认新版本上线（当前回报 v${liveBare}）…`,
            updatedAt: now,
          },
        };
      }
      if (now - entry.reconnectedOldAt >= RECONNECT_SAME_VERSION_GRACE_MS) {
        const msg = `重启后版本仍为 v${liveBare}，升级未生效，请在该电脑手动运行 atma update（兼容 hrp / herdr-pocket update）`;
        return {
          next: { ...entry, phase: "failed", message: msg, updatedAt: now },
          toast: { text: `${entry.hostName}：${msg}`, isError: true },
        };
      }
    }
  }

  if (entry.phase === "restarting" && (!device || !device.online) && !entry.sawOffline) {
    return {
      next: {
        ...entry,
        sawOffline: true,
        reconnectedOldAt: undefined,
        message: entry.targetVersion
          ? `守护进程正在重启至 v${entry.targetVersion}，等待重新连入…`
          : "守护进程正在重启，等待重新连入…",
        updatedAt: now,
      },
    };
  }

  if (now - entry.startedAt >= HOST_UPGRADE_TIMEOUT_MS) {
    const msg = `升级等待超时（当前仍为 ${fromBare ? `v${fromBare}` : "旧版本"}），请在该电脑检查网络或运行 atma update（兼容 hrp update）`;
    return {
      next: { ...entry, phase: "failed", message: msg, updatedAt: now },
      toast: { text: `${entry.hostName}：${msg}`, isError: true },
    };
  }

  return null;
}

const trackedHosts = new Map<string, AbortController>();
const pollTimers = new Map<string, ReturnType<typeof setInterval>>();
const portalHoldReleases = new Map<string, () => void>();
const doneClearTimers = new Map<string, ReturnType<typeof setTimeout>>();
const toastCallbacks = new Map<string, (text: string, isError?: boolean) => void>();
let watcherInstalled = false;
let tickTimer: ReturnType<typeof setInterval> | null = null;

function releasePortalHold(hostId: string): void {
  const fn = portalHoldReleases.get(hostId);
  if (!fn) return;
  portalHoldReleases.delete(hostId);
  try {
    fn();
  } catch {
    // ignore cleanup failure
  }
}

function holdPortalUntilSettled(hostId: string, release: () => void): void {
  releasePortalHold(hostId);
  portalHoldReleases.set(hostId, release);
}

function patchEntry(hostId: string, entry: HostUpgradeEntry | null): void {
  if (!entry || entry.phase === "restarting" || entry.phase === "done" || entry.phase === "failed" || entry.phase === "deferred") {
    releasePortalHold(hostId);
  }
  hostUpgradeStore.set((cur) => {
    const nextMap = { ...cur.byHost };
    if (entry) nextMap[hostId] = entry;
    else delete nextMap[hostId];
    return { ...cur, byHost: nextMap };
  });
  syncGlobalWatchers();
}

function stopPoll(hostId: string): void {
  const t = pollTimers.get(hostId);
  if (t !== undefined) {
    clearInterval(t);
    pollTimers.delete(hostId);
  }
}

function scheduleDoneClear(hostId: string, updatedAt: number): void {
  const prev = doneClearTimers.get(hostId);
  if (prev !== undefined) clearTimeout(prev);
  const timer = setTimeout(() => {
    doneClearTimers.delete(hostId);
    const cur = hostUpgradeStore.get().byHost[hostId];
    if (cur && cur.phase === "done" && cur.updatedAt === updatedAt) {
      patchEntry(hostId, null);
    }
  }, DONE_BANNER_LINGER_MS);
  (timer as unknown as { unref?: () => void }).unref?.();
  doneClearTimers.set(hostId, timer);
}

function emitToast(hostId: string, text: string, isError = false): void {
  toastCallbacks.get(hostId)?.(text, isError);
}

function sweepAllHosts(now = Date.now()): void {
  const byHost = hostUpgradeStore.get().byHost;
  const devices = liveStore.get().devices;
  for (const [hostId, entry] of Object.entries(byHost)) {
    if (!isHostUpgradeActive(entry)) continue;
    const res = evaluateHostUpgradeDevice(entry, devices[hostId], now);
    if (!res) continue;
    let next = res.next;
    if (!isHostUpgradeActive(next)) {
      stopPoll(hostId);
      next = { ...next, settledSeq: nextHostInventorySeq() };
    }
    patchEntry(hostId, next);
    if (next.phase === "done") scheduleDoneClear(hostId, next.updatedAt);
    if (res.toast) emitToast(hostId, res.toast.text, res.toast.isError);
  }
}

function syncGlobalWatchers(): void {
  const hasActive = Object.values(hostUpgradeStore.get().byHost).some(isHostUpgradeActive);
  if (hasActive && !watcherInstalled) {
    watcherInstalled = true;
    liveStore.subscribe(() => sweepAllHosts());
  }
  if (hasActive && tickTimer === null && typeof setInterval === "function") {
    tickTimer = setInterval(() => {
      sweepAllHosts();
      if (Object.values(hostUpgradeStore.get().byHost).some(isHostUpgradeActive)) {
        hostUpgradeStore.set((s) => ({ ...s, tick: s.tick + 1 }));
      } else if (tickTimer !== null) {
        clearInterval(tickTimer);
        tickTimer = null;
      }
    }, 1000);
  } else if (!hasActive && tickTimer !== null) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

function applySnapshot(hostId: string, snap: ToolUpdateJobSnapshot): void {
  const cur = hostUpgradeStore.get().byHost[hostId];
  if (!cur || !isHostUpgradeActive(cur)) return;
  const now = Date.now();
  const item = snap.completed?.find((c) => c.id === "hostd");
  if (item) {
    stopPoll(hostId);
    if (!item.ok || item.status === "failed") {
      const msg = formatHostdUpgradeError(item.message || "升级失败", cur.fromVersion);
      patchEntry(hostId, {
        ...cur,
        phase: "failed",
        message: msg,
        updatedAt: now,
        settledSeq: nextHostInventorySeq(),
      });
      emitToast(hostId, `${cur.hostName} hostd 升级失败：${msg}`, true);
      return;
    }
    if (item.status === "up_to_date") {
      const ver = bareVersion(item.toVersion || cur.fromVersion);
      const msg = ver ? `已是最新版本 v${ver}` : item.message || "已是最新版本";
      patchEntry(hostId, {
        ...cur,
        phase: "done",
        targetVersion: ver || undefined,
        message: msg,
        updatedAt: now,
        settledSeq: nextHostInventorySeq(),
      });
      scheduleDoneClear(hostId, now);
      emitToast(hostId, `${cur.hostName} hostd ${msg}`);
      return;
    }
    // `restarting` or `updated`: keep tracking until liveStore reports the new version online!
    const nextTarget = bareVersion(item.toVersion) || cur.targetVersion;
    const isTrackedRestart = Boolean(item.toVersion);
    patchEntry(hostId, {
      ...cur,
      phase: "restarting",
      targetVersion: nextTarget,
      message: isTrackedRestart
        ? `已安装 v${nextTarget}，正在重启并等待重新上线…`
        : "已触发后台自更新（下载与重启通常需 20–90 秒），等待重新上线…",
      updatedAt: now,
    });
    sweepAllHosts(now);
    return;
  }

  if (snap.running) {
    patchEntry(hostId, {
      ...cur,
      phase: "running",
      jobId: snap.jobId,
      message: snap.currentMessage || "正在下载并校验新版 hostd…",
      updatedAt: now,
    });
  }
}

export function dismissHostUpgrade(hostId: string): void {
  trackedHosts.get(hostId)?.abort();
  trackedHosts.delete(hostId);
  stopPoll(hostId);
  const timer = doneClearTimers.get(hostId);
  if (timer !== undefined) clearTimeout(timer);
  doneClearTimers.delete(hostId);
  toastCallbacks.delete(hostId);
  clearLocalHostCoUpgradeEntry(hostId);
  patchEntry(hostId, null);
}

export interface LegacyHostdRecoveryDeps {
  rpc?: typeof rpcCall;
  runLocalCli?: (opts?: { channel?: "stable" | "beta"; targetVersion?: string }) => Promise<LocalHostdUpgradeResult>;
  suspendPortal?: (hostId: string) => () => void;
  isLocalHost?: boolean;
  sleep?: (ms: number) => Promise<void>;
}

function hasCallableTauriInvoke(): boolean {
  const g = globalThis as { __TAURI_INTERNALS__?: { invoke?: unknown } };
  return typeof g.__TAURI_INTERNALS__?.invoke === "function";
}

function defaultIsLocalHostTarget(hostId: string): boolean {
  return Boolean(isTauri() && hasCallableTauriInvoke() && localHostIdStore.get() && localHostIdStore.get() === hostId);
}

/**
 * Runs the whitelisted local `hrp`/`herdr-pocket update` CLI directly on `[本机]` to bypass
 * legacy hostd false-busy rejections (e.g. v0.3.32). Refuses unmanaged source checkouts.
 */
export async function runLocalNativeHostdUpgrade(
  hostId: string,
  hostName: string,
  opts: {
    fromVersion?: string; targetVersion?: string; tools?: HostTools;
    onToast?: (text: string, isError?: boolean) => void;
    runLocalCli?: LegacyHostdRecoveryDeps["runLocalCli"];
    reason?: "busy" | "unsupervised";
  } = {},
): Promise<{ ok: boolean; message: string }> {
  if (opts.onToast) toastCallbacks.set(hostId, opts.onToast);
  const liveDev = liveStore.get().devices[hostId];
  const fromVersion = bareVersion(opts.fromVersion || liveDev?.version) || undefined;
  const targetVersion = bareVersion(opts.targetVersion) || undefined;
  const now = Date.now();

  if (opts.tools?.guard?.managedInstall === false) {
    const msg = "当前主机以源码/非托管目录运行，暂不支持本机直连升级，请在该电脑手动更新";
    patchEntry(hostId, {
      hostId,
      hostName,
      phase: "failed",
      fromVersion,
      targetVersion,
      message: msg,
      startedAt: now,
      updatedAt: now,
      sawOffline: false,
      settledSeq: nextHostInventorySeq(),
    });
    emitToast(hostId, `${hostName}：${msg}`, true);
    return { ok: false, message: msg };
  }

  stopPoll(hostId);
  const runningEntry: HostUpgradeEntry = {
    hostId,
    hostName,
    phase: "running",
    guarded: false,
    fromVersion,
    targetVersion,
    message: localNativeUpgradeRunningMessage(opts.reason),
    startedAt: now,
    updatedAt: now,
    sawOffline: false,
  };
  patchEntry(hostId, runningEntry);

  const runCli = opts.runLocalCli ?? native.upgradeLocalHostd;
  try {
    const res = await runCli({
      channel: resolveUpgradeChannel(targetVersion),
      ...(targetVersion ? { targetVersion } : {}),
    });
    if (res.ok) {
      const restartedAt = Date.now();
      const msg = targetVersion
        ? `本机 CLI 已安装 v${targetVersion}，正在等待后台重新上线…`
        : res.message || "本机 CLI 已完成更新，正在等待后台重新上线…";
      patchEntry(hostId, {
        ...runningEntry,
        phase: "restarting",
        guarded: false,
        message: msg,
        updatedAt: restartedAt,
      });
      emitToast(hostId, `${hostName}：${msg}`, false);
      sweepAllHosts(restartedAt);
      return { ok: true, message: msg };
    }
    const errMsg = res.message || res.stderr || "本机直连升级失败";
    patchEntry(hostId, {
      ...runningEntry,
      phase: "failed",
      message: errMsg,
      updatedAt: Date.now(),
      settledSeq: nextHostInventorySeq(),
    });
    emitToast(hostId, `${hostName} 本机直连升级失败：${errMsg}`, true);
    return { ok: false, message: errMsg };
  } catch (err) {
    const errMsg = (err as Error)?.message || "本机直连升级失败";
    patchEntry(hostId, {
      ...runningEntry,
      phase: "failed",
      message: errMsg,
      updatedAt: Date.now(),
      settledSeq: nextHostInventorySeq(),
    });
    emitToast(hostId, `${hostName} 本机直连升级失败：${errMsg}`, true);
    return { ok: false, message: errMsg };
  }
}

export type LegacyHostdRecoveryResult =
  | { mode: "local_cli"; ok: boolean; message: string }
  | { mode: "remote_retry"; snapshot?: ToolUpdateJobSnapshot; error?: string; releasePortal?: () => void };

/**
 * Resolves the expected `targetVersion` when tracking a remote host upgrade after legacy recovery.
 * Legacy v0.3.32 daemons default to the stable release channel (e.g. 0.3.44), so passing a desktop
 * beta version (e.g. 0.3.45-beta.2) as `targetVersion` would trigger a false version-mismatch error
 * in `runToolUpdate`. Prefer the host's own reported `toVersion` or `tools.hostd.latest` instead.
 */
function resolveLegacyRemoteTargetVersion(
  snapshot: ToolUpdateJobSnapshot | undefined,
  tools: HostTools | null | undefined,
  requestedTargetVersion: string | undefined,
  fromVersion: string | undefined,
): string | undefined {
  const item = snapshot?.completed?.find((c) => c.id === "hostd");
  const itemTo = bareVersion(item?.toVersion);
  if (itemTo) return itemTo;
  const hostLatest = bareVersion(tools?.latest?.hostd);
  if (hostLatest) return hostLatest;
  const req = bareVersion(requestedTargetVersion);
  // If desktop is on a prerelease channel (`-beta`, `-rc`, etc.) while the remote host is a legacy
  // daemon upgrading via its default stable channel, omit strict targetVersion pinning so the host's
  // own receipt/toVersion governs verification.
  if (req && /-/.test(req) && fromVersion && !/-/.test(fromVersion)) {
    return undefined;
  }
  return req || undefined;
}

/** Waits for an active host upgrade entry to reach a terminal phase (used by fleet canary gating). */
async function waitForHostUpgradeSettlement(
  hostId: string,
  signal: AbortSignal,
  sleep: (ms: number) => Promise<void>,
  maxWaitMs = HOST_UPGRADE_TIMEOUT_MS,
): Promise<HostUpgradeEntry | undefined> {
  const deadline = Date.now() + maxWaitMs;
  while (!signal.aborted) {
    const cur = hostUpgradeStore.get().byHost[hostId];
    if (!cur || !isHostUpgradeActive(cur)) return cur;
    sweepAllHosts();
    const afterSweep = hostUpgradeStore.get().byHost[hostId];
    if (!afterSweep || !isHostUpgradeActive(afterSweep)) return afterSweep;
    if (Date.now() >= deadline) return afterSweep;
    await sleep(500);
  }
  return hostUpgradeStore.get().byHost[hostId];
}

/**
 * Automated fallback when a legacy hostd rejects an explicit update with a false-busy error:
 * - On `[本机]` (co-located Tauri app): runs the whitelisted local CLI directly.
 * - On remote hosts: immediately tears down all `"portal"` streams (global watcher + per-portal
 *   frame streams, bypassing the 120s grace delay), finishes idle AI browser spaces, waits briefly
 *   for disconnect propagation, and retries `tools.update` once.
 * - CRITICAL (v0.3.32 two-stage preflight): when `retrySnap.running === true`, the legacy daemon
 *   still has to download the release and run a SECOND `preflightHost()` inside `beforeActivate`,
 *   so we MUST keep portal streams suspended until the caller transitions into `restarting` or a
 *   terminal state via the returned `releasePortal()` callback!
 */
export async function tryRecoverLegacyHostdUpgrade(
  hostId: string,
  hostName: string,
  opts: LegacyHostdRecoveryDeps & {
    fromVersion?: string;
    targetVersion?: string;
    tools?: HostTools;
    onToast?: (text: string, isError?: boolean) => void;
    holdPortalWhileRunning?: boolean;
    reason?: "busy" | "unsupervised";
  } = {},
): Promise<LegacyHostdRecoveryResult> {
  const isLocal = opts.isLocalHost ?? defaultIsLocalHostTarget(hostId);
  if (isLocal) {
    const res = await runLocalNativeHostdUpgrade(hostId, hostName, {
      fromVersion: opts.fromVersion,
      targetVersion: opts.targetVersion,
      tools: opts.tools,
      onToast: opts.onToast,
      runLocalCli: opts.runLocalCli,
      reason: opts.reason,
    });
    return { mode: "local_cli", ...res };
  }

  const call = opts.rpc ?? rpcCall;
  const suspendPortal = opts.suspendPortal ?? suspendHostPortalWatcher;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const resumePortal = suspendPortal(hostId);
  let transferReleaseToCaller = false;
  try {
    await closeIdleBrowserSpacesForLegacyUpgrade(hostId, call).catch(() => undefined);
    await sleep(LEGACY_PORTAL_CLOSE_SETTLE_MS);
    const retrySnap = await call(
      hostId,
      "tools.update",
      { targets: ["hostd"], waitMs: 3_000, force: true },
      20_000,
    );
    const stillRunning = Boolean(retrySnap?.running && !isSnapshotLegacyBusyHostd(retrySnap));
    if (stillRunning && opts.holdPortalWhileRunning !== false) {
      transferReleaseToCaller = true;
      return { mode: "remote_retry", snapshot: retrySnap, releasePortal: resumePortal };
    }
    return { mode: "remote_retry", snapshot: retrySnap };
  } catch (err) {
    return { mode: "remote_retry", error: (err as Error)?.message || "重试升级失败" };
  } finally {
    if (!transferReleaseToCaller) {
      resumePortal();
    }
  }
}

/**
 * Starts (or attaches to) a remote `hostd` self-update for `hostId`, persisting progress across
 * Settings tab switches and watching `liveStore.devices[hostId]` until the upgraded version comes
 * back online or fails.
 */
export async function startHostdUpgrade(
  hostId: string,
  hostName: string,
  opts: LegacyHostdRecoveryDeps & {
    fromVersion?: string;
    targetVersion?: string;
    mode?: "automatic";
    force?: boolean;
    tools?: HostTools;
    onToast?: (text: string, isError?: boolean) => void;
  } = {},
): Promise<void> {
  const existing = hostUpgradeStore.get().byHost[hostId];
  if (isHostUpgradeActive(existing)) return;
  if (opts.onToast) toastCallbacks.set(hostId, opts.onToast);
  else toastCallbacks.delete(hostId);
  const { signal } = link;
  if (opts.mode === "automatic") {
    if (!opts.tools?.guard?.autoInstall || localUpgradeCandidate({})?.hostId !== hostId) return;
    await trackUpdate({ hostId, hostName, ...opts, targets: ["hostd"] }, {}, signal, opts.mode);
    return;
  }
  const liveDev = liveStore.get().devices[hostId];
  const fromVersion = bareVersion(opts.fromVersion || liveDev?.version) || undefined;
  const targetVersion = bareVersion(opts.targetVersion) || undefined;
  const now = Date.now();
  const call = opts.rpc ?? rpcCall;

  const start: HostUpgradeEntry = {
    hostId,
    hostName,
    phase: "starting",
    fromVersion,
    targetVersion,
    message: "正在向主机下发升级指令…",
    startedAt: now,
    updatedAt: now,
    sawOffline: false,
  };
  patchEntry(hostId, start);

  try {
    // Use a short initial waitMs (3s) so tracked hostd returns promptly with `running: true`
    // and we can stream live `tools.updateStatus` progress updates instead of blocking the RPC.
    let snap = await call(
      hostId,
      "tools.update",
      { targets: ["hostd"], waitMs: 3_000, ...(opts.force ? { force: true } : {}) },
      20_000,
    );
    if (signal.aborted || hostUpgradeStore.get().byHost[hostId] !== start) return;
    let recoveredLegacy = false;
    const isLocal = opts.isLocalHost ?? defaultIsLocalHostTarget(hostId);
    if (isSnapshotLegacyUnsupervisedHostd(snap) && isLocal) {
      await runLocalNativeHostdUpgrade(hostId, hostName, {
        fromVersion, targetVersion, tools: opts.tools, onToast: opts.onToast,
        runLocalCli: opts.runLocalCli, reason: "unsupervised",
      });
      return;
    }
    if (isSnapshotLegacyBusyHostd(snap)) {
      const recovered = await tryRecoverLegacyHostdUpgrade(hostId, hostName, {
        fromVersion,
        targetVersion,
        tools: opts.tools,
        onToast: opts.onToast,
        rpc: opts.rpc,
        runLocalCli: opts.runLocalCli,
        suspendPortal: opts.suspendPortal,
        isLocalHost: opts.isLocalHost,
        sleep: opts.sleep,
        holdPortalWhileRunning: true,
      });
      if (recovered.mode === "local_cli") return;
      if (signal.aborted) {
        recovered.releasePortal?.();
        return;
      }
      if (recovered.releasePortal) {
        holdPortalUntilSettled(hostId, recovered.releasePortal);
      }
      if (recovered.snapshot) {
        snap = recovered.snapshot;
        recoveredLegacy = true;
      }
    }
    if (snap.handoffId || snap.completed.some((item) => item.id === "hostd" && item.handoffId)) {
      const effectiveTargetVersion = recoveredLegacy
        ? resolveLegacyRemoteTargetVersion(snap, opts.tools, targetVersion, fromVersion)
        : targetVersion;
      try {
        await trackUpdate(
          { hostId, hostName, targets: ["hostd"], tools: opts.tools, fromVersion, targetVersion: effectiveTargetVersion },
          {
            rpc: opts.rpc,
            runLocalCli: opts.runLocalCli,
            suspendPortal: opts.suspendPortal,
            isLocalHost: opts.isLocalHost,
            sleep: opts.sleep,
          },
          signal,
          undefined,
          snap,
        );
      } finally {
        releasePortalHold(hostId);
      }
      return;
    }
    applySnapshot(hostId, snap);

    const after = hostUpgradeStore.get().byHost[hostId];
    if (!after || after.phase !== "running" || !snap.running) {
      releasePortalHold(hostId);
      return;
    }

    stopPoll(hostId);
    let inFlight = false;
    let consecutiveErrors = 0;
    const timer = setInterval(() => {
      if (inFlight) return;
      const latest = hostUpgradeStore.get().byHost[hostId];
      if (!latest || latest.phase !== "running") {
        stopPoll(hostId);
        return;
      }
      inFlight = true;
      void call(hostId, "tools.updateStatus", { jobId: snap.jobId }, 8_000)
        .then((next) => {
          if (signal.aborted || hostUpgradeStore.get().byHost[hostId] !== latest) return;
          consecutiveErrors = 0;
          if (!next) {
            // Daemon restarted cleanly before we polled completion: move to restarting watcher.
            stopPoll(hostId);
            patchEntry(hostId, {
              ...latest,
              phase: "restarting",
              message: "守护进程正在重启，等待重新上线…",
              updatedAt: Date.now(),
            });
            sweepAllHosts();
            return;
          }
          applySnapshot(hostId, next);
        })
        .catch(() => {
          if (signal.aborted || hostUpgradeStore.get().byHost[hostId] !== latest) return;
          consecutiveErrors += 1;
          const dev = liveStore.get().devices[hostId];
          if (!dev?.online || consecutiveErrors >= 3) {
            stopPoll(hostId);
            patchEntry(hostId, {
              ...latest,
              phase: "restarting",
              sawOffline: !dev?.online,
              message: "守护进程正在重启，等待重新上线…",
              updatedAt: Date.now(),
            });
            sweepAllHosts();
          }
        })
        .finally(() => {
          inFlight = false;
        });
    }, 1_200);
    pollTimers.set(hostId, timer);
  } catch (err) {
    if (signal.aborted || hostUpgradeStore.get().byHost[hostId] !== start) return;
    stopPoll(hostId);
    const raw = (err as Error)?.message || "升级请求失败";
    const msg = /unsupported|unknown/i.test(raw)
      ? "当前主机后台版本过旧，不支持远程升级，请在该电脑运行 atma update（兼容 hrp update）"
      : raw;
    patchEntry(hostId, {
      hostId,
      hostName,
      phase: "failed",
      fromVersion,
      targetVersion,
      message: msg,
      startedAt: now,
      updatedAt: Date.now(),
      sawOffline: false,
      settledSeq: nextHostInventorySeq(),
    });
    emitToast(hostId, `${hostName} 升级 hostd 失败：${msg}`, true);
  }
}

export interface FleetUpdateEntry {
  hostId: string;
  hostName: string;
  tools?: HostTools | null;
  targets: readonly HostToolId[];
  fromVersion?: string;
  targetVersion?: string;
}

export interface FleetUpdateResult extends Omit<ToolUpdateOutcome, "status"> {
  hostId: string;
  status: ToolUpdateOutcome["status"] | "paused";
  /** Monotonic inventory sequence assigned when this fleet host result settled. */
  settledSeq?: number;
}

export interface FleetUpdateOptions {
  rpc?: ToolUpdateRpc;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  runLocalCli?: LegacyHostdRecoveryDeps["runLocalCli"];
  suspendPortal?: LegacyHostdRecoveryDeps["suspendPortal"];
  isLocalHost?: boolean;
  onResult?: (result: FleetUpdateResult) => void;
  onProgress?: (hostId: string, snapshot: ToolUpdateJobSnapshot, restarting: boolean) => void;
}

export const fleetUpdateStore = createStore<{ running: boolean; results: FleetUpdateResult[] }>({
  running: false,
  results: [],
});
// The first verified machine is the canary. Limit the blast radius of each subsequent wave.
const FLEET_BATCH_SIZE = 3;
let link = new AbortController();
let currentFleet: { key: string; promise: Promise<FleetUpdateResult[]> } | undefined;

function publishFleetEvent(callback: () => void) {
  try {
    callback();
  } catch (error) {
    logger.warn("update", `update observer failed: ${(error as Error)?.message}`);
  }
}

async function trackUpdate(
  entry: FleetUpdateEntry,
  opts: FleetUpdateOptions,
  signal: AbortSignal,
  mode?: GuardedUpdateMode,
  initial?: ToolUpdateJobSnapshot,
): Promise<FleetUpdateResult> {
  const { hostId, hostName, targets } = entry;
  const trackHost = targets.includes("hostd");
  const fromVersion = bareVersion(entry.fromVersion);
  const targetVersion = bareVersion(entry.targetVersion);
  const startedAt = Date.now();
  if (trackHost && !initial && isHostUpgradeActive(hostUpgradeStore.get().byHost[hostId])) {
    return {
      hostId,
      status: "deferred",
      message: "后台已有更新任务，请等待核验结果",
      settledSeq: nextHostInventorySeq(),
    };
  }
  if (signal.aborted) {
    return {
      hostId,
      status: "paused",
      message: "连接已更改，未下发更新",
      settledSeq: nextHostInventorySeq(),
    };
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  signal.addEventListener("abort", stop, { once: true });
  if (trackHost) {
    trackedHosts.set(hostId, controller);
    patchEntry(hostId, {
      hostId,
      hostName,
      fromVersion,
      targetVersion,
      guarded: true,
      phase: "starting",
      message: "正在核验更新能力…",
      startedAt,
      updatedAt: startedAt,
      sawOffline: false,
    });
  }
  const outcome = await runToolUpdate({
    hostId,
    targets,
    mode,
    tools: entry.tools ?? undefined,
    fromVersion,
    targetVersion,
    initial,
    signal: controller.signal,
    now: opts.now,
    sleep: opts.sleep,
    rpc: opts.rpc ?? rpcCall,
    onProgress(snapshot, restarting) {
      if (controller.signal.aborted) return;
      const current = hostUpgradeStore.get().byHost[hostId];
      if (trackHost && current?.guarded) {
        const item = snapshot.completed.find((c) => c.id === "hostd");
        if (restarting) {
          releasePortalHold(hostId);
        }
        patchEntry(hostId, {
          ...current,
          phase: restarting ? "restarting" : "running",
          jobId: snapshot.jobId,
          handoffId: snapshot.handoffId ?? item?.handoffId,
          updatedAt: Date.now(),
          targetVersion: bareVersion(item?.toVersion) || targetVersion,
          message: restarting ? "等待后台重启并通过健康检查…" : snapshot.currentMessage || "正在更新组件…",
        });
      }
      publishFleetEvent(() => opts.onProgress?.(hostId, snapshot, restarting));
    },
  });
  signal.removeEventListener("abort", stop);
  const current = hostUpgradeStore.get().byHost[hostId];
  if (trackedHosts.get(hostId) === controller) trackedHosts.delete(hostId);

  // Automatic legacy busy / [本机] unsupervised fallback for explicit manual/fleet updates
  const legacyBusy = isLegacyBusyRejection(outcome.message) || isSnapshotLegacyBusyHostd(outcome.snapshot);
  const legacyUnsupervised = isLegacyUnsupervisedHostdRejection(outcome.message) || isSnapshotLegacyUnsupervisedHostd(outcome.snapshot);
  const isLocal = opts.isLocalHost ?? defaultIsLocalHostTarget(hostId);
  if (
    !controller.signal.aborted &&
    trackHost &&
    mode !== "automatic" &&
    (outcome.status === "failed" || outcome.status === "deferred") &&
    (legacyBusy || (legacyUnsupervised && isLocal))
  ) {
    const recovered = await tryRecoverLegacyHostdUpgrade(hostId, hostName, {
      fromVersion: fromVersion || current?.fromVersion, targetVersion: targetVersion || current?.targetVersion,
      tools: entry.tools ?? undefined, onToast: mode !== "fleet" ? toastCallbacks.get(hostId) : undefined,
      rpc: (opts.rpc as typeof rpcCall | undefined) ?? rpcCall, runLocalCli: opts.runLocalCli,
      suspendPortal: opts.suspendPortal, isLocalHost: opts.isLocalHost, sleep: opts.sleep,
      holdPortalWhileRunning: true, reason: legacyUnsupervised && !legacyBusy ? "unsupervised" : "busy",
    });
    if (recovered.mode === "local_cli") {
      if (recovered.ok && mode === "fleet") {
        // Fleet canary MUST wait until the local daemon actually reconnects on the newer version
        // instead of releasing wave 2 while still `restarting`.
        const sleepFn = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
        const settled = await waitForHostUpgradeSettlement(hostId, controller.signal, sleepFn);
        if (settled?.phase === "done") {
          const failedOther = extractFailedNonHostdTargets(outcome.snapshot, targets);
          const followUp = await retryFailedNonHostdAfterLocalRescue({
            hostId, failedTargets: failedOther, hostdMessage: settled.message, hostdTargetVersion: settled.targetVersion,
            rpc: opts.rpc ?? rpcCall, signal: controller.signal, now: opts.now, sleep: opts.sleep,
            onProgress: (snap, restarting) => publishFleetEvent(() => opts.onProgress?.(hostId, snap, restarting)),
          });
          return { hostId, status: followUp.status, message: followUp.message, settledSeq: nextHostInventorySeq() };
        }
        return {
          hostId,
          status: settled?.phase === "failed" ? "failed" : "deferred",
          message: settled?.message || "本机 CLI 已触发重启，等待重连验证超时",
          settledSeq: nextHostInventorySeq(),
        };
      }
      return { hostId, status: recovered.ok ? "completed" : "failed", message: recovered.message, settledSeq: nextHostInventorySeq() };
    }
    const releaseRemotePortal = recovered.releasePortal;
    try {
      if (recovered.snapshot && !isSnapshotLegacyBusyHostd(recovered.snapshot)) {
        const retrySnap = recovered.snapshot;
        const retryItem = retrySnap.completed.find((c) => c.id === "hostd");
        const effectiveTargetVersion = resolveLegacyRemoteTargetVersion(
          retrySnap,
          entry.tools,
          targetVersion || current?.targetVersion,
          fromVersion || current?.fromVersion,
        );
        if (retrySnap.handoffId || retryItem?.handoffId) {
          let releasedOnRestart = false;
          const retried = await runToolUpdate({
            hostId,
            targets: ["hostd"],
            mode,
            tools: entry.tools ?? undefined,
            fromVersion,
            targetVersion: effectiveTargetVersion,
            initial: retrySnap,
            signal: controller.signal,
            now: opts.now,
            sleep: opts.sleep,
            rpc: opts.rpc ?? rpcCall,
            onProgress(snap, restarting) {
              if (restarting && !releasedOnRestart) {
                releasedOnRestart = true;
                releaseRemotePortal?.();
              }
              publishFleetEvent(() => opts.onProgress?.(hostId, snap, restarting));
            },
          });
          const settledAfter = nextHostInventorySeq();
          const retryPhase = retried.status === "completed" ? "done" : retried.status === "deferred" ? "deferred" : "failed";
          const retryMsg =
            retryPhase === "failed" ? formatHostdUpgradeError(retried.message, fromVersion) : retried.message;
          const ts = Date.now();
          if (current) {
            patchEntry(hostId, {
              ...current,
              phase: retryPhase,
              updatedAt: ts,
              settledSeq: settledAfter,
              message: retryMsg,
              handoffId: retried.receipt?.id ?? retried.snapshot?.handoffId,
              jobId: retried.snapshot?.jobId,
              targetVersion: retried.receipt?.toVersion ?? current.targetVersion,
            });
            if (retryPhase === "done") scheduleDoneClear(hostId, ts);
          }
          return { hostId, ...retried, message: retryMsg, settledSeq: settledAfter };
        }
        if (retrySnap.running || retryItem?.ok) {
          if (releaseRemotePortal) {
            holdPortalUntilSettled(hostId, releaseRemotePortal);
          }
          if (current) {
            patchEntry(hostId, { ...current, guarded: false });
          }
          applySnapshot(hostId, retrySnap);
          const st = hostUpgradeStore.get().byHost[hostId];
          if (mode === "fleet" && st && isHostUpgradeActive(st)) {
            const sleepFn = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
            const settled = await waitForHostUpgradeSettlement(hostId, controller.signal, sleepFn);
            const settledAfter = nextHostInventorySeq();
            return {
              hostId,
              status: settled?.phase === "done" ? "completed" : settled?.phase === "failed" ? "failed" : "deferred",
              message: settled?.message || "已暂停预览并重新启动后台更新",
              snapshot: retrySnap,
              settledSeq: settledAfter,
            };
          }
          const settledAfter = nextHostInventorySeq();
          return {
            hostId,
            status: st?.phase === "failed" ? "failed" : "completed",
            message: st?.message || "已暂停预览并重新启动后台更新",
            snapshot: retrySnap,
            settledSeq: settledAfter,
          };
        }
      }
    } finally {
      if (releaseRemotePortal && !portalHoldReleases.has(hostId)) {
        releaseRemotePortal();
      }
    }
  }

  const settledSeq = nextHostInventorySeq();
  if (!controller.signal.aborted && trackHost && current?.guarded) {
    const phase = outcome.status === "completed" ? "done" : outcome.status === "deferred" ? "deferred" : "failed";
    const updatedAt = Date.now();
    const displayMessage =
      phase === "failed" ? formatHostdUpgradeError(outcome.message, fromVersion || current.fromVersion) : outcome.message;
    patchEntry(hostId, {
      ...current,
      phase,
      updatedAt,
      settledSeq,
      message: displayMessage,
      handoffId: outcome.receipt?.id ?? outcome.snapshot?.handoffId,
      jobId: outcome.snapshot?.jobId,
      targetVersion: outcome.receipt?.toVersion ?? current.targetVersion,
    });
    if (phase === "done") scheduleDoneClear(hostId, updatedAt);
    if (mode !== "fleet") emitToast(hostId, `${hostName}：${displayMessage}`, phase === "failed");
  }
  return { hostId, ...outcome, settledSeq };
}

/** One guarded job per computer, including hostd last. No speculative writes to old hosts. */
export function dispatchFleetUpdates(
  entries: readonly FleetUpdateEntry[],
  opts: FleetUpdateOptions = {},
): Promise<FleetUpdateResult[]> {
  const unique = new Map<string, FleetUpdateEntry>();
  for (const entry of entries) {
    const previous = unique.get(entry.hostId);
    unique.set(entry.hostId, {
      ...entry,
      targets: [...new Set([...(previous?.targets ?? []), ...entry.targets])],
    });
  }
  const hosts = [...unique.values()];
  const key = JSON.stringify(
    hosts
      .map(({ hostId, targets, fromVersion, targetVersion }) => [
        hostId,
        [...targets].sort(),
        fromVersion,
        targetVersion,
      ])
      .sort(([a], [b]) => String(a).localeCompare(String(b))),
  );
  if (currentFleet) {
    if (currentFleet.key === key) return currentFleet.promise;
    return Promise.resolve(hosts.map(({ hostId }) => ({ hostId, status: "paused", message: "已有批量更新正在执行" })));
  }
  const { signal } = link;
  const run = async (): Promise<FleetUpdateResult[]> => {
    const results = new Map<string, FleetUpdateResult>();
    const record = (result: FleetUpdateResult) => {
      results.set(result.hostId, result);
      if (signal.aborted) return;
      fleetUpdateStore.set({ running: true, results: [...results.values()] });
      publishFleetEvent(() => opts.onResult?.(result));
    };
    const ready: FleetUpdateEntry[] = [];
    for (const host of hosts) {
      if (!supportsGuardedUpdates(host.tools)) {
        record({
          hostId: host.hostId,
          status: "unsupported",
          message: "请先在该电脑手动升级后台服务",
          settledSeq: nextHostInventorySeq(),
        });
      } else ready.push(host);
    }
    let verified = false;
    let failed = false;
    for (let pos = 0; pos < ready.length; ) {
      if (failed || signal.aborted) {
        for (const { hostId } of ready.slice(pos)) {
          record({
            hostId,
            status: "paused",
            message: signal.aborted ? "连接已更改，未下发更新" : "前一批更新未通过，已暂停",
            settledSeq: nextHostInventorySeq(),
          });
        }
        break;
      }
      const batch = ready.slice(pos, pos + (verified ? FLEET_BATCH_SIZE : 1));
      pos += batch.length;
      await Promise.all(
        batch.map(async (host) => {
          const result = await trackUpdate(host, opts, signal, "fleet");
          if (result.status === "completed") verified = true;
          if (result.status === "failed") failed = true;
          record(result);
        }),
      );
    }
    return hosts.map(({ hostId }) => results.get(hostId)!);
  };
  const promise = Promise.resolve()
    .then(run)
    .finally(() => {
      if (currentFleet?.promise !== promise) return;
      currentFleet = undefined;
      fleetUpdateStore.set((state) => ({ ...state, running: false }));
    });
  currentFleet = { key, promise };
  fleetUpdateStore.set({ running: true, results: [] });
  return promise;
}

export type NonHostdToolId = Exclude<HostToolId, "hostd">;

export interface DispatchHostToolUpdateOptions {
  hostId: string;
  hostName: string;
  targets: HostToolId[];
  fromVersion?: string;
  targetVersion?: string;
  tools?: HostTools;
  /** Explicit user-initiated manual/force update bypasses busy deferral on supporting daemons. */
  force?: boolean;
  onToast?: (text: string, isError?: boolean) => void;
  runNonHostd?: (targets: NonHostdToolId[]) => Promise<void>;
  runHostd?: (
    hostId: string,
    hostName: string,
    opts: {
      fromVersion?: string;
      targetVersion?: string;
      tools?: HostTools;
      force?: boolean;
      onToast?: (text: string, isError?: boolean) => void;
    },
  ) => Promise<void>;
}

export interface DispatchHostToolUpdateResult {
  nonHostdTargets: NonHostdToolId[];
  routedHostdToUpgradeStore: boolean;
}

/**
 * Splits a multi-target tool update so non-`hostd` components run first while `"hostd"`
 * always routes through `startHostdUpgrade` / `hostUpgradeStore` restart-and-version convergence tracking.
 */
export async function dispatchHostToolUpdate(
  opts: DispatchHostToolUpdateOptions,
): Promise<DispatchHostToolUpdateResult> {
  const seen = new Set<HostToolId>();
  const nonHostdTargets: NonHostdToolId[] = [];
  let includesHostd = false;
  for (const id of opts.targets) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (id === "hostd") includesHostd = true;
    else nonHostdTargets.push(id);
  }

  if (nonHostdTargets.length > 0 && opts.runNonHostd) {
    await opts.runNonHostd(nonHostdTargets);
  }

  if (includesHostd) {
    const runHostd = opts.runHostd ?? startHostdUpgrade;
    await runHostd(opts.hostId, opts.hostName, {
      fromVersion: opts.fromVersion,
      targetVersion: opts.targetVersion,
      tools: opts.tools,
      ...(opts.force ? { force: true } : {}),
      onToast: opts.onToast,
    });
  }

  return {
    nonHostdTargets,
    routedHostdToUpgradeStore: includesHostd,
  };
}

// A pending capability read belongs to one link only. A late reply must neither start an
// install on the next link nor remove its reservation for the same host/version.
const coUpgrades = new Map<string, symbol>();
const coUpgradeRetryAfter = new Map<string, number>();
/** Cooldown after a transient co-upgrade failure before automatic retry is allowed (prevents spam while never bricking). */
export const CO_UPGRADE_FAILED_COOLDOWN_MS = 10 * 60 * 1000;

/** Clears any cached co-upgrade dedup entry for `hostId` (e.g. after dismissal or explicit auto-update toggle). */
export function clearLocalHostCoUpgradeEntry(hostId: string): void {
  const prefix = `${hostId}@`;
  for (const key of [...coUpgrades.keys()]) {
    if (key.startsWith(prefix)) coUpgrades.delete(key);
  }
  for (const key of [...coUpgradeRetryAfter.keys()]) {
    if (key.startsWith(prefix)) coUpgradeRetryAfter.delete(key);
  }
}

export interface ToggleHostAutoUpdateResult {
  ok: boolean;
  autoInstall?: boolean;
  managedInstall?: boolean;
  triggered?: boolean;
  toastText: string;
  isError: boolean;
}

/**
 * Toggles per-host automatic installation via `tools.setAutoUpdate`, clears stale local co-upgrade
 * dedup entries when enabling, and returns a clear user-facing toast (including friendly guidance
 * when targeting an older daemon like 0.3.32 or an unmanaged source checkout).
 */
export async function toggleHostAutoUpdate(opts: {
  hostId: string;
  hostName: string;
  hostVersion?: string;
  next: boolean;
  rpc?: typeof rpcCall;
  triggerLocalCoUpgrade?: () => boolean;
}): Promise<ToggleHostAutoUpdateResult> {
  const call = opts.rpc ?? rpcCall;
  try {
    const res = await call(opts.hostId, "tools.setAutoUpdate", { autoInstall: opts.next }, 10_000);
    if ((opts.next && res.managedInstall === false) || res.ok === false) {
      return {
        ok: false,
        autoInstall: false,
        managedInstall: res.managedInstall,
        triggered: false,
        toastText:
          res.message ||
          `${opts.hostName} 以源码/非托管目录运行，无法自动更新后台服务，请在该电脑手动更新`,
        isError: true,
      };
    }
    if (res.autoInstall) {
      clearLocalHostCoUpgradeEntry(opts.hostId);
      (opts.triggerLocalCoUpgrade ?? maybeAutoUpgradeLocalHost)();
      return {
        ok: true,
        autoInstall: true,
        managedInstall: res.managedInstall,
        triggered: Boolean(res.triggered),
        toastText: res.triggered
          ? `${opts.hostName} 已开启自动更新，正在后台空闲升级`
          : `${opts.hostName} 已开启自动更新（空闲时自动安装新版本）`,
        isError: false,
      };
    }
    return {
      ok: true,
      autoInstall: false,
      managedInstall: res.managedInstall,
      triggered: false,
      toastText: `${opts.hostName} 已关闭自动更新`,
      isError: false,
    };
  } catch (err) {
    const raw = (err as Error)?.message || "切换自动更新失败";
    if (/unknown method|unsupported/i.test(raw)) {
      const ver = bareVersion(opts.hostVersion);
      return {
        ok: false,
        toastText: `${opts.hostName} 后台版本（${ver ? `v${ver}` : "旧版"}）暂不支持远程切换自动更新，请先升级该电脑后台至最新版`,
        isError: true,
      };
    }
    return {
      ok: false,
      toastText: `${opts.hostName} 切换自动更新失败：${raw}`,
      isError: true,
    };
  }
}

export interface SuiteHostPlan {
  hostId: string;
  hostName: string;
  targets: HostToolId[];
  tools?: HostTools;
  fromVersion?: string;
  targetVersion?: string;
  onToast?: (text: string, isError?: boolean) => void;
}

export interface SuiteHostOutcome {
  hostId: string;
  hostName: string;
  ok: boolean;
  deferred?: boolean;
  errors: string[];
  completedCount: number;
  inProgressCount: number;
  /** Total non-failed items handled (completedCount + inProgressCount). */
  updatedCount: number;
}

/**
 * Executes a full-suite update for a single host with truthful result tracking:
 * - Non-hostd components: calls `tools.update` with `force: true`, polls `tools.updateStatus`
 *   until completion (or bounded timeout), and inspects every `completed` item for failures.
 * - `hostd`: invokes `startHostdUpgrade` with `force: true` (preserving `onToast` so async restart
 *   failures always surface to the user), reads the real `hostUpgradeStore` phase, and strictly
 *   distinguishes `completedCount` (`done`) from `inProgressCount` (`starting`/`running`/`restarting`).
 */
export async function executeSuiteHostUpdate(
  plan: SuiteHostPlan,
  deps: {
    rpc?: typeof rpcCall; runHostd?: typeof startHostdUpgrade;
    pollIntervalMs?: number; maxPollAttempts?: number; sleep?: (ms: number) => Promise<void>;
    isLocalHost?: boolean; runLocalCli?: LegacyHostdRecoveryDeps["runLocalCli"];
  } = {},
): Promise<SuiteHostOutcome> {
  const call = deps.rpc ?? rpcCall;
  const runHostd = deps.runHostd ?? startHostdUpgrade;
  const pollIntervalMs = deps.pollIntervalMs ?? 1_500;
  const maxPollAttempts = deps.maxPollAttempts ?? 60;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  const nonHostdTargets = plan.targets.filter((id): id is NonHostdToolId => id !== "hostd");
  const includesHostd = plan.targets.includes("hostd");
  const errors: string[] = [];
  let deferred = false;
  let completedCount = 0;
  let inProgressCount = 0;

  if (nonHostdTargets.length > 0) {
    try {
      let snap = await call(
        plan.hostId,
        "tools.update",
        { targets: nonHostdTargets, waitMs: 15_000, force: true },
        30_000,
      );
      let attempts = 0;
      while (snap.running && attempts < maxPollAttempts) {
        attempts += 1;
        await sleep(pollIntervalMs);
        const next = await call(plan.hostId, "tools.updateStatus", { jobId: snap.jobId }, 8_000);
        if (!next) {
          errors.push("组件更新任务状态丢失");
          break;
        }
        snap = next;
      }
      if (snap.running) {
        errors.push("组件更新超时未完成");
      } else {
        for (const item of snap.completed) {
          if (item.status === "failed" || (!item.ok && item.status !== "deferred")) {
            errors.push(`${item.id}: ${item.message || "更新失败"}`);
          } else if (item.status === "deferred") {
            deferred = true;
          } else {
            completedCount += 1;
          }
        }
        const missing = nonHostdTargets.filter((id) => !snap.completed.some((c) => c.id === id));
        if (missing.length > 0) {
          errors.push(`未返回组件更新结果（${missing.join("、")}）`);
        }
      }
    } catch (err) {
      errors.push((err as Error)?.message || "组件更新失败");
    }
  }

  if (includesHostd) {
    try {
      await runHostd(plan.hostId, plan.hostName, {
        fromVersion: plan.fromVersion, targetVersion: plan.targetVersion, tools: plan.tools, force: true,
        onToast: plan.onToast, rpc: deps.rpc, isLocalHost: deps.isLocalHost, runLocalCli: deps.runLocalCli,
      });
      const state = hostUpgradeStore.get().byHost[plan.hostId];
      if (state?.phase === "failed") {
        errors.push(state.message || "后台更新失败");
      } else if (state?.phase === "deferred") {
        deferred = true;
      } else if (state?.phase === "done") {
        completedCount += 1;
      } else if (state && isHostUpgradeActive(state)) {
        inProgressCount += 1;
      } else {
        inProgressCount += 1;
      }
    } catch (err) {
      errors.push((err as Error)?.message || "后台更新失败");
    }
  }

  return {
    hostId: plan.hostId,
    hostName: plan.hostName,
    ok: errors.length === 0,
    ...(deferred ? { deferred } : {}),
    errors,
    completedCount,
    inProgressCount,
    updatedCount: completedCount + inProgressCount,
  };
}

/**
 * Legacy 0.3.32 busy-false-positive recovery helper: finishes idle resident AI browser spaces
 * via the real `browser.act({ op: "finish", spaceId, actor: "user" })` RPC while skipping spaces
 * where an agent is actively working (`ownership === "agentWorking"`).
 */
export async function closeIdleBrowserSpacesForLegacyUpgrade(
  hostId: string,
  rpc: typeof rpcCall = rpcCall,
): Promise<{ closedCount: number; skippedActiveCount: number; failedCount: number; error?: string }> {
  try {
    const status = await rpc(hostId, "browser.status", {}, 8_000);
    const spaces = Array.isArray(status?.spaces) ? status.spaces : [];
    let closedCount = 0;
    let skippedActiveCount = 0;
    let failedCount = 0;
    for (const sp of spaces) {
      if (!sp?.id) continue;
      if (sp.ownership === "agentWorking") {
        skippedActiveCount += 1;
        continue;
      }
      const res = await rpc(
        hostId,
        "browser.act",
        { op: "finish", spaceId: sp.id, actor: "user" },
        10_000,
      ).catch(() => null);
      if (res?.ok === true) closedCount += 1;
      else failedCount += 1;
    }
    return { closedCount, skippedActiveCount, failedCount };
  } catch (err) {
    return {
      closedCount: 0,
      skippedActiveCount: 0,
      failedCount: 0,
      error: (err as Error)?.message || "读取浏览器空间失败",
    };
  }
}

/** Clears the Desktop <-> co-located hostd co-upgrade deduplication set (called on link teardown / tests). */
export function resetLocalHostCoUpgradeDedup(): void {
  coUpgrades.clear();
  coUpgradeRetryAfter.clear();
  link.abort();
  link = new AbortController();
  currentFleet = undefined;
  fleetUpdateStore.set({ running: false, results: [] });
  for (const hostId of Object.keys(hostUpgradeStore.get().byHost)) dismissHostUpgrade(hostId);
}

export interface LocalHostCoUpgradeOptions {
  localHostId?: string | null;
  appVersion?: string;
  devices?: Record<string, Device>;
  triggerUpgrade?: typeof startHostdUpgrade;
  now?: () => number;
}

function localUpgradeCandidate(opts: LocalHostCoUpgradeOptions) {
  if (!isTauri()) return;
  const { loaded, config, problems, error } = clientConfigStore.get();
  if (!loaded || error || problems?.some((problem) => problem.level === "error")) return;
  if (config?.update?.autoCheck !== true || config.update.autoInstall !== true) return;
  const hostId = (opts.localHostId !== undefined ? opts.localHostId : localHostIdStore.get())?.trim();
  if (!hostId) return;
  const host = (opts.devices ?? liveStore.get().devices)[hostId];
  if (!host || host.kind !== "host" || !host.online || isHostUpgradeActive(hostUpgradeStore.get().byHost[hostId])) return;
  const targetVer = bareVersion(opts.appVersion ?? appVersion());
  const hostVer = bareVersion(host.version);
  if (!targetVer || !hostVer || compareVersions(targetVer, hostVer) <= 0) return;
  return { hostId, name: host.name || hostId, targetVer, hostVer };
}

/** Returns true when a capability check starts. Only an explicitly opted-in host may receive a write. */
export function maybeAutoUpgradeLocalHost(opts: LocalHostCoUpgradeOptions = {}): boolean {
  const candidate = localUpgradeCandidate(opts);
  if (!candidate) return false;
  const nowFn = opts.now ?? Date.now;
  const { hostId, targetVer, hostVer } = candidate;
  const key = `${hostId}@${targetVer}`;
  const retryAt = coUpgradeRetryAfter.get(key);
  if (retryAt !== undefined) {
    if (nowFn() < retryAt) return false;
    coUpgradeRetryAfter.delete(key);
    coUpgrades.delete(key);
  }
  if (coUpgrades.has(key)) return false;
  const probe = Symbol();
  coUpgrades.set(key, probe);
  let dispatched = false;
  void rpcCall(hostId, "host.info", {}).then(async (info) => {
    // Legacy hosts silently ignore mode. Never send them a speculative tools.update.
    if (coUpgrades.get(key) !== probe || info?.tools?.guard?.autoInstall !== true) return;
    const current = localUpgradeCandidate(opts);
    if (current?.hostId !== hostId || current.targetVer !== targetVer || current.hostVer !== hostVer) return;
    const fromVersion = bareVersion(info.version) || hostVer;
    if (compareVersions(targetVer, fromVersion) <= 0) return;
    dispatched = true;
    logger.info("update", `co-upgrading local hostd ${hostId} from v${fromVersion} to Desktop v${targetVer}`);
    await (opts.triggerUpgrade ?? startHostdUpgrade)(hostId, current.name, {
      fromVersion,
      targetVersion: targetVer,
      mode: "automatic",
      tools: info.tools,
    });
    // If the host deferred because it was busy, release the dedup latch so the next idle event can retry.
    // If it failed transiently, hold a bounded cooldown (preventing retry storms while never permanently bricking).
    const settled = hostUpgradeStore.get().byHost[hostId];
    if (coUpgrades.get(key) === probe) {
      if (settled?.phase === "deferred") {
        coUpgrades.delete(key);
      } else if (settled?.phase === "failed") {
        coUpgradeRetryAfter.set(key, nowFn() + CO_UPGRADE_FAILED_COOLDOWN_MS);
      }
    }
  }).catch((err) => {
    logger.warn("update", `local hostd co-upgrade skipped: ${(err as Error).message}`);
    if (coUpgrades.get(key) === probe) coUpgrades.delete(key);
  }).finally(() => {
    if (!dispatched && coUpgrades.get(key) === probe) coUpgrades.delete(key);
  });
  return true;
}
