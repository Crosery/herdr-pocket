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

export interface SelectDefaultAcpHostOptions<T extends AcpHostDeviceLike = AcpHostDeviceLike> {
  requestedDeviceId?: string;
  configuredDeviceId?: string;
  preferredHarness?: string;
  onlineHosts: readonly T[];
  cachedByDevice: ReadonlyMap<string, RelayCachedDeviceHarnesses>;
}

/** Max extra online hosts probed when implicit default host (no requested/configured deviceId) has no models. */
const MAX_IMPLICIT_FALLBACK_HOSTS = 2;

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

/** Ranks online hosts by ACP readiness: explicit deviceId > configured deviceId > cached target harness/models. */
export function rankAcpCandidateHosts<T extends AcpHostDeviceLike>(opts: SelectDefaultAcpHostOptions<T>): T[] {
  const { onlineHosts, cachedByDevice, preferredHarness } = opts;
  if (onlineHosts.length === 0) return [];
  const reqId = opts.requestedDeviceId?.trim();
  const exact = reqId ? onlineHosts.find((d) => d.id === reqId) : undefined;
  if (exact) return [exact];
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

/** Upserts non-empty models discovered via `/v1/assistant/acp/models` into Relay's per-device harness cache. */
export function upsertRelayCachedHarnessModels(
  cache: Map<string, RelayCachedDeviceHarnesses>,
  host: AcpHostDeviceLike,
  harness: string,
  models: readonly AcpModelOptionView[],
  now = Date.now(),
): void {
  if (models.length === 0) return;
  const entry: AcpHarnessInfoView = {
    id: harness, label: harness, command: harness, args: [], available: true,
    supportsModelSelect: true, supportsSessionResume: true, models: [...models],
  };
  const existing = cache.get(host.id);
  if (!existing) { cache.set(host.id, { deviceId: host.id, deviceName: host.name, updatedAt: now, harnesses: [entry] }); return; }
  const hit = existing.harnesses.find((h) => h.id === harness);
  if (hit) { hit.models = [...models]; hit.available = true; } else existing.harnesses.push(entry);
  existing.updatedAt = now;
}

/** Resolves `/v1/assistant/acp/models` with smart multi-host selection and stale-cache preservation. */
export async function resolveRelayAcpModels<T extends AcpHostDeviceLike>(opts: {
  requestedDeviceId?: string;
  configuredDeviceId?: string;
  harness: string;
  refresh: boolean;
  onlineHosts: readonly T[];
  cache: Map<string, RelayCachedDeviceHarnesses>;
  fetchFromHost: (deviceId: string) => Promise<{ harness: string; models: AcpModelOptionView[]; error?: string }>;
}): Promise<{ deviceId: string | null; harness: string; models: AcpModelOptionView[]; stale?: boolean; error?: string }> {
  const { harness, refresh, cache, fetchFromHost } = opts;
  const ranked = rankAcpCandidateHosts({ ...opts, preferredHarness: harness, cachedByDevice: cache });
  const pinned = Boolean(opts.requestedDeviceId?.trim() || opts.configuredDeviceId?.trim());
  const candidates = pinned ? ranked.slice(0, 1) : ranked.slice(0, 1 + MAX_IMPLICIT_FALLBACK_HOSTS);
  const primary = candidates[0];
  if (!primary) return { deviceId: null, harness, models: [] };
  let lastError: string | undefined;
  let lastEmpty: { deviceId: string; harness: string; models: AcpModelOptionView[]; error?: string } | undefined;
  for (const target of candidates) {
    try {
      const result = await fetchFromHost(target.id);
      if (result.models.length > 0) {
        upsertRelayCachedHarnessModels(cache, target, harness, result.models);
        return { deviceId: target.id, ...result };
      }
      lastEmpty = { deviceId: target.id, ...result };
      const cached = !refresh ? cache.get(target.id)?.harnesses.find((h) => h.id === harness)?.models : undefined;
      if (cached?.length) return { deviceId: target.id, harness, models: cached, stale: true, ...(result.error ? { error: result.error } : {}) };
    } catch (e) {
      lastError = (e as Error).message;
      const cached = cache.get(target.id)?.harnesses.find((h) => h.id === harness)?.models;
      if (cached?.length) return { deviceId: target.id, harness, models: cached, stale: true, error: lastError };
    }
  }
  return lastEmpty ?? { deviceId: primary.id, harness, models: [], ...(lastError ? { error: lastError } : {}) };
}
