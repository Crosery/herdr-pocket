import type { AcpHarnessInfoView, AcpModelOptionView } from "@herdr-pocket/protocol";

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
  const targetModels = target?.available ? (target.models?.length ?? 0) : 0;
  let withModels = 0;
  let available = 0;
  let totalModels = 0;
  for (const h of cached.harnesses) {
    if (!h.available) continue;
    available += 1;
    const count = h.models?.length ?? 0;
    if (count > 0) { withModels += 1; totalModels += count; }
  }
  const tier = target?.available && targetModels > 0 ? 4 : target?.available ? 3 : withModels > 0 ? 2 : available > 0 ? 1 : 0;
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
  if (!prev?.length) return [...incoming];
  const prevById = new Map(prev.map((h) => [h.id, h]));
  return incoming.map((h) => {
    const old = prevById.get(h.id);
    const keepOld = old?.models?.length && !h.models?.length && !(refresh && (h.authRequired || h.probeStatus === "missing_binary"));
    if (!keepOld) return h;
    return { ...h, models: old.models, ...(h.supportsEffort === undefined && old.supportsEffort !== undefined ? { supportsEffort: old.supportsEffort } : {}) };
  });
}

/** Upserts non-empty models discovered via `/v1/assistant/acp/models` into Relay's bounded per-device harness cache. */
export function upsertRelayCachedHarnessModels(
  cache: Map<string, RelayCachedDeviceHarnesses>,
  host: AcpHostDeviceLike,
  harness: string,
  models: readonly AcpModelOptionView[],
  now = Date.now(),
  maxDevices = RELAY_ACP_HARNESS_CACHE_MAX_DEVICES,
): void {
  if (models.length === 0) return;
  const entry: AcpHarnessInfoView = {
    id: harness, label: harness, command: harness, args: [], available: true,
    supportsModelSelect: true, supportsSessionResume: true, models: [...models],
  };
  const existing = cache.get(host.id);
  if (!existing) {
    setBoundedRelayAcpCache(cache, host.id, { deviceId: host.id, deviceName: host.name, updatedAt: now, harnesses: [entry] }, maxDevices);
    return;
  }
  const hit = existing.harnesses.find((h) => h.id === harness);
  if (hit) { hit.models = [...models]; hit.available = true; } else existing.harnesses.push(entry);
  existing.updatedAt = now;
  setBoundedRelayAcpCache(cache, host.id, existing, maxDevices);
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
  const reqId = opts.requestedDeviceId?.trim() || "";
  const cfgId = opts.configuredDeviceId?.trim() || "";
  const pref = opts.preferredHarness?.trim() || "";
  const flightKey = `${reqId || "__auto__"}::${pref}::${opts.refresh ? "1" : "0"}`;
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
      const cached = cache.get(target.id);
      try {
        const result = await fetchFromHost(target.id);
        const merged = mergeRelayCachedHarnesses(cached?.harnesses, result.harnesses, refresh);
        const payload: RelayAcpHarnessesResponse = { deviceId: target.id, deviceName: target.name, harnesses: merged };
        if (merged.length > 0) {
          opts.emptyProbeAt?.delete(target.id);
          setBoundedRelayAcpCache(cache, target.id, { deviceId: target.id, deviceName: target.name, harnesses: merged, updatedAt: Date.now() });
        }
        const prefHit = pref ? merged.some((h) => h.id.toLowerCase() === pref.toLowerCase() && h.available) : false;
        const anyAvailable = merged.some((h) => h.available);
        const anyWithModels = merged.some((h) => h.available && (h.models?.length ?? 0) > 0);
        const sufficient = pinned || (anyAvailable && (!pref || prefHit || anyWithModels));
        if (sufficient) return payload;
        const availCount = merged.filter((h) => h.available).length;
        const score = merged.length > 0 ? (anyAvailable ? 10 + availCount : 1) : 0;
        if (score > bestFallbackScore) {
          bestFallbackScore = score;
          bestFallback = payload;
        }
      } catch (e) {
        lastError = (e as Error).message;
        if (cached?.harnesses.length) {
          const stale: RelayAcpHarnessesResponse = { deviceId: target.id, deviceName: target.name, harnesses: cached.harnesses, stale: true, error: lastError };
          if (pinned) return stale;
          if (!staleFallback) staleFallback = stale;
        }
      }
    }
    if (bestFallback && (bestFallback.harnesses.length > 0 || !staleFallback)) return bestFallback;
    if (staleFallback) return staleFallback;
    return { deviceId: primary.id, deviceName: primary.name, harnesses: [], ...(lastError ? { error: lastError } : {}) };
  });
}

/** Resolves `/v1/assistant/acp/models` with explicit-offline safety, smart multi-host fallback, single-flight & LRU cache. */
export function resolveRelayAcpModels<T extends AcpHostDeviceLike>(opts: {
  requestedDeviceId?: string;
  configuredDeviceId?: string;
  harness: string;
  refresh: boolean;
  onlineHosts: readonly T[];
  cache: Map<string, RelayCachedDeviceHarnesses>;
  inFlight?: Map<string, Promise<RelayAcpModelsResponse>>;
  fetchFromHost: (deviceId: string) => Promise<{ harness: string; models: AcpModelOptionView[]; error?: string }>;
}): Promise<RelayAcpModelsResponse> {
  const reqId = opts.requestedDeviceId?.trim() || "";
  const cfgId = opts.configuredDeviceId?.trim() || "";
  const { harness, refresh, cache, onlineHosts, fetchFromHost } = opts;
  const flightKey = `${reqId || "__auto__"}::${harness}::${refresh ? "1" : "0"}`;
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
      try {
        const result = await fetchFromHost(target.id);
        if (result.models.length > 0) {
          upsertRelayCachedHarnessModels(cache, target, harness, result.models);
          return { deviceId: target.id, ...result };
        }
        lastEmpty = { deviceId: target.id, ...result };
        const cached = !refresh ? cache.get(target.id)?.harnesses.find((h) => h.id === harness)?.models : undefined;
        if (cached?.length) {
          const stale: RelayAcpModelsResponse = { deviceId: target.id, harness, models: cached, stale: true, ...(result.error ? { error: result.error } : {}) };
          if (pinned) return stale;
          if (!staleFallback) staleFallback = stale;
        }
      } catch (e) {
        lastError = (e as Error).message;
        const cached = cache.get(target.id)?.harnesses.find((h) => h.id === harness)?.models;
        if (cached?.length) {
          const stale: RelayAcpModelsResponse = { deviceId: target.id, harness, models: cached, stale: true, error: lastError };
          if (pinned) return stale;
          if (!staleFallback) staleFallback = stale;
        }
      }
    }
    if (staleFallback) return staleFallback;
    return lastEmpty ?? { deviceId: primary.id, harness, models: [], ...(lastError ? { error: lastError } : {}) };
  });
}
