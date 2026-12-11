import { useCallback, useSyncExternalStore } from "react";
import {
  DEFAULT_QUOTA_WARN_REMAINING_PCT,
  QUOTA_ALERT_THRESHOLD_OPTIONS,
  evaluateQuotaAlerts,
  type AgentQuotaBar,
  type HostQuotasResult,
  type QuotaAlertItem,
} from "@herdr-pocket/protocol";
import { rpcCall } from "./relay";
import { createStore } from "./store";

export type QuotaAlertWarnPct = (typeof QUOTA_ALERT_THRESHOLD_OPTIONS)[number];

export interface QuotaAlertPrefs {
  alertsEnabled: boolean;
  warnRemainingPct: QuotaAlertWarnPct;
}

export interface HostQuotaEntry {
  quotas: AgentQuotaBar[];
  updatedAt: number;
  sources: string[];
  loading: boolean;
}

/** LocalStorage persistence key for user low-quota alert preferences. */
export const QUOTA_ALERT_PREFS_STORAGE_KEY = "pocket.quotaAlerts.v1";
/** Debounce delay (ms) for coalescing rapid quota preference changes before writing storage. */
const QUOTA_PREFS_PERSIST_DEBOUNCE_MS = 120;
/** Upper bound on cached per-host quota entries (FIFO eviction keeps memory O(1) bounded). */
export const MAX_HOST_QUOTA_ENTRIES = 32;
/** Steady foreground polling cadence (ms) for host-wide OAuth quota refresh. */
export const HOST_QUOTAS_POLL_MS = 60_000;
/** Timeout (ms) for `host.quotas` RPC reads. */
export const HOST_QUOTAS_RPC_TIMEOUT_MS = 12_000;
/** Bounded FIFO capacity for deterministic `alertKey` deduplication (zero time-window guessing). */
export const MAX_NOTIFIED_QUOTA_ALERTS = 256;

const EMPTY_HOST_QUOTA_ENTRY: HostQuotaEntry = Object.freeze({
  quotas: [],
  updatedAt: 0,
  sources: [],
  loading: false,
});

const NOOP_UNSUBSCRIBE = () => {};

function isValidWarnPct(v: unknown): v is QuotaAlertWarnPct {
  return (
    typeof v === "number" &&
    (QUOTA_ALERT_THRESHOLD_OPTIONS as readonly number[]).includes(v)
  );
}

function loadQuotaAlertPrefs(): QuotaAlertPrefs {
  const defaults: QuotaAlertPrefs = {
    alertsEnabled: true,
    warnRemainingPct: DEFAULT_QUOTA_WARN_REMAINING_PCT,
  };
  try {
    const harmonyRaw =
      typeof window !== "undefined"
        ? (window as Window & { PocketHarmony?: { getPref?: (k: string) => string | null } }).PocketHarmony?.getPref?.(
            QUOTA_ALERT_PREFS_STORAGE_KEY,
          )
        : null;
    const raw =
      harmonyRaw ||
      (typeof localStorage !== "undefined" ? localStorage.getItem(QUOTA_ALERT_PREFS_STORAGE_KEY) : null);
    if (!raw) return defaults;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return defaults;
    const rec = parsed as Partial<QuotaAlertPrefs>;
    return {
      alertsEnabled: typeof rec.alertsEnabled === "boolean" ? rec.alertsEnabled : defaults.alertsEnabled,
      warnRemainingPct: isValidWarnPct(rec.warnRemainingPct) ? rec.warnRemainingPct : defaults.warnRemainingPct,
    };
  } catch {
    return defaults;
  }
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;
let pendingPrefsWrite: QuotaAlertPrefs | null = null;

function writeQuotaPrefsNow(prefs: QuotaAlertPrefs): void {
  const payload = JSON.stringify({
    alertsEnabled: prefs.alertsEnabled,
    warnRemainingPct: prefs.warnRemainingPct,
  });
  try {
    if (typeof window !== "undefined") {
      (
        window as Window & { PocketHarmony?: { setPref?: (k: string, v: string) => void } }
      ).PocketHarmony?.setPref?.(QUOTA_ALERT_PREFS_STORAGE_KEY, payload);
    }
  } catch {
    // ignore storage failures in restricted webviews
  }
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(QUOTA_ALERT_PREFS_STORAGE_KEY, payload);
    }
  } catch {
    // ignore storage quota/privacy failures
  }
}

function flushQuotaPrefsPersistence(): void {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  const next = pendingPrefsWrite;
  pendingPrefsWrite = null;
  if (!next) return;
  writeQuotaPrefsNow(next);
}

