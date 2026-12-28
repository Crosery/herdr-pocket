/**
 * Cross-device UI state synchronization store for Expo Mobile (Android & iOS):
 * - Syncs ChatUI / Terminal view mode (`defaultAgentViewMode`, per-agent `agentViewModes`).
 * - Syncs last user focus position (`workbenchMode`, `selectedAgentKey`, `selectedSpaceKey`, `assistantSection`).
 * - Syncs deterministic seen-once quota alert acknowledgments (`acknowledgedQuotaAlerts`).
 * - Debounces outbound `PATCH /v1/ui-state` mutations (zero polling loops, zero redundant writes).
 */

import { create } from "zustand";
import { createJSONStorage, persist, type StateStorage } from "zustand/middleware";
import {
  acknowledgeQuotaAlertMap,
  createEmptySyncedUiState,
  mergeSyncedUiState,
  mergeSyncedUiStatePatch,
  sanitizeSyncedUiState,
  shouldApplyRemoteFocus,
  type AgentSurfaceMode,
  type QuotaAlertItem,
  type SyncedAssistantSection,
  type SyncedFocusPositionV1,
  type SyncedQuotaAlertAckV1,
  type SyncedUiStatePatchV1,
  type SyncedUiStateV1,
  type SyncedWorkbenchMode,
} from "@herdr-pocket/protocol";
import * as storeModule from "./store";

const fallbackMemoryStorage: StateStorage = (() => {
  const entries = new Map<string, string>();
  return {
    getItem: (name) => entries.get(name) ?? null,
    setItem: (name, value) => {
      entries.set(name, value);
    },
    removeItem: (name) => {
      entries.delete(name);
    },
  };
})();

/**
 * Resolve persisted storage without a hard named ESM binding to `./store`'s
 * `safeAsyncStorage` so minimal store test mocks stay link-compatible while
 * real builds use AsyncStorage directly.
 */
function resolveMobileSyncedUiStorage(): StateStorage {
  const candidate = (storeModule as { safeAsyncStorage?: StateStorage }).safeAsyncStorage;
  if (
    candidate &&
    typeof candidate.getItem === "function" &&
    typeof candidate.setItem === "function" &&
    typeof candidate.removeItem === "function"
  ) {
    return candidate;
  }
  return fallbackMemoryStorage;
}

/** Debounce delay (ms) coalescing rapid mobile view/focus changes into one `PATCH /v1/ui-state`. */
export const MOBILE_UI_STATE_SYNC_DEBOUNCE_MS = 280;
/** Timeout (ms) for `/v1/ui-state` HTTP calls on mobile. */
export const MOBILE_UI_STATE_SYNC_TIMEOUT_MS = 8_000;

export interface MobileUiStateSyncTransport {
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

export interface MobileSyncedUiStateStore {
  state: SyncedUiStateV1;
  serverSynced: boolean;
  remoteHydrationSeq: number;
  localLastInteractionAt: number;
  /** Optional manual handoff hint only. This is data, never a navigation command. */
  pendingRemoteFocus: SyncedFocusPositionV1 | null;
}

export const useSyncedUiState = create<MobileSyncedUiStateStore>()(
  persist(
    (): MobileSyncedUiStateStore => ({
      state: createEmptySyncedUiState(),
      serverSynced: false,
      remoteHydrationSeq: 0,
      localLastInteractionAt: 0,
      pendingRemoteFocus: null,
    }),
    {
      name: "herdr-pocket.synced-ui-state",
      storage: createJSONStorage(() => resolveMobileSyncedUiStorage()),
      partialize: ({ state }) => ({ state }),
      merge: (persisted, current) => {
        const rec = persisted as Partial<MobileSyncedUiStateStore> | undefined;
        return {
          ...current,
          state: sanitizeSyncedUiState(rec?.state),
        };
      },
    },
  ),
);

let transport: MobileUiStateSyncTransport | null = null;
let pendingOutboundPatch: SyncedUiStatePatchV1 | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let inflightFlush: Promise<void> | null = null;
let lastServerRev = -1;
let unsupportedServerUrl: string | null = null;

export function setMobileUiStateSyncTransport(next: MobileUiStateSyncTransport | null): void {
  transport = next;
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

export async function flushMobilePendingUiStatePatch(): Promise<void> {
  clearDebounceTimer();
  if (!pendingOutboundPatch) return;
  if (inflightFlush) {
    await inflightFlush;
    if (pendingOutboundPatch) {
      await flushMobilePendingUiStatePatch();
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
        MOBILE_UI_STATE_SYNC_TIMEOUT_MS,
      );
      if (updated) {
        applyMobileRemoteUiState(updated, { fromSelfPatchResponse: true });
      }
    } catch (err) {
      if (isNotFoundError(err)) {
        unsupportedServerUrl = server;
      }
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
    void flushMobilePendingUiStatePatch();
    return;
  }
  clearDebounceTimer();
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    void flushMobilePendingUiStatePatch();
  }, MOBILE_UI_STATE_SYNC_DEBOUNCE_MS);
  if (
    typeof debounceTimer === "object" &&
    debounceTimer !== null &&
    "unref" in debounceTimer &&
    typeof (debounceTimer as { unref?: () => void }).unref === "function"
  ) {
    (debounceTimer as { unref: () => void }).unref();
  }
}

