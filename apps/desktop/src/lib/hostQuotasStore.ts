import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import {
  DEFAULT_QUOTA_WARN_REMAINING_PCT,
  QUOTA_ALERT_THRESHOLD_OPTIONS,
  aggregateMultiHostQuotas,
  evaluateQuotaAlerts,
  filterEligibleQuotaAlerts,
  type AgentQuotaBar,
  type AggregatedMultiHostQuotas,
  type HostQuotasResult,
  type HostSubscriptionAccount,
  type MultiHostQuotaInput,
  type QuotaAlertItem,
  type SyncedQuotaAlertAckV1,
} from "@herdr-pocket/protocol";
import { rpcCall } from "./relay";
import { createStore } from "./store";
import {
  clearSyncedUiStateForTest,
  getAcknowledgedQuotaAlerts,
  recordLocalQuotaAlertAcks,
  syncedUiStateStore,
} from "./uiStateSync";
import {
  buildCanonicalQuotaNotificationKey,
  clearPersistedNotifiedQuotaWindows,
  filterAndRecordPersistedQuotaAlerts,
  loadPersistedNotifiedQuotaWindows,
  savePersistedNotifiedQuotaWindows,
} from "./quotaAlertDedup";

export type QuotaAlertWarnPct = (typeof QUOTA_ALERT_THRESHOLD_OPTIONS)[number];

export interface QuotaAlertPrefs {
  alertsEnabled: boolean;
  warnRemainingPct: QuotaAlertWarnPct;
}

export interface HostQuotaEntry {
  quotas: AgentQuotaBar[];
  accounts: HostSubscriptionAccount[];
  updatedAt: number;
  receivedAtWallMs?: number;
  sources: string[];
  loading: boolean;
}

export interface HostQuotaTarget {
  id: string;
  name: string;
}