function schedulePersistQuotaPrefs(prefs: QuotaAlertPrefs): void {
  pendingPrefsWrite = prefs;
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
  }
  persistTimer = setTimeout(() => {
    persistTimer = null;
    flushQuotaPrefsPersistence();
  }, QUOTA_PREFS_PERSIST_DEBOUNCE_MS);
  if (
    typeof persistTimer === "object" &&
    persistTimer !== null &&
    "unref" in persistTimer &&
    typeof (persistTimer as { unref?: () => void }).unref === "function"
  ) {
    (persistTimer as { unref: () => void }).unref();
  }
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("pagehide", flushQuotaPrefsPersistence);
  window.addEventListener("beforeunload", flushQuotaPrefsPersistence);
}
if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushQuotaPrefsPersistence();
  });
}

export const quotaAlertPrefsStore = createStore<QuotaAlertPrefs>(loadQuotaAlertPrefs());

export function setQuotaAlertsEnabled(enabled: boolean): void {
  const nextEnabled = Boolean(enabled);
  quotaAlertPrefsStore.set((prev) => {
    if (prev.alertsEnabled === nextEnabled) return prev;
    const next: QuotaAlertPrefs = { ...prev, alertsEnabled: nextEnabled };
    schedulePersistQuotaPrefs(next);
    return next;
  });
}

export function setQuotaAlertWarnPct(pct: QuotaAlertWarnPct): void {
  if (!isValidWarnPct(pct)) return;
  quotaAlertPrefsStore.set((prev) => {
    if (prev.warnRemainingPct === pct) return prev;
    const next: QuotaAlertPrefs = { ...prev, warnRemainingPct: pct };
    schedulePersistQuotaPrefs(next);
    return next;
  });
}

// ---------------------------------------------------------------------------
// Deterministic alert deduplication (no magic time windows)
// ---------------------------------------------------------------------------

const notifiedAlertKeys = new Set<string>();
const quotaAlertToastListeners = new Set<(alert: QuotaAlertItem) => void>();

/**
 * Pure deterministic alert deduplicator keyed strictly on `alert.alertKey`
 * (`provider|account|windowLabel|resetAt|severity`):
 * - When `enabled` is `false`, returns `[]` without mutating `seenKeys`.
 * - Each unique `(provider, account, window, resetAt, severity)` fires at most once per reset cycle;
 *   escalating severity (`warn -> critical -> exhausted`) or rolling to a new `resetAt` fires again.
 * - `seenKeys` is FIFO-capped at `MAX_NOTIFIED_QUOTA_ALERTS` (256) for O(1) bounded memory.
 */
export function collectNewQuotaAlerts(
  alerts: readonly QuotaAlertItem[],
  seenKeys: Set<string>,
  enabled: boolean,
): QuotaAlertItem[] {
  if (!enabled || alerts.length === 0) return [];
  const fresh: QuotaAlertItem[] = [];
  for (let i = 0; i < alerts.length; i += 1) {
    const alert = alerts[i]!;
    if (!alert || !alert.alertKey || seenKeys.has(alert.alertKey)) continue;
    while (seenKeys.size >= MAX_NOTIFIED_QUOTA_ALERTS) {
      const oldest = seenKeys.values().next().value;
      if (oldest === undefined) break;
      seenKeys.delete(oldest);
    }
    seenKeys.add(alert.alertKey);
    fresh.push(alert);
  }
  return fresh;
}

/** Subscribes to newly deduplicated low-quota alerts for toast display. */
export function subscribeQuotaAlertToast(fn: (alert: QuotaAlertItem) => void): () => void {
  quotaAlertToastListeners.add(fn);
  return () => {
    quotaAlertToastListeners.delete(fn);
  };
}

