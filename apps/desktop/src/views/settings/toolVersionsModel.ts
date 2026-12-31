import {
  compareVersions,
  supportsGuardedUpdates,
  type HostdUpdateReceipt,
  type HostToolId,
  type HostTools,
  type ToolUpdateItemResult,
  type ToolUpdateJobSnapshot,
} from "@herdr-pocket/protocol";
import {
  isHostUpgradeActive,
  type FleetUpdateEntry,
  type FleetUpdateResult,
  type HostUpgradeEntry,
} from "../../lib/hostUpgrade";
import { createStore } from "../../lib/store";

export type DisplayToolId = "app" | "herdr" | "hc" | "uniflo";

export const DISPLAY_TOOLS: ReadonlyArray<{ id: DisplayToolId; label: string }> = [
  { id: "app", label: "Herdr 桌面版" },
  { id: "herdr", label: "Herdr 终端" },
  { id: "hc", label: "hc" },
  { id: "uniflo", label: "uniflo" },
];

export const TOOL_LABELS: Record<HostToolId, string> = {
  app: "Herdr 桌面版",
  herdr: "Herdr CLI",
  hc: "Herdr Core",
  hostd: "Pocket 守护进程",
  uniflo: "Uniflo",
};

export type StatusTone = "ok" | "busy" | "warn" | "staged" | "err" | "legacy";

export interface StatusBadge {
  tone: StatusTone;
  label: string;
  title: string;
  showCheck?: boolean;
}

export interface HostGuardView {
  supported: boolean;
  autoInstall: boolean;
  managedInstall: boolean;
  busyReasons: string[];
  stagedEntries: Array<{ id: "hc" | "uniflo"; label: string; version: string }>;
  deferredEntries: Array<{ id: HostToolId; label: string }>;
  hostdReceipt: StatusBadge | null;
}

export interface FleetUiPlan {
  hostIds: string[];
  guardedIds: string[];
  hostNames: Record<string, string>;
}

export interface HostInventoryEntry {
  tools: HostTools;
  hostVersion?: string;
  /** Monotonic sequence captured when the inventory RPC (`host.info` / `tools.check`) was dispatched. */
  seq: number;
}

export type HostInventoryAnswer = HostInventoryEntry | "loading" | "error";

export interface HostInventoryState {
  entry: HostInventoryAnswer;
  /** Highest request sequence whose authoritative reply has been accepted for this host. */
  appliedSeq: number;
}

export type HostInventoryReply =
  | { seq: number; ok: true; tools: HostTools; hostVersion?: string }
  | { seq: number; ok: false };

export interface FleetBannerState {
  kind:
    | "canary"
    | "cohort"
    | "pausing"
    | "paused_on_failure"
    | "failed"
    | "paused"
    | "partial"
    | "completed";
  tone: StatusTone;
  title: string;
  detail: string;
  counts: {
    total: number;
    guardedTotal: number;
    completed: number;
    deferred: number;
    failed: number;
    paused: number;
    unsupported: number;
    remaining: number;
  };
}

/** Module-scoped batch plan so canary/cohort progress survives Settings tab remounts. */
export const fleetPlanStore = createStore<FleetUiPlan | null>(null);

/** "hc 0.9.1 (abc)" -> "0.9.1", so a label around the number doesn't break comparison. */
export function bareVersionLabel(v: string | undefined): string {
  if (!v) return "";
  return v.match(/\d+(?:\.\d+)+(?:-[\w.]+)?/)?.[0] ?? v.trim().replace(/^v/i, "");
}

/** The newer upstream version of a display tool, or null when current or unknown. */
export function newerVersionOf(tools: HostTools, id: DisplayToolId): string | null {
  const have = tools[id];
  const latest = tools.latest?.[id];
  return have && latest && compareVersions(bareVersionLabel(latest), bareVersionLabel(have)) > 0
    ? bareVersionLabel(latest)
    : null;
}

