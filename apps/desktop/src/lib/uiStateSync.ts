/**
 * Cross-device UI state synchronization store for Desktop, H5, and HarmonyOS NEXT:
 * - Syncs ChatUI / Terminal view mode (`defaultAgentViewMode`, per-agent `agentViewModes`).
 * - Syncs last user focus position (`workbenchMode`, `selectedAgentKey`, `selectedSpaceKey`, `assistantSection`).
 * - Syncs deterministic seen-once quota alert acknowledgments (`acknowledgedQuotaAlerts`).
 * - Debounces outbound `PATCH /v1/ui-state` mutations (zero polling loops, zero redundant writes).
 */

import {
  acknowledgeQuotaAlertMap,
  createEmptySyncedUiState,
  mergeSyncedUiState,
  mergeSyncedUiStatePatch,
  paneModeToSurfaceMode,
  sanitizeSyncedUiState,
  shouldApplyRemoteFocus,
  surfaceModeToPaneMode,
  type AgentSurfaceMode,
  type QuotaAlertItem,
  type SyncedAssistantSection,
  type SyncedFocusPositionV1,
  type SyncedQuotaAlertAckV1,
  type SyncedUiStatePatchV1,
  type SyncedUiStateV1,
  type SyncedWorkbenchMode,
} from "@herdr-pocket/protocol";
import { isSpaceKeyDeleted } from "./deletionTombstones";
import { createStore, settingsStore } from "./store";

/** LocalStorage & HarmonyOS preference key for persisted synced UI state. */
export const SYNCED_UI_STATE_STORAGE_KEY = "pocket.syncedUiState.v1";
/** Coalescing window (ms) for debouncing rapid local view/focus changes into one outbound `PATCH /v1/ui-state`. */
export const UI_STATE_SYNC_DEBOUNCE_MS = 280;
/** Timeout (ms) for `/v1/ui-state` HTTP GET/PATCH requests. */
export const UI_STATE_SYNC_REQUEST_TIMEOUT_MS = 8_000;

export interface UiStateSyncTransport {
  isMockServer: (server: string) => boolean;
  getAuth: () => { server: string | null; token: string | null; deviceId: string | null };
  fetchUiState: (server: string, token: string, timeoutMs: number) => Promise<SyncedUiStateV1 | null>;
  patchUiState: (
    server: string,
    token: string,
    patch: SyncedUiStatePatchV1,
    timeoutMs: number,
  ) => Promise<SyncedUiStateV1 | null>;
}

export interface SyncedUiStateStoreValue {
  state: SyncedUiStateV1;
  serverSynced: boolean;
  /** Monotonic counter bumped whenever authoritative remote state arrives from Relay. */
  remoteHydrationSeq: number;
  /**
   * Agent keys whose `agentViewModes` value genuinely changed in the most recent authoritative
   * remote hydration (or cold-start keys without a local ephemeral override). Empty on unrelated
   * `lastFocus` broadcasts or same-rev WS reconnect `welcome` frames.
   */
  remoteChangedAgentModeKeys: readonly string[];
  /** Epoch ms of the most recent local user interaction on this device (0 = fresh boot). */
  localLastInteractionAt: number;
  /** Pending remote focus to hydrate once live agents/spaces snapshot is ready. */
  pendingRemoteFocus: SyncedFocusPositionV1 | null;
}

type HarmonyPrefsWindow = Window & {
  PocketHarmony?: {
    getPref?: (k: string) => string | null;
    setPref?: (k: string, v: string) => void;
  };
};

function readPersistedSyncedUiState(): SyncedUiStateV1 {
  try {
    const harmonyRaw =
      typeof window !== "undefined"
        ? (window as HarmonyPrefsWindow).PocketHarmony?.getPref?.(SYNCED_UI_STATE_STORAGE_KEY)
        : null;
    const raw =
      harmonyRaw ||
      (typeof localStorage !== "undefined" ? localStorage.getItem(SYNCED_UI_STATE_STORAGE_KEY) : null);
    if (!raw) return createEmptySyncedUiState();
    return sanitizeSyncedUiState(JSON.parse(raw));
  } catch {
    return createEmptySyncedUiState();
  }
}