function dispatchQuotaAlertNotifications(alerts: readonly QuotaAlertItem[]): void {
  if (alerts.length === 0) return;
  for (const alert of alerts) {
    for (const listener of [...quotaAlertToastListeners]) {
      try {
        listener(alert);
      } catch {
        // isolate subscriber errors
      }
    }
    if (typeof window !== "undefined" && typeof CustomEvent !== "undefined") {
      try {
        window.dispatchEvent(new CustomEvent<QuotaAlertItem>("pocket:quota-alert", { detail: alert }));
      } catch {
        // ignore in minimal shims
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Per-host SWR store (bounded FIFO Map + single-flight fetch)
// ---------------------------------------------------------------------------

const entriesByHostId = new Map<string, HostQuotaEntry>();
const listenersByHostId = new Map<string, Set<() => void>>();
const inflightByKey = new Map<string, Promise<HostQuotasResult | null>>();

function notifyHostListeners(hostId: string): void {
  const listeners = listenersByHostId.get(hostId);
  if (!listeners || listeners.size === 0) return;
  for (const listener of [...listeners]) {
    listener();
  }
}

function subscribeHostQuotas(hostId: string, listener: () => void): () => void {
  let listeners = listenersByHostId.get(hostId);
  if (!listeners) {
    listeners = new Set();
    listenersByHostId.set(hostId, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = listenersByHostId.get(hostId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      listenersByHostId.delete(hostId);
    }
  };
}

function writeHostEntry(hostId: string, next: HostQuotaEntry): void {
  if (!entriesByHostId.has(hostId) && entriesByHostId.size >= MAX_HOST_QUOTA_ENTRIES) {
    const oldestHostId = entriesByHostId.keys().next().value;
    if (oldestHostId !== undefined) {
      entriesByHostId.delete(oldestHostId);
      notifyHostListeners(oldestHostId);
    }
  }
  entriesByHostId.set(hostId, next);
  notifyHostListeners(hostId);
}

/** Reads the cached host-wide quota entry for `hostId` without subscribing. */
export function getHostQuotasSnapshot(hostId: string): HostQuotaEntry {
  if (!hostId) return EMPTY_HOST_QUOTA_ENTRY;
  return entriesByHostId.get(hostId) ?? EMPTY_HOST_QUOTA_ENTRY;
}

/**
 * Updates cached quotas for `hostId` and evaluates deterministic low-quota alerts.
 */
export function setHostQuotasSnapshot(hostId: string, result: HostQuotasResult | null): void {
  if (!hostId) return;
  if (result === null) {
    if (!entriesByHostId.delete(hostId)) return;
    notifyHostListeners(hostId);
    return;
  }
  const quotas = Array.isArray(result.quotas) ? result.quotas : [];
  const sources = Array.isArray(result.sources) ? result.sources : [];
  const updatedAt =
    typeof result.updatedAt === "number" && Number.isFinite(result.updatedAt)
      ? result.updatedAt
      : Date.now();

  writeHostEntry(hostId, {
    quotas,
    updatedAt,
    sources,
    loading: false,
  });

  const prefs = quotaAlertPrefsStore.get();
  const alerts = evaluateQuotaAlerts(quotas, { warnRemainingPct: prefs.warnRemainingPct });
  const fresh = collectNewQuotaAlerts(alerts, notifiedAlertKeys, prefs.alertsEnabled);
  dispatchQuotaAlertNotifications(fresh);
}

/**
 * Single-flight host-wide `host.quotas` SWR fetcher.
 * Preserves previously cached quotas on transient RPC errors and triggers deterministic
 * low-quota toast alerts on new or escalated alert keys.
 */
export function fetchHostQuotas(
  hostId: string,
  opts?: { forceRefresh?: boolean },
): Promise<HostQuotasResult | null> {
  if (!hostId) return Promise.resolve(null);
  const forceRefresh = Boolean(opts?.forceRefresh);
  const flightKey = forceRefresh ? `${hostId}\u0000force` : hostId;
  const existing = inflightByKey.get(flightKey);
  if (existing) return existing;

  const prev = entriesByHostId.get(hostId);
  writeHostEntry(hostId, {
    quotas: prev?.quotas ?? [],
    updatedAt: prev?.updatedAt ?? 0,
    sources: prev?.sources ?? [],
    loading: true,
  });

  const promise = rpcCall(
    hostId,
    "host.quotas",
    forceRefresh ? { forceRefresh: true } : {},
    HOST_QUOTAS_RPC_TIMEOUT_MS,
  )
    .then((res) => {
      const normalized: HostQuotasResult = {
        quotas: Array.isArray(res?.quotas) ? res.quotas : [],
        updatedAt:
          typeof res?.updatedAt === "number" && Number.isFinite(res.updatedAt)
            ? res.updatedAt
            : Date.now(),
        sources: Array.isArray(res?.sources) ? res.sources : [],
      };
      setHostQuotasSnapshot(hostId, normalized);
      return normalized;
    })
    .catch(() => {
      const cur = entriesByHostId.get(hostId);
      if (cur && cur.loading) {
        writeHostEntry(hostId, { ...cur, loading: false });
      }
      return null;
    })
    .finally(() => {
      if (inflightByKey.get(flightKey) === promise) {
        inflightByKey.delete(flightKey);
      }
    });

  inflightByKey.set(flightKey, promise);
  return promise;
}

/**
 * Subscribes solely to `hostId`'s host-wide OAuth quota snapshot via `useSyncExternalStore`.
 * Updates for other hosts never cause re-renders.
 */
export function useHostQuotas(hostId: string | undefined): HostQuotaEntry {
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      hostId ? subscribeHostQuotas(hostId, onStoreChange) : NOOP_UNSUBSCRIBE,
    [hostId],
  );
  const getSnapshot = useCallback(
    () => (hostId ? getHostQuotasSnapshot(hostId) : EMPTY_HOST_QUOTA_ENTRY),
    [hostId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Resets all host quota cache, dedup keys, and alert preferences (intended for unit/regression tests). */
export function clearHostQuotasStoreForTest(): void {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  pendingPrefsWrite = null;
  const affectedHosts = new Set<string>([
    ...entriesByHostId.keys(),
    ...listenersByHostId.keys(),
  ]);
  entriesByHostId.clear();
  inflightByKey.clear();
  notifiedAlertKeys.clear();
  quotaAlertPrefsStore.set({
    alertsEnabled: true,
    warnRemainingPct: DEFAULT_QUOTA_WARN_REMAINING_PCT,
  });
  for (const hostId of affectedHosts) {
    notifyHostListeners(hostId);
  }
}