/** Staged version already verified on disk for next launch (`hc` / `uniflo`), if any. */
export function stagedVersionOf(tools: HostTools | undefined, id: HostToolId): string | null {
  if (id !== "hc" && id !== "uniflo") return null;
  const raw = tools?.guard?.staged?.[id];
  const clean = bareVersionLabel(raw);
  return clean || null;
}

/** Compute outdated target IDs for a host, excluding tools already staged to >= upstream version. */
export function computeOutdatedToolIds(
  tools: HostTools | undefined,
  hostVersion: string | undefined,
  hostTargetVersion: string | undefined,
): HostToolId[] {
  const hostOutdated = Boolean(
    hostVersion &&
      hostTargetVersion &&
      compareVersions(bareVersionLabel(hostTargetVersion), bareVersionLabel(hostVersion)) > 0,
  );
  const installed = tools ? DISPLAY_TOOLS.filter((t) => tools[t.id]) : [];
  const toolTargets: HostToolId[] = [];
  if (tools) {
    for (const tool of installed) {
      const newer = newerVersionOf(tools, tool.id);
      if (!newer) continue;
      const staged = stagedVersionOf(tools, tool.id);
      if (staged && compareVersions(staged, newer) >= 0) continue;
      toolTargets.push(tool.id);
    }
  }
  if (hostOutdated) toolTargets.push("hostd");
  return toolTargets;
}

export function recordFleetPlan(entries: readonly FleetUpdateEntry[]): FleetUiPlan {
  const hostIds: string[] = [];
  const guardedIds: string[] = [];
  const hostNames: Record<string, string> = {};
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.hostId)) continue;
    seen.add(entry.hostId);
    hostIds.push(entry.hostId);
    hostNames[entry.hostId] = entry.hostName || entry.hostId;
    if (supportsGuardedUpdates(entry.tools)) guardedIds.push(entry.hostId);
  }
  const plan: FleetUiPlan = { hostIds, guardedIds, hostNames };
  fleetPlanStore.set(plan);
  return plan;
}

/**
 * Monotonic reducer for host inventory RPC replies (`host.info` / `tools.check`).
 * Drops late older replies (`reply.seq < appliedSeq`) and pre-settlement replies
 * (`reply.seq < settledFloorSeq`) so out-of-order responses can never clobber newer
 * authoritative inventory or revert a host to stale pre-upgrade state.
 */
export function applyHostInventoryReply(
  prev: HostInventoryState | undefined,
  reply: HostInventoryReply,
  settledFloorSeq = 0,
): HostInventoryState | undefined {
  const prevApplied = prev?.appliedSeq ?? 0;
  if (reply.seq < prevApplied) return prev;
  if (reply.seq < settledFloorSeq && prev && prev.entry !== "loading" && prev.entry !== "error") {
    return prev;
  }
  if (!reply.ok) {
    if (reply.seq < settledFloorSeq) return prev;
    return { entry: "error", appliedSeq: reply.seq };
  }
  return {
    entry: {
      tools: reply.tools,
      hostVersion: reply.hostVersion,
      seq: reply.seq,
    },
    appliedSeq: reply.seq,
  };
}

/**
 * Returns true when a causally newer authoritative host inventory (`inventory.seq > fleetResult.settledSeq`)
 * contradicts or moves past a retained `FleetUpdateResult` for the current host row, while leaving
 * `fleetUpdateStore` history intact.
 */
