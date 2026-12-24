/**
 * Pure presentation helpers for the Desktop OpenCU (`Daily-AC/opencu`, MIT) plugin card
 * and detail panel so live installed version, native Swift engine mode, and upstream
 * auto-update indicators stay single-source-of-truth and never show stale hardcoded versions.
 */
import type { RpcResult } from "@herdr-pocket/protocol";

export function resolveLiveOpenCuVersion(
  cuStatus: Pick<RpcResult<"cu.status">, "version" | "upstream"> | null | undefined,
  fallbackVersion = "0.9.2",
): string {
  const live = cuStatus?.version?.trim() || cuStatus?.upstream?.version?.trim();
  return (live || fallbackVersion).replace(/^v+/i, "");
}

export function formatOpenCuCardMeta(
  upstreamName: string,
  cuStatus: Pick<RpcResult<"cu.status">, "installed" | "version" | "upstream" | "runtimeMode" | "updateAvailable" | "latestVersion"> | null | undefined,
): string {
  if (!cuStatus?.installed) return upstreamName;
  const parts = [upstreamName, `v${resolveLiveOpenCuVersion(cuStatus)}`];
  if (cuStatus.runtimeMode === "pure-swift") {
    parts.push("原生 Swift 引擎");
  }
  if (cuStatus.updateAvailable && cuStatus.latestVersion) {
    parts.push(`可更新至 v${cuStatus.latestVersion.replace(/^v+/i, "")}`);
  }
  return parts.join(" · ");
}
