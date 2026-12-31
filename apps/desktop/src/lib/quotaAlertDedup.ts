/**
 * Persistent deterministic quota-alert deduplication keyed strictly on
 * `(provider, accountScope, bucket/windowLabel, resetAt, severity)`.
 *
 * Guarantees:
 * - Zero repeated notifications across polls, multi-host countdown jitter
 *   (`<= QUOTA_ALERT_RESET_JITTER_TOLERANCE_MS`), or page reloads/restarts.
 * - Escalating severity (`warn -> critical -> exhausted`) or rolling into a new
 *   `resetAt` cycle fires once cleanly.
 * - Genuine recovery (a bucket disappears from active alerts on a fresh non-stale poll)
 *   only re-notifies when a new `resetAt` cycle exhausts (or severity escalates).
 */

import {
  acknowledgeQuotaAlertMap,
  buildQuotaAlertWindowKey,
  isQuotaAlertEligible,
  type QuotaAlertItem,
  type SyncedQuotaAlertAckV1,
  type SyncedQuotaAlertTier,
} from "@herdr-pocket/protocol";

/** Persistent storage key storing already-notified quota alert windows across reloads. */
export const QUOTA_NOTIFIED_WINDOWS_STORAGE_KEY = "pocket.quotaAlerts.notified.v1";
/** Bounded FIFO capacity matching `MAX_NOTIFIED_QUOTA_ALERTS` for O(1) memory. */
export const MAX_PERSISTED_NOTIFIED_QUOTA_WINDOWS = 256;

const VALID_TIERS: ReadonlySet<string> = new Set(["warn", "critical", "exhausted"]);

function getStorageSafe(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

/** Loads persisted notified quota window tiers from `localStorage`. */
export function loadPersistedNotifiedQuotaWindows(
  storageKey = QUOTA_NOTIFIED_WINDOWS_STORAGE_KEY,
): SyncedQuotaAlertAckV1 {
  const storage = getStorageSafe();
  if (!storage) return {};
  try {
    const raw = storage.getItem(storageKey);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: SyncedQuotaAlertAckV1 = {};
    let count = 0;
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof k === "string" && k.length > 0 && typeof v === "string" && VALID_TIERS.has(v)) {
        out[k] = v as SyncedQuotaAlertTier;
        count += 1;
        if (count >= MAX_PERSISTED_NOTIFIED_QUOTA_WINDOWS) break;
      }
    }
    return out;
  } catch {
    return {};
  }
}

/** Persists bounded notified quota window tiers into `localStorage`. */
export function savePersistedNotifiedQuotaWindows(
  windows: Readonly<SyncedQuotaAlertAckV1>,
  storageKey = QUOTA_NOTIFIED_WINDOWS_STORAGE_KEY,
): void {
  const storage = getStorageSafe();
  if (!storage) return;
  try {
    const entries = Object.entries(windows);
    if (entries.length === 0) {
      storage.removeItem(storageKey);
      return;
    }
    const trimmed = entries.slice(-MAX_PERSISTED_NOTIFIED_QUOTA_WINDOWS);
    storage.setItem(storageKey, JSON.stringify(Object.fromEntries(trimmed)));
  } catch {
    // Ignore storage quota/privacy errors cleanly.
  }
}

/**
 * Computes the canonical dedup key for an in-memory `Set<string>` (`provider[|account]:window:alignedResetIso|severity`),
 * absorbing sub-minute countdown rounding even when callers pass raw `Set<string>` in unit tests.
 */
export function buildCanonicalQuotaNotificationKey(alert: QuotaAlertItem): string {
  return `${buildQuotaAlertWindowKey(alert)}|${alert.severity}`;
}

/**
 * Filters `alerts` against persisted `(provider, accountScope, bucket, resetAt)` window tiers
 * (absorbing `QUOTA_ALERT_RESET_JITTER_TOLERANCE_MS` countdown drift) and returns both newly
 * eligible alerts and the updated bounded window map.
 */
export function filterAndRecordPersistedQuotaAlerts(
  alerts: readonly QuotaAlertItem[],
  notifiedWindows: Readonly<SyncedQuotaAlertAckV1>,
  enabled: boolean,
): { fresh: QuotaAlertItem[]; nextWindows: SyncedQuotaAlertAckV1; changed: boolean } {
  if (!enabled || alerts.length === 0) {
    return { fresh: [], nextWindows: { ...notifiedWindows }, changed: false };
  }
  const fresh: QuotaAlertItem[] = [];
  let current: SyncedQuotaAlertAckV1 = notifiedWindows;
  let changed = false;
  for (let i = 0; i < alerts.length; i += 1) {
    const alert = alerts[i];
    if (!alert || !alert.alertKey) continue;
    if (!isQuotaAlertEligible(alert, current)) continue;
    const res = acknowledgeQuotaAlertMap(current, [alert]);
    current = res.next;
    if (res.changed) changed = true;
    fresh.push(alert);
  }
  return { fresh, nextWindows: current, changed };
}

/** Clears persisted notified quota windows (for deterministic tests / logout). */
export function clearPersistedNotifiedQuotaWindows(
  storageKey = QUOTA_NOTIFIED_WINDOWS_STORAGE_KEY,
): void {
  const storage = getStorageSafe();
  if (!storage) return;
  try {
    storage.removeItem(storageKey);
  } catch {
    // ignore
  }
}