export function isFleetResultSupersededByInventory(
  fleetResult: FleetUpdateResult | undefined,
  inventory: Pick<HostInventoryEntry, "tools" | "hostVersion" | "seq"> | undefined,
  hostTargetVersion?: string,
): boolean {
  if (!fleetResult || !inventory) return false;
  if (typeof fleetResult.settledSeq !== "number" || inventory.seq <= fleetResult.settledSeq) {
    return false;
  }

  const liveHostVer = bareVersionLabel(inventory.hostVersion);
  const outdated = computeOutdatedToolIds(inventory.tools, inventory.hostVersion, hostTargetVersion);

  if (fleetResult.status === "completed") {
    const completedHostItem = fleetResult.snapshot?.completed.find((c) => c.id === "hostd");
    const completedHostVer = bareVersionLabel(
      fleetResult.receipt?.toVersion || completedHostItem?.toVersion || fleetResult.snapshot?.hostVersion,
    );
    if (completedHostVer && liveHostVer && compareVersions(liveHostVer, completedHostVer) !== 0) {
      return true;
    }
    if (fleetResult.receipt?.id) {
      const liveReceipt = inventory.tools.guard?.hostd;
      if (
        !liveReceipt ||
        liveReceipt.id !== fleetResult.receipt.id ||
        liveReceipt.status !== "healthy" ||
        Boolean(liveReceipt.rollbackPending)
      ) {
        return true;
      }
    }
    if (fleetResult.snapshot?.completed.some((item) => outdated.includes(item.id))) {
      return true;
    }
    return false;
  }

  if (fleetResult.status === "unsupported") {
    return supportsGuardedUpdates(inventory.tools);
  }

  if (fleetResult.status === "deferred") {
    const deferredIds = new Set(inventory.tools.guard?.deferred ?? []);
    const trackedIds = fleetResult.snapshot?.completed.map((c) => c.id) ?? [];
    if (trackedIds.length > 0) {
      return !trackedIds.some((id) => deferredIds.has(id) || outdated.includes(id));
    }
    return outdated.length === 0 && deferredIds.size === 0;
  }

  return false;
}

/**
 * Returns true when a causally newer authoritative host inventory (`inventory.seq > hostUpgrade.settledSeq`)
 * supersedes a terminal `hostUpgrade` entry (`done` / `deferred` / `failed`) for the current host row.
 * In-flight upgrades (`starting` / `running` / `restarting`) are never superseded by inventory reads.
 */
export function isHostUpgradeTerminalSupersededByInventory(
  hostUpgrade: HostUpgradeEntry | undefined,
  inventory: Pick<HostInventoryEntry, "tools" | "hostVersion" | "seq"> | undefined,
  hostTargetVersion?: string,
): boolean {
  if (!hostUpgrade || !inventory || isHostUpgradeActive(hostUpgrade)) return false;
  if (typeof hostUpgrade.settledSeq !== "number" || inventory.seq <= hostUpgrade.settledSeq) {
    return false;
  }

  const liveHostVer = bareVersionLabel(inventory.hostVersion);
  const targetVer = bareVersionLabel(hostTargetVersion);
  const hostOutdated = Boolean(
    liveHostVer && targetVer && compareVersions(targetVer, liveHostVer) > 0,
  );

  if (hostUpgrade.phase === "done") {
    const completedVer = bareVersionLabel(hostUpgrade.targetVersion);
    if (completedVer && liveHostVer && compareVersions(liveHostVer, completedVer) !== 0) {
      return true;
    }
    if (hostUpgrade.handoffId) {
      const liveReceipt = inventory.tools.guard?.hostd;
      if (
        !liveReceipt ||
        liveReceipt.id !== hostUpgrade.handoffId ||
        liveReceipt.status !== "healthy" ||
        Boolean(liveReceipt.rollbackPending)
      ) {
        return true;
      }
    }
    return hostOutdated;
  }

  if (hostUpgrade.phase === "deferred") {
    const stillDeferred = Boolean(inventory.tools.guard?.deferred?.includes("hostd"));
    return !stillDeferred && !hostOutdated && Boolean(liveHostVer);
  }

  if (hostUpgrade.phase === "failed") {
    return !hostOutdated && Boolean(liveHostVer);
  }

  return false;
}

/**
 * Resolves the hostd version to display and compare against upstream latest.
 * Never trusts an unconfirmed in-flight guarded restart, immediately surfaces
 * verified `done` / `completed` upgrades over older reads, and lets a causally
 * newer authoritative inventory (`inventorySeq > settledSeq`) supersede retained
 * upgrade results even when the host was reinstalled or downgraded to a lower version.
 */
