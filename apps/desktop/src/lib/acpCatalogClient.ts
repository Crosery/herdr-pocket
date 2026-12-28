import {
  ACP_DISCOVERY_CLIENT_TIMEOUT_MS,
  type AcpHarnessInfoView,
  type AcpModelOptionView,
  type AcpViewerDirectory,
  type AcpViewerModels,
  acpCatalogIssue,
  createAcpViewerCatalog,
  retainedAcpDirectory,
} from "@herdr-pocket/protocol";
import { createStore } from "./store";

export type AcpHarnessesResult = AcpViewerDirectory;
export type AcpModelsResult = AcpViewerModels;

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

export interface AcpCatalogClientDeps {
  getServer: () => string | null | undefined;
  getEpoch: () => number;
  isMock: (server: string | null | undefined) => boolean;
  mockHarnesses: (deviceId?: string) => AcpHarnessesResult;
  requestApi: <T>(path: string, opts?: { timeoutMs?: number }) => Promise<T>;
}

export function createAcpCatalogClient(deps: AcpCatalogClientDeps) {
  let cacheEpoch = -1;
  let cacheServer = deps.getServer();
  let clearGen = 0;
  const catalog = createAcpViewerCatalog();
  const harnessesInFlight = new Map<string, Promise<AcpHarnessesResult>>();
  const harnessesEmptyAt = new Map<string, number>();
  const modelsInFlight = new Map<string, Promise<AcpModelsResult>>();
  const modelsEmptyAt = new Map<string, number>();
  const catalogStore = createStore({ version: 0 });

  function notifyCatalogCache(): void {
    catalogStore.set((s) => ({ version: s.version + 1 }));
  }

  function wipeAllMaps(): void {
    clearGen += 1;
    catalog.clear();
    harnessesInFlight.clear();
    harnessesEmptyAt.clear();
    modelsInFlight.clear();
    modelsEmptyAt.clear();
  }

  function ensureEpoch(): void {
    const epoch = deps.getEpoch();
    if (cacheEpoch !== epoch || cacheServer !== deps.getServer()) {
      cacheServer = deps.getServer();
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
    return catalog.getDirectory(deviceId)?.data.harnesses ?? [];
  }

  function getCachedAcpModelsMap(deviceId?: string): Record<string, AcpModelOptionView[]> {
    ensureEpoch();
    return catalog.visibleModels(deviceId);
  }

  function getAcpModelsRetryAfterMs(harness: string, deviceId?: string): number {
    ensureEpoch();
    const emptyAt = modelsEmptyAt.get(modelKey(harness, deviceId));
    if (emptyAt === undefined) return 0;
    return Math.max(0, ACP_CLIENT_EMPTY_RETRY_MS - (Date.now() - emptyAt));
  }

  function clearAcpDiscoveryCache(): void {
    cacheEpoch = deps.getEpoch();
    cacheServer = deps.getServer();
    wipeAllMaps();
    notifyCatalogCache();
  }

  async function fetchAcpHarnesses(deviceId?: string, refresh = false): Promise<AcpHarnessesResult> {
    ensureEpoch();
    const key = harnessKey(deviceId);
    const empty: AcpHarnessesResult = { deviceId: deviceId ?? null, harnesses: [] };
    if (deps.isMock(deps.getServer())) {
      const mockRes = deps.mockHarnesses(deviceId);
      const read = catalog.begin();
      try { catalog.directory(read, deviceId, { ...mockRes, deviceId: deviceId ?? mockRes.deviceId }, false, Date.now()); }
      finally { read.finish(); }
      notifyCatalogCache();
      return mockRes;
    }

    const cached = catalog.getDirectory(deviceId);
    const fetchNetwork = (): Promise<AcpHarnessesResult> => {
      const flightKey = `${key}::${refresh ? "1" : "0"}`;
      const existing = harnessesInFlight.get(flightKey);
      if (existing) return existing;
      const reqEpoch = deps.getEpoch();
      const reqServer = deps.getServer();
      const reqClearGen = clearGen;
      const read = catalog.begin();
      const qs = new URLSearchParams();
      if (deviceId) qs.set("deviceId", deviceId);
      if (refresh) qs.set("refresh", "1");
      const promise = deps
        .requestApi<AcpHarnessesResult>(`/v1/assistant/acp/harnesses${qs.size ? `?${qs}` : ""}`, {
          timeoutMs: ACP_DISCOVERY_CLIENT_TIMEOUT_MS,
        })
        .then((result) => {
          const valid = Array.isArray(result?.harnesses) && result ? result : empty;
          if (reqEpoch !== deps.getEpoch() || reqServer !== deps.getServer() || reqClearGen !== clearGen) return empty;
          const now = Date.now();
          if (valid.harnesses.length === 0) {
            harnessesEmptyAt.set(key, now);
            const previous = catalog.getDirectory(deviceId)?.data;
            return retainedAcpDirectory(valid, previous);
          }
          harnessesEmptyAt.delete(key);
          const merged = catalog.directory(read, deviceId, valid, refresh, now);
          for (const h of merged.harnesses) {
            if (h.models?.length || acpCatalogIssue(h)) {
              for (const scope of [deviceId, merged.deviceId ?? undefined]) {
                const id = modelKey(h.id, scope);
                if (h.models?.length) modelsEmptyAt.delete(id);
                else modelsEmptyAt.set(id, now);
              }
            }
          }
          notifyCatalogCache();
          return merged;
        })
        .catch(() => {
          if (reqEpoch !== deps.getEpoch() || reqServer !== deps.getServer() || reqClearGen !== clearGen) return empty;
          harnessesEmptyAt.set(key, Date.now());
          return retainedAcpDirectory({ ...empty, error: "probe_unavailable" }, catalog.getDirectory(deviceId)?.data);
        })
        .finally(() => {
          read.finish();
          if (harnessesInFlight.get(flightKey) === promise) harnessesInFlight.delete(flightKey);
        });
      harnessesInFlight.set(flightKey, promise);
      return promise;
    };

    const now = Date.now();
    if (!refresh && cached && !cached.partial) {
      const freshMs = isModelLessFastScanHarnesses(cached.data.harnesses)
        ? ACP_CLIENT_FASTSCAN_SWR_FRESH_MS : ACP_CLIENT_SWR_FRESH_MS;
      const emptyGuardAt = harnessesEmptyAt.get(key);
      const guarded = emptyGuardAt !== undefined && now - emptyGuardAt < ACP_CLIENT_EMPTY_RETRY_MS;
      if (now - cached.at >= freshMs && !guarded) void fetchNetwork();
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

    const cached = catalog.getModels(harness, deviceId);
    const fetchNetwork = (): Promise<AcpModelsResult> => {
      const flightKey = `${key}::${refresh ? "1" : "0"}`;
      const existing = modelsInFlight.get(flightKey);
      if (existing) return existing;
      const reqEpoch = deps.getEpoch();
      const reqServer = deps.getServer();
      const reqClearGen = clearGen;
      const read = catalog.begin();
      const qs = new URLSearchParams({ harness });
      if (deviceId) qs.set("deviceId", deviceId);
      if (refresh) qs.set("refresh", "1");
      const promise = deps
        .requestApi<AcpModelsResult>(`/v1/assistant/acp/models?${qs}`, {
          timeoutMs: ACP_DISCOVERY_CLIENT_TIMEOUT_MS,
        })
        .then((result) => {
          const valid = Array.isArray(result?.models) && result ? result : empty;
          if (reqEpoch !== deps.getEpoch() || reqServer !== deps.getServer() || reqClearGen !== clearGen) return empty;
          const now = Date.now();
          if (valid.harness !== harness) return empty;
          if (!valid.models.length && !acpCatalogIssue(valid)) {
            modelsEmptyAt.set(key, now);
            const previous = catalog.getModels(harness, deviceId)?.data;
            return previous && (!valid.deviceId || previous.deviceId === valid.deviceId) ? previous : valid;
          }
          const data = catalog.modelList(read, deviceId, valid, refresh, now);
          if (data.models.length) modelsEmptyAt.delete(key);
          else modelsEmptyAt.set(key, now);
          notifyCatalogCache();
          return data;
        })
        .catch(() => {
          if (reqEpoch !== deps.getEpoch() || reqServer !== deps.getServer() || reqClearGen !== clearGen) return empty;
          modelsEmptyAt.set(key, Date.now());
          return catalog.getModels(harness, deviceId)?.data ?? empty;
        })
        .finally(() => {
          read.finish();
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
