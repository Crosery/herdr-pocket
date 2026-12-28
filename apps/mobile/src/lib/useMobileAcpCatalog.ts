import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  acpCatalogIssue,
  acpRefreshNotice,
  formatAcpProbeStatus,
  type AcpHarnessInfoView,
  type AcpModelOptionView,
} from "@herdr-pocket/protocol";
import {
  ACP_CLIENT_EMPTY_RETRY_MS,
  MOBILE_ACP_MAX_EMPTY_AUTO_RETRIES,
} from "./acpCatalogClient";
import {
  fetchAcpHarnesses,
  fetchAcpModels,
  getAcpCatalogClearGen,
  getAcpModelsRetryAfterMs,
  getCachedAcpHarnesses,
  getCachedAcpModelsMap,
  subscribeAcpCatalogCache,
} from "./assistantConfig";

export { MOBILE_ACP_MAX_EMPTY_AUTO_RETRIES };
/** Timer quantization slack ensuring setTimeout fires strictly after the empty retry guard expires. */
const MOBILE_RETRY_TIMER_SLACK_MS = 25;

function retryScopeKey(deviceId: string | undefined, harnessId: string): string {
  return `${deviceId?.trim() || "__auto__"}::${harnessId}`;
}

const EMPTY_ROWS: AcpHarnessInfoView[] = [];
const EMPTY_MODELS: AcpModelOptionView[] = [];

function isNonRetryableHarness(h: AcpHarnessInfoView | undefined): boolean {
  if (!h) return false;
  if (acpCatalogIssue(h)) return true;
  if (!h.available && formatAcpProbeStatus(h).isMissing) return true;
  return false;
}