export function resolveDisplayedHostVersion(params: {
  entryHostVersion?: string;
  deviceVersion?: string;
  tools?: HostTools;
  hostUpgrade?: HostUpgradeEntry;
  fleetResult?: FleetUpdateResult;
  inventorySeq?: number;
  deviceVersionSeq?: number;
}): string | undefined {
  const baseRaw = params.entryHostVersion?.trim() || undefined;
  let best = baseRaw ? bareVersionLabel(baseRaw) : "";
  let bestDisplay = baseRaw;
  const hasAuthoritativeInventory = Boolean(best && typeof params.inventorySeq === "number");

  const consider = (candidate: string | undefined) => {
    const clean = bareVersionLabel(candidate);
    if (!clean) return;
    if (!best || compareVersions(clean, best) > 0) {
      best = clean;
      bestDisplay = clean;
    }
  };

  if (params.hostUpgrade?.phase === "done") {
    const superseded =
      hasAuthoritativeInventory &&
      typeof params.hostUpgrade.settledSeq === "number" &&
      params.inventorySeq! > params.hostUpgrade.settledSeq;
    if (!superseded) {
      consider(params.hostUpgrade.targetVersion);
    }
  }
  if (params.fleetResult?.status === "completed") {
    const superseded =
      hasAuthoritativeInventory &&
      typeof params.fleetResult.settledSeq === "number" &&
      params.inventorySeq! > params.fleetResult.settledSeq;
    if (!superseded) {
      consider(params.fleetResult.receipt?.toVersion || params.fleetResult.snapshot?.hostVersion);
    }
  }

  const upgradeActive = isHostUpgradeActive(params.hostUpgrade);
  const receiptUnsettled =
    params.tools?.guard?.hostd?.status === "armed" ||
    Boolean(params.tools?.guard?.hostd?.rollbackPending);
  const deviceNewerThanInventory =
    !hasAuthoritativeInventory ||
    (typeof params.deviceVersionSeq === "number" && params.deviceVersionSeq > params.inventorySeq!);
  if (baseRaw && !upgradeActive && !receiptUnsettled && deviceNewerThanInventory) {
    consider(params.deviceVersion);
  }

  return bestDisplay;
}

/** Returns a stable dedup key when `hostUpgrade` reaches a terminal phase requiring inventory refresh. */
export function hostUpgradeRefreshKey(entry: HostUpgradeEntry | undefined): string | null {
  if (!entry) return null;
  if (entry.phase !== "done" && entry.phase !== "deferred" && entry.phase !== "failed") return null;
  return `${entry.phase}:${entry.updatedAt}`;
}

export function describeHostdTerminal(entry: HostUpgradeEntry): StatusBadge {
  if (entry.phase === "done") {
    return { tone: "ok", label: "已更新", title: entry.message, showCheck: true };
  }
  if (entry.phase === "deferred") {
    return { tone: "warn", label: "已延后", title: entry.message };
  }
  return { tone: "err", label: "失败", title: entry.message };
}

/** True when a hostd failure indicates a legacy false-busy or supervision rejection recoverable via local CLI. */
export function isLegacyBusyHostdFailure(entry: HostUpgradeEntry | undefined): boolean {
  if (!entry || entry.phase !== "failed") return false;
  return /当前有活跃任务或操控会话|误判为繁忙|未确认\s*hostd\s*由当前安装目录的守护服务托管|守护服务托管关系/.test(
    entry.message,
  );
}

