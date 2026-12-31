import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  compareVersions,
  formatHostBusyReasons,
  isReleaseEligibleForChannel,
  type GuardedUpdateMode,
  type HostdUpdateReceipt,
  type HostToolId,
  type HostTools,
  type ToolUpdateGuard,
  type ToolUpdateItemResult,
  type ToolUpdateJobSnapshot,
  type UpdateChannel,
} from "@herdr-pocket/protocol";
import {
  VERSION,
  extractTarGz,
  findLayout,
  update as runManagedUpdate,
  type Layout,
  type UpdateOptions,
  type UpdateResult,
} from "@herdr-pocket/update";
import { findPrograms, isHerdrWindowClosedError, NoDesktopApp } from "./create.ts";
import { armWatchdog, blocksAutomaticUpgrade, confirmWatchdog, HostBusyError, preflightHost, readHostdHandoff } from "./hostdWatchdog.ts";
import { binaryVersion, shouldSkipHerdrAutoUpdate, shouldSkipUnifloAutoUpdate, stageTool, secureUrl, type StageId } from "./stageTool.ts";
import { inspectAppBundles, replaceAppBundles, stageDesktop } from "./stageDesktop.ts";
import type { downloadWithResilience } from "./computerUseRuntime.ts";
import { tryJoinUpdate } from "./toolUpdateAdmission.ts";
import { defaultHcBin } from "./platform.ts";
import { herdrAppPlaces, herdrAppVersion, releasesUrl } from "./upstream.ts";

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface AppLatestTarget {
  url: string;
  sha256: string;
}

export interface AppLatestManifest {
  version: string;
  targets?: Record<string, AppLatestTarget>;
}

export interface ToolUpdateDeps {
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  now?: () => number;
  hostVersion?: string;
  runCmd?: (cmd: string, args: string[], timeoutMs: number) => Promise<ExecResult>;
  fetchText?: (url: string, timeoutMs: number) => Promise<string>;
  fetchBytes?: (url: string, timeoutMs: number) => Promise<Buffer>;
  findPrograms?: (names: string[]) => Promise<Map<string, string>>;
  hcBin?: () => string;
  hc?: {
    version?: string;
    available: () => Promise<boolean>;
    hello: () => Promise<{ version?: string; generation?: number } | undefined>;
  };
  app?: {
    ls: () => Promise<unknown>;
    command: (cmd: any, args: Record<string, unknown>) => Promise<unknown>;
  };
  herdrAppPlaces?: (platform?: NodeJS.Platform, home?: string, env?: NodeJS.ProcessEnv) => string[];
  herdrAppVersion?: (places?: string[]) => Promise<string | undefined>;
  getTools: () => HostTools;
  setToolVersion: (id: "hc" | "herdr" | "uniflo" | "app", version: string | undefined) => void;
  setLatestVersion: (id: "hc" | "herdr" | "uniflo" | "app" | "hostd", version: string | undefined) => void;
  refreshUpstream: () => Promise<void>;
  getToolBin: (id: "herdr" | "uniflo") => string | undefined;
  setToolBin: (id: "herdr" | "uniflo", bin: string) => void;
  updateHostd?: (
    onProgress?: (message: string) => void,
    opts?: { force?: boolean; mode?: GuardedUpdateMode },
  ) => Promise<ToolUpdateItemResult>;
  hostdHandoff?: () => HostdUpdateReceipt | undefined;
  resumeRollback?: (handoffId: string) => Promise<void>;
  automaticEnabled?: (id: HostToolId) => boolean;
  isManagedInstall?: () => boolean;
  channel?: () => UpdateChannel;
  busy?: (id: HostToolId) => boolean | Promise<boolean>;
  busyReasons?: () => string[];
  download?: typeof downloadWithResilience;
  stage?: (id: StageId) => Promise<ToolUpdateItemResult>;
  log?: (msg: string) => void;
}

const bareVer = (raw: string | undefined): string => {
  if (!raw) return "";
  return raw.match(/\d+(?:\.\d+)+(?:-[\w.]+)?/)?.[0] ?? raw.trim().replace(/^v/i, "");
};

async function defaultRunCmd(cmd: string, args: string[], timeoutMs: number): Promise<ExecResult> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (process.platform !== "win32") {
    if (!env.HOME) env.HOME = homedir();
    if (!env.PATH) env.PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
  }
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { timeout: timeoutMs, encoding: "utf8", windowsHide: true, maxBuffer: 4 * 1024 * 1024, env },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ code: 0, stdout: stdout ?? "", stderr: stderr ?? "" });
          return;
        }
        const code = (err as { code?: unknown }).code;
        if (typeof code === "number" && !(err as { killed?: boolean }).killed) {
          resolve({ code, stdout: stdout ?? "", stderr: stderr ?? "" });
        } else {
          reject(err);
        }
      },
    );
  });
}

export function installedCoreVersion(bin = defaultHcBin()): Promise<string | undefined> {
  return binaryVersion(defaultRunCmd, bin, "hc").catch(() => undefined);
}

export function formatFetchError(err: unknown): string {
  const name = err instanceof Error ? err.name : "";
  const msg = err instanceof Error ? err.message : String(err);
  if (
    name === "TimeoutError" ||
    name === "AbortError" ||
    /aborted due to timeout|timed out|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT/i.test(msg)
  ) {
    return "连接上游更新源超时，请稍后重试";
  }
  return msg || "网络请求失败";
}

function isRetryableFetchError(err: unknown): boolean {
  const name = err instanceof Error ? err.name : "";
  const msg = err instanceof Error ? err.message : String(err);
  return (
    name === "TimeoutError" ||
    name === "AbortError" ||
    /aborted due to timeout|timed out|HTTP 5\d\d|ECONNRESET|ECONNREFUSED|ENOTFOUND|UND_ERR|fetch failed/i.test(msg)
  );
}

