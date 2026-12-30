/**
 * Cross-device UI state synchronization contracts & pure deterministic merge helpers (v1):
 * - ChatUI / Terminal surface view modes (`defaultAgentViewMode`, per-agent `agentViewModes`, LRU-capped)
 * - Last user focus position (`workbenchMode`, `selectedAgentKey`, `selectedSpaceKey`, `assistantSection`)
 * - Deterministic seen-once quota alert acknowledgments keyed by `${provider}:${windowKey}:${resetAtIso || 'none'}`
 *   with strict severity escalation (`warn < critical < exhausted`) and zero magic time windows.
 */

import { normalizeQuotaProviderKey, type QuotaAlertItem, type QuotaAlertSeverity } from "./quotaSummary.ts";

export type AgentSurfaceMode = "chat" | "terminal";
export type SyncedWorkbenchMode = "assistant" | "work";
export type SyncedAssistantSection = "chat" | "memory" | "capabilities" | "teahouse";
export type SyncedQuotaAlertTier = QuotaAlertSeverity;

export const SYNCED_UI_STATE_VERSION = 1 as const;
/** Bounded LRU capacity for synced per-agent ChatUI / Terminal overrides. */
export const MAX_SYNCED_AGENT_VIEW_MODES = 128;
/** Bounded LRU capacity for synced seen-once quota alert window acknowledgments. */
export const MAX_SYNCED_QUOTA_ACKS = 128;

const MAX_KEY_CHARS = 256;
const MAX_DEVICE_ID_CHARS = 128;

const FORBIDDEN_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const QUOTA_ALERT_TIER_RANK: Readonly<Record<SyncedQuotaAlertTier, number>> = {
  warn: 1,
  critical: 2,
  exhausted: 3,
};

export interface SyncedFocusPositionV1 {
  workbenchMode?: SyncedWorkbenchMode;
  selectedAgentKey?: string | null;
  selectedSpaceKey?: string | null;
  assistantSection?: SyncedAssistantSection;
  updatedAt: number;
  sourceDeviceId?: string;
}

export interface SyncedQuotaAlertAckV1 {
  /** Deterministic key `${provider}:${windowKey}:${resetAt}` -> acknowledged severity tier (`warn` | `critical` | `exhausted`). */
  [alertWindowKey: string]: SyncedQuotaAlertTier;
}

export interface SyncedUiStateV1 {
  version: 1;
  rev: number;
  defaultAgentViewMode?: AgentSurfaceMode;
  agentViewModes?: Record<string, AgentSurfaceMode>;
  lastFocus?: SyncedFocusPositionV1;
  acknowledgedQuotaAlerts?: SyncedQuotaAlertAckV1;
  updatedAt: number;
}

export interface SyncedUiStatePatchV1 {
  defaultAgentViewMode?: AgentSurfaceMode;
  agentViewModes?: Record<string, AgentSurfaceMode | null>;
  lastFocus?: Partial<SyncedFocusPositionV1>;
  acknowledgedQuotaAlerts?: Record<string, SyncedQuotaAlertTier>;
  updatedAt?: number;
}

export interface MergeSyncedUiStateOptions {
  /** Deterministic timestamp override (ms); defaults to `Date.now()` only when needed. */
  nowMs?: number;
  /** Authenticated device ID authoring the patch (applied to `lastFocus.sourceDeviceId` if omitted). */
  sourceDeviceId?: string;
  /** Increment monotonic `rev` when applying a new write (default `true`; pass `false` for client snapshot merge). */
  bumpRev?: boolean;
}

export function isAgentSurfaceMode(value: unknown): value is AgentSurfaceMode {
  return value === "chat" || value === "terminal";
}

export function isSyncedWorkbenchMode(value: unknown): value is SyncedWorkbenchMode {
  return value === "assistant" || value === "work";
}

export function isSyncedAssistantSection(value: unknown): value is SyncedAssistantSection {
  return value === "chat" || value === "memory" || value === "capabilities" || value === "teahouse";
}

