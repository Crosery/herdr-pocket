import {
  compareVersions,
  formatHostBusyReasons,
  runToolUpdate,
  type HostToolId,
  type HostTools,
  type RpcParams,
  type RpcResult,
  type ToolUpdateClientOptions,
  type ToolUpdateRpc,
} from "@herdr-pocket/protocol";

export type DisplayToolId = "app" | "herdr" | "hc" | "uniflo";

export const DISPLAY_TOOLS: readonly { id: DisplayToolId; label: string }[] = [
  { id: "app", label: "Herdr 桌面版" },
  { id: "herdr", label: "Herdr 终端" },
  { id: "hc", label: "hc" },
  { id: "uniflo", label: "uniflo" },
];

/** Extracts the bare numeric/semver version from a labeled string (e.g. "hc 0.1.21" -> "0.1.21"). */
export function bareVersion(v: string): string {
  const trimmed = v.trim();
  return trimmed.match(/\d+(?:\.\d+)+(?:-[0-9A-Za-z.-]+)?/)?.[0] ?? trimmed.replace(/^v/i, "");
}

function normalizedVersion(v: string | null | undefined): string | null {
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/\d+(?:\.\d+)+(?:-[0-9A-Za-z.-]+)?/);
  return match?.[0] ?? null;
}

/** Returns the highest valid version among candidates, or null when none are valid. */
export function pickNewerVersion(...candidates: (string | null | undefined)[]): string | null {
  let best: string | null = null;
  for (const raw of candidates) {
    const v = normalizedVersion(raw);
    if (!v) continue;
    if (!best || compareVersions(v, best) > 0) best = v;
  }
  return best;
}

/** A staged binary is on disk. Keep the displayed live version until the host observes it running. */
function stagedVersion(tools: HostTools, id: HostToolId): string | null {
  if (id !== "hc" && id !== "uniflo") return null;
  const staged = normalizedVersion(tools.guard?.staged?.[id]);
  const live = normalizedVersion(tools[id]);
  return staged && (!live || compareVersions(staged, live) > 0) ? staged : null;
}

export function pendingToolMessage(tools: HostTools | null | undefined, id: HostToolId): string | null {
  const guard = tools?.guard;
  if (!tools || !guard) return null;
  if (id === "hostd" && guard.hostd?.rollbackPending) return "等待空闲后回滚";
  if (id === "hostd" && guard.hostd?.status === "armed") return "正在核验后台重启";
  if (guard.deferred?.includes(id)) {
    const label = formatHostBusyReasons(guard.busyReasons);
    const reasons = label ? `（${label}）` : "";
    return `等待空闲后更新${reasons}`;
  }
  const staged = stagedVersion(tools, id);
  return staged ? `v${staged} 已暂存，下次启动生效` : null;
}

/** True when hostd is actively verifying a restart or waiting for a pending rollback (cannot be overridden). */
export function isHostdRestartLocked(tools: HostTools | null | undefined): boolean {
  const hostd = tools?.guard?.hostd;
  return hostd?.status === "armed" || Boolean(hostd?.rollbackPending);
}

/** True when a host tool is deferred by idle policy (can still be force-updated manually by user). */
export function isToolDeferred(tools: HostTools | null | undefined, id: HostToolId): boolean {
  return Boolean(tools?.guard?.deferred?.includes(id));
}

/** True when a mobile hostd failure message indicates a legacy daemon falsely rejected an explicit update as busy. */
export function isMobileLegacyBusyError(raw: string | null | undefined): boolean {
  return Boolean(raw && /当前有活跃任务或操控会话|误判为繁忙/.test(raw));
}

