import type { Device } from "@herdr-pocket/protocol";
export * from "../../../../packages/viewer-core/src/hostMetrics.ts";

/**
 * Resolves the live target host for `HostMetricsSheet`.
 * When an explicit `host` is provided and subsequently removed from `devices` (`device_removed`),
 * returns `{ activeHost: null, removedExplicitHost: true }` instead of reusing the stale online
 * prop or switching to a different host.
 */
export function resolveActiveMetricsSheetHost(
  explicitHost: Device | null | undefined,
  devices: Record<string, Device>,
  hostList: readonly Device[],
  pickedId: string,
): { activeHost: Device | null; removedExplicitHost: boolean } {
  if (explicitHost) {
    const live = devices[explicitHost.id];
    if (!live || live.kind !== "host") {
      return { activeHost: null, removedExplicitHost: true };
    }
    return { activeHost: live, removedExplicitHost: false };
  }
  const activeHost = hostList.find((h) => h.id === pickedId) ?? hostList[0] ?? null;
  return { activeHost, removedExplicitHost: false };
}