export function isSyncedQuotaAlertTier(value: unknown): value is SyncedQuotaAlertTier {
  return value === "warn" || value === "critical" || value === "exhausted";
}

export function surfaceModeToPaneMode(mode: AgentSurfaceMode): "chat" | "term" {
  return mode === "terminal" ? "term" : "chat";
}

export function paneModeToSurfaceMode(mode: "chat" | "term"): AgentSurfaceMode {
  return mode === "term" ? "terminal" : "chat";
}

function sanitizeSafeKey(raw: unknown, maxChars = MAX_KEY_CHARS): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxChars || FORBIDDEN_RECORD_KEYS.has(trimmed)) return null;
  return trimmed;
}

function sanitizeOptionalNullableString(raw: unknown, maxChars = MAX_KEY_CHARS): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxChars);
}

function sanitizeTimestamp(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return undefined;
  return Math.floor(raw);
}

function trimBoundedRecord<V>(entries: Map<string, V>, maxEntries: number): Record<string, V> {
  while (entries.size > maxEntries) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
  const out: Record<string, V> = {};
  for (const [k, v] of entries) {
    out[k] = v;
  }
  return out;
}

function sanitizeFocusPosition(raw: unknown): SyncedFocusPositionV1 | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const updatedAt = sanitizeTimestamp(rec.updatedAt) ?? 0;
  const workbenchMode = isSyncedWorkbenchMode(rec.workbenchMode) ? rec.workbenchMode : undefined;
  const selectedAgentKey = sanitizeOptionalNullableString(rec.selectedAgentKey, MAX_KEY_CHARS);
  const selectedSpaceKey = sanitizeOptionalNullableString(rec.selectedSpaceKey, MAX_KEY_CHARS);
  const assistantSection = isSyncedAssistantSection(rec.assistantSection) ? rec.assistantSection : undefined;
  const sourceDeviceId =
    typeof rec.sourceDeviceId === "string" && rec.sourceDeviceId.trim()
      ? rec.sourceDeviceId.trim().slice(0, MAX_DEVICE_ID_CHARS)
      : undefined;

  if (
    workbenchMode === undefined &&
    selectedAgentKey === undefined &&
    selectedSpaceKey === undefined &&
    assistantSection === undefined
  ) {
    return undefined;
  }

  return {
    ...(workbenchMode !== undefined ? { workbenchMode } : {}),
    ...(selectedAgentKey !== undefined ? { selectedAgentKey } : {}),
    ...(selectedSpaceKey !== undefined ? { selectedSpaceKey } : {}),
    ...(assistantSection !== undefined ? { assistantSection } : {}),
    updatedAt,
    ...(sourceDeviceId ? { sourceDeviceId } : {}),
  };
}

export function createEmptySyncedUiState(): SyncedUiStateV1 {
  return {
    version: SYNCED_UI_STATE_VERSION,
    rev: 0,
    updatedAt: 0,
  };
}

