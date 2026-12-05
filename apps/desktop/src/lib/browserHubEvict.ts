/**
 * Pure helpers for immediate Browser Hub cache eviction on `portal_event(action === "closed")`
 * and detection of stale cached active AI spaces absent from live `portalStore`.
 *
 * Zero React or DOM globals required at import time so Node unit tests can import directly.
 */
import { logHubCacheEvict } from "./browserDiagTelemetry";

export interface HubSpaceSummaryLike {
  id: string;
  ownership?: string;
}

export interface HubEvictResult<T extends HubSpaceSummaryLike> {
  next: Record<string, T[]>;
  existed: boolean;
  remainingHostSpaces: number;
}

/**
 * Purely removes `spaceId` from `spacesByHost[hostId]`. Returns the original map reference
 * unchanged when the space was not cached.
 */
export function evictBrowserHubSpaceFromMap<T extends HubSpaceSummaryLike>(
  spacesByHost: Record<string, T[]>,
  hostId: string,
  spaceId: string,
): HubEvictResult<T> {
  const cleanHost = typeof hostId === "string" ? hostId.trim() : "";
  const cleanSpace = typeof spaceId === "string" ? spaceId.trim() : "";
  if (!cleanHost || !cleanSpace) {
    return { next: spacesByHost, existed: false, remainingHostSpaces: 0 };
  }
  const existing = spacesByHost[cleanHost];
  if (!Array.isArray(existing)) {
    return { next: spacesByHost, existed: false, remainingHostSpaces: 0 };
  }
  const filtered = existing.filter((sp) => sp.id !== cleanSpace);
  if (filtered.length === existing.length) {
    return { next: spacesByHost, existed: false, remainingHostSpaces: existing.length };
  }
  return {
    next: {
      ...spacesByHost,
      [cleanHost]: filtered,
    },
    existed: true,
    remainingHostSpaces: filtered.length,
  };
}

/**
 * Finds online hosts whose cached `spacesByHost` still contains an AI space marked
 * `agentWorking` or `agentHandoff` that is absent from live `portalStore` and not tombstoned.
 */
export function findStaleActiveHubHosts(
  spacesByHost: Record<string, ReadonlyArray<HubSpaceSummaryLike>>,
  livePortalSpaceKeys: ReadonlySet<string>,
  onlineHostIds: ReadonlySet<string>,
  deletedSpaceKeys?: ReadonlySet<string> | null,
): string[] {
  const hosts: string[] = [];
  for (const [hostId, list] of Object.entries(spacesByHost)) {
    if (!hostId || !onlineHostIds.has(hostId) || !Array.isArray(list)) continue;
    for (const sp of list) {
      if (!sp || typeof sp.id !== "string" || !sp.id) continue;
      if (sp.ownership !== "agentWorking" && sp.ownership !== "agentHandoff") continue;
      const key = `${hostId}:${sp.id}`;
      if (deletedSpaceKeys?.has(key)) continue;
      if (!livePortalSpaceKeys.has(key)) {
        hosts.push(hostId);
        break;
      }
    }
  }
  return hosts;
}

/**
 * Synchronously evicts `(hostId, spaceId)` from a `browserHubCacheStore`-shaped store and
 * records structured `browser.hub.cache_evict` telemetry.
 */
export function evictBrowserHubSpace<
  T extends HubSpaceSummaryLike,
  S extends { spacesByHost: Record<string, T[]>; updatedAt?: number },
>(
  store: { set: (fn: (prev: S) => S) => void },
  hostId: string,
  spaceId: string,
  opts?: { portalId?: string; reason?: string },
): { existed: boolean; remainingHostSpaces: number } {
  let existed = false;
  let remainingHostSpaces = 0;
  store.set((prev) => {
    const res = evictBrowserHubSpaceFromMap(prev.spacesByHost, hostId, spaceId);
    existed = res.existed;
    remainingHostSpaces = res.remainingHostSpaces;
    if (!res.existed) return prev;
    return {
      ...prev,
      spacesByHost: res.next,
      updatedAt: Date.now(),
    };
  });
  logHubCacheEvict({
    hostId,
    spaceId,
    portalId: opts?.portalId,
    reason: opts?.reason ?? "portal_closed",
    existedInCache: existed,
    remainingHostSpaces,
  });
  return { existed, remainingHostSpaces };
}