function writePersistedSyncedUiState(state: SyncedUiStateV1): void {
  const payload = JSON.stringify(state);
  try {
    if (typeof window !== "undefined") {
      (window as HarmonyPrefsWindow).PocketHarmony?.setPref?.(SYNCED_UI_STATE_STORAGE_KEY, payload);
    }
  } catch {
    // Ignore restricted WebView preference failures.
  }
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(SYNCED_UI_STATE_STORAGE_KEY, payload);
    }
  } catch {
    // Ignore storage quota/privacy failures.
  }
}

export const syncedUiStateStore = createStore<SyncedUiStateStoreValue>({
  state: readPersistedSyncedUiState(),
  serverSynced: false,
  remoteHydrationSeq: 0,
  remoteChangedAgentModeKeys: [],
  localLastInteractionAt: 0,
  pendingRemoteFocus: null,
});

/**
 * In-memory, device-local ephemeral agent view mode overrides (e.g. local one-shot auto-ChatUI
 * switch or startup-gate defer). Never persisted to localStorage, never written to
 * `agentViewModes` / `defaultAgentViewMode`, and never broadcast via `PATCH /v1/ui-state`.
 */
export const localEphemeralAgentModesStore = createStore<Record<string, "chat" | "term">>({});

export function setLocalEphemeralAgentViewMode(agentKey: string, mode: "chat" | "term"): void {
  const cleanKey = agentKey.trim();
  if (!cleanKey) return;
  localEphemeralAgentModesStore.set((prev) => {
    if (prev[cleanKey] === mode) return prev;
    return { ...prev, [cleanKey]: mode };
  });
}

export function clearLocalEphemeralAgentViewMode(agentKey?: string): void {
  if (agentKey === undefined) {
    if (Object.keys(localEphemeralAgentModesStore.get()).length === 0) return;
    localEphemeralAgentModesStore.set({});
    return;
  }
  const cleanKey = agentKey.trim();
  if (!cleanKey) return;
  localEphemeralAgentModesStore.set((prev) => {
    if (!(cleanKey in prev)) return prev;
    const next = { ...prev };
    delete next[cleanKey];
    return next;
  });
}

export function getLocalEphemeralAgentViewMode(agentKey: string | undefined): "chat" | "term" | undefined {
  if (!agentKey) return undefined;
  return localEphemeralAgentModesStore.get()[agentKey.trim()];
}

let transport: UiStateSyncTransport | null = null;
let pendingOutboundPatch: SyncedUiStatePatchV1 | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let inflightFlush: Promise<void> | null = null;
let lastServerRev = -1;
let unsupportedServerUrl: string | null = null;
let suppressOutboundDepth = 0;

/** Registers the Relay HTTP transport used to persist & fetch `/v1/ui-state`. */
export function setUiStateSyncTransport(next: UiStateSyncTransport | null): void {
  transport = next;
}

/** Runs `fn` without emitting outbound UI state patches (used while hydrating remote state). */
export function withoutOutboundUiStateSync<T>(fn: () => T): T {
  suppressOutboundDepth += 1;
  try {
    return fn();
  } finally {
    suppressOutboundDepth = Math.max(0, suppressOutboundDepth - 1);
  }
}

export function isOutboundUiStateSyncSuppressed(): boolean {
  return suppressOutboundDepth > 0;
}

function clearDebounceTimer(): void {
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
}

function isNotFoundError(err: unknown): boolean {
  const code = (err as { code?: string })?.code;
  const msg = err instanceof Error ? err.message : "";
  return code === "not_found" || /\b404\b|not found/i.test(msg);
}

/** Flushes any queued outbound UI state delta patch immediately to Relay. */
export async function flushPendingUiStatePatch(): Promise<void> {
  clearDebounceTimer();
  if (!pendingOutboundPatch) return;
  if (inflightFlush) {
    await inflightFlush;
    if (pendingOutboundPatch) {
      await flushPendingUiStatePatch();
    }
    return;
  }
  const activeTransport = transport;
  if (!activeTransport) {
    pendingOutboundPatch = null;
    return;
  }
  const { server, token } = activeTransport.getAuth();
  if (!server || !token || activeTransport.isMockServer(server) || unsupportedServerUrl === server) {
    pendingOutboundPatch = null;
    return;
  }

  const batch = pendingOutboundPatch;
  pendingOutboundPatch = null;

  const run = (async () => {
    try {
      const updated = await activeTransport.patchUiState(
        server,
        token,
        batch,
        UI_STATE_SYNC_REQUEST_TIMEOUT_MS,
      );
      if (updated) {
        applyRemoteUiState(updated, { fromSelfPatchResponse: true });
      }
    } catch (err) {
      if (isNotFoundError(err)) {
        unsupportedServerUrl = server;
      }
      // Keep local state intact on transient network failure; next mutation or reconnect syncs cleanly.
    }
  })();

  inflightFlush = run;
  try {
    await run;
  } finally {
    if (inflightFlush === run) {
      inflightFlush = null;
    }
  }
}

