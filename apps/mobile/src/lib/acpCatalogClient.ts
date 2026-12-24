import {
  ACP_DISCOVERY_CLIENT_TIMEOUT_MS,
  type AcpHarnessInfoView,
  type AcpModelOptionView,
} from "@herdr-pocket/protocol";

export type MobileAcpHarnessesResult = {
  deviceId: string | null;
  deviceName?: string;
  harnesses: AcpHarnessInfoView[];
  error?: string;
};

export type MobileAcpModelsResult = {
  deviceId: string | null;
  harness: string;
  models: AcpModelOptionView[];
  error?: string;
};

/** Client SWR freshness window for warmed ACP harness/model discovery on mobile. */
export const ACP_CLIENT_SWR_FRESH_MS = 60_000;
/** Short SWR freshness window when cold fastScan returned available harnesses without warmed models. */
export const ACP_CLIENT_FASTSCAN_SWR_FRESH_MS = 5_000;
/** Short retry guard on transient empty/failed ACP responses (never poisons the 60s normal cache). */
export const ACP_CLIENT_EMPTY_RETRY_MS = 2_000;
/** Bounded auto-retry ceiling after transient empty model probes on mobile (matches desktop). */
export const MOBILE_ACP_MAX_EMPTY_AUTO_RETRIES = 3;

function isModelLessFastScan(harnesses: readonly AcpHarnessInfoView[]): boolean {
  return harnesses.some(
    (h) =>
      h.available &&
      (!Array.isArray(h.models) || h.models.length === 0) &&
      (h.probeStatus === "installed" || h.supportsModelSelect !== false),
  );
}