export function useMobileAcpCatalog(opts: {
  enabled: boolean;
  activeDeviceId?: string;
  activeHarness: string;
  onScanToast?: (text: string) => void;
}) {
  const { enabled, activeDeviceId, activeHarness, onScanToast } = opts;
  // Read the owning cache during render. A retained local copy would keep
  // positive models alive for at least one paint after switching computers.
  const generation = useSyncExternalStore(subscribeAcpCatalogCache, getAcpCatalogClearGen);
  const acpHarnesses = useSyncExternalStore(subscribeAcpCatalogCache, () => {
    const rows = getCachedAcpHarnesses(activeDeviceId);
    return rows.length ? rows : EMPTY_ROWS;
  });
  const acpLiveModels = useSyncExternalStore(subscribeAcpCatalogCache, () =>
    getCachedAcpModelsMap(activeDeviceId)[activeHarness] ?? EMPTY_MODELS);
  const acpIssue = acpCatalogIssue(acpHarnesses.find(h => h.id === activeHarness));
  const [scanningAcp, setScanningAcp] = useState(false);
  const [loadingAcpModels, setLoadingAcpModels] = useState(false);
  const [emptyRetryNonce, setEmptyRetryNonce] = useState(0);

  const scanSeq = useRef(0);
  // Each visit owns its callbacks, including A → B → A with identical IDs.
  const scope = useMemo(() => ({ activeDeviceId, activeHarness, generation, enabled }),
    [activeDeviceId, activeHarness, generation, enabled]);
  const owner = useRef<typeof scope | null>(null);
  const modelReqSeqRef = useRef(0);
  const lastEmptyAtRef = useRef<Record<string, number>>({});
  const emptyRetryCountRef = useRef<Record<string, number>>({});

  useLayoutEffect(() => {
    owner.current = scope;
    setLoadingAcpModels(false);
    setScanningAcp(false);
    lastEmptyAtRef.current = {};
    emptyRetryCountRef.current = {};
    return () => {
      owner.current = null;
      modelReqSeqRef.current++;
      scanSeq.current++;
    };
  }, [scope]);

  const canSelectAcp = (id = activeHarness) => enabled && owner.current === scope &&
    generation === getAcpCatalogClearGen() &&
    !acpCatalogIssue(getCachedAcpHarnesses(activeDeviceId).find(row => row.id === id));

  const loadModels = useCallback(
    async (force = false) => {
      if (!activeHarness) return;
      const sKey = retryScopeKey(activeDeviceId, activeHarness);
      if (force) {
        delete lastEmptyAtRef.current[sKey];
        delete emptyRetryCountRef.current[sKey];
      }
      const seq = ++modelReqSeqRef.current;
      setLoadingAcpModels(true);
      try {
        const res = await fetchAcpModels(activeHarness, activeDeviceId, force);
        if (seq !== modelReqSeqRef.current) return;
        if (res.models.length > 0) {
          delete lastEmptyAtRef.current[sKey];
          delete emptyRetryCountRef.current[sKey];
          // The cache notification already published this model list.
        } else {
          lastEmptyAtRef.current[sKey] = Date.now();
          setEmptyRetryNonce((n) => n + 1);
        }
      } catch {
        if (seq !== modelReqSeqRef.current) return;
        lastEmptyAtRef.current[sKey] = Date.now();
        setEmptyRetryNonce((n) => n + 1);
      } finally {
        if (seq === modelReqSeqRef.current) setLoadingAcpModels(false);
      }
    },
    [activeDeviceId, activeHarness],
  );

  const loadModelsRef = useRef(loadModels);
  loadModelsRef.current = loadModels;

  const scanAcpHarnesses = useCallback(
    async (refresh = false) => {
      const seq = ++scanSeq.current;
      setScanningAcp(true);
      try {
        const [res] = await Promise.all([
          fetchAcpHarnesses(activeDeviceId, refresh),
          refresh ? loadModelsRef.current(true) : Promise.resolve(),
        ]);
        if (seq !== scanSeq.current || generation !== getAcpCatalogClearGen()) return;
        if (refresh && onScanToast) {
          const latest = getCachedAcpHarnesses(activeDeviceId);
          onScanToast(acpRefreshNotice(res, latest, activeHarness));
        }
      } finally {
        if (seq === scanSeq.current) setScanningAcp(false);
      }
    },
    [activeDeviceId, activeHarness, generation, onScanToast],
  );

  useEffect(() => {
    if (enabled) void scanAcpHarnesses(false);
  }, [enabled, scanAcpHarnesses]);

  useEffect(() => {
    if (!enabled || !activeHarness || loadingAcpModels) return;
    const fromScan = acpHarnesses.find((h) => h.id === activeHarness);
    if (acpLiveModels.length || isNonRetryableHarness(fromScan)) return;
    const sKey = retryScopeKey(activeDeviceId, activeHarness);
    const lastEmpty = lastEmptyAtRef.current[sKey];
    const retryAfterMs = getAcpModelsRetryAfterMs(activeHarness, activeDeviceId);
    if (lastEmpty === undefined && retryAfterMs === 0) {
      void loadModels(false);
      return;
    }
    const attempts = emptyRetryCountRef.current[sKey] ?? 0;
    if (attempts >= MOBILE_ACP_MAX_EMPTY_AUTO_RETRIES) return;
    const localRemaining =
      lastEmpty !== undefined ? Math.max(0, ACP_CLIENT_EMPTY_RETRY_MS - (Date.now() - lastEmpty)) : 0;
    const delayMs = Math.max(retryAfterMs, localRemaining) + MOBILE_RETRY_TIMER_SLACK_MS;
    const timer = setTimeout(() => {
      emptyRetryCountRef.current[sKey] = attempts + 1;
      void loadModels(false);
    }, delayMs);
    return () => clearTimeout(timer);
  }, [
    acpHarnesses,
    acpLiveModels,
    activeDeviceId,
    activeHarness,
    emptyRetryNonce,
    enabled,
    loadModels,
    loadingAcpModels,
  ]);

  return {
    acpIssue, canSelectAcp,
    acpHarnesses,
    acpLiveModels,
    scanningAcp,
    loadingAcpModels,
    scanAcpHarnesses,
  };
}
