// Recovery classification and formatting helpers for legacy hostd upgrade rejections.
// Kept in a dedicated module to respect the single-file line-count ratchet on hostUpgrade.ts.
import {
  runToolUpdate,
  type HostToolId,
  type ToolUpdateJobSnapshot,
  type ToolUpdateRpc,
} from "@herdr-pocket/protocol";

export const LEGACY_UNSUPERVISED_HOSTD_RE =
  /未确认\s*hostd\s*由当前安装目录的守护服务托管|守护服务托管关系/;

export function isLegacyUnsupervisedHostdRejection(raw: string | undefined): boolean {
  return Boolean(raw && LEGACY_UNSUPERVISED_HOSTD_RE.test(raw));
}

export function isSnapshotLegacyUnsupervisedHostd(snap: ToolUpdateJobSnapshot | undefined): boolean {
  const item = snap?.completed?.find((c) => c.id === "hostd");
  if (!item) return false;
  return (!item.ok || item.status === "failed") && isLegacyUnsupervisedHostdRejection(item.message);
}

/**
 * Formats legacy hostd rejection messages into concise, actionable user guidance.
 * Preserves the exact legacy false-busy wording while adding clear manual instructions
 * for remote hosts whose daemon cannot verify OS service supervision.
 */
export function formatHostdUpgradeErrorDetail(raw: string, fromVersion?: string): string {
  const clean = raw.trim();
  const ver = fromVersion
    ? (fromVersion.match(/\d+(?:\.\d+)+(?:-[\w.]+)?/)?.[0] ?? fromVersion.trim().replace(/^v/i, ""))
    : "";
  if (/当前有活跃任务或操控会话/.test(clean)) {
    return `旧版后台${ver ? `（v${ver}）` : ""}会将其他设备的预览流、空闲浏览器空间或等待确认的智能体误判为繁忙；可点击下方重试或本机直连升级，或在该电脑终端运行 atma update（兼容 hrp update）升级至最新版后彻底修复`;
  }
  if (LEGACY_UNSUPERVISED_HOSTD_RE.test(clean)) {
    return `旧版后台${ver ? `（v${ver}）` : ""}未能确认本机守护服务托管关系；本机支持自动直连 CLI 修复并升级，远端电脑请在该电脑终端运行 atma update（兼容 hrp update）完成修复与升级`;
  }
  return clean || "升级失败";
}

/**
 * Extracts non-`hostd` tool targets that failed inside a multi-target batch snapshot
 * (e.g. `hc` failing under an old beta.16 daemon) so they can be cleanly retried once
 * the upgraded hostd reconnects.
 */
export function extractFailedNonHostdTargets(
  snap: ToolUpdateJobSnapshot | undefined,
  targets: readonly HostToolId[],
): HostToolId[] {
  if (!snap?.completed?.length) return [];
  const wanted = new Set<HostToolId>(targets.filter((id) => id !== "hostd"));
  const failed: HostToolId[] = [];
  for (const item of snap.completed) {
    if (!wanted.has(item.id)) continue;
    if (item.status === "failed" || (!item.ok && item.status !== "deferred")) {
      failed.push(item.id);
    }
  }
  return failed;
}

export function localNativeUpgradeRunningMessage(reason?: "busy" | "unsupervised"): string {
  return reason === "unsupervised"
    ? "正在通过本机 CLI 修复守护服务托管关系并直接升级后台…"
    : "正在通过本机 CLI 直接升级后台服务（绕过旧版繁忙限制）…";
}

/**
 * After a local hostd rescue reconnects on the newer daemon version, retries any non-hostd
 * components (e.g. `hc`) that failed under the legacy daemon in the same batch update.
 */
export async function retryFailedNonHostdAfterLocalRescue(opts: {
  hostId: string;
  failedTargets: readonly HostToolId[];
  hostdMessage: string;
  hostdTargetVersion?: string;
  rpc: ToolUpdateRpc;
  signal: AbortSignal;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  onProgress?: (snapshot: ToolUpdateJobSnapshot, restarting: boolean) => void;
}): Promise<{ status: "completed" | "failed" | "deferred"; message: string }> {
  if (opts.failedTargets.length === 0) {
    return { status: "completed", message: opts.hostdMessage };
  }
  const retried = await runToolUpdate({
    hostId: opts.hostId,
    targets: opts.failedTargets,
    force: true,
    signal: opts.signal,
    now: opts.now,
    sleep: opts.sleep,
    rpc: opts.rpc,
    onProgress: opts.onProgress,
  });
  if (retried.status === "completed") {
    return {
      status: "completed",
      message: `${opts.hostdMessage}；${opts.failedTargets.join("、")} 已完成更新`,
    };
  }
  if (retried.status === "deferred") {
    return {
      status: "deferred",
      message: `${opts.hostdMessage}；${retried.message}`,
    };
  }
  const verLabel = opts.hostdTargetVersion ? ` v${opts.hostdTargetVersion}` : "新版";
  return {
    status: "failed",
    message: `后台已升级至${verLabel}，但 ${retried.message}`,
  };
}