export function describeToolItemResult(item: ToolUpdateItemResult): StatusBadge {
  if (item.status === "failed" || (!item.ok && item.status !== "deferred")) {
    return { tone: "err", label: "失败", title: item.message };
  }
  if (item.status === "deferred") {
    return { tone: "warn", label: "已延后", title: item.message };
  }
  if (item.status === "staged") {
    const ver = bareVersionLabel(item.toVersion);
    return {
      tone: "staged",
      label: ver ? `已暂存 v${ver}（下次启动生效）` : "已暂存（下次启动生效）",
      title: item.message || "已下载校验并暂存，下次启动时生效",
    };
  }
  if (item.status === "restarting") {
    return { tone: "busy", label: "重启中", title: item.message };
  }
  if (item.status === "updated") {
    return { tone: "ok", label: "已更新", title: item.message, showCheck: true };
  }
  return { tone: "ok", label: "最新", title: item.message, showCheck: true };
}

export function summarizeJobToast(
  snap: ToolUpdateJobSnapshot,
): { text: string; isError: boolean } | null {
  const failed = snap.completed.filter(
    (c) => c.status === "failed" || (!c.ok && c.status !== "deferred"),
  );
  if (failed.length > 0) {
    return {
      text: failed.map((f) => `${TOOL_LABELS[f.id] ?? f.id}：${f.message}`).join("；"),
      isError: true,
    };
  }
  const activeResults = snap.completed.filter(
    (c) =>
      c.status === "updated" ||
      c.status === "restarting" ||
      c.status === "staged" ||
      c.status === "deferred",
  );
  if (activeResults.length > 0) {
    const parts = activeResults.map((item) => {
      if (item.message) return item.message;
      const label = TOOL_LABELS[item.id] ?? item.id;
      if (item.status === "staged") return `${label} 已暂存，下次启动生效`;
      if (item.status === "deferred") return `${label} 繁忙已推迟，空闲后自动重试`;
      if (item.status === "restarting") return `${label} 正在重启`;
      return `${label} 已更新`;
    });
    return { text: parts.join(" · "), isError: false };
  }
  if (snap.completed.length > 0) {
    return { text: "所选组件已是最新版本", isError: false };
  }
  return null;
}

export function describeFleetResult(result: FleetUpdateResult): StatusBadge {
  switch (result.status) {
    case "completed":
      return { tone: "ok", label: "已核验", title: result.message, showCheck: true };
    case "deferred":
      return { tone: "warn", label: "已延后", title: result.message };
    case "failed":
      return { tone: "err", label: "更新失败", title: result.message };
    case "unsupported":
      return { tone: "legacy", label: "旧版不支持", title: result.message };
    case "paused":
      return { tone: "warn", label: "已暂停", title: result.message };
  }
}

export function describeHostdReceipt(receipt: HostdUpdateReceipt): StatusBadge {
  const from = bareVersionLabel(receipt.fromVersion);
  const to = bareVersionLabel(receipt.toVersion);
  if (receipt.rollbackPending) {
    return {
      tone: "warn",
      label: from ? `待空闲回滚至 v${from}` : "待空闲回滚",
      title: `v${to || "?"} 健康检查未通过，将在会话空闲后自动回滚至 v${from || "?"}`,
    };
  }
  switch (receipt.status) {
    case "healthy":
      return {
        tone: "ok",
        label: to ? `重启已核验 v${to}` : "重启已核验",
        title: from && to ? `已从 v${from} 升级至 v${to} 并通过健康检查` : "后台重启已通过健康检查",
        showCheck: true,
      };
    case "armed":
      return {
        tone: "busy",
        label: to ? `重启核验中 v${to}` : "重启核验中",
        title: from && to ? `正在核验 v${from} -> v${to} 重启健康状态` : "正在核验后台重启健康状态",
      };
    case "deferred":
      return {
        tone: "warn",
        label: "重启已推迟",
        title: to ? `后台繁忙，重启至 v${to} 已推迟至空闲时执行` : "后台繁忙，重启已推迟",
      };
    case "rolled_back":
      return {
        tone: "err",
        label: from ? `已回滚至 v${from}` : "已自动回滚",
        title:
          from && to
            ? `升级至 v${to} 未通过健康检查，已自动回滚至 v${from}`
            : "后台升级未通过健康检查，已自动回滚",
      };
    case "failed":
      return {
        tone: "err",
        label: "重启失败",
        title: to ? `后台切换至 v${to} 失败` : "后台重启切换失败",
      };
    case "superseded":
      return {
        tone: "legacy",
        label: "任务已替换",
        title: "前一次后台重启任务已被更新的任务替换",
      };
  }
}

