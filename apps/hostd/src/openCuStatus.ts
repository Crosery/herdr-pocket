/** Only slow, observational probes are cached. Never cache sessions, permission
 * to act, or executable readiness: an engine can be removed between two polls. */
import type { RpcMethods, RpcResult } from "@herdr-pocket/protocol";
import {
  OPENCU_UPSTREAM,
  OPENCU_CURRENT_UPSTREAM,
  defaultRuntimeExec,
  discoverAdbBinary,
  discoverOpenCuRuntime,
  getHostPlatformCapabilities,
  listComputerUseDevices,
  type ComputerUseRuntimeDeps,
  type OpenCuInstallation,
  type RuntimeExecFn,
} from "./computerUseRuntime.ts";
import { compareOpenCuVersions, computeOpenCuUpdateStatusFields, normalizeStrictStableSemver } from "./openCuUpdater.ts";
import { RpcFailure } from "./sessionRpc.ts";

type Status = RpcResult<"cu.status">;
type Source = { listSessions(): Status["sessions"] };
type DeviceList = NonNullable<Status["devices"]>;

// One existing "adb devices" command budget for the entire status scan, even
// with many phones. Don't run a new scan on each UI poll during that period.
export const STATUS_PROBE_BUDGET_MS = 5_000;

// A platform lookup may bypass the subprocess runner or ignore its abort.
// Only the winning observation can publish; a late result never rewinds the cache.
async function observeWithinBudget<T>(load: () => Promise<T>): Promise<T> {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    handle = setTimeout(() => reject(new Error("status probe deadline")), STATUS_PROBE_BUDGET_MS);
  });
  try {
    return await Promise.race([load(), deadline]);
  } finally {
    clearTimeout(handle);
  }
}

class Probe<T> {
  value?: T;
  failed = false;
  private nextRefresh = 0;
  private inflight?: Promise<void>;

  refresh(load: () => Promise<T>, force: boolean): Promise<void> | undefined {
    if (this.inflight) return this.inflight;
    if (!force && Date.now() < this.nextRefresh) return;
    // Let hostd send the cold response before spawning even an async child.
    this.inflight = new Promise<void>(resolve => setImmediate(resolve))
      .then(() => observeWithinBudget(load))
      .then(value => this.publish(value))
      .catch(() => {
        // Retain stale data during transient failures; back off on normal polls.
        this.failed = true;
        this.nextRefresh = Date.now() + STATUS_PROBE_BUDGET_MS;
      })
      .finally(() => { this.inflight = undefined; });
    return this.inflight;
  }

  publish(value: T): void {
    this.failed = false;
    this.value = value;
    this.nextRefresh = Date.now() + STATUS_PROBE_BUDGET_MS;
  }
}

class StatusCache {
  devices = new Probe<DeviceList>();
  consent = new Probe<boolean>();
  saving?: Promise<void>;
}

const caches = new WeakMap<Source, StatusCache>();
function cacheFor(source: Source): StatusCache {
  let cache = caches.get(source);
  if (!cache) {
    cache = new StatusCache();
    caches.set(source, cache);
  }
  return cache;
}

// Bound the entire probe, not just each command (multiple devices, or a
// defaults write followed by type and value verification).
function withProbeDeadline(exec: RuntimeExecFn): RuntimeExecFn {
  const deadline = performance.now() + STATUS_PROBE_BUDGET_MS;
  return async (cmd, args, timeout, env, cwd) => {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) throw new Error("status probe deadline");
    return exec(cmd, args, Math.min(remaining, timeout ?? remaining), env, cwd);
  };
}

async function scanDevices(deps: ComputerUseRuntimeDeps | undefined, adb: string | null): Promise<DeviceList> {
  const run = withProbeDeadline(deps?.execBin ?? defaultRuntimeExec);
  const execBin: RuntimeExecFn = async (...args) => {
    const result = await run(...args);
    if (result.code !== 0 && args[1][0] === "devices") throw new Error("ADB status unavailable");
    return result;
  };
  const { host, android } = await listComputerUseDevices(adb || deps?.execBin ? { ...deps, execBin } : deps);
  return [host, ...android];
}

// Native WindowMovePreference (0.9.4+): CFPreferences CurrentUser/AnyHost.
// This affects all agents/apps for this macOS user, not one session. Only
// CFBoolean true counts; a string or integer "1" does NOT grant permission.
const WINDOW_MOVE_KEY = ["dev.opencu.engine", "AlwaysAllowWindowMoves"] as const;
const WINDOW_MOVE_MIN_VERSION = "0.9.4";

function preferenceExec(install: OpenCuInstallation, deps?: ComputerUseRuntimeDeps): RuntimeExecFn | undefined {
  if ((deps?.platform ?? process.platform) !== "darwin" || (deps?.arch ?? process.arch) !== "arm64"
    || !install.desktopReady || !install.enginePath || !install.version
    || !normalizeStrictStableSemver(install.version) || compareOpenCuVersions(install.version, WINDOW_MOVE_MIN_VERSION) < 0) return;
  // A simulated runtime/home must never silently access the logged-in user's defaults.
  const exec = deps ? deps.execBin : defaultRuntimeExec;
  return exec && withProbeDeadline(exec);
}

