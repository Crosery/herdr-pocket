import {
  acpCatalogIssue, beginAcpDiscovery, invalidateAcpHarness, restoredAcpHarness,
  type AcpHarnessInfoView, type AcpModelOptionView, type AcpHarnessHealth,
} from "@herdr-pocket/protocol";

export interface AcpHostDeviceLike {
  id: string;
  name: string;
  kind?: string;
  online?: boolean;
}

export interface RelayCachedDeviceHarnesses {
  deviceId: string;
  deviceName: string;
  harnesses: AcpHarnessInfoView[];
  updatedAt?: number;
  /** Model-only reads are not evidence for sibling engines. */
  scannedAt?: number;
}

export interface RelayAcpHarnessesResponse {
  deviceId: string | null;
  deviceName?: string;
  harnesses: AcpHarnessInfoView[];
  stale?: boolean;
  error?: string;
}

export interface RelayAcpModelsResponse {
  deviceId: string | null;
  harness: string;
  models: AcpModelOptionView[];
  health?: AcpHarnessHealth;
  stale?: boolean;
  error?: string;
}

export interface SelectDefaultAcpHostOptions<T extends AcpHostDeviceLike = AcpHostDeviceLike> {
  requestedDeviceId?: string;
  configuredDeviceId?: string;
  preferredHarness?: string;
  onlineHosts: readonly T[];
  cachedByDevice: ReadonlyMap<string, RelayCachedDeviceHarnesses>;
}

/** Bounded LRU device cap for Relay's in-memory per-device ACP harness cache. */
export const RELAY_ACP_HARNESS_CACHE_MAX_DEVICES = 128;
/** Max extra online hosts probed when implicit default host (no explicit/online-configured deviceId) is unusable. */
export const MAX_IMPLICIT_FALLBACK_HOSTS = 2;