function scheduleOutboundPatch(patch: SyncedUiStatePatchV1, immediate = false): void {
  pendingOutboundPatch = mergeSyncedUiStatePatch(pendingOutboundPatch, patch);
  if (immediate) {
    void flushPendingUiStatePatch();
    return;
  }
  clearDebounceTimer();
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    void flushPendingUiStatePatch();
  }, UI_STATE_SYNC_DEBOUNCE_MS);
  if (
    typeof debounceTimer === "object" &&
    debounceTimer !== null &&
    "unref" in debounceTimer &&
    typeof (debounceTimer as { unref?: () => void }).unref === "function"
  ) {
    (debounceTimer as { unref: () => void }).unref();
  }
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("pagehide", () => {
    void flushPendingUiStatePatch();
  });
  window.addEventListener("beforeunload", () => {
    void flushPendingUiStatePatch();
  });
}
if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      void flushPendingUiStatePatch();
    }
  });
}

function currentDeviceId(): string | undefined {
  const fromTransport = transport?.getAuth().deviceId;
  if (fromTransport) return fromTransport;
  return settingsStore.get().deviceId ?? undefined;
}

/** Resets per-connection monotonic revision tracking on server switch or sign-out. */
export function resetUiStateSyncSession(): void {
  clearDebounceTimer();
  pendingOutboundPatch = null;
  lastServerRev = -1;
  unsupportedServerUrl = null;
  clearLocalEphemeralAgentViewMode();
  syncedUiStateStore.set((prev) => ({
    ...prev,
    serverSynced: false,
    remoteChangedAgentModeKeys: [],
    pendingRemoteFocus: null,
  }));
}

/**
 * Hydrates authoritative `SyncedUiStateV1` delivered by Relay (`welcome.uiState`, `ui_state` broadcast,
 * or `GET /v1/ui-state` fallback), preserving any monotonic local quota alert acknowledgments.
 */
