import {
  ACP_DISCOVERY_CLIENT_TIMEOUT_MS,
  type AcpHarnessInfoView,
  type AcpModelOptionView,
} from "@herdr-pocket/protocol";
import { createStore } from "./store";

export type AcpHarnessesResult = {
  deviceId: string | null;
  deviceName?: string;
  harnesses: AcpHarnessInfoView[];
  error?: string;
};

export type AcpModelsResult = {
  deviceId: string | null;
  harness: string;
  models: AcpModelOptionView[];
  error?: string;
};

/** Client SWR freshness window for warmed ACP harness/model discovery (reopening picker is 0ms instant). */
export const ACP_CLIENT_SWR_FRESH_MS = 60_000;
/** Short SWR freshness window when cold fastScan returned available harnesses before model lists finished warming. */
export const ACP_CLIENT_FASTSCAN_SWR_FRESH_MS = 5_000;
/** Short retry guard on transient empty/failed ACP responses (never poisons the 60s normal cache). */
export const ACP_CLIENT_EMPTY_RETRY_MS = 2_000;

function isModelLessFastScanHarnesses(harnesses: readonly AcpHarnessInfoView[]): boolean {
  return harnesses.some(
    (h) =>
      h.available &&
      (!Array.isArray(h.models) || h.models.length === 0) &&
      (h.probeStatus === "installed" || h.supportsModelSelect !== false),
  );
}

function mergeIncomingHarnessesWithCached(
  prev: readonly AcpHarnessInfoView[] | undefined,
  incoming: readonly AcpHarnessInfoView[],
  modelsByHarness: ReadonlyMap<string, AcpModelOptionView[]>,
  refresh: boolean,
): AcpHarnessInfoView[] {
  const prevById = new Map((prev ?? []).map((h) => [h.id, h]));
  return incoming.map((h) => {
    if (Array.isArray(h.models) && h.models.length > 0) return h;
    if (refresh && (h.authRequired || h.probeStatus === "missing_binary")) return h;
    const prevH = prevById.get(h.id);
    const preserved = prevH?.models?.length ? prevH.models : modelsByHarness.get(h.id);
    if (!preserved || preserved.length === 0) return h;
    return {
      ...h,
      models: preserved,
      ...(h.supportsEffort === undefined && prevH?.supportsEffort !== undefined
        ? { supportsEffort: prevH.supportsEffort }
        : {}),
    };
  });
}

export interface AcpCatalogClientDeps {
  getServer: () => string | null | undefined;
  getEpoch: () => number;
  isMock: (server: string | null | undefined) => boolean;
  mockHarnesses: (deviceId?: string) => AcpHarnessesResult;
  requestApi: <T>(path: string, opts?: { timeoutMs?: number }) => Promise<T>;
}