async function readConsent(exec: RuntimeExecFn, verify = false): Promise<boolean> {
  const type = await exec("/usr/bin/defaults", ["read-type", ...WINDOW_MOVE_KEY]);
  if (!verify && type.code === 1 && /does not exist|not found|could not find (?:key|domain)/i.test(type.stderr)) return false;
  if (type.code !== 0) throw new Error("preference unavailable");
  if (!/^Type is boolean$/i.test(type.stdout.trim())) {
    if (!verify && /^Type is /i.test(type.stdout.trim())) return false;
    throw new Error("unexpected preference type");
  }
  const value = await exec("/usr/bin/defaults", ["read", ...WINDOW_MOVE_KEY]);
  if (value.code !== 0 || !/^[01]$/.test(value.stdout.trim())) throw new Error("invalid preference");
  return value.stdout.trim() === "1";
}

/** Exposed only through the authenticated, writable viewer RPC. No CLI/MCP route. */
export async function setWindowMoveConsent(
  source: Source,
  callerKind: string | undefined,
  params: RpcMethods["cu.setWindowMoveConsent"]["params"],
  deps?: ComputerUseRuntimeDeps,
): Promise<RpcResult<"cu.setWindowMoveConsent">> {
  if (callerKind !== "viewer" || params?.actor !== "user") {
    throw new RpcFailure("forbidden", "仅允许用户在操控端设置窗口移入授权");
  }
  const requested = params.windowMoveConsentAlways;
  if (typeof requested !== "boolean") throw new RpcFailure("bad_request", "窗口移入授权必须是布尔值");
  const exec = preferenceExec(discoverOpenCuRuntime(deps, "launch"), deps);
  if (!exec) throw new RpcFailure("unsupported", "记住窗口移入授权需要 macOS 上已安装的 OpenCU v0.9.4 或更高版本");
  const cache = cacheFor(source);
  if (cache.saving) throw new RpcFailure("conflict", "窗口移入授权正在保存，请稍后刷新");
  // Detach any previous read so that a late result cannot undo the verified write.
  cache.consent = new Probe<boolean>();
  cache.saving = (async () => {
    const result = await exec("/usr/bin/defaults", ["write", ...WINDOW_MOVE_KEY, "-bool", String(requested)]);
    if (result.code !== 0 || await readConsent(exec, true) !== requested) throw new Error("write not confirmed");
    cache.consent.publish(requested);
  })();
  try {
    await cache.saving;
    return { ok: true, windowMoveConsentAlways: requested };
  } catch {
    throw new RpcFailure("internal", "未能确认窗口移入授权，请刷新并检查本机设置");
  } finally {
    cache.saving = undefined;
  }
}

export async function readComputerUseStatus(
  source: Source,
  opts: { enabled: boolean; includeDevices?: boolean; forceRefresh?: boolean } | undefined,
  deps?: ComputerUseRuntimeDeps,
  // A supplied launcher without runtime metadata only guarantees the legacy MCP contract.
  externalLauncher = false,
): Promise<Status> {
  const cache = cacheFor(source);
  const enabled = opts?.enabled === true;
  const force = opts?.forceRefresh === true;
  const caps = getHostPlatformCapabilities(deps?.platform, deps?.arch);
  const install = discoverOpenCuRuntime(deps, "launch");
  const adb = discoverAdbBinary(deps);
  const exec = externalLauncher ? undefined : preferenceExec(install, deps);
  const consent = exec && (cache.saving ?? cache.consent.refresh(() => readConsent(exec), force));
  const devices = opts?.includeDevices && cache.devices.refresh(() => scanDevices(deps, adb), force);
  if (force) await Promise.allSettled([devices, consent]);
  const deviceList = opts?.includeDevices && !(force && cache.devices.failed) && cache.devices.value;
  const repairAction = !enabled ? "enable_opencu"
    : !install.installed && (caps.supported || adb) ? "install_opencu" : undefined;
  const notes = [
    caps.note,
    opts?.includeDevices && cache.devices.failed && (deviceList ? "设备刷新失败，显示上次结果" : "设备刷新失败"),
    exec && cache.consent.failed && "未能读取窗口移入授权",
  ].filter(Boolean);
  return {
    ...caps,
    enabled,
    installed: install.installed,
    ...(repairAction ? { repairAction } : {}),
    desktopReady: install.desktopReady,
    androidReady: install.androidReady,
    ...(install.runtimeMode ? { runtimeMode: install.runtimeMode } : {}),
    androidAdbAvailable: Boolean(adb),
    ...(install.version ? { version: install.version } : {}),
    ...computeOpenCuUpdateStatusFields({
      enabled, installed: install.installed, version: install.version, source: install.source,
      // The resident updater owns upstream I/O; a status poll only reads its cache.
      triggerBackgroundRefresh: false,
    }),
    ...(install.installPath ? { installPath: install.installPath } : {}),
    source: install.source,
    upstream: externalLauncher ? OPENCU_UPSTREAM : { ...OPENCU_CURRENT_UPSTREAM, version: install.version || OPENCU_CURRENT_UPSTREAM.version },
    sessions: source.listSessions(),
    ...(deviceList ? { devices: deviceList.map(d => ({ ...d })) } : {}),
    ...(notes.length ? { note: notes.join("；") } : {}),
    ...(exec && !cache.consent.failed && cache.consent.value !== undefined ? { windowMoveConsentAlways: cache.consent.value } : {}),
    ...(!force && (devices || consent) ? { refreshing: true } : {}),
  };
}

export function formatOpenCuStatusSummaryExtras(status: Pick<Status, "note" | "windowMoveConsentAlways">): string[] {
  const extras: string[] = [];
  if (typeof status.windowMoveConsentAlways === "boolean") {
    extras.push(`窗口移入授权=${status.windowMoveConsentAlways ? "始终允许" : "每次弹窗确认"}`);
  }
  if (status.note) extras.push(`提示=${status.note}`);
  return extras;
}