/** Validates and normalizes an untrusted `SyncedUiStateV1` payload into bounded canonical shape. */
export function sanitizeSyncedUiState(raw: unknown): SyncedUiStateV1 {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return createEmptySyncedUiState();
  }
  const rec = raw as Record<string, unknown>;
  const rev =
    typeof rec.rev === "number" && Number.isFinite(rec.rev) && rec.rev >= 0
      ? Math.floor(rec.rev)
      : 0;
  const updatedAt = sanitizeTimestamp(rec.updatedAt) ?? 0;
  const defaultAgentViewMode = isAgentSurfaceMode(rec.defaultAgentViewMode)
    ? rec.defaultAgentViewMode
    : undefined;

  let agentViewModes: Record<string, AgentSurfaceMode> | undefined;
  if (rec.agentViewModes && typeof rec.agentViewModes === "object" && !Array.isArray(rec.agentViewModes)) {
    const map = new Map<string, AgentSurfaceMode>();
    for (const [rawKey, rawVal] of Object.entries(rec.agentViewModes as Record<string, unknown>)) {
      const key = sanitizeSafeKey(rawKey);
      if (!key || !isAgentSurfaceMode(rawVal)) continue;
      map.delete(key);
      map.set(key, rawVal);
    }
    if (map.size > 0) {
      agentViewModes = trimBoundedRecord(map, MAX_SYNCED_AGENT_VIEW_MODES);
    }
  }

  const lastFocus = sanitizeFocusPosition(rec.lastFocus);

  let acknowledgedQuotaAlerts: SyncedQuotaAlertAckV1 | undefined;
  if (
    rec.acknowledgedQuotaAlerts &&
    typeof rec.acknowledgedQuotaAlerts === "object" &&
    !Array.isArray(rec.acknowledgedQuotaAlerts)
  ) {
    const map = new Map<string, SyncedQuotaAlertTier>();
    for (const [rawKey, rawVal] of Object.entries(rec.acknowledgedQuotaAlerts as Record<string, unknown>)) {
      const key = sanitizeSafeKey(rawKey);
      if (!key || !isSyncedQuotaAlertTier(rawVal)) continue;
      const prev = map.get(key);
      const nextTier =
        prev && QUOTA_ALERT_TIER_RANK[prev] > QUOTA_ALERT_TIER_RANK[rawVal] ? prev : rawVal;
      map.delete(key);
      map.set(key, nextTier);
    }
    if (map.size > 0) {
      acknowledgedQuotaAlerts = trimBoundedRecord(map, MAX_SYNCED_QUOTA_ACKS);
    }
  }

  return {
    version: SYNCED_UI_STATE_VERSION,
    rev,
    ...(defaultAgentViewMode ? { defaultAgentViewMode } : {}),
    ...(agentViewModes ? { agentViewModes } : {}),
    ...(lastFocus ? { lastFocus } : {}),
    ...(acknowledgedQuotaAlerts ? { acknowledgedQuotaAlerts } : {}),
    updatedAt,
  };
}

/**
 * Pure deterministic merge helper for cross-device `SyncedUiStateV1`:
 * - Enforces bounded LRU caps (`MAX_SYNCED_AGENT_VIEW_MODES = 128`, `MAX_SYNCED_QUOTA_ACKS = 128`).
 * - Applies last-write-wins by `lastFocus.updatedAt` so stale devices never overwrite newer focus.
 * - Monotonically escalates `acknowledgedQuotaAlerts` severity tiers (`warn < critical < exhausted`)
 *   so an older device can never un-acknowledge a higher-severity quota alert.
 */