export function createAcpCatalogClient(deps: AcpCatalogClientDeps) {
  let cacheEpoch = -1;
  let clearGen = 0;
  const harnessesCache = new Map<string, { at: number; freshMs: number; data: AcpHarnessesResult }>();
  const harnessesInFlight = new Map<string, Promise<AcpHarnessesResult>>();
  const harnessesEmptyAt = new Map<string, number>();
  const modelsCache = new Map<string, { at: number; data: AcpModelsResult }>();
  const modelsInFlight = new Map<string, Promise<AcpModelsResult>>();
  const modelsEmptyAt = new Map<string, number>();
  const catalogStore = createStore({ version: 0 });

  function notifyCatalogCache(): void {
    catalogStore.set((s) => ({ version: s.version + 1 }));
  }

  function wipeAllMaps(): void {
    clearGen += 1;
    harnessesCache.clear();
    harnessesInFlight.clear();
    harnessesEmptyAt.clear();
    modelsCache.clear();
    modelsInFlight.clear();
    modelsEmptyAt.clear();
  }

  function ensureEpoch(): void {
    const epoch = deps.getEpoch();
    if (cacheEpoch !== epoch) {
      const initialized = cacheEpoch !== -1;
      cacheEpoch = epoch;
      wipeAllMaps();
      if (initialized) notifyCatalogCache();
    }
  }

  function harnessKey(deviceId?: string): string {
    return `${deps.getServer() ?? ""}::${deviceId?.trim() || "__auto__"}`;
  }

  function modelKey(harness: string, deviceId?: string): string {
    return `${harnessKey(deviceId)}::${harness.trim()}`;
  }

  function cachedModelsMapForKeyPrefix(prefix: string): Map<string, AcpModelOptionView[]> {
    const out = new Map<string, AcpModelOptionView[]>();
    for (const [key, entry] of modelsCache) {
      if (key.startsWith(prefix) && entry.data.models.length > 0) {
        out.set(key.slice(prefix.length), entry.data.models);
      }
    }
    return out;
  }

  function subscribeAcpCatalogCache(listener: () => void): () => void {
    return catalogStore.subscribe(listener);
  }

  function useAcpCatalogCacheVersion(): number {
    return catalogStore.use((s) => s.version);
  }

  function getAcpCatalogClearGen(): number {
    ensureEpoch();
    return clearGen;
  }

  function getCachedAcpHarnesses(deviceId?: string): AcpHarnessInfoView[] {
    ensureEpoch();
    return harnessesCache.get(harnessKey(deviceId))?.data.harnesses ?? [];
  }

  function getCachedAcpModelsMap(deviceId?: string): Record<string, AcpModelOptionView[]> {
    ensureEpoch();
    const prefix = `${harnessKey(deviceId)}::`;
    const out: Record<string, AcpModelOptionView[]> = {};
    for (const [key, entry] of modelsCache) {
      if (key.startsWith(prefix) && entry.data.models.length > 0) {
        out[key.slice(prefix.length)] = entry.data.models;
      }
    }
    return out;
  }

  function getAcpModelsRetryAfterMs(harness: string, deviceId?: string): number {
    ensureEpoch();
    const emptyAt = modelsEmptyAt.get(modelKey(harness, deviceId));
    if (emptyAt === undefined) return 0;
    return Math.max(0, ACP_CLIENT_EMPTY_RETRY_MS - (Date.now() - emptyAt));
  }

  function clearAcpDiscoveryCache(): void {
    cacheEpoch = deps.getEpoch();
    wipeAllMaps();
    notifyCatalogCache();
  }

  function storeModelsForScope(scopeDeviceId: string | undefined, data: AcpModelsResult, now: number): void {
    const mKey = modelKey(data.harness, scopeDeviceId);
    modelsEmptyAt.delete(mKey);
    modelsCache.set(mKey, { at: now, data });
    const hKey = harnessKey(scopeDeviceId);
    const existingH = harnessesCache.get(hKey);
    if (existingH) {
      let updated = false;
      const nextHarnesses = existingH.data.harnesses.map((h) => {
        if (h.id !== data.harness) return h;
        updated = true;
        return { ...h, available: true, models: data.models };
      });
      if (updated) {
        const freshMs = isModelLessFastScanHarnesses(nextHarnesses)
          ? ACP_CLIENT_FASTSCAN_SWR_FRESH_MS
          : ACP_CLIENT_SWR_FRESH_MS;
        harnessesCache.set(hKey, { at: existingH.at, freshMs, data: { ...existingH.data, harnesses: nextHarnesses } });
      }
    }
  }

  async function fetchAcpHarnesses(deviceId?: string, refresh = false): Promise<AcpHarnessesResult> {
    ensureEpoch();
    const key = harnessKey(deviceId);
    const empty: AcpHarnessesResult = { deviceId: deviceId ?? null, harnesses: [] };
    if (deps.isMock(deps.getServer())) {
      const mockRes = deps.mockHarnesses(deviceId);
      harnessesCache.set(key, { at: Date.now(), freshMs: ACP_CLIENT_SWR_FRESH_MS, data: mockRes });
      notifyCatalogCache();
      return mockRes;
    }

    const cached = harnessesCache.get(key);
    const fetchNetwork = (): Promise<AcpHarnessesResult> => {
      const flightKey = `${key}::${refresh ? "1" : "0"}`;
      const existing = harnessesInFlight.get(flightKey);
      if (existing) return existing;
      const reqEpoch = deps.getEpoch();
      const reqClearGen = clearGen;
      const qs = new URLSearchParams();
      if (deviceId) qs.set("deviceId", deviceId);
      if (refresh) qs.set("refresh", "1");
      const promise = deps
        .requestApi<AcpHarnessesResult>(`/v1/assistant/acp/harnesses${qs.size ? `?${qs}` : ""}`, {
          timeoutMs: ACP_DISCOVERY_CLIENT_TIMEOUT_MS,
        })
        .then((result) => {
          const valid = Array.isArray(result?.harnesses) && result ? result : empty;
          if (reqEpoch !== deps.getEpoch() || reqClearGen !== clearGen) return valid;
          const now = Date.now();
          if (valid.harnesses.length === 0) {
            harnessesEmptyAt.set(key, now);
            return harnessesCache.get(key)?.data ?? valid;
          }
          harnessesEmptyAt.delete(key);
          const latestCached = harnessesCache.get(key);
          const preservedModels = cachedModelsMapForKeyPrefix(`${key}::`);
          const mergedHarnesses = mergeIncomingHarnessesWithCached(
            latestCached?.data.harnesses,
            valid.harnesses,
            preservedModels,
            refresh,
          );
          const mergedRes: AcpHarnessesResult = { ...valid, harnesses: mergedHarnesses };
          const freshMs = isModelLessFastScanHarnesses(mergedHarnesses)
            ? ACP_CLIENT_FASTSCAN_SWR_FRESH_MS
            : ACP_CLIENT_SWR_FRESH_MS;
          harnessesCache.set(key, { at: now, freshMs, data: mergedRes });
          if (mergedRes.deviceId && mergedRes.deviceId !== deviceId) {
            harnessesCache.set(harnessKey(mergedRes.deviceId), { at: now, freshMs, data: mergedRes });
          }
          for (const h of mergedHarnesses) {
            if (Array.isArray(h.models) && h.models.length > 0) {
              const mData: AcpModelsResult = { deviceId: mergedRes.deviceId, harness: h.id, models: h.models };
              modelsEmptyAt.delete(modelKey(h.id, deviceId));
              modelsCache.set(modelKey(h.id, deviceId), { at: now, data: mData });
              if (mergedRes.deviceId && mergedRes.deviceId !== deviceId) {
                modelsEmptyAt.delete(modelKey(h.id, mergedRes.deviceId));
                modelsCache.set(modelKey(h.id, mergedRes.deviceId), { at: now, data: mData });
              }
            }
          }
          notifyCatalogCache();
          return mergedRes;
        })
        .catch(() => {
          if (reqEpoch !== deps.getEpoch() || reqClearGen !== clearGen) return empty;
          harnessesEmptyAt.set(key, Date.now());
          return harnessesCache.get(key)?.data ?? empty;
        })
        .finally(() => {
          if (harnessesInFlight.get(flightKey) === promise) harnessesInFlight.delete(flightKey);
        });
      harnessesInFlight.set(flightKey, promise);
      return promise;
    };

    const now = Date.now();
    if (!refresh && cached) {
      const emptyGuardAt = harnessesEmptyAt.get(key);
      const guarded = emptyGuardAt !== undefined && now - emptyGuardAt < ACP_CLIENT_EMPTY_RETRY_MS;
      if (now - cached.at >= cached.freshMs && !guarded) void fetchNetwork();
      return cached.data;
    }
    if (!refresh) {
      const emptyGuardAt = harnessesEmptyAt.get(key);
      if (emptyGuardAt !== undefined && now - emptyGuardAt < ACP_CLIENT_EMPTY_RETRY_MS) return empty;
    } else {
      harnessesEmptyAt.delete(key);
    }
    return fetchNetwork();
  }

  async function fetchAcpModels(harness: string, deviceId?: string, refresh = false): Promise<AcpModelsResult> {
    ensureEpoch();
    const key = modelKey(harness, deviceId);
    const empty: AcpModelsResult = { deviceId: deviceId ?? null, harness, models: [] };
    if (deps.isMock(deps.getServer())) return empty;

    const cached = modelsCache.get(key);
    const fetchNetwork = (): Promise<AcpModelsResult> => {
      const flightKey = `${key}::${refresh ? "1" : "0"}`;
      const existing = modelsInFlight.get(flightKey);
      if (existing) return existing;
      const reqEpoch = deps.getEpoch();
      const reqClearGen = clearGen;
      const qs = new URLSearchParams({ harness });
      if (deviceId) qs.set("deviceId", deviceId);
      if (refresh) qs.set("refresh", "1");
      const promise = deps
        .requestApi<AcpModelsResult>(`/v1/assistant/acp/models?${qs}`, {
          timeoutMs: ACP_DISCOVERY_CLIENT_TIMEOUT_MS,
        })
        .then((result) => {
          const valid = Array.isArray(result?.models) && result ? result : empty;
          if (reqEpoch !== deps.getEpoch() || reqClearGen !== clearGen) return valid;
          const now = Date.now();
          if (valid.models.length === 0) {
            modelsEmptyAt.set(key, now);
            return modelsCache.get(key)?.data ?? valid;
          }
          storeModelsForScope(deviceId, valid, now);
          if (valid.deviceId && valid.deviceId !== deviceId) {
            storeModelsForScope(valid.deviceId, valid, now);
          }
          notifyCatalogCache();
          return valid;
        })
        .catch(() => {
          if (reqEpoch !== deps.getEpoch() || reqClearGen !== clearGen) return empty;
          modelsEmptyAt.set(key, Date.now());
          return modelsCache.get(key)?.data ?? empty;
        })
        .finally(() => {
          if (modelsInFlight.get(flightKey) === promise) modelsInFlight.delete(flightKey);
        });
      modelsInFlight.set(flightKey, promise);
      return promise;
    };

    const now = Date.now();
    if (!refresh && cached && cached.data.models.length > 0) {
      const emptyGuardAt = modelsEmptyAt.get(key);
      const guarded = emptyGuardAt !== undefined && now - emptyGuardAt < ACP_CLIENT_EMPTY_RETRY_MS;
      if (now - cached.at >= ACP_CLIENT_SWR_FRESH_MS && !guarded) void fetchNetwork();
      return cached.data;
    }
    if (!refresh) {
      const emptyGuardAt = modelsEmptyAt.get(key);
      if (emptyGuardAt !== undefined && now - emptyGuardAt < ACP_CLIENT_EMPTY_RETRY_MS) return empty;
    } else {
      modelsEmptyAt.delete(key);
    }
    return fetchNetwork();
  }

  return {
    subscribeAcpCatalogCache,
    subscribeAcpModelsCache: subscribeAcpCatalogCache,
    useAcpCatalogCacheVersion,
    useAcpModelsCacheVersion: useAcpCatalogCacheVersion,
    getAcpCatalogClearGen,
    getCachedAcpHarnesses,
    getCachedAcpModelsMap,
    getAcpModelsRetryAfterMs,
    clearAcpDiscoveryCache,
    fetchAcpHarnesses,
    fetchAcpModels,
  };
}