function mergeHarnessesWithCached(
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

export interface MobileAcpCatalogDeps {
  getServer: () => string | null | undefined;
  /** Optional pairing/token scope key (e.g. `server::deviceId::gen`); changing it clears stale caches. */
  getScopeKey?: () => string;
  isDemo: () => boolean;
  mockHarnesses: (deviceId?: string) => Promise<MobileAcpHarnessesResult>;
  mockModels: (harness: string, deviceId?: string) => Promise<MobileAcpModelsResult>;
  requestApi: <T>(path: string, opts?: { timeoutMs?: number }) => Promise<T>;
}

export function createMobileAcpCatalogClient(deps: MobileAcpCatalogDeps) {
  let cachedScopeKey: string | null = null;
  let clearGen = 0;
  const harnessesCache = new Map<string, { at: number; freshMs: number; data: MobileAcpHarnessesResult }>();
  const harnessesInFlight = new Map<string, Promise<MobileAcpHarnessesResult>>();
  const harnessesEmptyAt = new Map<string, number>();
  const modelsCache = new Map<string, { at: number; data: MobileAcpModelsResult }>();
  const modelsInFlight = new Map<string, Promise<MobileAcpModelsResult>>();
  const modelsEmptyAt = new Map<string, number>();
  const listeners = new Set<() => void>();

  function notify(): void {
    for (const fn of listeners) {
      try { fn(); } catch { /* ignore listener failure */ }
    }
  }

  function currentScopeKey(): string {
    return deps.getScopeKey ? deps.getScopeKey() : (deps.getServer() ?? "");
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

  function ensureScope(): string {
    const scope = currentScopeKey();
    if (cachedScopeKey !== scope) {
      const initialized = cachedScopeKey !== null;
      cachedScopeKey = scope;
      wipeAllMaps();
      if (initialized) notify();
    }
    return scope;
  }

  function harnessKey(deviceId?: string): string {
    return `${cachedScopeKey ?? ""}::${deviceId?.trim() || "__auto__"}`;
  }

  function modelKey(harness: string, deviceId?: string): string {
    return `${harnessKey(deviceId)}::${harness.trim()}`;
  }

  function cachedModelsForPrefix(prefix: string): Map<string, AcpModelOptionView[]> {
    const out = new Map<string, AcpModelOptionView[]>();
    for (const [k, entry] of modelsCache) {
      if (k.startsWith(prefix) && entry.data.models.length > 0) out.set(k.slice(prefix.length), entry.data.models);
    }
    return out;
  }

  function subscribeAcpCatalogCache(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  function getAcpCatalogClearGen(): number {
    ensureScope();
    return clearGen;
  }

  function getCachedAcpHarnesses(deviceId?: string): AcpHarnessInfoView[] {
    ensureScope();
    return harnessesCache.get(harnessKey(deviceId))?.data.harnesses ?? [];
  }

  function getCachedAcpModelsMap(deviceId?: string): Record<string, AcpModelOptionView[]> {
    ensureScope();
    const prefix = `${harnessKey(deviceId)}::`;
    const out: Record<string, AcpModelOptionView[]> = {};
    for (const [k, entry] of modelsCache) {
      if (k.startsWith(prefix) && entry.data.models.length > 0) out[k.slice(prefix.length)] = entry.data.models;
    }
    return out;
  }

  function getAcpModelsRetryAfterMs(harness: string, deviceId?: string): number {
    ensureScope();
    const emptyAt = modelsEmptyAt.get(modelKey(harness, deviceId));
    if (emptyAt === undefined) return 0;
    return Math.max(0, ACP_CLIENT_EMPTY_RETRY_MS - (Date.now() - emptyAt));
  }

  function clearAcpDiscoveryCache(): void {
    cachedScopeKey = currentScopeKey();
    wipeAllMaps();
    notify();
  }

  function storeModels(scopeDeviceId: string | undefined, data: MobileAcpModelsResult, now: number): void {
    const mKey = modelKey(data.harness, scopeDeviceId);
    modelsEmptyAt.delete(mKey);
    modelsCache.set(mKey, { at: now, data });
    const hKey = harnessKey(scopeDeviceId);
    const existingH = harnessesCache.get(hKey);
    if (existingH) {
      let changed = false;
      const nextHarnesses = existingH.data.harnesses.map((h) => {
        if (h.id !== data.harness) return h;
        changed = true;
        return { ...h, available: true, models: data.models };
      });
      if (changed) {
        const freshMs = isModelLessFastScan(nextHarnesses) ? ACP_CLIENT_FASTSCAN_SWR_FRESH_MS : ACP_CLIENT_SWR_FRESH_MS;
        harnessesCache.set(hKey, { at: existingH.at, freshMs, data: { ...existingH.data, harnesses: nextHarnesses } });
      }
    }
  }

  async function fetchAcpHarnesses(deviceId?: string, refresh = false): Promise<MobileAcpHarnessesResult> {
    const scope = ensureScope();
    const empty: MobileAcpHarnessesResult = { deviceId: deviceId ?? null, harnesses: [] };
    if (!deps.getServer()) return empty;
    const key = harnessKey(deviceId);
    if (deps.isDemo()) {
      const mockRes = await deps.mockHarnesses(deviceId);
      if (mockRes.harnesses.length > 0) {
        harnessesCache.set(key, { at: Date.now(), freshMs: ACP_CLIENT_SWR_FRESH_MS, data: mockRes });
        notify();
      }
      return mockRes;
    }

    const cached = harnessesCache.get(key);
    const fetchNetwork = (): Promise<MobileAcpHarnessesResult> => {
      const flightKey = `${key}::${refresh ? "1" : "0"}`;
      const existing = harnessesInFlight.get(flightKey);
      if (existing) return existing;
      const reqScope = scope;
      const reqClearGen = clearGen;
      const qs = new URLSearchParams();
      if (deviceId) qs.set("deviceId", deviceId);
      if (refresh) qs.set("refresh", "1");
      const promise = deps
        .requestApi<MobileAcpHarnessesResult>(`/v1/assistant/acp/harnesses${qs.size ? `?${qs}` : ""}`, {
          timeoutMs: ACP_DISCOVERY_CLIENT_TIMEOUT_MS,
        })
        .then((r) => {
          const valid = Array.isArray(r?.harnesses) && r ? r : empty;
          if (reqScope !== currentScopeKey() || reqClearGen !== clearGen) return valid;
          const now = Date.now();
          if (valid.harnesses.length === 0) {
            harnessesEmptyAt.set(key, now);
            return harnessesCache.get(key)?.data ?? valid;
          }
          harnessesEmptyAt.delete(key);
          const latestCached = harnessesCache.get(key);
          const mergedHarnesses = mergeHarnessesWithCached(
            latestCached?.data.harnesses,
            valid.harnesses,
            cachedModelsForPrefix(`${key}::`),
            refresh,
          );
          const mergedRes: MobileAcpHarnessesResult = { ...valid, harnesses: mergedHarnesses };
          const freshMs = isModelLessFastScan(mergedHarnesses) ? ACP_CLIENT_FASTSCAN_SWR_FRESH_MS : ACP_CLIENT_SWR_FRESH_MS;
          harnessesCache.set(key, { at: now, freshMs, data: mergedRes });
          if (mergedRes.deviceId && mergedRes.deviceId !== deviceId) {
            harnessesCache.set(harnessKey(mergedRes.deviceId), { at: now, freshMs, data: mergedRes });
          }
          for (const h of mergedHarnesses) {
            if (Array.isArray(h.models) && h.models.length > 0) {
              const mData: MobileAcpModelsResult = { deviceId: mergedRes.deviceId, harness: h.id, models: h.models };
              modelsEmptyAt.delete(modelKey(h.id, deviceId));
              modelsCache.set(modelKey(h.id, deviceId), { at: now, data: mData });
              if (mergedRes.deviceId && mergedRes.deviceId !== deviceId) {
                modelsEmptyAt.delete(modelKey(h.id, mergedRes.deviceId));
                modelsCache.set(modelKey(h.id, mergedRes.deviceId), { at: now, data: mData });
              }
            }
          }
          notify();
          return mergedRes;
        })
        .catch(() => {
          if (reqScope !== currentScopeKey() || reqClearGen !== clearGen) return empty;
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
      const emptyAt = harnessesEmptyAt.get(key);
      if (now - cached.at >= cached.freshMs && !(emptyAt !== undefined && now - emptyAt < ACP_CLIENT_EMPTY_RETRY_MS)) {
        void fetchNetwork();
      }
      return cached.data;
    }
    if (!refresh) {
      const emptyAt = harnessesEmptyAt.get(key);
      if (emptyAt !== undefined && now - emptyAt < ACP_CLIENT_EMPTY_RETRY_MS) return empty;
    } else {
      harnessesEmptyAt.delete(key);
    }
    return fetchNetwork();
  }

  async function fetchAcpModels(harness: string, deviceId?: string, refresh = false): Promise<MobileAcpModelsResult> {
    const scope = ensureScope();
    const empty: MobileAcpModelsResult = { deviceId: deviceId ?? null, harness, models: [] };
    if (!deps.getServer()) return empty;
    if (deps.isDemo()) return deps.mockModels(harness, deviceId);

    const key = modelKey(harness, deviceId);
    const cached = modelsCache.get(key);
    const fetchNetwork = (): Promise<MobileAcpModelsResult> => {
      const flightKey = `${key}::${refresh ? "1" : "0"}`;
      const existing = modelsInFlight.get(flightKey);
      if (existing) return existing;
      const reqScope = scope;
      const reqClearGen = clearGen;
      const qs = new URLSearchParams({ harness });
      if (deviceId) qs.set("deviceId", deviceId);
      if (refresh) qs.set("refresh", "1");
      const promise = deps
        .requestApi<MobileAcpModelsResult>(`/v1/assistant/acp/models?${qs}`, {
          timeoutMs: ACP_DISCOVERY_CLIENT_TIMEOUT_MS,
        })
        .then((r) => {
          const valid = Array.isArray(r?.models) && r ? r : empty;
          if (reqScope !== currentScopeKey() || reqClearGen !== clearGen) return valid;
          const now = Date.now();
          if (valid.models.length === 0) {
            modelsEmptyAt.set(key, now);
            return modelsCache.get(key)?.data ?? valid;
          }
          storeModels(deviceId, valid, now);
          if (valid.deviceId && valid.deviceId !== deviceId) storeModels(valid.deviceId, valid, now);
          notify();
          return valid;
        })
        .catch(() => {
          if (reqScope !== currentScopeKey() || reqClearGen !== clearGen) return empty;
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
      const emptyAt = modelsEmptyAt.get(key);
      if (now - cached.at >= ACP_CLIENT_SWR_FRESH_MS && !(emptyAt !== undefined && now - emptyAt < ACP_CLIENT_EMPTY_RETRY_MS)) {
        void fetchNetwork();
      }
      return cached.data;
    }
    if (!refresh) {
      const emptyAt = modelsEmptyAt.get(key);
      if (emptyAt !== undefined && now - emptyAt < ACP_CLIENT_EMPTY_RETRY_MS) return empty;
    } else {
      modelsEmptyAt.delete(key);
    }
    return fetchNetwork();
  }

  return {
    subscribeAcpCatalogCache,
    getAcpCatalogClearGen,
    getCachedAcpHarnesses,
    getCachedAcpModelsMap,
    getAcpModelsRetryAfterMs,
    clearAcpDiscoveryCache,
    fetchAcpHarnesses,
    fetchAcpModels,
  };
}
