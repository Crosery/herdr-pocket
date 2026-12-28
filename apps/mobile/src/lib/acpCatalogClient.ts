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

export type MobileAcpHarnessesResult = AcpViewerDirectory;
export type MobileAcpModelsResult = AcpViewerModels;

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
  const catalog = createAcpViewerCatalog();
  const harnessesInFlight = new Map<string, Promise<MobileAcpHarnessesResult>>();
  const harnessesEmptyAt = new Map<string, number>();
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
    catalog.clear();
    harnessesInFlight.clear();
    harnessesEmptyAt.clear();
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
    return catalog.getDirectory(deviceId)?.data.harnesses ?? [];
  }

  function getCachedAcpModelsMap(deviceId?: string): Record<string, AcpModelOptionView[]> {
    ensureScope();
    return catalog.visibleModels(deviceId);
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

  async function fetchAcpHarnesses(deviceId?: string, refresh = false): Promise<MobileAcpHarnessesResult> {
    const scope = ensureScope();
    const empty: MobileAcpHarnessesResult = { deviceId: deviceId ?? null, harnesses: [] };
    if (!deps.getServer()) return empty;
    const key = harnessKey(deviceId);
    if (deps.isDemo()) {
      const generation = clearGen;
      const mockRes = await deps.mockHarnesses(deviceId);
      if (generation !== clearGen || scope !== currentScopeKey()) return empty;
      if (mockRes.harnesses.length > 0) {
        const read = catalog.begin();
        try { catalog.directory(read, deviceId, { ...mockRes, deviceId: deviceId ?? mockRes.deviceId }, false, Date.now()); }
        finally { read.finish(); }
        notify();
      }
      return mockRes;
    }

    const cached = catalog.getDirectory(deviceId);
    const fetchNetwork = (): Promise<MobileAcpHarnessesResult> => {
      const flightKey = `${key}::${refresh ? "1" : "0"}`;
      const existing = harnessesInFlight.get(flightKey);
      if (existing) return existing;
      const reqScope = scope;
      const reqClearGen = clearGen;
      const read = catalog.begin();
      const qs = new URLSearchParams();
      if (deviceId) qs.set("deviceId", deviceId);
      if (refresh) qs.set("refresh", "1");
      const promise = deps
        .requestApi<MobileAcpHarnessesResult>(`/v1/assistant/acp/harnesses${qs.size ? `?${qs}` : ""}`, {
          timeoutMs: ACP_DISCOVERY_CLIENT_TIMEOUT_MS,
        })
        .then((r) => {
          const valid = Array.isArray(r?.harnesses) && r ? r : empty;
          if (reqScope !== currentScopeKey() || reqClearGen !== clearGen) return empty;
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
          notify();
          return merged;
        })
        .catch(() => {
          if (reqScope !== currentScopeKey() || reqClearGen !== clearGen) return empty;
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
      const freshMs = isModelLessFastScan(cached.data.harnesses)
        ? ACP_CLIENT_FASTSCAN_SWR_FRESH_MS : ACP_CLIENT_SWR_FRESH_MS;
      const emptyAt = harnessesEmptyAt.get(key);
      if (now - cached.at >= freshMs && !(emptyAt !== undefined && now - emptyAt < ACP_CLIENT_EMPTY_RETRY_MS)) {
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
    if (deps.isDemo()) {
      const generation = clearGen;
      const read = catalog.begin();
      try {
        const mock = await deps.mockModels(harness, deviceId);
        if (generation !== clearGen || scope !== currentScopeKey()) return empty;
        const data = catalog.modelList(read, deviceId, { ...mock, deviceId: deviceId ?? mock.deviceId }, refresh, Date.now());
        notify();
        return data;
      } finally { read.finish(); }
    }

    const key = modelKey(harness, deviceId);
    const cached = catalog.getModels(harness, deviceId);
    const fetchNetwork = (): Promise<MobileAcpModelsResult> => {
      const flightKey = `${key}::${refresh ? "1" : "0"}`;
      const existing = modelsInFlight.get(flightKey);
      if (existing) return existing;
      const reqScope = scope;
      const reqClearGen = clearGen;
      const read = catalog.begin();
      const qs = new URLSearchParams({ harness });
      if (deviceId) qs.set("deviceId", deviceId);
      if (refresh) qs.set("refresh", "1");
      const promise = deps
        .requestApi<MobileAcpModelsResult>(`/v1/assistant/acp/models?${qs}`, {
          timeoutMs: ACP_DISCOVERY_CLIENT_TIMEOUT_MS,
        })
        .then((r) => {
          const valid = Array.isArray(r?.models) && r ? r : empty;
          if (reqScope !== currentScopeKey() || reqClearGen !== clearGen) return empty;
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
          notify();
          return data;
        })
        .catch(() => {
          if (reqScope !== currentScopeKey() || reqClearGen !== clearGen) return empty;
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