async function defaultFetchText(url: string, timeoutMs: number): Promise<string> {
  if (url.startsWith("file:")) {
    const { readFile } = await import("node:fs/promises");
    return readFile(fileURLToPath(url), "utf8");
  }
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { "User-Agent": "herdr-pocket-hostd" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      lastErr = err;
      if (attempt === 0 && isRetryableFetchError(err)) {
        await new Promise((r) => setTimeout(r, 400));
        continue;
      }
      break;
    }
  }
  throw new Error(formatFetchError(lastErr));
}

async function defaultFetchBytes(url: string, timeoutMs: number): Promise<Buffer> {
  if (url.startsWith("file:")) {
    const { readFile } = await import("node:fs/promises");
    return readFile(fileURLToPath(url));
  }
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { "User-Agent": "herdr-pocket-hostd" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      lastErr = err;
      if (attempt === 0 && isRetryableFetchError(err)) {
        await new Promise((r) => setTimeout(r, 400));
        continue;
      }
      break;
    }
  }
  throw new Error(formatFetchError(lastErr));
}

type ReadHandoff = () => HostdUpdateReceipt["status"];

export interface HostdSelfUpdateHooks {
  fromVersion?: string;
  handoffId?: string;
  deferOnBusy?: boolean;
  /** Explicit user-initiated force update bypasses busy deferral while retaining health & rollback gates. */
  allowBusy?: boolean;
  findLayout?: () => Layout;
  runUpdate?: (opts: UpdateOptions) => Promise<UpdateResult>;
  scheduleRestart?: (root: string, log: (msg: string) => void) => void;
  canActivate?: (root: string, version: string) => boolean;
  enabled?: () => boolean;
  onHandoff?: (read: ReadHandoff) => void;
  log?: (msg: string) => void;
}

export function formatHostdUpdateError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err || "");
  if (/not a release install|git checkout|findLayout/i.test(raw)) {
    return "当前主机以源码/非标准目录运行，不支持远程自更新，请在该电脑更新后重启";
  }
  if (/another update is running|\.update\.lock/i.test(raw)) {
    return "该电脑已有升级任务正在进行，请稍候等待重连";
  }
  if (/can't write to|EACCES|EPERM/i.test(raw)) {
    return `安装目录无写入权限：${raw}`;
  }
  if (/timeout|timed out|ETIMEDOUT|aborted/i.test(raw)) {
    return "下载更新包超时，请检查该电脑网络后重试";
  }
  if (/sha256|checksum|mismatch/i.test(raw)) {
    return `安装包校验失败：${raw}`;
  }
  return raw || "后台服务自更新失败";
}

function progressMessageFromUpdateLog(line: string): string | null {
  const clean = line.trim();
  if (!clean) return null;
  const dlMatch = /^downloading\s+(\d+(?:\.\d+)+(?:-[\w.]+)?)/i.exec(clean);
  if (dlMatch) return `正在下载 v${dlMatch[1]} 安装包…`;
  if (/^downloading\b/i.test(clean)) return "正在下载新版本安装包…";
  if (/^installed\s+(\d+(?:\.\d+)+(?:-[\w.]+)?)/i.test(clean)) {
    const v = /^installed\s+(\d+(?:\.\d+)+(?:-[\w.]+)?)/i.exec(clean)?.[1];
    return v ? `已校验并安装 v${v}，准备重启守护进程…` : "已校验并安装新版本，准备重启守护进程…";
  }
  if (/mirror|fallback|retry/i.test(clean)) return "正在切换更新源下载…";
  return null;
}

/**
 * Runs a preflighted, tracked in-process hostd self-update: downloads, verifies SHA-256, extracts,
 * smoke-tests, and swaps the `current` symlink while keeping RPC alive so clients receive real
 * progress (`tools.updateStatus`) and real errors. The independent watcher rechecks ownership,
 * work and RPC/relay health before restarting and again before reporting a healthy release.
 */
export async function defaultUpdateHostd(
  onProgress?: (message: string) => void,
  hooks: HostdSelfUpdateHooks = {},
): Promise<ToolUpdateItemResult> {
  const fromVersion = hooks.fromVersion ?? VERSION;
  let handoffId: string | undefined;
  const log = hooks.log ?? (() => {});
  let layout: Layout;
  try {
    onProgress?.("正在检查安装目录与最新版本…");
    layout = (hooks.findLayout ?? findLayout)();
  } catch (e) {
    return {
      id: "hostd",
      ok: false,
      status: "failed",
      fromVersion,
      message: formatHostdUpdateError(e),
    };
  }

  try {
    // The injectable restart hook represents an externally coordinated upgrade. In production
    // prove service ownership before downloading and again at the handoff, under the install lock.
    const allowBusy = hooks.allowBusy === true;
    if (!hooks.scheduleRestart) await preflightHost(layout.root, { allowBusy });
    const res = await (hooks.runUpdate ?? runManagedUpdate)({
      service: "host",
      beforeActivate: hooks.scheduleRestart ? undefined : async (plan) => {
        if (hooks.canActivate && !hooks.canActivate(layout.root, plan.to)) throw new Error("已取消自动安装或此版本已回滚");
        onProgress?.("正在核验守护服务与回滚准备状态…");
        const ticket = await armWatchdog(
          layout.root,
          plan,
          await preflightHost(layout.root, { allowBusy }),
          { id: hooks.handoffId, allowBusy },
        );
        return () => {
          if (hooks.enabled && !hooks.enabled()) throw new Error("自动安装已关闭");
          confirmWatchdog(layout.root, ticket);
          handoffId = ticket.id;
          hooks.onHandoff?.(() => {
            const live = readHostdHandoff(layout.root, ticket.deviceId, ticket.current);
            return live?.id === ticket.id && ticket.oldPid === process.pid ? live.status : "superseded";
          });
        };
      },
      downloadBundle: async (mirrors, destPath, expectedSha256) => {
        const { downloadWithResilience } = await import("./computerUseRuntime.ts");
        const secure = mirrors.filter((url) => new URL(url).protocol === "https:");
        await downloadWithResilience({ mirrors: secure, destPath, expectedSha256, requireChecksum: true });
      },
      restart: false,
      layout,
      log: (line) => {
        log(`hostd update: ${line}`);
        const step = progressMessageFromUpdateLog(line);
        if (step) onProgress?.(step);
      },
    });
    if (!res.changed) {
      return {
        id: "hostd",
        ok: true,
        status: "up_to_date",
        fromVersion: res.from || fromVersion,
        toVersion: res.to || fromVersion,
        message: `Pocket 守护进程已是最新 v${res.to || fromVersion}`,
      };
    }

    onProgress?.(`已安装 v${res.to}，正在重启守护进程…`);
    hooks.scheduleRestart?.(layout.root, log);

    return {
      id: "hostd",
      ok: true,
      status: "restarting",
      ...(handoffId ? { handoffId } : {}),
      fromVersion: res.from || fromVersion,
      toVersion: res.to,
      message: `已安装 v${res.to}，正在重启并自动重连…`,
    };
  } catch (e) {
    if (hooks.deferOnBusy && e instanceof HostBusyError) {
      return { id: "hostd", ok: false, status: "deferred", fromVersion, message: "这台电脑正在使用，空闲后自动重试" };
    }
    return {
      id: "hostd",
      ok: false,
      status: "failed",
      fromVersion,
      message: formatHostdUpdateError(e),
    };
  }
}