export function applyRemoteUiState(
  raw: SyncedUiStateV1 | null | undefined,
  opts?: { fromSelfPatchResponse?: boolean; selfDeviceId?: string | null },
): SyncedUiStateV1 {
  const rawRemote = sanitizeSyncedUiState(raw);
  const remote: SyncedUiStateV1 =
    rawRemote.lastFocus?.selectedSpaceKey && isSpaceKeyDeleted(rawRemote.lastFocus.selectedSpaceKey)
      ? {
          ...rawRemote,
          lastFocus: { ...rawRemote.lastFocus, selectedSpaceKey: null },
        }
      : rawRemote;
  const prev = syncedUiStateStore.get();
  if (remote.rev > 0 && remote.rev < lastServerRev) {
    return prev.state;
  }
  const isSameRevReconnect = prev.serverSynced && remote.rev > 0 && remote.rev === lastServerRev;
  if (remote.rev > lastServerRev) {
    lastServerRev = remote.rev;
  }
  // Merge remote over local acknowledgments so monotonic acks are never downgraded, while letting
  // authoritative remote default/per-agent view modes and remote focus win cleanly.
  const baseForMerge: SyncedUiStateV1 = {
    ...remote,
    acknowledgedQuotaAlerts: mergeSyncedUiState(
      {
        version: 1,
        rev: 0,
        acknowledgedQuotaAlerts: prev.state.acknowledgedQuotaAlerts,
        updatedAt: 0,
      },
      { acknowledgedQuotaAlerts: remote.acknowledgedQuotaAlerts },
      { bumpRev: false, nowMs: remote.updatedAt },
    ).acknowledgedQuotaAlerts,
  };
  const merged = pendingOutboundPatch
    ? mergeSyncedUiState(baseForMerge, pendingOutboundPatch, {
        bumpRev: false,
        nowMs: Math.max(remote.updatedAt, pendingOutboundPatch.updatedAt ?? 0),
      })
    : baseForMerge;

  writePersistedSyncedUiState(merged);

  const selfId = opts?.selfDeviceId !== undefined ? opts.selfDeviceId : currentDeviceId();
  const shouldHydrateFocus =
    !opts?.fromSelfPatchResponse &&
    shouldApplyRemoteFocus(prev.localLastInteractionAt, remote.lastFocus, selfId);

  const changedAgentModeKeys: string[] = [];
  if (!opts?.fromSelfPatchResponse && !isSameRevReconnect && remote.agentViewModes) {
    const prevModes = prev.state.agentViewModes ?? {};
    for (const [k, nextSurface] of Object.entries(remote.agentViewModes)) {
      const prevSurface = prevModes[k];
      if (nextSurface !== prevSurface) {
        clearLocalEphemeralAgentViewMode(k);
        changedAgentModeKeys.push(k);
      } else if (!prev.serverSynced && !getLocalEphemeralAgentViewMode(k)) {
        changedAgentModeKeys.push(k);
      }
    }
  }

  const mergedChangedKeys = opts?.fromSelfPatchResponse
    ? prev.remoteChangedAgentModeKeys
    : changedAgentModeKeys.length === 0
      ? prev.remoteChangedAgentModeKeys
      : Array.from(new Set([...prev.remoteChangedAgentModeKeys, ...changedAgentModeKeys]));

  syncedUiStateStore.set({
    state: merged,
    serverSynced: true,
    remoteHydrationSeq: opts?.fromSelfPatchResponse
      ? prev.remoteHydrationSeq
      : prev.remoteHydrationSeq + 1,
    remoteChangedAgentModeKeys: mergedChangedKeys,
    localLastInteractionAt: prev.localLastInteractionAt,
    pendingRemoteFocus: shouldHydrateFocus ? (remote.lastFocus ?? null) : prev.pendingRemoteFocus,
  });

  // If this client accumulated local quota acks offline that the server does not yet have,
  // sync those monotonic acks upward cleanly without echoing unrelated fields.
  if (!opts?.fromSelfPatchResponse && prev.state.acknowledgedQuotaAlerts) {
    const missingAcks: SyncedQuotaAlertAckV1 = {};
    const remoteAcks = remote.acknowledgedQuotaAlerts ?? {};
    for (const [k, tier] of Object.entries(prev.state.acknowledgedQuotaAlerts)) {
      if (!remoteAcks[k]) {
        missingAcks[k] = tier;
      }
    }
    if (Object.keys(missingAcks).length > 0) {
      scheduleOutboundPatch({ acknowledgedQuotaAlerts: missingAcks });
    }
  }

  return merged;
}

/** Fallback `GET /v1/ui-state` hydration for older `welcome` payloads that omit `uiState`. */
export async function hydrateServerUiStateFallback(): Promise<void> {
  const activeTransport = transport;
  if (!activeTransport) return;
  const { server, token } = activeTransport.getAuth();
  if (!server || !token || activeTransport.isMockServer(server) || unsupportedServerUrl === server) {
    syncedUiStateStore.set((prev) => (prev.serverSynced ? prev : { ...prev, serverSynced: true }));
    return;
  }
  try {
    const uiState = await activeTransport.fetchUiState(server, token, UI_STATE_SYNC_REQUEST_TIMEOUT_MS);
    if (activeTransport.getAuth().server !== server) return;
    if (uiState) {
      applyRemoteUiState(uiState);
    } else {
      syncedUiStateStore.set((prev) => (prev.serverSynced ? prev : { ...prev, serverSynced: true }));
    }
  } catch (err) {
    if (activeTransport.getAuth().server !== server) return;
    if (isNotFoundError(err)) {
      unsupportedServerUrl = server;
    }
    syncedUiStateStore.set((prev) => (prev.serverSynced ? prev : { ...prev, serverSynced: true }));
  }
}

/** Clears the pending remote focus after Desktop/Mobile has applied or skipped it cleanly. */
export function clearPendingRemoteFocus(): void {
  syncedUiStateStore.set((prev) => (prev.pendingRemoteFocus ? { ...prev, pendingRemoteFocus: null } : prev));
}

/**
 * Atomically drains accumulated remote-changed `agentViewModes` keys (surviving batched
 * rapid `ui_state` frames before React effects flush) without bumping `remoteHydrationSeq`.
 */
