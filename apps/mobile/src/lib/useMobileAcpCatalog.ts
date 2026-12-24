import { useCallback, useEffect, useRef, useState } from "react";
import {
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

function isNonRetryableHarness(h: AcpHarnessInfoView | undefined): boolean {
  if (!h) return false;
  if (h.authRequired || h.probeStatus === "auth_required") return true;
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
  const [acpHarnesses, setAcpHarnesses] = useState<AcpHarnessInfoView[]>(() =>
    getCachedAcpHarnesses(activeDeviceId),
  );
  const [acpLiveModels, setAcpLiveModels] = useState<AcpModelOptionView[]>(
    () => getCachedAcpModelsMap(activeDeviceId)[activeHarness] ?? [],
  );
  const [scanningAcp, setScanningAcp] = useState(false);
  const [loadingAcpModels, setLoadingAcpModels] = useState(false);
  const [emptyRetryNonce, setEmptyRetryNonce] = useState(0);

  const lastScopeRef = useRef({
    deviceId: activeDeviceId,
    harness: activeHarness,
    clearGen: getAcpCatalogClearGen(),
  });
  const modelReqSeqRef = useRef(0);
  const lastEmptyAtRef = useRef<Record<string, number>>({});
  const emptyRetryCountRef = useRef<Record<string, number>>({});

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
          setAcpLiveModels(res.models);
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
      setScanningAcp(true);
      try {
        const [res] = await Promise.all([
          fetchAcpHarnesses(activeDeviceId, refresh),
          refresh ? loadModelsRef.current(true) : Promise.resolve(),
        ]);
        if (res.harnesses.length > 0) setAcpHarnesses(res.harnesses);
        if (refresh && onScanToast) {
          const count = res.harnesses.filter((h) => h.available).length;
          onScanToast(count > 0 ? `已检测到 ${count} 款就绪智能体` : "暂未检测到已安装的本地智能体");
        }
      } finally {
        setScanningAcp(false);
      }
    },
    [activeDeviceId, onScanToast],
  );

  useEffect(() => {
    const sync = () => {
      const clearGen = getAcpCatalogClearGen();
      const prev = lastScopeRef.current;
      const clearGenChanged = prev.clearGen !== clearGen;
      const deviceOrClearChanged = prev.deviceId !== activeDeviceId || clearGenChanged;
      const harnessChanged = prev.harness !== activeHarness;
      const latestHarnesses = getCachedAcpHarnesses(activeDeviceId);
      const latestModels =
        latestHarnesses.find((h) => h.id === activeHarness)?.models ??
        getCachedAcpModelsMap(activeDeviceId)[activeHarness] ??
        [];

      if (deviceOrClearChanged || harnessChanged) {
        lastScopeRef.current = { deviceId: activeDeviceId, harness: activeHarness, clearGen };
        modelReqSeqRef.current += 1;
        setLoadingAcpModels(false);
        if (deviceOrClearChanged) setAcpHarnesses(latestHarnesses);
        if (clearGenChanged) {
          lastEmptyAtRef.current = {};
          emptyRetryCountRef.current = {};
        }
        setAcpLiveModels(latestModels);
        return;
      }

      if (latestHarnesses.length > 0) setAcpHarnesses(latestHarnesses);
      if (latestModels.length > 0) {
        const sKey = retryScopeKey(activeDeviceId, activeHarness);
        delete lastEmptyAtRef.current[sKey];
        delete emptyRetryCountRef.current[sKey];
        setAcpLiveModels(latestModels);
      }
    };
    sync();
    return subscribeAcpCatalogCache(sync);
  }, [activeDeviceId, activeHarness]);

  useEffect(() => {
    if (enabled) void scanAcpHarnesses(false);
  }, [enabled, scanAcpHarnesses]);

  useEffect(() => {
    if (!enabled || !activeHarness || loadingAcpModels) return;
    const fromScan = acpHarnesses.find((h) => h.id === activeHarness);
    const immediate = fromScan?.models?.length
      ? fromScan.models
      : getCachedAcpModelsMap(activeDeviceId)[activeHarness];
    if (immediate?.length) {
      if (acpLiveModels !== immediate) setAcpLiveModels(immediate);
      return;
    }
    if (isNonRetryableHarness(fromScan)) return;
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
    acpHarnesses,
    acpLiveModels,
    scanningAcp,
    loadingAcpModels,
    scanAcpHarnesses,
  };
}