export function mergeSyncedUiState(
  baseInput: SyncedUiStateV1 | null | undefined,
  patchInput: SyncedUiStatePatchV1 | Partial<SyncedUiStateV1> | null | undefined,
  opts?: MergeSyncedUiStateOptions,
): SyncedUiStateV1 {
  const base = sanitizeSyncedUiState(baseInput);
  if (!patchInput || typeof patchInput !== "object" || Array.isArray(patchInput)) {
    return base;
  }
  const patch = patchInput as Record<string, unknown>;
  const nowMs =
    typeof opts?.nowMs === "number" && Number.isFinite(opts.nowMs) && opts.nowMs >= 0
      ? Math.floor(opts.nowMs)
      : Date.now();
  const bumpRev = opts?.bumpRev !== false;
  const fallbackSourceDeviceId =
    typeof opts?.sourceDeviceId === "string" && opts.sourceDeviceId.trim()
      ? opts.sourceDeviceId.trim().slice(0, MAX_DEVICE_ID_CHARS)
      : undefined;

  let changed = false;

  // 1. Default Agent view mode (`chat` | `terminal`)
  let defaultAgentViewMode = base.defaultAgentViewMode;
  if (isAgentSurfaceMode(patch.defaultAgentViewMode) && patch.defaultAgentViewMode !== defaultAgentViewMode) {
    defaultAgentViewMode = patch.defaultAgentViewMode;
    changed = true;
  }

  // 2. Per-agent view modes (bounded LRU of size MAX_SYNCED_AGENT_VIEW_MODES)
  const modeMap = new Map<string, AgentSurfaceMode>(Object.entries(base.agentViewModes ?? {}));
  if (patch.agentViewModes && typeof patch.agentViewModes === "object" && !Array.isArray(patch.agentViewModes)) {
    for (const [rawKey, rawVal] of Object.entries(patch.agentViewModes as Record<string, unknown>)) {
      const key = sanitizeSafeKey(rawKey);
      if (!key) continue;
      if (rawVal === null) {
        if (modeMap.delete(key)) changed = true;
      } else if (isAgentSurfaceMode(rawVal)) {
        if (modeMap.get(key) !== rawVal) changed = true;
        modeMap.delete(key);
        modeMap.set(key, rawVal);
      }
    }
  }
  const agentViewModes = modeMap.size > 0 ? trimBoundedRecord(modeMap, MAX_SYNCED_AGENT_VIEW_MODES) : undefined;

  // 3. Last focus position (timestamp-ordered LWW)
  let lastFocus = base.lastFocus;
  if (patch.lastFocus && typeof patch.lastFocus === "object" && !Array.isArray(patch.lastFocus)) {
    const rawFocus = patch.lastFocus as Record<string, unknown>;
    const patchFocusTs = sanitizeTimestamp(rawFocus.updatedAt) ?? nowMs;
    const baseFocusTs = base.lastFocus?.updatedAt ?? 0;
    const candidate = sanitizeFocusPosition({
      ...rawFocus,
      updatedAt: patchFocusTs,
      sourceDeviceId:
        typeof rawFocus.sourceDeviceId === "string" && rawFocus.sourceDeviceId.trim()
          ? rawFocus.sourceDeviceId.trim()
          : fallbackSourceDeviceId,
    });
    if (candidate && (!base.lastFocus || patchFocusTs >= baseFocusTs)) {
      const mergedFocus: SyncedFocusPositionV1 = {
        ...(base.lastFocus ?? {}),
        ...candidate,
        updatedAt: Math.max(baseFocusTs, patchFocusTs),
      };
      if (
        !base.lastFocus ||
        mergedFocus.workbenchMode !== base.lastFocus.workbenchMode ||
        mergedFocus.selectedAgentKey !== base.lastFocus.selectedAgentKey ||
        mergedFocus.selectedSpaceKey !== base.lastFocus.selectedSpaceKey ||
        mergedFocus.assistantSection !== base.lastFocus.assistantSection ||
        mergedFocus.sourceDeviceId !== base.lastFocus.sourceDeviceId ||
        mergedFocus.updatedAt !== base.lastFocus.updatedAt
      ) {
        lastFocus = mergedFocus;
        changed = true;
      }
    }
  }

  // 4. Deterministic seen-once quota alert acknowledgments (monotonic tier escalation, bounded LRU)
  const ackMap = new Map<string, SyncedQuotaAlertTier>(Object.entries(base.acknowledgedQuotaAlerts ?? {}));
  if (
    patch.acknowledgedQuotaAlerts &&
    typeof patch.acknowledgedQuotaAlerts === "object" &&
    !Array.isArray(patch.acknowledgedQuotaAlerts)
  ) {
    for (const [rawKey, rawVal] of Object.entries(patch.acknowledgedQuotaAlerts as Record<string, unknown>)) {
      const key = sanitizeSafeKey(rawKey);
      if (!key || !isSyncedQuotaAlertTier(rawVal)) continue;
      const prev = ackMap.get(key);
      if (!prev || QUOTA_ALERT_TIER_RANK[rawVal] > QUOTA_ALERT_TIER_RANK[prev]) {
        ackMap.delete(key);
        ackMap.set(key, rawVal);
        changed = true;
      } else {
        // Refresh MRU recency without downgrading tier.
        ackMap.delete(key);
        ackMap.set(key, prev);
      }
    }
  }
  const acknowledgedQuotaAlerts =
    ackMap.size > 0 ? trimBoundedRecord(ackMap, MAX_SYNCED_QUOTA_ACKS) : undefined;

  const patchRev =
    typeof patch.rev === "number" && Number.isFinite(patch.rev) && patch.rev >= 0
      ? Math.floor(patch.rev)
      : undefined;
  const nextRev = bumpRev
    ? changed
      ? base.rev + 1
      : base.rev
    : Math.max(base.rev, patchRev ?? 0);

  const patchUpdatedAt = sanitizeTimestamp(patch.updatedAt) ?? 0;
  const nextUpdatedAt = changed
    ? Math.max(base.updatedAt, patchUpdatedAt, lastFocus?.updatedAt ?? 0, nowMs)
    : Math.max(base.updatedAt, patchUpdatedAt);

  return {
    version: SYNCED_UI_STATE_VERSION,
    rev: nextRev,
    ...(defaultAgentViewMode ? { defaultAgentViewMode } : {}),
    ...(agentViewModes ? { agentViewModes } : {}),
    ...(lastFocus ? { lastFocus } : {}),
    ...(acknowledgedQuotaAlerts ? { acknowledgedQuotaAlerts } : {}),
    updatedAt: nextUpdatedAt,
  };
}