function currentDeviceId(): string | undefined {
  const fromTransport = transport?.getAuth().deviceId;
  if (fromTransport) return fromTransport;
  const settingsStore = (
    storeModule as { useSettings?: { getState?: () => { deviceId?: string | null } } }
  ).useSettings;
  return settingsStore?.getState?.().deviceId ?? undefined;
}

export function resetMobileUiStateSyncSession(): void {
  clearDebounceTimer();
  pendingOutboundPatch = null;
  lastServerRev = -1;
  unsupportedServerUrl = null;
  useSyncedUiState.setState({
    serverSynced: false,
    pendingRemoteFocus: null,
  });
}

export function applyMobileRemoteUiState(
  raw: SyncedUiStateV1 | null | undefined,
  opts?: { fromSelfPatchResponse?: boolean; selfDeviceId?: string | null },
): SyncedUiStateV1 {
  const remote = sanitizeSyncedUiState(raw);
  if (remote.rev > 0 && remote.rev < lastServerRev) {
    return useSyncedUiState.getState().state;
  }
  if (remote.rev > lastServerRev) {
    lastServerRev = remote.rev;
  }

  const prev = useSyncedUiState.getState();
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

  const selfId = opts?.selfDeviceId !== undefined ? opts.selfDeviceId : currentDeviceId();
  const offerHandoff =
    !opts?.fromSelfPatchResponse &&
    shouldApplyRemoteFocus(prev.localLastInteractionAt, remote.lastFocus, selfId);

  useSyncedUiState.setState({
    state: merged,
    serverSynced: true,
    remoteHydrationSeq: opts?.fromSelfPatchResponse
      ? prev.remoteHydrationSeq
      : prev.remoteHydrationSeq + 1,
    pendingRemoteFocus: opts?.fromSelfPatchResponse ? prev.pendingRemoteFocus : offerHandoff ? remote.lastFocus ?? null : null,
  });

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

export async function hydrateMobileServerUiStateFallback(): Promise<void> {
  const activeTransport = transport;
  if (!activeTransport) return;
  const { server, token } = activeTransport.getAuth();
  if (!server || !token || activeTransport.isMockServer(server) || unsupportedServerUrl === server) {
    useSyncedUiState.setState({ serverSynced: true });
    return;
  }
  try {
    const uiState = await activeTransport.fetchUiState(
      server,
      token,
      MOBILE_UI_STATE_SYNC_TIMEOUT_MS,
    );
    if (activeTransport.getAuth().server !== server) return;
    if (uiState) {
      applyMobileRemoteUiState(uiState);
    } else {
      useSyncedUiState.setState({ serverSynced: true });
    }
  } catch (err) {
    if (activeTransport.getAuth().server !== server) return;
    if (isNotFoundError(err)) {
      unsupportedServerUrl = server;
    }
    useSyncedUiState.setState({ serverSynced: true });
  }
}

export function clearMobilePendingRemoteFocus(): void {
  if (useSyncedUiState.getState().pendingRemoteFocus) {
    useSyncedUiState.setState({ pendingRemoteFocus: null });
  }
}

export function recordMobileAgentViewMode(
  agentKey: string,
  mode: AgentSurfaceMode,
  opts?: { isShell?: boolean; nowMs?: number; updateDefault?: boolean },
): void {
  const cleanKey = agentKey.trim();
  if (!cleanKey) return;
  const nowMs = opts?.nowMs ?? Date.now();
  const shouldUpdateDefault = opts?.updateDefault ?? !opts?.isShell;
  const prev = useSyncedUiState.getState();
  if (
    prev.state.agentViewModes?.[cleanKey] === mode &&
    (!shouldUpdateDefault || prev.state.defaultAgentViewMode === mode)
  ) {
    return;
  }
  const patch: SyncedUiStatePatchV1 = {
    agentViewModes: { [cleanKey]: mode },
    ...(shouldUpdateDefault ? { defaultAgentViewMode: mode } : {}),
    updatedAt: nowMs,
  };
  const nextState = mergeSyncedUiState(prev.state, patch, { nowMs, bumpRev: false });
  useSyncedUiState.setState({
    state: nextState,
    localLastInteractionAt: Math.max(prev.localLastInteractionAt, nowMs),
    pendingRemoteFocus: null,
  });
  scheduleOutboundPatch(patch);
}

export function recordMobileFocusPosition(
  focus: {
    workbenchMode?: SyncedWorkbenchMode;
    selectedAgentKey?: string | null;
    selectedSpaceKey?: string | null;
    assistantSection?: SyncedAssistantSection;
  },
  opts?: { nowMs?: number },
): void {
  const nowMs = opts?.nowMs ?? Date.now();
  const prev = useSyncedUiState.getState();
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
    useSyncedUiState.setState({
      localLastInteractionAt: Math.max(prev.localLastInteractionAt, nowMs),
      pendingRemoteFocus: null,
    });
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
  useSyncedUiState.setState({
    state: nextState,
    localLastInteractionAt: Math.max(prev.localLastInteractionAt, nowMs),
    pendingRemoteFocus: null,
  });
  scheduleOutboundPatch(patch);
}

export function acknowledgeMobileQuotaAlerts(
  alerts: readonly Pick<QuotaAlertItem, "providerKey" | "windowLabel" | "resetAt" | "severity">[],
  opts?: { flush?: boolean; nowMs?: number },
): boolean {
  if (!alerts.length) return false;
  const prev = useSyncedUiState.getState();
  const { next, added, changed } = acknowledgeQuotaAlertMap(prev.state.acknowledgedQuotaAlerts, alerts);
  if (!changed) return false;
  const nowMs = opts?.nowMs ?? Date.now();
  useSyncedUiState.setState({
    state: {
      ...prev.state,
      acknowledgedQuotaAlerts: next,
      updatedAt: Math.max(prev.state.updatedAt, nowMs),
    },
  });
  scheduleOutboundPatch({ acknowledgedQuotaAlerts: added, updatedAt: nowMs }, opts?.flush ?? true);
  return true;
}

export function resolveMobileAgentSurfaceMode(
  agentKey: string,
  chatAllowed: boolean,
  explicitInitialTab?: "chat" | "terminal" | "files" | "subs" | "info",
): "chat" | "terminal" | "files" | "subs" | "info" {
  if (!chatAllowed) {
    return explicitInitialTab && explicitInitialTab !== "chat" ? explicitInitialTab : "terminal";
  }
  if (explicitInitialTab && explicitInitialTab !== "chat" && explicitInitialTab !== "terminal") {
    return explicitInitialTab;
  }
  const uiState = useSyncedUiState.getState().state;
  const synced = uiState.agentViewModes?.[agentKey] ?? uiState.defaultAgentViewMode;
  if (synced) return synced;
  return explicitInitialTab ?? "chat";
}

export function clearMobileSyncedUiStateForTest(): void {
  clearDebounceTimer();
  pendingOutboundPatch = null;
  inflightFlush = null;
  lastServerRev = -1;
  unsupportedServerUrl = null;
  useSyncedUiState.setState({
    state: createEmptySyncedUiState(),
    serverSynced: false,
    remoteHydrationSeq: 0,
    localLastInteractionAt: 0,
    pendingRemoteFocus: null,
  });
}
