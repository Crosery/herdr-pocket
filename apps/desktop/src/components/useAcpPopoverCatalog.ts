import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  acpCatalogIssue,
  formatAcpProbeStatus,
  type AcpHarnessInfoView,
  type AcpModelOptionView,
} from "@herdr-pocket/protocol";
import {
  ACP_CLIENT_EMPTY_RETRY_MS,
  fetchAcpModels,
  getAcpCatalogClearGen,
  getAcpModelsRetryAfterMs,
  getCachedAcpHarnesses,
  getCachedAcpModelsMap,
  useAcpModelsCacheVersion,
} from "../lib/assistant";
import { mergeAcpHarnessCatalog, type MergedAcpHarnessOption } from "../lib/acpHarnessCatalog";

/** Bounded auto-retry ceiling after transient empty responses while the popover stays open. */
const MAX_EMPTY_AUTO_RETRIES_PER_HARNESS = 3;
/** Small timer slack preventing OS/V8 setTimeout quantization from firing 1ms before the retry guard expires. */
const RETRY_TIMER_QUANTIZATION_SLACK_MS = 25;

function retryScopeKey(deviceId: string | undefined, harnessId: string): string {
  return `${deviceId?.trim() || "__auto__"}::${harnessId}`;
}

function isNonRetryableUnavailable(target: MergedAcpHarnessOption | null | undefined): boolean {
  if (!target) return false;
  if (acpCatalogIssue(target)) return true;
  if (target.probed && !target.available && formatAcpProbeStatus(target).isMissing) return true;
  return false;
}