export function consumeRemoteChangedAgentModeKeys(): readonly string[] {
  const prev = syncedUiStateStore.get();
  if (prev.remoteChangedAgentModeKeys.length === 0) return [];
  const drained = prev.remoteChangedAgentModeKeys;
  syncedUiStateStore.set({
    ...prev,
    remoteChangedAgentModeKeys: [],
  });
  return drained;
}

/**
 * Records a user-initiated ChatUI / Terminal view mode change on this device and syncs it to Relay.
 * Plain shells (`isShell: true`) keep their per-agent mode without overwriting `defaultAgentViewMode`.
 */
export function recordLocalAgentViewMode(
  agentKey: string,
  paneMode: "chat" | "term",
  opts?: { isShell?: boolean; nowMs?: number; updateDefault?: boolean },
): void {
  if (suppressOutboundDepth > 0) return;
  const cleanKey = agentKey.trim();
  if (!cleanKey) return;
  clearLocalEphemeralAgentViewMode(cleanKey);
  const surfaceMode: AgentSurfaceMode = paneModeToSurfaceMode(paneMode);
  const nowMs = opts?.nowMs ?? Date.now();
  const shouldUpdateDefault = opts?.updateDefault ?? !opts?.isShell;
  const prev = syncedUiStateStore.get();
  const nextPendingRemoteKeys = prev.remoteChangedAgentModeKeys.includes(cleanKey)
    ? prev.remoteChangedAgentModeKeys.filter((k) => k !== cleanKey)
    : prev.remoteChangedAgentModeKeys;
  const existingMode = prev.state.agentViewModes?.[cleanKey];
  const existingDefault = prev.state.defaultAgentViewMode;
  if (existingMode === surfaceMode && (!shouldUpdateDefault || existingDefault === surfaceMode)) {
    if (nextPendingRemoteKeys !== prev.remoteChangedAgentModeKeys) {
      syncedUiStateStore.set({
        ...prev,
        remoteChangedAgentModeKeys: nextPendingRemoteKeys,
      });
    }
    return;
  }

  const patch: SyncedUiStatePatchV1 = {
    agentViewModes: { [cleanKey]: surfaceMode },
    ...(shouldUpdateDefault ? { defaultAgentViewMode: surfaceMode } : {}),
    updatedAt: nowMs,
  };
  const nextState = mergeSyncedUiState(prev.state, patch, { nowMs, bumpRev: false });
  writePersistedSyncedUiState(nextState);
  syncedUiStateStore.set({
    ...prev,
    state: nextState,
    remoteChangedAgentModeKeys: nextPendingRemoteKeys,
    localLastInteractionAt: Math.max(prev.localLastInteractionAt, nowMs),
    pendingRemoteFocus: null,
  });
  scheduleOutboundPatch(patch);
}

/** Records a user-initiated focus position change (workbench mode, active agent, space, or assistant section). */
export function recordLocalFocusPosition(
  focus: {
    workbenchMode?: SyncedWorkbenchMode;
    selectedAgentKey?: string | null;
    selectedSpaceKey?: string | null;
    assistantSection?: SyncedAssistantSection;
  },
  opts?: { nowMs?: number },
): void {
  if (suppressOutboundDepth > 0) return;
  const nowMs = opts?.nowMs ?? Date.now();
  const prev = syncedUiStateStore.get();
  const cur = prev.state.lastFocus;
  const nextFocus: SyncedFocusPositionV1 = {
    ...(cur ?? {}),
    ...(focus.workbenchMode !== undefined ? { workbenchMode: focus.workbenchMode } : {}),
    ...(focus.selectedAgentKey !== undefined ? { selectedAgentKey: focus.selectedAgentKey } : {}),
    ...(focus.selectedSpaceKey !== undefined ? { selectedSpaceKey: focus.selectedSpaceKey } : {}),
    ...(focus.assistantSection !== undefined ? { assistantSection: focus.assistantSection } : {}),
    updatedAt: nowMs,
    ...(currentDeviceId() ? { sourceDeviceId: currentDeviceId() } : {}),
  };

  const unchanged =
    Boolean(cur) &&
    cur?.workbenchMode === nextFocus.workbenchMode &&
    cur?.selectedAgentKey === nextFocus.selectedAgentKey &&
    cur?.selectedSpaceKey === nextFocus.selectedSpaceKey &&
    cur?.assistantSection === nextFocus.assistantSection;

  if (unchanged) {
    if (nowMs > prev.localLastInteractionAt || prev.pendingRemoteFocus !== null) {
      syncedUiStateStore.set({
        ...prev,
        localLastInteractionAt: Math.max(prev.localLastInteractionAt, nowMs),
        pendingRemoteFocus: null,
      });
    }
    return;
  }

  const patch: SyncedUiStatePatchV1 = {
    lastFocus: nextFocus,
    updatedAt: nowMs,
  };
  const nextState = mergeSyncedUiState(prev.state, patch, {
    nowMs,
    sourceDeviceId: nextFocus.sourceDeviceId,
    bumpRev: false,
  });
  writePersistedSyncedUiState(nextState);
  syncedUiStateStore.set({
    ...prev,
    state: nextState,
    localLastInteractionAt: Math.max(prev.localLastInteractionAt, nowMs),
    pendingRemoteFocus: null,
  });
  scheduleOutboundPatch(patch);
}