/** Translates legacy 0.3.32 false-busy rejection into actionable recovery guidance. */
export function formatMobileHostdError(raw: string, hostVersion?: string): string {
  const clean = raw.trim();
  if (/当前有活跃任务或操控会话/.test(clean)) {
    const ver = hostVersion ? bareVersion(hostVersion) : "";
    return `旧版后台${ver ? `（v${ver}）` : ""}会将其他设备的预览流、空闲浏览器空间或等待确认的智能体误判为繁忙；可先清理空闲浏览器空间后重试，或在该电脑终端运行 atma update（兼容 hrp update）升级至最新版后彻底修复`;
  }
  return clean || "更新失败";
}

/** Returns a newer release that has not already been staged or scheduled. */
export function newerToolVersion(tools: HostTools | null | undefined, id: DisplayToolId): string | null {
  if (!tools || tools.guard?.deferred?.includes(id)) return null;
  const have = pickNewerVersion(tools[id], stagedVersion(tools, id));
  const latest = normalizedVersion(tools.latest?.[id]);
  if (!have || !latest) return null;
  return compareVersions(latest, have) > 0 ? latest : null;
}

export interface ComputeHostToolUpdatesParams {
  tools: HostTools | null | undefined;
  hostVersion: string | null | undefined;
  fallbackVersion?: string | null;
}

export interface HostToolUpdates {
  hostdLatest: string | null;
  hostdUpdatable: boolean;
  updateTargets: HostToolId[];
}

/**
 * Computes updatable host components for Mobile `HostToolsSheet`:
 * - Resolves the latest `hostd` target from `tools.latest.hostd` and optional relay/app `fallbackVersion`
 *   (selecting whichever valid version is newer).
 * - Appends `"hostd"` last in batch `updateTargets` when outdated so other tools finish before hostd restarts.
 */
export function computeHostToolUpdates({
  tools,
  hostVersion,
  fallbackVersion,
}: ComputeHostToolUpdatesParams): HostToolUpdates {
  const currentHostd = normalizedVersion(hostVersion);
  const hostdLatest = pickNewerVersion(tools?.latest?.hostd, fallbackVersion);
  const hostdUpdatable = Boolean(
    !pendingToolMessage(tools, "hostd") && currentHostd && hostdLatest && compareVersions(hostdLatest, currentHostd) > 0,
  );

  const updateTargets: HostToolId[] = [];
  if (tools) {
    for (const tool of DISPLAY_TOOLS) {
      if (newerToolVersion(tools, tool.id)) {
        updateTargets.push(tool.id);
      }
    }
  }
  if (hostdUpdatable) {
    updateTargets.push("hostd");
  }

  return {
    hostdLatest,
    hostdUpdatable,
    updateTargets,
  };
}

type ToolMethod =
  | "tools.check"
  | "host.info"
  | "tools.update"
  | "tools.updateStatus"
  | "tools.setAutoUpdate"
  | "browser.status"
  | "browser.act";
type ToolCall = (id: string, method: ToolMethod, params: RpcParams<ToolMethod>, timeoutMs: number) => Promise<unknown>;
type UpdateOptions = Pick<ToolUpdateClientOptions, "tools" | "targets" | "fromVersion" | "onProgress" | "sleep"> & {
  batch: boolean;
  force?: boolean;
  /** Keep mobile's own `"portal"` streams suspended until restart/settlement (legacy v0.3.32 recovery). */
  suspendPortalDuringUpdate?: boolean;
};

// Preserve the sheet's inventory read budgets. Only an explicit refresh asks the host to probe upstream.
const CHECK_TIMEOUT_MS = 15_000;
const INVENTORY_TIMEOUT_MS = 8_000;
const LEGACY_PORTAL_SUSPEND_SETTLE_MS = 350;