function selectAppTarget(
  manifest: AppLatestManifest,
  plat: NodeJS.Platform,
  arch: string,
): { key: string; target: AppLatestTarget } | null {
  const targets = manifest.targets;
  if (!targets || typeof targets !== "object") return null;
  const order: string[] =
    plat === "darwin"
      ? arch === "x64"
        ? ["macos-x86_64", "macos-aarch64"]
        : ["macos-aarch64", "macos-x86_64"]
      : plat === "win32"
        ? arch === "arm64"
          ? ["windows-aarch64", "windows-x86_64"]
          : ["windows-x86_64", "windows-aarch64"]
        : arch === "arm64"
          ? ["linux-aarch64", "linux-x86_64"]
          : ["linux-x86_64", "linux-aarch64"];
  for (const key of order) {
    const t = targets[key];
    if (t && typeof t.url === "string" && typeof t.sha256 === "string" && t.url && t.sha256) {
      return { key, target: t };
    }
  }
  return null;
}

function findExtractedItem(root: string, predicate: (name: string, full: string) => boolean, maxDepth = 4): string | null {
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    let entries;
    try {
      entries = readdirSync(cur.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = join(cur.dir, ent.name);
      if (predicate(ent.name, full)) return full;
      if (ent.isDirectory() && cur.depth + 1 <= maxDepth) {
        queue.push({ dir: full, depth: cur.depth + 1 });
      }
    }
  }
  return null;
}