/** Inserts/updates a device entry in Relay's ACP harness cache with bounded LRU eviction. */
export function setBoundedRelayAcpCache(
  cache: Map<string, RelayCachedDeviceHarnesses>,
  deviceId: string,
  entry: RelayCachedDeviceHarnesses,
  maxDevices = RELAY_ACP_HARNESS_CACHE_MAX_DEVICES,
): void {
  if (maxDevices <= 0) return;
  if (cache.has(deviceId)) cache.delete(deviceId);
  cache.set(deviceId, entry);
  while (cache.size > maxDevices) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function scoreHost(cached: RelayCachedDeviceHarnesses | undefined, preferredHarness?: string) {
  if (!cached || cached.harnesses.length === 0) return { tier: 0, targetModels: 0, withModels: 0, totalModels: 0, updatedAt: 0 };
  const targetId = preferredHarness?.trim().toLowerCase();
  const target = targetId ? cached.harnesses.find((h) => h.id.toLowerCase() === targetId) : undefined;
  const targetReady = target?.available && !acpCatalogIssue(target);
  const targetModels = targetReady ? (target.models?.length ?? 0) : 0;
  let withModels = 0;
  let available = 0;
  let totalModels = 0;
  for (const h of cached.harnesses) {
    if (!h.available || acpCatalogIssue(h)) continue;
    available += 1;
    const count = h.models?.length ?? 0;
    if (count > 0) { withModels += 1; totalModels += count; }
  }
  const tier = targetReady && targetModels > 0 ? 4 : targetReady ? 3 : withModels > 0 ? 2 : available > 0 ? 1 : 0;
  return { tier, targetModels, withModels, totalModels, updatedAt: cached.updatedAt ?? 0 };
}

/**
 * Ranks online hosts by ACP readiness:
 * - Explicit `requestedDeviceId`: strictly returns `[exact]` when online, or `[]` when offline (never switches hosts).
 * - Online `configuredDeviceId`: returns `[configured]`.
 * - Offline/absent `configuredDeviceId`: ranks all online hosts by cached target harness & model readiness.
 */
export function rankAcpCandidateHosts<T extends AcpHostDeviceLike>(opts: SelectDefaultAcpHostOptions<T>): T[] {
  const { onlineHosts, cachedByDevice, preferredHarness } = opts;
  const reqId = opts.requestedDeviceId?.trim();
  if (reqId) {
    const exact = onlineHosts.find((d) => d.id === reqId);
    return exact ? [exact] : [];
  }
  if (onlineHosts.length === 0) return [];
  const cfgId = opts.configuredDeviceId?.trim();
  const configured = cfgId ? onlineHosts.find((d) => d.id === cfgId) : undefined;
  if (configured) return [configured];
  return onlineHosts
    .map((host, idx) => ({ host, idx, s: scoreHost(cachedByDevice.get(host.id), preferredHarness) }))
    .sort((a, b) =>
      b.s.tier - a.s.tier || b.s.targetModels - a.s.targetModels || b.s.withModels - a.s.withModels ||
      b.s.totalModels - a.s.totalModels || b.s.updatedAt - a.s.updatedAt || a.idx - b.idx,
    )
    .map((e) => e.host);
}

/** Selects the single best online host for an ACP discovery request when deviceId may be omitted. */
export function selectDefaultAcpHost<T extends AcpHostDeviceLike>(opts: SelectDefaultAcpHostOptions<T>): T | undefined {
  return rankAcpCandidateHosts(opts)[0];
}

/** Preserves cached non-empty model lists when a fresh fastScan/transient harness scan omits models. */
export function mergeRelayCachedHarnesses(
  prev: readonly AcpHarnessInfoView[] | undefined,
  incoming: readonly AcpHarnessInfoView[],
  refresh: boolean,
): AcpHarnessInfoView[] {
  const prevById = new Map(prev?.map(h => [h.id, h]));
  return incoming.map((h) => {
    const issue = acpCatalogIssue(h);
    if (issue) return invalidateAcpHarness(h, issue);
    const old = prevById.get(h.id);
    if (!old) return h;
    // A bootstrap scan is not a recovery. Explicit refresh on an older
    // host, or a positive live verdict, can retire a previous rejection.
    if (acpCatalogIssue(old) && h.health !== "healthy" && !(refresh && h.models?.length)) return old;
    if (!old.models?.length || h.models?.length) return h;
    return { ...h, models: old.models, ...(h.supportsEffort === undefined && old.supportsEffort !== undefined ? { supportsEffort: old.supportsEffort } : {}) };
  });
}

/** HTTP reads and lazy assistant discovery share one per-host commit path. */
export function acceptRelayAcpCatalog(
  cache: Map<string, RelayCachedDeviceHarnesses>, host: AcpHostDeviceLike, incoming: AcpHarnessInfoView[],
  refresh: boolean, read: ReturnType<typeof beginAcpDiscovery>,
): AcpHarnessInfoView[] {
  const previous = cache.get(host.id)?.harnesses;
  const current = new Map(previous?.map(h => [h.id,h]));
  const merged = mergeRelayCachedHarnesses(previous, incoming, refresh).flatMap(h =>
    read.claim(host.id, h.id) ? [h] : current.get(h.id) ?? []);
  // A partial list cannot revoke a previously recorded denial. In
  // particular, another engine's first scan may finish after /models.
  if (incoming.length) {
    for (const old of previous ?? []) {
      if (acpCatalogIssue(old) && !merged.some(row => row.id === old.id)) merged.push(old);
    }
  }
  if (merged.length) {
    const now = Date.now();
    setBoundedRelayAcpCache(cache, host.id, {
      deviceId: host.id, deviceName: host.name, harnesses: merged, updatedAt: now, scannedAt: now,
    });
  }
  return merged;
}

/** Upserts non-empty models discovered via `/v1/assistant/acp/models` into Relay's bounded per-device harness cache. */
export function upsertRelayCachedHarnessModels(
  cache: Map<string, RelayCachedDeviceHarnesses>,
  host: AcpHostDeviceLike,
  harness: string,
  models: readonly AcpModelOptionView[],
  now = Date.now(),
  maxDevices = RELAY_ACP_HARNESS_CACHE_MAX_DEVICES,
  health?: AcpHarnessHealth,
): void {
  const issue = acpCatalogIssue({health});
  if (!models.length && !issue) return;
  const existing = cache.get(host.id);
  const rows = existing?.harnesses ?? [];
  const prior = rows.find(h => h.id === harness);
  const base = prior ?? { id: harness, label: harness, command: harness, args: [],
    available: true, supportsModelSelect: true, supportsSessionResume: true };
  const entry = issue ? invalidateAcpHarness(base, issue) : {
    ...restoredAcpHarness(base, health), supportsModelSelect: true, models: [...models],
  };
  const harnesses = prior ? rows.map(h => h === prior ? entry : h) : [...rows,entry];
  setBoundedRelayAcpCache(cache, host.id, { ...existing, deviceId: host.id, deviceName: host.name, updatedAt: now, harnesses }, maxDevices);
}

function runSingleFlight<T>(inFlight: Map<string, Promise<T>> | undefined, key: string, work: () => Promise<T>): Promise<T> {
  if (!inFlight) return work();
  const active = inFlight.get(key);
  if (active) return active;
  const promise = work().finally(() => {
    if (inFlight.get(key) === promise) inFlight.delete(key);
  });
  inFlight.set(key, promise);
  return promise;
}

/** Resolves `/v1/assistant/acp/harnesses` with explicit-offline safety, bounded multi-host fallback, single-flight & LRU cache. */
export function resolveRelayAcpHarnesses<T extends AcpHostDeviceLike>(opts: {
  scopeKey?: string;
  requestedDeviceId?: string;
  configuredDeviceId?: string;
  preferredHarness?: string;
  refresh: boolean;
  onlineHosts: readonly T[];
  cache: Map<string, RelayCachedDeviceHarnesses>;
  emptyProbeAt?: Map<string, number>;
  inFlight?: Map<string, Promise<RelayAcpHarnessesResponse>>;
  fetchFromHost: (deviceId: string) => Promise<{ harnesses: AcpHarnessInfoView[] }>;
}): Promise<RelayAcpHarnessesResponse> {
  const scope = opts.scopeKey?.trim() || "";
  const reqId = opts.requestedDeviceId?.trim() || "";
  const cfgId = opts.configuredDeviceId?.trim() || "";
  const pref = opts.preferredHarness?.trim() || "";
  const flightKey = JSON.stringify([scope, reqId, cfgId, pref, opts.refresh]);
  return runSingleFlight(opts.inFlight, flightKey, async () => {
    const { refresh, cache, onlineHosts, fetchFromHost } = opts;
    if (reqId && !onlineHosts.some((d) => d.id === reqId)) {
      const cached = cache.get(reqId);
      return {
        deviceId: reqId,
        ...(cached?.deviceName ? { deviceName: cached.deviceName } : {}),
        harnesses: cached?.harnesses ?? [],
        ...(cached?.harnesses.length ? { stale: true } : {}),
        error: "host_offline",
      };
    }
    const ranked = rankAcpCandidateHosts({ requestedDeviceId: reqId || undefined, configuredDeviceId: cfgId || undefined, preferredHarness: pref || undefined, onlineHosts, cachedByDevice: cache });
    const pinned = Boolean(reqId) || Boolean(cfgId && onlineHosts.some((d) => d.id === cfgId));
    const candidates = pinned ? ranked.slice(0, 1) : ranked.slice(0, 1 + MAX_IMPLICIT_FALLBACK_HOSTS);
    const primary = candidates[0];
    if (!primary) return { deviceId: null, harnesses: [] };

    let bestFallback: RelayAcpHarnessesResponse | undefined;
    let bestFallbackScore = -1;
    let lastError: string | undefined;
    let staleFallback: RelayAcpHarnessesResponse | undefined;

    for (const target of candidates) {
      const read = beginAcpDiscovery(cache);
      try {
        const result = await fetchFromHost(target.id);
        const merged = acceptRelayAcpCatalog(cache, target, result.harnesses, refresh, read);
        const payload: RelayAcpHarnessesResponse = { deviceId: target.id, deviceName: target.name, harnesses: merged };
        if (merged.length > 0) opts.emptyProbeAt?.delete(target.id);
        const preferred = pref ? merged.find(h => h.id.toLowerCase() === pref.toLowerCase()) : undefined;
        const anyAvailable = merged.some(h => h.available);
        // A known denial outweighs even a rich list on another adapter.
        // A legacy/incomplete catalogue with no verdict keeps its fast path.
        const sufficient = pinned || (preferred ? preferred.available :
          (!pref ? anyAvailable : merged.some(h => h.available && h.models?.length)));
        if (sufficient) return payload;
        const availCount = merged.filter((h) => h.available).length;
        const score = merged.length > 0 ? (anyAvailable ? 10 + availCount : 1) : 0;
        if (score > bestFallbackScore) {
          bestFallbackScore = score;
          bestFallback = payload;
        }
      } catch {
        lastError = "probe_unavailable";
        const cached = cache.get(target.id);
        if (cached?.harnesses.length) {
          const stale: RelayAcpHarnessesResponse = { deviceId: target.id, deviceName: target.name, harnesses: cached.harnesses, stale: true, error: lastError };
          if (pinned) return stale;
          if (!staleFallback) staleFallback = stale;
        }
      } finally { read.finish(); }
    }
    if (bestFallback && (bestFallback.harnesses.length > 0 || !staleFallback)) return bestFallback;
    if (staleFallback) return staleFallback;
    return { deviceId: primary.id, deviceName: primary.name, harnesses: [], ...(lastError ? { error: lastError } : {}) };
  });
}

/** Resolves `/v1/assistant/acp/models` with explicit-offline safety, smart multi-host fallback, single-flight & LRU cache. */
export function resolveRelayAcpModels<T extends AcpHostDeviceLike>(opts: {
  scopeKey?: string;
  requestedDeviceId?: string;
  configuredDeviceId?: string;
  harness: string;
  refresh: boolean;
  onlineHosts: readonly T[];
  cache: Map<string, RelayCachedDeviceHarnesses>;
  inFlight?: Map<string, Promise<RelayAcpModelsResponse>>;
  fetchFromHost: (deviceId: string) => Promise<{ harness: string; models: AcpModelOptionView[]; error?: string; health?: AcpHarnessHealth }>;
}): Promise<RelayAcpModelsResponse> {
  const scope = opts.scopeKey?.trim() || "";
  const reqId = opts.requestedDeviceId?.trim() || "";
  const cfgId = opts.configuredDeviceId?.trim() || "";
  const { harness, refresh, cache, onlineHosts, fetchFromHost } = opts;
  const flightKey = JSON.stringify([scope, reqId, cfgId, harness, refresh]);
  return runSingleFlight(opts.inFlight, flightKey, async () => {
    if (reqId && !onlineHosts.some((d) => d.id === reqId)) {
      const cachedModels = cache.get(reqId)?.harnesses.find((h) => h.id === harness)?.models;
      return {
        deviceId: reqId,
        harness,
        models: cachedModels ?? [],
        ...(cachedModels?.length ? { stale: true } : {}),
        error: "host_offline",
      };
    }
    const ranked = rankAcpCandidateHosts({ requestedDeviceId: reqId || undefined, configuredDeviceId: cfgId || undefined, preferredHarness: harness, onlineHosts, cachedByDevice: cache });
    const pinned = Boolean(reqId) || Boolean(cfgId && onlineHosts.some((d) => d.id === cfgId));
    const candidates = pinned ? ranked.slice(0, 1) : ranked.slice(0, 1 + MAX_IMPLICIT_FALLBACK_HOSTS);
    const primary = candidates[0];
    if (!primary) return { deviceId: null, harness, models: [] };

    let lastError: string | undefined;
    let lastEmpty: RelayAcpModelsResponse | undefined;
    let staleFallback: RelayAcpModelsResponse | undefined;
    for (const target of candidates) {
      const read = beginAcpDiscovery(cache);
      try {
        const result = await fetchFromHost(target.id);
        if (result.harness !== harness) throw new Error("harness_mismatch");
        const previous = cache.get(target.id)?.harnesses.find(h => h.id === harness);
        const issue = acpCatalogIssue(result);
        if (!read.claim(target.id, harness) ||
            (!issue && acpCatalogIssue(previous) && result.health !== "healthy" && !(refresh && result.models.length))) {
          const latest = { deviceId: target.id, harness, health: previous?.health, models: previous?.models ?? [] };
          if (pinned || latest.models.length) return latest;
          lastEmpty = latest;
          continue;
        }
        if (issue) {
          upsertRelayCachedHarnessModels(cache, target, harness, [], undefined, undefined, issue);
          lastEmpty = { deviceId: target.id, harness, models: [], health: issue, error: issue };
          if (pinned) return lastEmpty;
          continue;
        }
        if (result.models.length > 0) {
          upsertRelayCachedHarnessModels(cache, target, harness, result.models, undefined, undefined, result.health);
          return { deviceId: target.id, harness, models: result.models, health: result.health };
        }
        lastEmpty = { deviceId: target.id, harness, models: [], ...(result.error ? { error: "probe_unavailable" } : {}) };
        const cached = !refresh ? cache.get(target.id)?.harnesses.find((h) => h.id === harness)?.models : undefined;
        if (cached?.length) {
          const stale: RelayAcpModelsResponse = { deviceId: target.id, harness, models: cached, stale: true, ...(result.error ? { error: "probe_unavailable" } : {}) };
          if (pinned) return stale;
          if (!staleFallback) staleFallback = stale;
        }
      } catch {
        lastError = "probe_unavailable";
        const cached = cache.get(target.id)?.harnesses.find((h) => h.id === harness)?.models;
        if (cached?.length) {
          const stale: RelayAcpModelsResponse = { deviceId: target.id, harness, models: cached, stale: true, error: lastError };
          if (pinned) return stale;
          if (!staleFallback) staleFallback = stale;
        }
      } finally { read.finish(); }
    }
    if (staleFallback) return staleFallback;
    return lastEmpty ?? { deviceId: primary.id, harness, models: [], ...(lastError ? { error: lastError } : {}) };
  });
}