/** Coalesces two outbound client patches before sending one debounced `PATCH /v1/ui-state`. */
export function mergeSyncedUiStatePatch(
  base: SyncedUiStatePatchV1 | null,
  incoming: SyncedUiStatePatchV1,
): SyncedUiStatePatchV1 {
  if (!base) return { ...incoming };
  const mergedModes =
    base.agentViewModes || incoming.agentViewModes
      ? { ...(base.agentViewModes ?? {}), ...(incoming.agentViewModes ?? {}) }
      : undefined;
  const mergedAcks: Record<string, SyncedQuotaAlertTier> | undefined =
    base.acknowledgedQuotaAlerts || incoming.acknowledgedQuotaAlerts
      ? { ...(base.acknowledgedQuotaAlerts ?? {}) }
      : undefined;
  if (mergedAcks && incoming.acknowledgedQuotaAlerts) {
    for (const [k, tier] of Object.entries(incoming.acknowledgedQuotaAlerts)) {
      const prev = mergedAcks[k];
      if (!prev || QUOTA_ALERT_TIER_RANK[tier] > QUOTA_ALERT_TIER_RANK[prev]) {
        mergedAcks[k] = tier;
      }
    }
  }
  const mergedFocus =
    base.lastFocus || incoming.lastFocus
      ? {
          ...(base.lastFocus ?? {}),
          ...(incoming.lastFocus ?? {}),
          updatedAt: Math.max(base.lastFocus?.updatedAt ?? 0, incoming.lastFocus?.updatedAt ?? 0),
        }
      : undefined;
  return {
    ...(incoming.defaultAgentViewMode ?? base.defaultAgentViewMode
      ? { defaultAgentViewMode: incoming.defaultAgentViewMode ?? base.defaultAgentViewMode }
      : {}),
    ...(mergedModes ? { agentViewModes: mergedModes } : {}),
    ...(mergedFocus ? { lastFocus: mergedFocus } : {}),
    ...(mergedAcks ? { acknowledgedQuotaAlerts: mergedAcks } : {}),
    ...(incoming.updatedAt !== undefined || base.updatedAt !== undefined
      ? { updatedAt: Math.max(base.updatedAt ?? 0, incoming.updatedAt ?? 0) }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// Deterministic seen-once quota alert identity & suppression (ZERO magic windows)
// ---------------------------------------------------------------------------

export interface QuotaAlertIdentityInput {
  providerKey?: string;
  provider?: string;
  accountKey?: string;
  workspaceKey?: string;
  account?: string;
  hostId?: string;
  windowKey?: string;
  windowLabel?: string;
  resetAt?: number | string | null;
}

/** Minute-precision alignment for numeric resetAt timestamps so sub-minute multi-host countdown drift maps to one deterministic quota window. */
const QUOTA_RESET_ISO_ALIGNMENT_MS = 60_000;
/**
 * 30-minute tolerance absorbing multi-host clock skew & relative countdown rounding
 * (e.g. `5d21h` vs `5d20h59m` across hosts), strictly smaller than the shortest 5h quota cycle.
 */
export const QUOTA_ALERT_RESET_JITTER_TOLERANCE_MS = 30 * 60_000;

function sanitizeAlertScopeToken(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/[:|/\s]+/g, "_").slice(0, 64);
}

function resolveAlertPrefixAndResetMs(alert: QuotaAlertIdentityInput): {
  prefix: string;
  resetAtIso: string;
  resetAtMs: number | null;
} {
  const rawProvider = alert.providerKey || alert.provider || "";
  const normalizedProvider =
    normalizeQuotaProviderKey(rawProvider) || rawProvider.trim().toLowerCase() || "unknown";
  const cleanAccountKey = sanitizeAlertScopeToken(alert.accountKey);
  const cleanWorkspaceKey = sanitizeAlertScopeToken(alert.workspaceKey);
  const cleanAccount = sanitizeAlertScopeToken(alert.account).toLowerCase();
  const scopePart = cleanAccountKey
    ? `|${cleanAccountKey}${cleanWorkspaceKey ? `/${cleanWorkspaceKey}` : ""}`
    : cleanAccount
      ? `|${cleanAccount}${cleanWorkspaceKey ? `/${cleanWorkspaceKey}` : ""}`
      : "";
  const rawWindow = (alert.windowKey || alert.windowLabel || "default").trim() || "default";
  let resetAtIso = "none";
  let resetAtMs: number | null = null;
  if (typeof alert.resetAt === "number" && Number.isFinite(alert.resetAt) && alert.resetAt > 0) {
    const alignedMs = Math.round(alert.resetAt / QUOTA_RESET_ISO_ALIGNMENT_MS) * QUOTA_RESET_ISO_ALIGNMENT_MS;
    resetAtIso = new Date(alignedMs).toISOString();
    resetAtMs = alignedMs;
  } else if (typeof alert.resetAt === "string" && alert.resetAt.trim()) {
    resetAtIso = alert.resetAt.trim();
    const parsed = Date.parse(resetAtIso);
    if (Number.isFinite(parsed) && parsed > 0) {
      resetAtMs = parsed;
    }
  }
  return {
    prefix: `${normalizedProvider}${scopePart}:${rawWindow}:`,
    resetAtIso,
    resetAtMs,
  };
}

/**
 * Computes the deterministic quota alert window identity:
 * `${provider}[|accountScope]:${windowKey}:${resetAtIso || 'none'}`.
 * Depends solely on `(provider, accountScope, windowKey, resetAt)` — never on local wall-clock time (`Date.now()`),
 * so clock skew (`±24h` / `±1y`) cannot break suppression and acknowledging account A never suppresses account B.
 */
export function buildQuotaAlertWindowKey(alert: QuotaAlertIdentityInput): string {
  const { prefix, resetAtIso } = resolveAlertPrefixAndResetMs(alert);
  return `${prefix}${resetAtIso}`;
}

export type QuotaAlertEligibilityInput = Pick<
  QuotaAlertItem,
  "providerKey" | "windowLabel" | "resetAt" | "severity"
> &
  Partial<Pick<QuotaAlertItem, "accountKey" | "workspaceKey" | "account" | "hostId">>;

/**
 * Returns `true` iff this quota alert has not yet been acknowledged at an equal or higher
 * severity tier for its `(provider, accountScope, windowKey, resetAt)` window (absorbing up to
 * `QUOTA_ALERT_RESET_JITTER_TOLERANCE_MS` multi-host / relative-countdown resetAt jitter).
 * Strictly deterministic: `warn < critical < exhausted`.
 */
export function isQuotaAlertEligible(
  alert: QuotaAlertEligibilityInput,
  acknowledged?: Readonly<SyncedQuotaAlertAckV1> | null,
): boolean {
  if (!alert || !isSyncedQuotaAlertTier(alert.severity)) return false;
  if (!acknowledged) return true;
  const { prefix, resetAtIso, resetAtMs } = resolveAlertPrefixAndResetMs(alert);
  const windowKey = `${prefix}${resetAtIso}`;
  let bestAckRank = 0;
  const exactTier = acknowledged[windowKey];
  if (isSyncedQuotaAlertTier(exactTier)) {
    bestAckRank = QUOTA_ALERT_TIER_RANK[exactTier];
  }
  if (resetAtMs !== null) {
    for (const [ackKey, ackTier] of Object.entries(acknowledged)) {
      if (!isSyncedQuotaAlertTier(ackTier)) continue;
      if (!ackKey.startsWith(prefix)) continue;
      const ackResetRaw = ackKey.slice(prefix.length);
      if (!ackResetRaw || ackResetRaw === "none") continue;
      const ackResetMs = Date.parse(ackResetRaw);
      if (
        Number.isFinite(ackResetMs) &&
        Math.abs(ackResetMs - resetAtMs) <= QUOTA_ALERT_RESET_JITTER_TOLERANCE_MS
      ) {
        bestAckRank = Math.max(bestAckRank, QUOTA_ALERT_TIER_RANK[ackTier]);
      }
    }
  }
  return QUOTA_ALERT_TIER_RANK[alert.severity] > bestAckRank;
}

/** Filters active quota alerts to only those eligible to notify under deterministic seen-once rules. */
export function filterEligibleQuotaAlerts<T extends QuotaAlertEligibilityInput>(
  alerts: readonly T[],
  acknowledged?: Readonly<SyncedQuotaAlertAckV1> | null,
): T[] {
  if (!alerts.length) return [];
  if (!acknowledged) return [...alerts];
  return alerts.filter((alert) => isQuotaAlertEligible(alert, acknowledged));
}

/**
 * Marks all provided quota alerts as acknowledged at their current severity tier (monotonic upgrade),
 * returning the bounded LRU ack map plus the minimal delta patch to push to Relay.
 */
export function acknowledgeQuotaAlertMap(
  base: Readonly<SyncedQuotaAlertAckV1> | undefined | null,
  alerts: readonly QuotaAlertEligibilityInput[],
): { next: SyncedQuotaAlertAckV1; added: SyncedQuotaAlertAckV1; changed: boolean } {
  const map = new Map<string, SyncedQuotaAlertTier>(Object.entries(base ?? {}));
  const added: SyncedQuotaAlertAckV1 = {};
  let changed = false;
  for (let i = 0; i < alerts.length; i += 1) {
    const alert = alerts[i];
    if (!alert || !isSyncedQuotaAlertTier(alert.severity)) continue;
    const key = buildQuotaAlertWindowKey(alert);
    const prev = map.get(key);
    if (!prev || QUOTA_ALERT_TIER_RANK[alert.severity] > QUOTA_ALERT_TIER_RANK[prev]) {
      map.delete(key);
      map.set(key, alert.severity);
      added[key] = alert.severity;
      changed = true;
    }
  }
  return {
    next: trimBoundedRecord(map, MAX_SYNCED_QUOTA_ACKS),
    added,
    changed,
  };
}

/**
 * Pure decision gate ensuring remote `lastFocus` hydrates seamlessly on startup / device switch
 * while NEVER yanking focus away mid-interaction when the current device has newer local activity.
 */
export function shouldApplyRemoteFocus(
  localLastInteractionAt: number,
  remoteFocus: SyncedFocusPositionV1 | null | undefined,
  selfDeviceId?: string | null,
): boolean {
  if (!remoteFocus) return false;
  const hasAnyTarget =
    remoteFocus.workbenchMode !== undefined ||
    remoteFocus.selectedAgentKey !== undefined ||
    remoteFocus.selectedSpaceKey !== undefined ||
    remoteFocus.assistantSection !== undefined;
  if (!hasAnyTarget) return false;

  // Startup / fresh session with zero local interaction yet: always hydrate remote focus cleanly.
  if (!Number.isFinite(localLastInteractionAt) || localLastInteractionAt <= 0) {
    return true;
  }

  // Never re-apply an echo originating from this exact device once user has interacted locally.
  if (selfDeviceId && remoteFocus.sourceDeviceId && remoteFocus.sourceDeviceId === selfDeviceId) {
    return false;
  }

  // Only adopt remote focus when another device interacted strictly more recently than this device.
  return remoteFocus.updatedAt > localLastInteractionAt;
}