/**
 * Deterministically acknowledges the provided quota alert windows at their current severity tier,
 * persisting locally and pushing `PATCH /v1/ui-state` so reloads and other devices never re-alert.
 */
export function recordLocalQuotaAlertAcks(
  alerts: readonly Pick<QuotaAlertItem, "providerKey" | "windowLabel" | "resetAt" | "severity">[],
  opts?: { flush?: boolean; nowMs?: number },
): boolean {
  if (!alerts.length) return false;
  const prev = syncedUiStateStore.get();
  const { next, added, changed } = acknowledgeQuotaAlertMap(prev.state.acknowledgedQuotaAlerts, alerts);
  if (!changed) return false;
  const nowMs = opts?.nowMs ?? Date.now();
  const nextState: SyncedUiStateV1 = {
    ...prev.state,
    acknowledgedQuotaAlerts: next,
    updatedAt: Math.max(prev.state.updatedAt, nowMs),
  };
  writePersistedSyncedUiState(nextState);
  syncedUiStateStore.set({
    ...prev,
    state: nextState,
  });
  scheduleOutboundPatch({ acknowledgedQuotaAlerts: added, updatedAt: nowMs }, Boolean(opts?.flush));
  return true;
}

/**
 * Resolves the effective Desktop pane mode (`"chat" | "term"`) for an agent using synced
 * cross-device preferences:
 * 1. Non-chat-capable agents (plain shells) always stay `"term"`.
 * 2. Explicit synced per-agent override (`agentViewModes[agentKey]`) wins across devices.
 * 3. Explicit tab mode if provided.
 * 4. Synced global preference (`defaultAgentViewMode`).
 * 5. Fallback (`fallbackMode`, default `"term"`).
 */
export function resolveSyncedAgentPaneMode(
  agentKey: string | undefined,
  canChat: boolean,
  explicitTabMode?: "chat" | "term",
  fallbackMode: "chat" | "term" = "term",
): "chat" | "term" {
  if (!canChat) return "term";
  if (agentKey) {
    const ephemeral = getLocalEphemeralAgentViewMode(agentKey);
    if (ephemeral) return ephemeral;
  }
  const uiState = syncedUiStateStore.get().state;
  if (agentKey && uiState.agentViewModes?.[agentKey]) {
    return surfaceModeToPaneMode(uiState.agentViewModes[agentKey]!);
  }
  if (explicitTabMode) return explicitTabMode;
  if (uiState.defaultAgentViewMode) {
    return surfaceModeToPaneMode(uiState.defaultAgentViewMode);
  }
  return fallbackMode;
}

/** Reads current acknowledged quota alert map synchronously. */
export function getAcknowledgedQuotaAlerts(): SyncedQuotaAlertAckV1 {
  return syncedUiStateStore.get().state.acknowledgedQuotaAlerts ?? {};
}

/** Resets synced UI state store, timers, and transport state (intended for unit/regression tests). */
export function clearSyncedUiStateForTest(): void {
  clearDebounceTimer();
  pendingOutboundPatch = null;
  inflightFlush = null;
  lastServerRev = -1;
  unsupportedServerUrl = null;
  suppressOutboundDepth = 0;
  clearLocalEphemeralAgentViewMode();
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(SYNCED_UI_STATE_STORAGE_KEY);
    }
  } catch {
    // ignore
  }
  syncedUiStateStore.set({
    state: createEmptySyncedUiState(),
    serverSynced: false,
    remoteHydrationSeq: 0,
    remoteChangedAgentModeKeys: [],
    localLastInteractionAt: 0,
    pendingRemoteFocus: null,
  });
}