export interface MultiHostQuotasSnapshot {
  aggregated: AggregatedMultiHostQuotas;
  loading: boolean;
  anyLoaded: boolean;
  updatedAt: number;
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
/** Maximum concurrent `host.quotas` RPCs during multi-host aggregation fan-out. */
export const MAX_CONCURRENT_HOST_QUOTA_FETCHES = 4;

const EMPTY_HOST_QUOTA_ENTRY: HostQuotaEntry = Object.freeze({
  quotas: [],
  accounts: [],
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
  reconcileQuotaAlertCenter();
}

export function setQuotaAlertWarnPct(pct: QuotaAlertWarnPct): void {
  if (!isValidWarnPct(pct)) return;
  quotaAlertPrefsStore.set((prev) => {
    if (prev.warnRemainingPct === pct) return prev;
    const next: QuotaAlertPrefs = { ...prev, warnRemainingPct: pct };
    schedulePersistQuotaPrefs(next);
    return next;
  });
  reconcileQuotaAlertCenter();
}

// ---------------------------------------------------------------------------
// Deterministic alert deduplication (no magic time windows)
// ---------------------------------------------------------------------------

export interface QuotaAlertCenterState {
  /** Currently active, unacknowledged, deduplicated multi-host quota alerts to display as one coalesced card. */
  alerts: QuotaAlertItem[];
  /** Total active quota alerts across all cached hosts (including already-acknowledged ones). */
  totalActiveCount: number;
}

export const quotaAlertCenterStore = createStore<QuotaAlertCenterState>({
  alerts: [],
  totalActiveCount: 0,
});

/** Pure deterministic filter computing unacknowledged quota alerts ready to notify. */
export function reconcileActiveQuotaAlerts(
  allAlerts: readonly QuotaAlertItem[],
  acknowledged: Readonly<SyncedQuotaAlertAckV1> | undefined,
  enabled: boolean,
): QuotaAlertItem[] {
  if (!enabled || allAlerts.length === 0) return [];
  return filterEligibleQuotaAlerts(allAlerts, acknowledged);
}

function buildQuotaAlertsSignature(alerts: readonly QuotaAlertItem[]): string {
  if (alerts.length === 0) return "";
  let sig = "";
  for (let i = 0; i < alerts.length; i += 1) {
    const a = alerts[i]!;
    if (i > 0) sig += "\u0001";
    sig += `${a.alertKey}\u0000${a.headline}\u0000${(a.hostNames ?? []).join(",")}`;
  }
  return sig;
}

let lastQuotaAlertCenterSig = "";

function reconcileQuotaAlertCenter(): void {
  const prefs = quotaAlertPrefsStore.get();
  if (entriesByHostId.size === 0) {
    lastQuotaAlertCenterSig = "";
    const cur = quotaAlertCenterStore.get();
    if (cur.alerts.length > 0 || cur.totalActiveCount > 0) {
      quotaAlertCenterStore.set({ alerts: [], totalActiveCount: 0 });
    }
    return;
  }
  const inputs: MultiHostQuotaInput[] = [];
  let latestUpdatedAt = 0;
  let latestReceivedWallMs = 0;
  let hasStaleEntry = false;
  for (const [hostId, entry] of entriesByHostId) {
    const firstHostName =
      entry.quotas.find((q) => typeof q.hostName === "string" && q.hostName.trim())?.hostName ??
      entry.accounts.find((a) => typeof a.hostName === "string" && a.hostName.trim())?.hostName ??
      hostId;
    if (entry.quotas.some((q) => q && q.stale === true) || entry.accounts.some((a) => a && a.stale === true)) {
      hasStaleEntry = true;
    }
    if (typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt) && entry.updatedAt > latestUpdatedAt) {
      latestUpdatedAt = entry.updatedAt;
      latestReceivedWallMs =
        typeof entry.receivedAtWallMs === "number" && Number.isFinite(entry.receivedAtWallMs)
          ? entry.receivedAtWallMs
          : 0;
    }
    inputs.push({
      hostId,
      hostName: firstHostName,
      quotas: entry.quotas,
      accounts: entry.accounts,
      updatedAt: entry.updatedAt,
      sources: entry.sources,
    });
  }
  const effectiveNowMs =
    !hasStaleEntry && latestUpdatedAt > 0
      ? latestReceivedWallMs > 0
        ? latestUpdatedAt + Math.max(0, Date.now() - latestReceivedWallMs)
        : latestUpdatedAt
      : undefined;
  const aggregated = aggregateMultiHostQuotas(inputs, {
    warnRemainingPct: prefs.warnRemainingPct,
    ...(effectiveNowMs !== undefined ? { nowMs: effectiveNowMs } : {}),
  });
  const visible = reconcileActiveQuotaAlerts(
    aggregated.alerts,
    getAcknowledgedQuotaAlerts(),
    prefs.alertsEnabled,
  );
  const nextSig = buildQuotaAlertsSignature(visible);
  const prev = quotaAlertCenterStore.get();
  if (nextSig === lastQuotaAlertCenterSig && prev.totalActiveCount === aggregated.alerts.length) {
    return;
  }
  lastQuotaAlertCenterSig = nextSig;
  quotaAlertCenterStore.set({
    alerts: visible,
    totalActiveCount: aggregated.alerts.length,
  });
}

/**
 * Acknowledges all provided quota alert windows at their current severity tier,
 * immediately suppressing them locally and syncing across devices via `/v1/ui-state`.
 */
export function acknowledgeQuotaAlerts(
  alerts: readonly QuotaAlertItem[],
  opts?: { flush?: boolean; nowMs?: number },
): boolean {
  if (!alerts.length) return false;
  const changed = recordLocalQuotaAlertAcks(alerts, opts);
  reconcileQuotaAlertCenter();
  return changed;
}

/** Acknowledges and dismisses every quota alert currently shown in the coalesced notification card. */
export function acknowledgeVisibleQuotaAlerts(opts?: { flush?: boolean; nowMs?: number }): boolean {
  const current = quotaAlertCenterStore.get().alerts;
  if (!current.length) return false;
  return acknowledgeQuotaAlerts(current, { flush: opts?.flush ?? true, nowMs: opts?.nowMs });
}

syncedUiStateStore.subscribe(() => {
  reconcileQuotaAlertCenter();
});

const notifiedAlertKeys = new Set<string>();
let persistedNotifiedQuotaWindows: SyncedQuotaAlertAckV1 | null = null;
const quotaAlertToastListeners = new Set<(alert: QuotaAlertItem) => void>();

function getPersistedNotifiedWindows(): SyncedQuotaAlertAckV1 {
  if (persistedNotifiedQuotaWindows === null) {
    persistedNotifiedQuotaWindows = loadPersistedNotifiedQuotaWindows();
  }
  return persistedNotifiedQuotaWindows;
}

/**
 * Pure deterministic alert deduplicator keyed on canonical aligned `(provider, accountScope, window, resetAt, severity)`:
 * - When `enabled` is `false`, returns `[]` without mutating `seenKeys`.
 * - Absorbs sub-minute countdown drift so repeated polls for the same reset cycle never re-fire.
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
    if (!alert || !alert.alertKey) continue;
    const canonicalKey = buildCanonicalQuotaNotificationKey(alert);
    if (seenKeys.has(alert.alertKey) || seenKeys.has(canonicalKey)) continue;
    while (seenKeys.size >= MAX_NOTIFIED_QUOTA_ALERTS) {
      const oldest = seenKeys.values().next().value;
      if (oldest === undefined) break;
      seenKeys.delete(oldest);
    }
    seenKeys.add(canonicalKey);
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
// Per-host & multi-host SWR store (bounded FIFO Map + single-flight fetch)
// ---------------------------------------------------------------------------

const entriesByHostId = new Map<string, HostQuotaEntry>();
const listenersByHostId = new Map<string, Set<() => void>>();
const inflightByKey = new Map<string, Promise<HostQuotasResult | null>>();
const hostEpochById = new Map<string, number>();

export function invalidateHostQuotasInFlight(hostId: string): void {
  if (!hostId) return;
  hostEpochById.set(hostId, (hostEpochById.get(hostId) ?? 0) + 1);
  inflightByKey.delete(hostId);
  inflightByKey.delete(`${hostId}\u0000force`);
}

let allHostsRevision = 0;
let storeResetEpoch = 0;
const allHostsListeners = new Set<() => void>();

function notifyHostListeners(hostId: string): void {
  const listeners = listenersByHostId.get(hostId);
  if (!listeners || listeners.size === 0) return;
  for (const listener of [...listeners]) {
    listener();
  }
}

function bumpAllHostsRevision(): void {
  allHostsRevision += 1;
  if (allHostsListeners.size === 0) return;
  for (const listener of [...allHostsListeners]) {
    try {
      listener();
    } catch {
      // isolate subscriber errors
    }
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

function subscribeAllHostQuotas(listener: () => void): () => void {
  allHostsListeners.add(listener);
  return () => {
    allHostsListeners.delete(listener);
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
  bumpAllHostsRevision();
}

/** Reads the cached host-wide quota entry for `hostId` without subscribing. */
export function getHostQuotasSnapshot(hostId: string): HostQuotaEntry {
  if (!hostId) return EMPTY_HOST_QUOTA_ENTRY;
  return entriesByHostId.get(hostId) ?? EMPTY_HOST_QUOTA_ENTRY;
}

/**
 * Updates cached quotas and subscription accounts for `hostId` and evaluates deterministic
 * low-quota alerts.
 */
export function setHostQuotasSnapshot(
  hostId: string,
  result: HostQuotasResult | null,
  hostName?: string,
): void {
  if (!hostId) return;
  // An external snapshot (including logout) supersedes every outstanding poll.
  invalidateHostQuotasInFlight(hostId);
  if (result === null) {
    if (!entriesByHostId.delete(hostId)) return;
    notifyHostListeners(hostId);
    bumpAllHostsRevision();
    reconcileQuotaAlertCenter();
    return;
  }
  const cleanHostName = typeof hostName === "string" && hostName.trim() ? hostName.trim() : undefined;
  const rawQuotas = Array.isArray(result.quotas) ? result.quotas : [];
  const quotas = cleanHostName
    ? rawQuotas.map((bar) =>
        bar && (!bar.hostId || !bar.hostName)
          ? {
              ...bar,
              hostId: bar.hostId || hostId,
              hostName: bar.hostName || cleanHostName,
            }
          : bar,
      )
    : rawQuotas;
  const rawAccounts = Array.isArray(result.accounts) ? result.accounts : [];
  const accounts = cleanHostName
    ? rawAccounts.map((acc) =>
        acc && (!acc.hostId || !acc.hostName)
          ? {
              ...acc,
              hostId: acc.hostId || hostId,
              hostName: acc.hostName || cleanHostName,
            }
          : acc,
      )
    : rawAccounts;
  const sources = Array.isArray(result.sources) ? result.sources : [];
  const updatedAt =
    typeof result.updatedAt === "number" && Number.isFinite(result.updatedAt)
      ? result.updatedAt
      : Date.now();

  const receivedAtWallMs = Date.now();
  const hasStaleBar =
    quotas.some((q) => q && q.stale === true) || accounts.some((a) => a && a.stale === true);
  writeHostEntry(hostId, {
    quotas,
    accounts,
    updatedAt,
    receivedAtWallMs,
    sources,
    loading: false,
  });

  const prefs = quotaAlertPrefsStore.get();
  const alerts = evaluateQuotaAlerts(quotas, {
    warnRemainingPct: prefs.warnRemainingPct,
    ...(!hasStaleBar ? { nowMs: updatedAt } : {}),
  });
  const eligible = reconcileActiveQuotaAlerts(
    alerts,
    getAcknowledgedQuotaAlerts(),
    prefs.alertsEnabled,
  );
  const persisted = filterAndRecordPersistedQuotaAlerts(eligible, getPersistedNotifiedWindows(), prefs.alertsEnabled);
  if (persisted.changed) {
    persistedNotifiedQuotaWindows = persisted.nextWindows;
    savePersistedNotifiedQuotaWindows(persisted.nextWindows);
  }
  const fresh = collectNewQuotaAlerts(persisted.fresh, notifiedAlertKeys, prefs.alertsEnabled);
  dispatchQuotaAlertNotifications(fresh);
  reconcileQuotaAlertCenter();
}

/**
 * Single-flight host-wide `host.quotas` SWR fetcher.
 * Preserves previously cached quotas and accounts on transient RPC errors and triggers
 * deterministic low-quota toast alerts on new or escalated alert keys.
 */
export function fetchHostQuotas(
  hostId: string,
  opts?: { forceRefresh?: boolean; supersedeInFlight?: boolean; provider?: string; timeoutMs?: number; hostName?: string; rpcCallImpl?: typeof rpcCall },
): Promise<HostQuotasResult | null> {
  if (!hostId) return Promise.resolve(null);
  const forceRefresh = Boolean(opts?.forceRefresh);
  if (opts?.supersedeInFlight) invalidateHostQuotasInFlight(hostId);
  const flightKey = forceRefresh ? `${hostId}\u0000force` : hostId;
  const existing = inflightByKey.get(`${hostId}\u0000force`) ?? inflightByKey.get(flightKey);
  if (existing) return existing;
  if (forceRefresh) inflightByKey.delete(hostId);
  const myEpoch = hostEpochById.get(hostId) ?? 0;

  const prev = entriesByHostId.get(hostId);
  writeHostEntry(hostId, { quotas: prev?.quotas ?? [], accounts: prev?.accounts ?? [], updatedAt: prev?.updatedAt ?? 0, sources: prev?.sources ?? [], loading: true });

  const timeoutMs = typeof opts?.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : HOST_QUOTAS_RPC_TIMEOUT_MS;
  const callRpc = opts?.rpcCallImpl ?? rpcCall;
  const rpcParams = { ...(forceRefresh ? { forceRefresh: true } : {}), ...(opts?.provider ? { provider: opts.provider } : {}) };

  const promise = Promise.resolve()
    .then(() => callRpc(hostId, "host.quotas", rpcParams as never, timeoutMs))
    .then((res) => {
      if ((hostEpochById.get(hostId) ?? 0) !== myEpoch || inflightByKey.get(flightKey) !== promise) return null;
      const normalized: HostQuotasResult = {
        quotas: Array.isArray(res?.quotas) ? res.quotas : [],
        accounts: Array.isArray(res?.accounts) ? res.accounts : [],
        updatedAt: typeof res?.updatedAt === "number" && Number.isFinite(res.updatedAt) ? res.updatedAt : Date.now(),
        sources: Array.isArray(res?.sources) ? res.sources : [],
      };
      setHostQuotasSnapshot(hostId, normalized, opts?.hostName);
      return normalized;
    })
    .catch(() => {
      if ((hostEpochById.get(hostId) ?? 0) !== myEpoch || inflightByKey.get(flightKey) !== promise) return null;
      const cur = entriesByHostId.get(hostId);
      if (cur && cur.loading) {
        writeHostEntry(hostId, { ...cur, loading: false, quotas: cur.quotas.map(bar => ({ ...bar, stale: true })), accounts: cur.accounts.map(account => ({ ...account, stale: true })) });
        reconcileQuotaAlertCenter();
      }
      return null;
    })
    .finally(() => { if (inflightByKey.get(flightKey) === promise) inflightByKey.delete(flightKey); });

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

// ---------------------------------------------------------------------------
// Multi-host quota aggregation helpers & React hook
// ---------------------------------------------------------------------------

function deduplicateHostTargets(hosts: readonly HostQuotaTarget[]): HostQuotaTarget[] {
  const seen = new Map<string, HostQuotaTarget>();
  for (let i = 0; i < hosts.length; i += 1) {
    const raw = hosts[i];
    if (!raw || typeof raw.id !== "string") continue;
    const id = raw.id.trim();
    if (!id) continue;
    const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : id;
    const existing = seen.get(id);
    if (!existing) {
      seen.set(id, { id, name });
    } else if (existing.name === existing.id && name !== id) {
      seen.set(id, { id, name });
    }
  }
  return [...seen.values()];
}

function buildHostsKey(hosts: readonly HostQuotaTarget[]): string {
  const unique = deduplicateHostTargets(hosts);
  if (unique.length === 0) return "";
  let key = "";
  for (let i = 0; i < unique.length; i += 1) {
    const h = unique[i]!;
    if (i > 0) key += "\u0001";
    key += `${h.id}\u0000${h.name}`;
  }
  return key;
}

/**
 * Fetches `host.quotas` across all unique target hosts with bounded concurrency
 * (`MAX_CONCURRENT_HOST_QUOTA_FETCHES = 4`) and per-host fault isolation so one slow or
 * offline host never blocks or fails other online hosts.
 */
export async function fetchMultiHostQuotas(
  hosts: readonly HostQuotaTarget[],
  opts?: { forceRefresh?: boolean; timeoutMs?: number; rpcCallImpl?: typeof rpcCall },
): Promise<void> {
  const unique = deduplicateHostTargets(hosts);
  if (unique.length === 0) return;

  const workerCount = Math.min(MAX_CONCURRENT_HOST_QUOTA_FETCHES, unique.length);
  let nextIdx = 0;

  const runWorker = async (): Promise<void> => {
    while (nextIdx < unique.length) {
      const idx = nextIdx;
      nextIdx += 1;
      const target = unique[idx]!;
      try {
        await fetchHostQuotas(target.id, {
          forceRefresh: opts?.forceRefresh,
          timeoutMs: opts?.timeoutMs,
          hostName: target.name,
          rpcCallImpl: opts?.rpcCallImpl,
        });
      } catch {
        // Per-host fault isolation: ignore single-host failures so remaining hosts complete.
      }
    }
  };

  await Promise.allSettled(Array.from({ length: workerCount }, () => runWorker()));
}

/**
 * Computes a deterministic multi-host aggregated quota & account snapshot from the current
 * in-memory host cache without subscribing.
 */
export function getMultiHostQuotasSnapshot(
  hosts: readonly HostQuotaTarget[],
  opts?: { warnRemainingPct?: number; nowMs?: number },
): MultiHostQuotasSnapshot {
  const unique = deduplicateHostTargets(hosts);
  if (unique.length === 0) {
    return {
      aggregated: aggregateMultiHostQuotas([], opts),
      loading: false,
      anyLoaded: false,
      updatedAt: 0,
    };
  }

  let loading = false;
  let anyLoaded = false;
  let maxUpdatedAt = 0;
  const inputs: MultiHostQuotaInput[] = [];

  for (let i = 0; i < unique.length; i += 1) {
    const h = unique[i]!;
    const entry = entriesByHostId.get(h.id);
    if (entry) {
      if (entry.loading) loading = true;
      if (
        entry.updatedAt > 0 ||
        entry.quotas.length > 0 ||
        entry.accounts.length > 0 ||
        entry.sources.length > 0
      ) {
        anyLoaded = true;
      }
      if (entry.updatedAt > maxUpdatedAt) {
        maxUpdatedAt = entry.updatedAt;
      }
      inputs.push({
        hostId: h.id,
        hostName: h.name,
        quotas: entry.quotas,
        accounts: entry.accounts,
        updatedAt: entry.updatedAt,
        sources: entry.sources,
      });
    } else {
      inputs.push({
        hostId: h.id,
        hostName: h.name,
        quotas: [],
        accounts: [],
        updatedAt: 0,
        sources: [],
      });
    }
  }

  const aggregated = aggregateMultiHostQuotas(inputs, {
    ...(opts?.warnRemainingPct !== undefined ? { warnRemainingPct: opts.warnRemainingPct } : {}),
    ...(opts?.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
  });

  return {
    aggregated,
    loading,
    anyLoaded,
    updatedAt: Math.max(maxUpdatedAt, aggregated.updatedAt),
  };
}

/**
 * Subscribes to aggregated multi-host OAuth quotas and registered subscription accounts via
 * `useSyncExternalStore` with memoized snapshots keyed by `(hostsKey, revision, warnRemainingPct)`
 * for referential stability (zero React #185 loops).
 */
export function useMultiHostQuotas(
  hosts: readonly HostQuotaTarget[],
  opts?: { warnRemainingPct?: number },
): MultiHostQuotasSnapshot {
  const hostsKey = buildHostsKey(hosts);
  const stableHosts = useMemo<HostQuotaTarget[]>(() => {
    if (!hostsKey) return [];
    const list: HostQuotaTarget[] = [];
    for (const part of hostsKey.split("\u0001")) {
      if (!part) continue;
      const sep = part.indexOf("\u0000");
      const id = sep >= 0 ? part.slice(0, sep) : part;
      const name = sep >= 0 ? part.slice(sep + 1) : id;
      if (id) list.push({ id, name: name || id });
    }
    return list;
  }, [hostsKey]);
  const warnRemainingPct = opts?.warnRemainingPct;

  const cacheRef = useRef<{
    hostsKey: string;
    revision: number;
    epoch: number;
    warnRemainingPct: number | undefined;
    snapshot: MultiHostQuotasSnapshot;
  } | null>(null);

  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      hostsKey ? subscribeAllHostQuotas(onStoreChange) : NOOP_UNSUBSCRIBE,
    [hostsKey],
  );

  const getSnapshot = useCallback((): MultiHostQuotasSnapshot => {
    const rev = allHostsRevision;
    const epoch = storeResetEpoch;
    const cached = cacheRef.current;
    if (
      cached &&
      cached.hostsKey === hostsKey &&
      cached.revision === rev &&
      cached.epoch === epoch &&
      cached.warnRemainingPct === warnRemainingPct
    ) {
      return cached.snapshot;
    }
    const snapshot = getMultiHostQuotasSnapshot(stableHosts, {
      ...(warnRemainingPct !== undefined ? { warnRemainingPct } : {}),
    });
    cacheRef.current = {
      hostsKey,
      revision: rev,
      epoch,
      warnRemainingPct,
      snapshot,
    };
    return snapshot;
  }, [hostsKey, stableHosts, warnRemainingPct]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Resets all host quota cache, dedup keys, multi-host listeners/revision, and alert preferences (intended for unit/regression tests). */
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
  const prevGlobalListeners = [...allHostsListeners];
  entriesByHostId.clear(); inflightByKey.clear(); hostEpochById.clear(); notifiedAlertKeys.clear();
  persistedNotifiedQuotaWindows = null; clearPersistedNotifiedQuotaWindows();
  allHostsListeners.clear();
  allHostsRevision = 0;
  storeResetEpoch += 1;
  lastQuotaAlertCenterSig = "";
  clearSyncedUiStateForTest();
  quotaAlertCenterStore.set({ alerts: [], totalActiveCount: 0 });
  quotaAlertPrefsStore.set({
    alertsEnabled: true,
    warnRemainingPct: DEFAULT_QUOTA_WARN_REMAINING_PCT,
  });
  for (const hostId of affectedHosts) {
    notifyHostListeners(hostId);
  }
  for (const listener of prevGlobalListeners) {
    try {
      listener();
    } catch {
      // isolate subscriber errors
    }
  }
}