export function describeHostGuard(tools: HostTools | undefined): HostGuardView {
  if (!supportsGuardedUpdates(tools)) {
    return {
      supported: false,
      autoInstall: false,
      managedInstall: true,
      busyReasons: [],
      stagedEntries: [],
      deferredEntries: [],
      hostdReceipt: null,
    };
  }
  const guard = tools!.guard!;
  const stagedEntries: HostGuardView["stagedEntries"] = [];
  for (const id of ["hc", "uniflo"] as const) {
    const version = bareVersionLabel(guard.staged?.[id]);
    if (version) {
      stagedEntries.push({ id, label: TOOL_LABELS[id], version });
    }
  }
  const seenDeferred = new Set<HostToolId>();
  const deferredEntries: HostGuardView["deferredEntries"] = [];
  for (const id of guard.deferred ?? []) {
    if (seenDeferred.has(id)) continue;
    seenDeferred.add(id);
    deferredEntries.push({ id, label: TOOL_LABELS[id] ?? id });
  }
  const managedInstall = guard.managedInstall !== false;
  return {
    supported: true,
    autoInstall: managedInstall && guard.autoInstall === true,
    managedInstall,
    busyReasons: Array.isArray(guard.busyReasons) ? guard.busyReasons.filter((r): r is string => typeof r === "string" && r.length > 0) : [],
    stagedEntries,
    deferredEntries,
    hostdReceipt: guard.hostd ? describeHostdReceipt(guard.hostd) : null,
  };
}

function formatCountSummary(counts: FleetBannerState["counts"]): string {
  const parts: string[] = [];
  if (counts.completed > 0) parts.push(`完成 ${counts.completed}`);
  if (counts.deferred > 0) parts.push(`推迟 ${counts.deferred}`);
  if (counts.failed > 0) parts.push(`失败 ${counts.failed}`);
  if (counts.paused > 0) parts.push(`已暂停 ${counts.paused}`);
  if (counts.unsupported > 0) parts.push(`旧版跳过 ${counts.unsupported}`);
  if (counts.remaining > 0) parts.push(`待处理 ${counts.remaining}`);
  return parts.join(" · ");
}