/** One visible host on one paired link. A host restart does not replace the viewer's link. */
export function createHostToolSession(
  hostId: string,
  link: AbortSignal,
  rpc: ToolCall,
  suspendPortal?: (hostId: string) => () => void,
) {
  const controller = new AbortController();
  const { signal } = controller;
  let revision = 0;
  let updating = false;
  function close() {
    link.removeEventListener("abort", close);
    controller.abort();
  }
  if (link.aborted) close();
  else link.addEventListener("abort", close, { once: true });

  async function load(refresh = false): Promise<RpcResult<"tools.check"> | undefined> {
    if (signal.aborted || updating) return;
    const read = ++revision;
    const current = () => !signal.aborted && read === revision;
    if (refresh) {
      try {
        const result = await rpc(hostId, "tools.check", {}, CHECK_TIMEOUT_MS) as RpcResult<"tools.check">;
        return current() ? result : undefined;
      } catch {
        // Older hosts may only support host.info. Do not fall back on a different link.
        if (!current()) return;
      }
    }
    try {
      const info = await rpc(hostId, "host.info", {}, INVENTORY_TIMEOUT_MS) as RpcResult<"host.info">;
      if (current()) return { tools: info.tools ?? {}, hostVersion: info.version };
    } catch (error) {
      if (current()) throw error;
    }
  }

  async function update({ batch, force, suspendPortalDuringUpdate, onProgress, sleep, ...options }: UpdateOptions) {
    if (signal.aborted || updating) return;
    updating = true;
    revision++;
    let releasePortal: (() => void) | null = null;
    if (suspendPortalDuringUpdate && suspendPortal) {
      releasePortal = suspendPortal(hostId);
      const waitFn = sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
      await waitFn(LEGACY_PORTAL_SUSPEND_SETTLE_MS);
    }
    const releaseNow = () => {
      if (!releasePortal) return;
      const fn = releasePortal;
      releasePortal = null;
      fn();
    };
    try {
      const result = await runToolUpdate({
        ...options,
        hostId,
        rpc: rpc as ToolUpdateRpc,
        signal,
        sleep,
        onProgress: (snap, restarting) => {
          if (restarting) releaseNow();
          onProgress?.(snap, restarting);
        },
        ...(batch ? { mode: "fleet" } : {}),
        ...(force && !batch ? { force: true } : {}),
      });
      if (!signal.aborted) return result;
    } finally {
      releaseNow();
      updating = false;
    }
  }

  async function setAutoUpdate(autoInstall: boolean): Promise<RpcResult<"tools.setAutoUpdate"> | undefined> {
    if (signal.aborted) return;
    const res = await rpc(hostId, "tools.setAutoUpdate", { autoInstall }, 10_000) as RpcResult<"tools.setAutoUpdate">;
    return signal.aborted ? undefined : res;
  }

  /** Finishes idle resident AI browser spaces via real `browser.act({ op: "finish" })`, skipping `agentWorking` and manually pinned spaces. */
  async function closeIdleBrowserSpacesForLegacyUpgrade(): Promise<{
    closedCount: number;
    skippedActiveCount: number;
    failedCount: number;
    error?: string;
  }> {
    if (signal.aborted) return { closedCount: 0, skippedActiveCount: 0, failedCount: 0 };
    try {
      const status = (await rpc(hostId, "browser.status", {}, 8_000)) as RpcResult<"browser.status">;
      const spaces = Array.isArray(status?.spaces) ? status.spaces : [];
      let closedCount = 0;
      let skippedActiveCount = 0;
      let failedCount = 0;
      for (const sp of spaces) {
        if (!sp?.id) continue;
        if (sp.ownership === "agentWorking" || sp.pinned === true) {
          skippedActiveCount += 1;
          continue;
        }
        const res = (await rpc(
          hostId,
          "browser.act",
          { op: "finish", spaceId: sp.id, actor: "user" },
          10_000,
        ).catch(() => null)) as RpcResult<"browser.act"> | null;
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

  return {
    hostId,
    close,
    load,
    update,
    setAutoUpdate,
    closeIdleBrowserSpacesForLegacyUpgrade,
    suspendPortalStreams: () => (suspendPortal ? suspendPortal(hostId) : () => undefined),
    get updating() { return updating; },
    get closed() { return signal.aborted; },
  };
}