export function useAcpPopoverCatalog(opts: {
  harnesses: readonly AcpHarnessInfoView[];
  activeDeviceId?: string;
  activePaneHarnessId: string | null;
}) {
  const { harnesses, activeDeviceId, activePaneHarnessId } = opts;
  // The shared directory is the only live model source. Mirroring just the
  // non-empty rows in local state used to resurrect expired search results.
  const version = useAcpModelsCacheVersion();
  const generation = getAcpCatalogClearGen();
  const scope = useMemo(() => ({activeDeviceId, generation}), [activeDeviceId, generation]);
  const committed = useRef<typeof scope | null>(null);
  const cachedHarnesses = useMemo(() => getCachedAcpHarnesses(activeDeviceId), [activeDeviceId, version]);
  const probedModelsByHarness = useMemo(() => getCachedAcpModelsMap(activeDeviceId), [activeDeviceId, version]);
  const [loadingModelsFor, setLoadingModelsFor] = useState<string | null>(null);
  const [emptyRetryNonce, setEmptyRetryNonce] = useState(0);
  const reqSeq = useRef(0);
  const lastEmptyAtRef = useRef<Record<string, number>>({});
  const emptyRetryCountRef = useRef<Record<string, number>>({});

  useLayoutEffect(() => {
    committed.current = scope;
    setLoadingModelsFor(null);
    lastEmptyAtRef.current = {};
    emptyRetryCountRef.current = {};
    return () => {
      committed.current = null;
      reqSeq.current++;
    };
  }, [scope]);

  const effectiveHarnesses = useMemo<readonly AcpHarnessInfoView[]>(() => {
    if (harnesses.length === 0) return cachedHarnesses;
    if (cachedHarnesses.length === 0) return harnesses;
    const cachedById = new Map(cachedHarnesses.map((h) => [h.id, h]));
    return harnesses.map((h) => {
      const hit = cachedById.get(h.id);
      if (hit && (acpCatalogIssue(hit) || hit.health === "healthy")) return hit;
      if ((h.models?.length ?? 0) > 0 || !h.available || acpCatalogIssue(h)) return h;
      return hit?.models?.length ? { ...h, models: hit.models } : h;
    });
  }, [cachedHarnesses, harnesses]);

  const mergedHarnesses = useMemo(() => mergeAcpHarnessCatalog(effectiveHarnesses), [effectiveHarnesses]);

  const effectiveLiveModelsByHarness = useMemo(() => {
    const map: Record<string, readonly AcpModelOptionView[]> = {};
    // A menu can receive a richer live list (including per-model effort)
    // than a passive scan. Only a verified replacement above may supersede it.
    for (const [id, models] of Object.entries(probedModelsByHarness)) {
      if (models.length > 0) map[id] = models;
    }
    for (const h of effectiveHarnesses) {
      if (acpCatalogIssue(h)) delete map[h.id];
      else if (h.models?.length) map[h.id] = h.models;
    }
    return map;
  }, [effectiveHarnesses, probedModelsByHarness]);

  const canSelectAcp = useCallback((id: string) => committed.current === scope &&
    generation === getAcpCatalogClearGen() &&
    !acpCatalogIssue(mergedHarnesses.find(h => h.id === id)) &&
    !acpCatalogIssue(getCachedAcpHarnesses(activeDeviceId).find(h => h.id === id)),
  [scope, generation, activeDeviceId, mergedHarnesses]);

  const activePaneHarness = useMemo<MergedAcpHarnessOption | null>(
    () => (activePaneHarnessId ? mergedHarnesses.find((h) => h.id === activePaneHarnessId) ?? null : null),
    [activePaneHarnessId, mergedHarnesses],
  );

  const loadHarnessModels = useCallback(
    async (harnessId: string, force = false) => {
      const target = mergedHarnesses.find((h) => h.id === harnessId);
      if (!force && isNonRetryableUnavailable(target)) return;
      const sKey = retryScopeKey(activeDeviceId, harnessId);
      if (force) {
        delete lastEmptyAtRef.current[sKey];
        delete emptyRetryCountRef.current[sKey];
      }
      const seq = ++reqSeq.current;
      setLoadingModelsFor(harnessId);
      try {
        const res = await fetchAcpModels(harnessId, activeDeviceId, force);
        if (seq !== reqSeq.current) return;
        if (res.models.length > 0) {
          delete lastEmptyAtRef.current[sKey];
          delete emptyRetryCountRef.current[sKey];
        } else {
          lastEmptyAtRef.current[sKey] = Date.now();
          setEmptyRetryNonce((n) => n + 1);
        }
      } catch {
        if (seq !== reqSeq.current) return;
        lastEmptyAtRef.current[sKey] = Date.now();
        setEmptyRetryNonce((n) => n + 1);
      } finally {
        if (seq === reqSeq.current) setLoadingModelsFor(null);
      }
    },
    [activeDeviceId, mergedHarnesses],
  );

  useEffect(() => {
    if (!activePaneHarnessId) return;
    if (loadingModelsFor === activePaneHarnessId) return;
    if ((effectiveLiveModelsByHarness[activePaneHarnessId]?.length ?? 0) > 0) return;
    if (isNonRetryableUnavailable(activePaneHarness)) return;
    const sKey = retryScopeKey(activeDeviceId, activePaneHarnessId);
    const lastEmpty = lastEmptyAtRef.current[sKey];
    const retryAfterMs = getAcpModelsRetryAfterMs(activePaneHarnessId, activeDeviceId);
    const now = Date.now();
    if (lastEmpty === undefined && retryAfterMs === 0) {
      void loadHarnessModels(activePaneHarnessId, false);
      return;
    }
    const attempts = emptyRetryCountRef.current[sKey] ?? 0;
    if (attempts >= MAX_EMPTY_AUTO_RETRIES_PER_HARNESS) return;
    const localRemaining = lastEmpty !== undefined ? Math.max(0, ACP_CLIENT_EMPTY_RETRY_MS - (now - lastEmpty)) : 0;
    const delayMs = Math.max(retryAfterMs, localRemaining) + RETRY_TIMER_QUANTIZATION_SLACK_MS;
    const timer = setTimeout(() => {
      emptyRetryCountRef.current[sKey] = attempts + 1;
      void loadHarnessModels(activePaneHarnessId, false);
    }, delayMs);
    return () => clearTimeout(timer);
  }, [activeDeviceId, activePaneHarness, activePaneHarnessId, effectiveLiveModelsByHarness, emptyRetryNonce, loadHarnessModels, loadingModelsFor]);

  return {
    mergedHarnesses,
    canSelectAcp,
    activePaneHarness,
    effectiveLiveModelsByHarness,
    loadingModelsFor,
    loadHarnessModels,
  };
}