function canWriteTarget(targetPath: string): boolean {
  try {
    if (existsSync(targetPath)) {
      accessSync(targetPath, constants.W_OK);
    }
    accessSync(dirname(targetPath), constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export class ToolUpdateManager {
  private deps: ToolUpdateDeps;
  private staged: ToolUpdateGuard["staged"] = {};
  private deferred = new Map<HostToolId, GuardedUpdateMode>();
  private handoff?: { mode?: GuardedUpdateMode; read: ReadHandoff };
  private startupHandoff?: string;
  private draining?: Promise<void>;
  private unifloExternalSkipNoted = new Set<string>(); private herdrExternalSkipNoted = new Set<string>();
  private activeJob: {
    allowBusy: boolean;
    mode?: GuardedUpdateMode;
    snapshot: ToolUpdateJobSnapshot;
    donePromise: Promise<ToolUpdateJobSnapshot>;
  } | null = null;

  constructor(deps: ToolUpdateDeps) {
    this.deps = deps;
    // Only a process born into an active switch can inherit the old watcher's work.
    const receipt = deps.resumeRollback && deps.hostdHandoff?.();
    if (receipt?.status === "armed" || receipt?.rollbackPending) this.startupHandoff = receipt.id;
  }

  /** A running process is the only positive acknowledgement of a staged binary. */
  observeRuntime(id: StageId, running: string, installed?: string): void {
    const disk = installed ?? this.staged[id];
    if (!disk) return;
    if (compareVersions(disk, running) > 0) this.staged[id] = disk;
    else delete this.staged[id];
  }

  guardState(): ToolUpdateGuard {
    const hostd = this.deps.hostdHandoff?.();
    const deferred = new Set(this.deferred.keys());
    if (hostd?.rollbackPending) deferred.add("hostd");
    const managedInstall = this.deps.isManagedInstall?.();
    const reasons = this.deps.busyReasons?.();
    return {
      autoInstall: this.deps.automaticEnabled?.("hostd") === true,
      ...(managedInstall === false ? { managedInstall: false } : {}),
      staged: { ...this.staged },
      deferred: [...deferred],
      ...(reasons && reasons.length > 0 ? { busyReasons: reasons } : {}),
      ...(hostd ? { hostd } : {}),
    };
  }

  /** Immediately drops any queued automatic-mode deferrals when auto-update is turned off (keeps explicit fleet deferrals). */
  clearDeferredAutomatic(): void {
    for (const [id, request] of this.deferred) {
      if (request === "automatic") this.deferred.delete(id);
    }
  }

  /** The original host can survive the handoff if work starts after the RPC returned. */
  trackHandoff(mode: GuardedUpdateMode | undefined, read: ReadHandoff): void {
    this.handoff = { mode, read };
  }

  /** The local upgrade-health probe must see any active component work, but not its own handoff. */
  hasComponentWork(): boolean {
    const job = this.activeJob?.snapshot;
    return !!job?.running && job.current !== "hostd";
  }

  private handoffPending(): boolean {
    if (this.handoff) {
      const { mode, read } = this.handoff;
      const status = read();
      if (status === "armed") return true;
      this.handoff = undefined;
      if (status === "deferred" && mode) {
        this.deferred.set("hostd", mode);
        const item = this.activeJob?.snapshot.completed.find((entry) => entry.id === "hostd");
        if (item?.status === "restarting") Object.assign(item, this.busyResult("hostd"));
      }
    }
    // A newly started host has no in-memory job, and can still be rolled back by the watcher.
    const receipt = this.deps.hostdHandoff?.();
    return receipt?.status === "armed" || !!receipt?.rollbackPending;
  }

  /** The existing daemon maintenance tick calls this only while connected. Never add another polling timer. */
  retryDeferred(allowInstall = true): Promise<void> {
    if (this.draining) return this.draining;
    if (this.activeJob?.snapshot.running) return Promise.resolve();
    if (this.startupHandoff) {
      const receipt = this.deps.hostdHandoff?.();
      if (receipt?.id === this.startupHandoff && receipt.rollbackPending && receipt.status === "deferred") {
        this.draining = Promise.resolve().then(async () => {
          if (!(await this.deps.busy?.("hostd"))) await this.deps.resumeRollback?.(receipt.id);
        }).finally(() => { this.draining = undefined; });
        return this.draining;
      }
      if (receipt?.id === this.startupHandoff && receipt.status === "armed") return Promise.resolve();
      this.startupHandoff = undefined;
    }
    if (!allowInstall) return Promise.resolve();
    if (!this.handoff && !this.deferred.size) return Promise.resolve();
    if (this.handoffPending() || !this.deferred.size) return Promise.resolve();
    this.draining = this.drainIdle().finally(() => { this.draining = undefined; });
    return this.draining;
  }

  private async drainIdle(): Promise<void> {
    const ready: HostToolId[] = [];
    let mode: GuardedUpdateMode | undefined;
    for (const [id, request] of this.deferred) {
      if (request === "automatic" && !this.deps.automaticEnabled?.(id)) {
        this.deferred.delete(id);
        continue;
      }
      if ((mode && mode !== request) || await this.deps.busy?.(id)) continue;
      if (id === "hostd" && [...this.deferred.keys()].some((item) => item !== "hostd" && !ready.includes(item))) continue;
      if (this.deferred.get(id) !== request || this.activeJob?.snapshot.running) return;
      mode = request;
      ready.push(id);
    }
    if (ready.length && mode) await this.startOrJoinUpdate({ mode, targets: ready });
  }

  getStatus(jobId?: string): ToolUpdateJobSnapshot | null {
    if (!this.activeJob) return null;
    if (jobId && this.activeJob.snapshot.jobId !== jobId) return null;
    return this.cloneSnapshot(this.activeJob.snapshot);
  }

  async checkNow(): Promise<{ tools: HostTools; hostVersion: string }> {
    await this.deps.refreshUpstream();
    return {
      tools: { ...this.deps.getTools(), guard: this.guardState() },
      hostVersion: this.deps.hostVersion ?? VERSION,
    };
  }

  /** Scheduler work can wait for an unrelated manual update without changing its semantics. */
  async scheduleAutomatic(targets: HostToolId[]): Promise<void> {
    while (this.activeJob?.snapshot.running && this.activeJob.mode !== "automatic") await this.activeJob.donePromise;
    const eligible: HostToolId[] = [];
    for (const id of targets) {
      if (!this.deps.automaticEnabled?.(id)) continue;
      if (id === "uniflo" && !this.deps.stage && shouldSkipUnifloAutoUpdate({ bin: await this.resolveBin("uniflo"), deps: this.deps, noted: this.unifloExternalSkipNoted, includeMismatch: true })) continue;
      if (id === "herdr" && shouldSkipHerdrAutoUpdate({ bin: await this.resolveBin("herdr"), deps: this.deps, noted: this.herdrExternalSkipNoted })) continue;
      eligible.push(id);
    }
    if (eligible.length) await this.startOrJoinUpdate({ targets: eligible, mode: "automatic" });
  }

  async startOrJoinUpdate(
    opts: { targets?: HostToolId[]; waitMs?: number; mode?: GuardedUpdateMode; force?: boolean } = {},
    contention: "reject" | "defer" = "reject",
  ): Promise<ToolUpdateJobSnapshot> {
    const now = this.deps.now ?? Date.now;
    const tools = this.deps.getTools();
    const validTargets: HostToolId[] = ["hc", "herdr", "app", "uniflo", "hostd"];
    const requested = Array.isArray(opts.targets) && opts.targets.length > 0
      ? opts.targets.filter((t): t is HostToolId => validTargets.includes(t))
      : (validTargets.filter((t) => t !== "hostd" && Boolean(tools[t])) as HostToolId[]);

    const dedupTargets = [...new Set(requested)];
    if (opts.mode !== undefined && opts.mode !== "fleet" && opts.mode !== "automatic") throw new Error("未知的更新模式");
    if (opts.mode === "automatic" && dedupTargets.some((id) => !this.deps.automaticEnabled?.(id))) {
      throw new Error("这台电脑未开启自动安装");
    }
    // RPC conflicts are terminal for this request, not a ticket to poll or an automatic retry.
    // Internal schedulers keep strict admission so a refused write can never count as scheduled.
    const notStarted = (reason?: string): ToolUpdateJobSnapshot => {
      if (reason && contention === "reject") throw new Error(reason);
      const at = now();
      return {
        jobId: `tu-idle-${randomUUID()}`,
        running: false,
        targets: dedupTargets,
        completed: reason ? dedupTargets.map((id) => ({ id, ok: false, status: "deferred", message: reason })) : [],
        tools: { ...tools, guard: this.guardState() },
        hostVersion: this.deps.hostVersion ?? VERSION,
        startedAt: at,
        finishedAt: at,
      };
    };
    const allowBusy = opts.force === true && !opts.mode;
    const active = this.activeJob;
    if (active?.snapshot.running) {
      const reason = tryJoinUpdate(active, { mode: opts.mode, allowBusy }, dedupTargets);
      return reason ? notStarted(reason) : this.waitForJob(active, opts.waitMs ?? 2000);
    }
    if (this.handoffPending()) return notStarted("hostd 正在重启或验证回滚，请在核验完成后重试");
    if (dedupTargets.length === 0) return notStarted();

    // Move hostd last because updating hostd restarts this daemon process.
    dedupTargets.sort((a, b) => (a === "hostd" ? 1 : b === "hostd" ? -1 : 0));

    const snap: ToolUpdateJobSnapshot = {
      jobId: `tu-${randomUUID().slice(0, 8)}`,
      ...(dedupTargets.includes("hostd") ? { handoffId: randomUUID() } : {}),
      running: true,
      targets: dedupTargets,
      completed: [],
      current: dedupTargets[0],
      tools,
      hostVersion: this.deps.hostVersion ?? VERSION,
      startedAt: now(),
    };

    const donePromise = Promise.resolve().then(() => this.runJob(snap, opts.mode, allowBusy));
    this.activeJob = { snapshot: snap, donePromise, mode: opts.mode, allowBusy };
    return this.waitForJob(this.activeJob, opts.waitMs ?? 15_000);
  }

  private async waitForJob(
    { snapshot: snap, donePromise }: NonNullable<ToolUpdateManager["activeJob"]>,
    requestedMs: number,
  ): Promise<ToolUpdateJobSnapshot> {
    const waitMs = Math.min(Math.max(Number(requestedMs), 0), 25_000);
    if (waitMs > 0) {
      let t: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          donePromise,
          new Promise<void>((r) => {
            t = setTimeout(r, waitMs);
            t.unref?.();
          }),
        ]);
      } finally {
        if (t) clearTimeout(t);
      }
    }
    return this.cloneSnapshot(snap);
  }

  private cloneSnapshot(snap: ToolUpdateJobSnapshot): ToolUpdateJobSnapshot {
    return {
      ...snap,
      targets: [...snap.targets],
      completed: snap.completed.map((c) => ({ ...c })),
      tools: { ...this.deps.getTools(), guard: this.guardState() },
    };
  }

  private async runJob(
    snap: ToolUpdateJobSnapshot,
    mode?: GuardedUpdateMode,
    allowBusy = false,
  ): Promise<ToolUpdateJobSnapshot> {
    const now = this.deps.now ?? Date.now;
    let uncertainDesktop = false;
    try {
      for (;;) {
        const target = snap.targets[snap.completed.length];
        if (!target) {
          snap.current = undefined;
          snap.currentMessage = undefined;
          if (snap.completed.some((item) => item.status === "restarting")) break;
          await this.deps.refreshUpstream().catch(() => {});
          // A viewer may have extended the queue while upstream requests were in flight.
          if (snap.completed.length === snap.targets.length) break;
          continue;
        }
        snap.current = target;
        snap.currentMessage = target === "hostd" ? "正在检查安装目录与最新版本…" : `正在更新 ${target}…`;
        // Preserve an explicit fleet transaction's failed desktop readback for the caller before
        // a restart can erase the job. The independent idle pass rechecks the host handoff and policy.
        const separateHost = mode === "fleet" && target === "hostd" && uncertainDesktop;
        let res: ToolUpdateItemResult;
        try {
          const progress = (msg: string) => {
            if (snap.current === target && msg) snap.currentMessage = msg;
          };
          if (separateHost) {
            res = { id: "hostd", ok: false, status: "failed", message: "桌面安装状态未确认，后台升级已转入独立空闲队列" };
          } else {
            res = mode
              ? await this.runGuarded(target, mode, progress)
              : await this.updateOne(target, progress, undefined, allowBusy);
          }
        } catch (e) {
          if (target === "app") uncertainDesktop = true;
          res = {
            id: target,
            ok: false,
            status: "failed",
            message: (e as Error).message || `${target} 更新失败`,
          };
        }
        if (mode && (res.status === "deferred" || separateHost)) {
          if (this.deferred.get(target) !== "fleet") this.deferred.set(target, mode);
        } else {
          this.deferred.delete(target);
        }
        if (target === "hc" || target === "uniflo") {
          if (res.status === "staged" && res.toVersion) this.staged[target] = res.toVersion;
          else if (res.ok) delete this.staged[target];
        }
        snap.completed.push(res);
        if (!((target === "uniflo" || target === "herdr") && res.status === "up_to_date" && res.message.includes("外部包管理器"))) this.deps.log?.(`tool update ${target}: ${res.status} (${res.message})`);
      }
      snap.tools = this.deps.getTools();
    } finally {
      snap.current = undefined;
      snap.currentMessage = undefined;
      snap.running = false;
      snap.finishedAt = now();
    }
    return this.cloneSnapshot(snap);
  }

  private async runGuarded(id: HostToolId, mode: GuardedUpdateMode, progress: (message: string) => void): Promise<ToolUpdateItemResult> {
    const canCommit = () => mode !== "automatic" || this.deps.automaticEnabled?.(id) === true;
    if (!canCommit()) throw new Error("自动安装已关闭");
    const latest = this.deps.getTools().latest?.[id];
    if (latest && !isReleaseEligibleForChannel(bareVer(latest), this.deps.channel?.() ?? "stable")) {
      throw new Error("此版本不符合更新通道");
    }
    if (id === "hc" || id === "uniflo") {
      if (this.deps.stage) return this.deps.stage(id);
      let bin = id === "hc" ? this.deps.hcBin?.() ?? defaultHcBin() : await this.resolveBin(id);
      if (bin === "hc") bin = (await (this.deps.findPrograms ?? findPrograms)(["hc"])).get("hc") ?? bin;
      if (id === "uniflo" && mode === "automatic") {
        const skipped = shouldSkipUnifloAutoUpdate({ bin, deps: this.deps, noted: this.unifloExternalSkipNoted, includeMismatch: false });
        if (skipped) return skipped;
      }
      return stageTool({ id, bin, deps: this.deps, canCommit, run: this.deps.runCmd ?? defaultRunCmd, fetchText: this.deps.fetchText ?? defaultFetchText });
    }
    // A restart discards the in-memory idle queue. Drain the tools first.
    if (id === "hostd" && [...this.deferred.keys()].some((target) => target !== id)) return this.busyResult(id);
    if (await this.deps.busy?.(id)) return this.busyResult(id);
    if (!canCommit()) throw new Error("自动安装已关闭");
    return this.updateOne(id, progress, mode);
  }

  private busyResult(id: HostToolId): ToolUpdateItemResult {
    const label = formatHostBusyReasons(this.deps.busyReasons?.());
    const detail = label ? `（${label}）` : "";
    return { id, status: "deferred", ok: false, message: `${id} 正在使用${detail}，空闲后自动重试` };
  }

  private async resolveBin(id: "herdr" | "uniflo"): Promise<string> {
    const cached = this.deps.getToolBin(id);
    if (cached) return cached;
    const finder = this.deps.findPrograms ?? findPrograms;
    const found = await finder([id]);
    const bin = found.get(id) ?? id;
    this.deps.setToolBin(id, bin);
    return bin;
  }

  private async readCliVersion(bin: string, runCmd: NonNullable<ToolUpdateDeps["runCmd"]>): Promise<string | undefined> {
    try {
      const r = await runCmd(bin, ["--version"], 6000);
      if (r.code !== 0) return undefined;
      const ver = bareVer(r.stdout.trim() || r.stderr.trim());
      return ver || undefined;
    } catch {
      return undefined;
    }
  }

  async updateOne(
    id: HostToolId,
    onProgress?: (message: string) => void,
    mode?: GuardedUpdateMode,
    allowBusy = false,
  ): Promise<ToolUpdateItemResult> {
    const runCmd = this.deps.runCmd ?? defaultRunCmd;
    const env = this.deps.env ?? process.env;
    const plat = this.deps.platform ?? process.platform;
    const arch = this.deps.arch ?? process.arch;
    const home = this.deps.home ?? homedir();
    const tools = this.deps.getTools();

    if (id === "hostd") {
      const fn = this.deps.updateHostd;
      const force = allowBusy && !mode;
      const res = fn
        ? await fn(onProgress, { force, mode })
        : await defaultUpdateHostd(onProgress, {
            fromVersion: this.deps.hostVersion ?? VERSION,
            handoffId: this.activeJob?.snapshot.handoffId,
            deferOnBusy: !!mode,
            allowBusy: force,
            log: this.deps.log,
            onHandoff: (read) => this.trackHandoff(mode, read),
            enabled: mode === "automatic" ? () => this.deps.automaticEnabled?.("hostd") === true : undefined,
            canActivate: mode === "automatic" ? (root, version) =>
              this.deps.automaticEnabled?.("hostd") === true && !blocksAutomaticUpgrade(root, version) : undefined,
          });
      if (res.ok && res.toVersion) {
        this.deps.setLatestVersion("hostd", res.toVersion);
      }
      return res;
    }

    if (id === "hc") {
      const fromVersion = tools.hc;
      const hcBin = this.deps.hcBin?.() ?? defaultHcBin(env, plat === "win32");
      let ok = false;
      let errMsg = "";
      try {
        const res = await runCmd(hcBin, ["update", "--json"], 120_000);
        if (res.code === 0) {
          ok = true;
        } else {
          errMsg = (res.stderr || res.stdout || `exit ${res.code}`).trim().split("\n").pop() ?? `exit ${res.code}`;
        }
      } catch (e) {
        errMsg = (e as Error).message;
      }

      if (!ok && this.deps.app) {
        try {
          await this.deps.app.command("app.update_core", {});
          ok = true;
        } catch (e) {
          if (!(e instanceof NoDesktopApp) && !isHerdrWindowClosedError(e)) {
            errMsg = errMsg || (e as Error).message;
          }
        }
      }

      // available() reads the disk and mutates the adapter. Only hello can attest the running version.
      const [hello, disk] = await Promise.all([
        this.deps.hc?.hello().catch(() => undefined),
        binaryVersion(runCmd, hcBin, "hc").catch(() => undefined),
      ]);
      const live = bareVer(hello?.version);
      const advanced = Boolean(live && fromVersion && compareVersions(live, bareVer(fromVersion)) > 0);
      if (live) this.deps.setToolVersion("hc", live);
      // An app-managed installation may expose only a fresh, advanced live version.
      const toVersion = disk ?? (advanced ? live : undefined);
      const expected = bareVer(tools.latest?.hc);
      if (!toVersion || (!ok && !advanced) || (expected && compareVersions(toVersion, expected) < 0) ||
          (fromVersion && compareVersions(toVersion, bareVer(fromVersion)) < 0)) {
        return { id: "hc", ok: false, status: "failed", fromVersion, toVersion, message: errMsg || "hc 安装后未能确认目标版本" };
      }
      if (disk && (!live || compareVersions(disk, live) > 0)) {
        return { id: "hc", ok: true, status: "staged", fromVersion, toVersion: disk, message: `hc ${disk} 已暂存，下次启动生效` };
      }
      return {
        id: "hc", ok: true, status: advanced ? "updated" : "up_to_date", fromVersion, toVersion,
        message: advanced ? `hc 已更新到 ${toVersion}（运行中的终端不受影响）` : `hc 已是最新 ${toVersion}`,
      };
    }

    if (id === "herdr") {
      const fromVersion = tools.herdr;
      const bin = await this.resolveBin("herdr");
      if (mode && await this.deps.busy?.(id)) return this.busyResult(id);
      if (mode === "automatic") {
        if (!this.deps.automaticEnabled?.(id)) throw new Error("自动安装已关闭");
        const skipped = shouldSkipHerdrAutoUpdate({ bin, deps: this.deps, noted: this.herdrExternalSkipNoted });
        if (skipped) return skipped;
      }
      const res = await runCmd(bin, ["update"], 120_000);
      if (res.code !== 0) {
        const msg = (res.stderr || res.stdout || `herdr update exited ${res.code}`).trim().split("\n").pop()!;
        const extSkip = mode === "automatic" ? shouldSkipHerdrAutoUpdate({ bin, deps: this.deps, noted: this.herdrExternalSkipNoted, outputHint: `${res.stderr}\n${res.stdout}` }) : null;
        return extSkip ?? { id: "herdr", ok: false, status: "failed", fromVersion, message: msg };
      }
      const observed = await this.readCliVersion(bin, runCmd);
      if (mode && (!observed || !isReleaseEligibleForChannel(observed, this.deps.channel?.() ?? "stable") ||
          (tools.latest?.herdr && compareVersions(observed, bareVer(tools.latest.herdr)) < 0))) {
        throw new Error("Herdr 终端更新后未能确认目标版本");
      }
      const toVersion = observed ?? fromVersion;
      if (toVersion) {
        this.deps.setToolVersion("herdr", toVersion);
        this.deps.setLatestVersion("herdr", toVersion);
      }
      const changed = Boolean(fromVersion && toVersion && compareVersions(bareVer(toVersion), bareVer(fromVersion)) > 0);
      return {
        id: "herdr", ok: true, status: changed ? "updated" : "up_to_date", fromVersion, toVersion,
        message: changed ? `Herdr 终端已更新到 ${toVersion}` : `Herdr 终端已是最新 ${toVersion ?? ""}`.trim(),
      };
    }

    if (id === "uniflo") {
      const fromVersion = tools.uniflo;
      const bin = await this.resolveBin("uniflo");
      const res = await runCmd(bin, ["update"], 240_000);
      if (res.code !== 0) {
        const msg = (res.stderr || res.stdout || `uniflo update exited ${res.code}`).trim().split("\n").pop()!;
        return { id: "uniflo", ok: false, status: "failed", fromVersion, message: msg };
      }
      const toVersion = (await this.readCliVersion(bin, runCmd)) ?? fromVersion;
      if (toVersion) {
        this.deps.setToolVersion("uniflo", toVersion);
        this.deps.setLatestVersion("uniflo", toVersion);
      }
      const changed = Boolean(fromVersion && toVersion && compareVersions(bareVer(toVersion), bareVer(fromVersion)) > 0);
      return {
        id: "uniflo", ok: true, status: changed ? "updated" : "up_to_date", fromVersion, toVersion,
        message: changed ? `uniflo 已更新到 ${toVersion}` : `uniflo 已是最新 ${toVersion ?? ""}`.trim(),
      };
    }

    // "app" — Herdr 桌面版 across macOS, Linux, Windows
    return this.updateHerdrDesktopApp(plat, arch, env, home, tools.app, runCmd, mode);
  }

  private async updateHerdrDesktopApp(
    plat: NodeJS.Platform,
    arch: string,
    env: NodeJS.ProcessEnv,
    home: string,
    fromVersion: string | undefined,
    runCmd: NonNullable<ToolUpdateDeps["runCmd"]>,
    mode?: GuardedUpdateMode,
  ): Promise<ToolUpdateItemResult> {
    const fetchText = this.deps.fetchText ?? defaultFetchText;
    const fetchBytes = this.deps.fetchBytes ?? defaultFetchBytes;
    const getPlaces = this.deps.herdrAppPlaces ?? herdrAppPlaces;
    const readVer = this.deps.herdrAppVersion ?? herdrAppVersion;
    const places = getPlaces(plat, home, env);

    const bundles = plat === "darwin" ? await inspectAppBundles(places, readVer) : [];
    if (bundles.length && bundles.every((b) => b.version)) {
      fromVersion = bundles.map((b) => b.version!).reduce((a, b) => compareVersions(a, b) < 0 ? a : b);
    }

    // An in-app action acknowledges only the running copy, never another installation.
    if (this.deps.app && !mode && bundles.length < 2) {
      let windowOpen = false;
      try {
        await this.deps.app.ls();
        windowOpen = true;
      } catch {
        windowOpen = false;
      }
      if (windowOpen) {
        try {
          await this.deps.app.command("app.check_updates", {});
          await this.deps.app.command("app.update", {});
          for (let i = 0; i < 6; i += 1) {
            await new Promise((r) => setTimeout(r, 500));
            const next = await readVer(places);
            if (next && (!fromVersion || compareVersions(bareVer(next), bareVer(fromVersion)) > 0)) {
              this.deps.setToolVersion("app", next);
              return {
                id: "app",
                ok: true,
                status: "updated",
                fromVersion,
                toVersion: next,
                message: `Herdr 桌面版已更新到 ${next}`,
              };
            }
          }
        } catch {
          // Fall back to direct verified archive installation below.
        }
      }
    }

    // 2) Direct verified archive install from releases server (<releases>/app/latest.json)
    const base = mode ? secureUrl(releasesUrl(env)).replace(/\/$/, "") : releasesUrl(env);
    let manifest: AppLatestManifest;
    try {
      manifest = JSON.parse(await fetchText(`${base}/app/latest.json`, 15_000)) as AppLatestManifest;
    } catch (e) {
      return {
        id: "app",
        ok: false,
        status: "failed",
        fromVersion,
        message: `检查 Herdr 桌面版安装包失败：${formatFetchError(e)}`,
      };
    }

    const latestVersion = typeof manifest?.version === "string" ? manifest.version.trim() : "";
    if (!latestVersion) {
      return { id: "app", ok: false, status: "failed", fromVersion, message: "app/latest.json 缺少版本号" };
    }
    if (bundles.some((b) => b.version && compareVersions(b.version, latestVersion) > 0) &&
        bundles.some((b) => !b.version || compareVersions(b.version, latestVersion) < 0)) {
      throw new Error("桌面版包含较新的安装，已避免降级");
    }
    if (fromVersion && bundles.every((b) => b.version) && compareVersions(bareVer(latestVersion), bareVer(fromVersion)) <= 0) {
      return {
        id: "app",
        ok: true,
        status: "up_to_date",
        fromVersion,
        toVersion: fromVersion,
        message: `Herdr 桌面版已是最新 ${fromVersion}`,
      };
    }

    const picked = selectAppTarget(manifest, plat, arch);
    if (!picked) {
      return {
        id: "app",
        ok: false,
        status: "failed",
        fromVersion,
        message: `Herdr 桌面版暂未提供 ${plat}-${arch} 预编译包`,
      };
    }

    if (mode) {
      const platform = plat === "darwin" ? "macos" : plat === "win32" ? "windows" : plat;
      const key = `${platform}-${arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : "unsupported"}`;
      if (key !== picked.key || !isReleaseEligibleForChannel(latestVersion, this.deps.channel?.() ?? "stable") ||
          !/^https:\/\//.test(picked.target.url) || !/^[a-f0-9]{64}$/i.test(picked.target.sha256)) {
        throw new Error("桌面安装包未通过平台、通道或校验信息检查");
      }
      return stageDesktop({ deps: this.deps, mode, platform: plat, env, places, bundles, target: picked.target,
        fromVersion, version: latestVersion, readVer, run: runCmd });
    }

    let bytes: Buffer;
    try {
      bytes = await fetchBytes(picked.target.url, 120_000);
    } catch (e) {
      return {
        id: "app",
        ok: false,
        status: "failed",
        fromVersion,
        message: `下载 Herdr 桌面版安装包失败：${formatFetchError(e)}`,
      };
    }
    const actualSha = createHash("sha256").update(bytes).digest("hex").toLowerCase();
    const expectedSha = picked.target.sha256.trim().toLowerCase();
    if (actualSha !== expectedSha) {
      return {
        id: "app",
        ok: false,
        status: "failed",
        fromVersion,
        message: `安装包 SHA-256 校验不匹配（期望 ${expectedSha.slice(0, 12)}，实际 ${actualSha.slice(0, 12)}）`,
      };
    }

    const stage = mkdtempSync(join(tmpdir(), "hp-herdr-app-"));
    try {
      const archivePath = join(stage, basename(picked.target.url.split("?")[0] || "app.tar.gz") || "app.tar.gz");
      writeFileSync(archivePath, bytes);
      const extractDir = join(stage, "out");
      mkdirSync(extractDir, { recursive: true });

      if (/\.zip$/i.test(archivePath)) {
        if (plat === "win32") {
          const r = await runCmd("powershell.exe", [
            "-NoProfile",
            "-Command",
            `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
          ], 60_000);
          if (r.code !== 0) throw new Error(r.stderr || "Expand-Archive 失败");
        } else {
          const r = await runCmd("unzip", ["-q", archivePath, "-d", extractDir], 60_000);
          if (r.code !== 0) throw new Error(r.stderr || "unzip 失败");
        }
      } else {
        extractTarGz(archivePath, extractDir, { strip: 0 });
      }

      if (plat === "darwin") {
        const extractedApp = findExtractedItem(extractDir, (name, full) => name === "Herdr.app" && statSync(full).isDirectory(), 3);
        if (!extractedApp) throw new Error("安装包内未找到 Herdr.app");
        await runCmd("xattr", ["-dr", "com.apple.quarantine", extractedApp], 15_000).catch(() => {});
        if (bundles.length) {
          await replaceAppBundles({ bundles, places, source: extractedApp, version: latestVersion, readVer,
            run: runCmd, permitted: () => true, verify: false });
        } else {
          const dests = places.map((p) => dirname(dirname(p)));
          const destApp = dests.find(canWriteTarget) ?? dests.at(-1);
          if (!destApp || basename(destApp) !== "Herdr.app" || dests.some((d) => existsSync(d)))
            throw new Error("无法确认桌面版安装目录");
          mkdirSync(dirname(destApp), { recursive: true });
          renameSync(extractedApp, destApp);
        }
      } else if (plat === "win32") {
        const extractedExe = findExtractedItem(extractDir, (name, full) => name.toLowerCase() === "herdr-app.exe" && statSync(full).isFile(), 3);
        if (!extractedExe) throw new Error("安装包内未找到 herdr-app.exe");
        const destExe = places[0] ?? join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "Programs", "herdr-app", "herdr-app.exe");
        mkdirSync(dirname(destExe), { recursive: true });
        const oldExe = `${destExe}.old-${process.pid}`;
        rmSync(oldExe, { force: true });
        if (existsSync(destExe)) renameSync(destExe, oldExe);
        try {
          renameSync(extractedExe, destExe);
        } catch (err) {
          if (existsSync(oldExe) && !existsSync(destExe)) renameSync(oldExe, destExe);
          throw err;
        }
        rmSync(oldExe, { force: true });
      } else {
        const extractedBin = findExtractedItem(extractDir, (name, full) => (name === "herdr-app" || name === "Herdr") && statSync(full).isFile(), 3);
        if (!extractedBin) throw new Error("安装包内未找到 herdr-app 可执行文件");
        chmodSync(extractedBin, 0o755);
        const destBin = places[0] ?? join(env.XDG_DATA_HOME || join(home, ".local", "share"), "herdr-app", "herdr-app");
        mkdirSync(dirname(destBin), { recursive: true });
        const oldBin = `${destBin}.old-${process.pid}`;
        rmSync(oldBin, { force: true });
        if (existsSync(destBin)) renameSync(destBin, oldBin);
        try {
          renameSync(extractedBin, destBin);
          chmodSync(destBin, 0o755);
          rmSync(oldBin, { force: true });
        } catch (err) {
          if (existsSync(oldBin) && !existsSync(destBin)) renameSync(oldBin, destBin);
          throw err;
        }
      }

      const verifiedVersion = bundles.length ? latestVersion : (await readVer(places)) ?? latestVersion;
      this.deps.setToolVersion("app", verifiedVersion);
      this.deps.setLatestVersion("app", verifiedVersion);
      return {
        id: "app",
        ok: true,
        status: "updated",
        fromVersion,
        toVersion: verifiedVersion,
        message: `Herdr 桌面版已更新到 ${verifiedVersion}`,
      };
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }
}