export function summarizeFleetBanner(
  running: boolean,
  results: readonly FleetUpdateResult[],
  plan: FleetUiPlan | null,
  hostNamesFallback: Record<string, string> = {},
): FleetBannerState | null {
  if (!running && results.length === 0) return null;

  const activePlan =
    plan && (results.length === 0 ? running : results.some((r) => plan.hostIds.includes(r.hostId)))
      ? plan
      : null;

  let completed = 0;
  let deferred = 0;
  let failed = 0;
  let paused = 0;
  let unsupported = 0;
  const failedResults: FleetUpdateResult[] = [];

  for (const r of results) {
    if (r.status === "completed") completed += 1;
    else if (r.status === "deferred") deferred += 1;
    else if (r.status === "failed") {
      failed += 1;
      failedResults.push(r);
    } else if (r.status === "paused") paused += 1;
    else if (r.status === "unsupported") unsupported += 1;
  }

  const guardedSettled = completed + deferred + failed + paused;
  const guardedTotal = activePlan
    ? Math.max(activePlan.guardedIds.length, guardedSettled)
    : guardedSettled;
  const total = activePlan ? Math.max(activePlan.hostIds.length, results.length) : results.length;
  const remaining = running ? Math.max(0, guardedTotal - guardedSettled) : 0;

  const counts: FleetBannerState["counts"] = {
    total,
    guardedTotal,
    completed,
    deferred,
    failed,
    paused,
    unsupported,
    remaining,
  };

  const nameOf = (hostId: string) =>
    activePlan?.hostNames[hostId] || hostNamesFallback[hostId] || hostId;
  const countLine = formatCountSummary(counts);

  if (running) {
    if (failed > 0) {
      return {
        kind: "pausing",
        tone: "warn",
        title: "检测到失败，正在等待当前批次收尾并暂停后续设备…",
        detail: countLine || `已结算 ${guardedSettled} / ${guardedTotal} 台`,
        counts,
      };
    }
    if (completed === 0) {
      return {
        kind: "canary",
        tone: "busy",
        title:
          guardedTotal > 1
            ? "金丝雀核验中：先验证首台电脑，通过后再每批最多 3 台推进"
            : "正在执行安全更新并核验回执…",
        detail: countLine || `正在核验首台（共 ${Math.max(1, guardedTotal)} 台）`,
        counts,
      };
    }
    return {
      kind: "cohort",
      tone: "busy",
      title: "金丝雀已通过，正在分批推进（每批最多 3 台）…",
      detail: countLine || `已完成 ${completed} / ${guardedTotal} 台`,
      counts,
    };
  }

  const failureDetail = failedResults
    .map((r) => `${nameOf(r.hostId)}（${r.message}）`)
    .join("；");

  if (failed > 0 && paused > 0) {
    return {
      kind: "paused_on_failure",
      tone: "err",
      title: `批量更新已因失败暂停（已阻止后续 ${paused} 台下发）`,
      detail: [failureDetail, countLine].filter(Boolean).join(" · "),
      counts,
    };
  }
  if (failed > 0) {
    return {
      kind: "failed",
      tone: "err",
      title: `安全更新存在失败（${failed} 台失败）`,
      detail: [failureDetail, countLine].filter(Boolean).join(" · "),
      counts,
    };
  }
  if (paused > 0) {
    return {
      kind: "paused",
      tone: "warn",
      title: `批量更新已暂停（${paused} 台未下发）`,
      detail: countLine,
      counts,
    };
  }
  if (deferred > 0 || unsupported > 0) {
    return {
      kind: "partial",
      tone: "warn",
      title:
        completed > 0
          ? `安全更新已结束（${completed} 台已完成，部分已推迟或跳过）`
          : "安全更新未立即安装（部分繁忙推迟或旧版不支持）",
      detail: countLine,
      counts,
    };
  }
  return {
    kind: "completed",
    tone: "ok",
    title: `安全更新已全部核验通过（${completed} 台）`,
    detail: countLine,
    counts,
  };
}

export function summarizeFleetToast(
  results: readonly FleetUpdateResult[],
): { text: string; isError: boolean } | null {
  if (results.length === 0) return null;
  let completed = 0;
  let deferred = 0;
  let failed = 0;
  let paused = 0;
  let unsupported = 0;
  for (const r of results) {
    if (r.status === "completed") completed += 1;
    else if (r.status === "deferred") deferred += 1;
    else if (r.status === "failed") failed += 1;
    else if (r.status === "paused") paused += 1;
    else if (r.status === "unsupported") unsupported += 1;
  }
  if (failed > 0 && paused > 0) {
    return {
      text: `批量更新已因失败暂停：${failed} 台失败，已暂停后续 ${paused} 台`,
      isError: true,
    };
  }
  if (failed > 0) {
    return { text: `安全更新失败：${failed} 台失败`, isError: true };
  }
  if (deferred > 0 || unsupported > 0 || paused > 0) {
    const parts: string[] = [];
    if (completed > 0) parts.push(`完成 ${completed} 台`);
    if (deferred > 0) parts.push(`繁忙推迟 ${deferred} 台`);
    if (paused > 0) parts.push(`暂停 ${paused} 台`);
    if (unsupported > 0) parts.push(`旧版跳过 ${unsupported} 台`);
    return { text: `安全更新已结束：${parts.join("，")}`, isError: false };
  }
  return { text: `已完成 ${completed} 台电脑的安全更新核验`, isError: false };
}
