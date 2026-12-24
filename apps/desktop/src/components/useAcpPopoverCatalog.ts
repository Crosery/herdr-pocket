import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  formatAcpProbeStatus,
  type AcpHarnessInfoView,
  type AcpModelOptionView,
} from "@herdr-pocket/protocol";
import {
  ACP_CLIENT_EMPTY_RETRY_MS,
  fetchAcpModels,
  getAcpModelsRetryAfterMs,
  getCachedAcpHarnesses,
  getCachedAcpModelsMap,
  subscribeAcpCatalogCache,
} from "../lib/assistant";
import { mergeAcpHarnessCatalog, type MergedAcpHarnessOption } from "./AcpHarnessGridPicker";

/** Bounded auto-retry ceiling after transient empty responses while the popover stays open. */
const MAX_EMPTY_AUTO_RETRIES_PER_HARNESS = 3;
/** Small timer slack preventing OS/V8 setTimeout quantization from firing 1ms before the retry guard expires. */
const RETRY_TIMER_QUANTIZATION_SLACK_MS = 25;

export function useAcpPopoverCatalog(opts: {
  harnesses: readonly AcpHarnessInfoView[];
  activeDeviceId?: string;
  activePaneHarnessId: string | null;
}) {
  const { harnesses, activeDeviceId, activePaneHarnessId } = opts;
  const [cachedHarnesses, setCachedHarnesses] = useState<AcpHarnessInfoView[]>(() =>
    getCachedAcpHarnesses(activeDeviceId),
  );
  const [probedModelsByHarness, setProbedModelsByHarness] = useState<Record<string, AcpModelOptionView[]>>(() =>
    getCachedAcpModelsMap(activeDeviceId),
  );
  const [loadingModelsFor, setLoadingModelsFor] = useState<string | null>(null);
  const [emptyRetryNonce, setEmptyRetryNonce] = useState(0);
  const reqSeq = useRef(0);
  const lastEmptyAtRef = useRef<Record<string, number>>({});
  const emptyRetryCountRef = useRef<Record<string, number>>({});

  useEffect(() => {
    const syncFromCache = () => {
      const latestHarnesses = getCachedAcpHarnesses(activeDeviceId);
      if (latestHarnesses.length > 0) {
        setCachedHarnesses(latestHarnesses);
      }
      const cachedModels = getCachedAcpModelsMap(activeDeviceId);
      setProbedModelsByHarness((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const [id, models] of Object.entries(cachedModels)) {
          if (models.length > 0 && prev[id] !== models) {
            next[id] = models;
            delete lastEmptyAtRef.current[id];
            delete emptyRetryCountRef.current[id];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    };
    syncFromCache();
    return subscribeAcpCatalogCache(syncFromCache);
  }, [activeDeviceId]);

  const effectiveHarnesses = useMemo<readonly AcpHarnessInfoView[]>(() => {
    if (harnesses.length === 0) return cachedHarnesses;
    if (cachedHarnesses.length === 0) return harnesses;
    const cachedById = new Map(cachedHarnesses.map((h) => [h.id, h]));
    return harnesses.map((h) => {
      if ((h.models?.length ?? 0) > 0 || !h.available) return h;
      const hit = cachedById.get(h.id);
      return hit?.models?.length ? { ...h, models: hit.models } : h;
    });
  }, [cachedHarnesses, harnesses]);

  const mergedHarnesses = useMemo(() => mergeAcpHarnessCatalog(effectiveHarnesses), [effectiveHarnesses]);

  const effectiveLiveModelsByHarness = useMemo(() => {
    const map: Record<string, readonly AcpModelOptionView[]> = {};
    for (const h of effectiveHarnesses) {
      if (h.models && h.models.length > 0) map[h.id] = h.models;
    }
    for (const [id, models] of Object.entries(probedModelsByHarness)) {
      if (models.length > 0) map[id] = models;
    }
    return map;
  }, [effectiveHarnesses, probedModelsByHarness]);

  const activePaneHarness = useMemo<MergedAcpHarnessOption | null>(
    () => (activePaneHarnessId ? mergedHarnesses.find((h) => h.id === activePaneHarnessId) ?? null : null),
    [activePaneHarnessId, mergedHarnesses],
  );

  const loadHarnessModels = useCallback(
    async (harnessId: string, force = false) => {
      const target = mergedHarnesses.find((h) => h.id === harnessId);
      const targetStatus = target ? formatAcpProbeStatus(target) : null;
      if (target && target.probed && !target.available && targetStatus?.isMissing && !force) return;
      const seq = ++reqSeq.current;
      setLoadingModelsFor(harnessId);
      try {
        const res = await fetchAcpModels(harnessId, activeDeviceId, force);
        if (seq !== reqSeq.current) return;
        if (res.models.length > 0) {
          delete lastEmptyAtRef.current[harnessId];
          delete emptyRetryCountRef.current[harnessId];
          setProbedModelsByHarness((prev) => ({ ...prev, [harnessId]: res.models }));
        } else {
          lastEmptyAtRef.current[harnessId] = Date.now();
          setEmptyRetryNonce((n) => n + 1);
        }
      } catch {
        lastEmptyAtRef.current[harnessId] = Date.now();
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
    if (activePaneHarness?.probed && !activePaneHarness.available && formatAcpProbeStatus(activePaneHarness).isMissing) {
      return;
    }
    const lastEmpty = lastEmptyAtRef.current[activePaneHarnessId];
    const retryAfterMs = getAcpModelsRetryAfterMs(activePaneHarnessId, activeDeviceId);
    const now = Date.now();
    if (lastEmpty === undefined && retryAfterMs === 0) {
      void loadHarnessModels(activePaneHarnessId, false);
      return;
    }
    const attempts = emptyRetryCountRef.current[activePaneHarnessId] ?? 0;
    if (attempts >= MAX_EMPTY_AUTO_RETRIES_PER_HARNESS) return;
    const localRemaining = lastEmpty !== undefined ? Math.max(0, ACP_CLIENT_EMPTY_RETRY_MS - (now - lastEmpty)) : 0;
    const delayMs = Math.max(retryAfterMs, localRemaining) + RETRY_TIMER_QUANTIZATION_SLACK_MS;
    const timer = setTimeout(() => {
      emptyRetryCountRef.current[activePaneHarnessId] = attempts + 1;
      void loadHarnessModels(activePaneHarnessId, false);
    }, delayMs);
    return () => clearTimeout(timer);
  }, [activeDeviceId, activePaneHarness, activePaneHarnessId, effectiveLiveModelsByHarness, emptyRetryNonce, loadHarnessModels, loadingModelsFor]);

  return {
    mergedHarnesses,
    activePaneHarness,
    effectiveLiveModelsByHarness,
    loadingModelsFor,
    loadHarnessModels,
  };
}
