/**
 * Mobile Reconnect (`1006` / `welcome`) & Foreground Resume (`AppState -> active`) Full-Sync Bus.
 *
 * Pure zero-RN module coordinating immediate full state resynchronization whenever iOS/Android
 * recovers from background suspension or WebSocket `1006` close:
 * - Clears stale watermarks (`ETag`, `session.events` SWR cache) on disconnect/reconnect.
 * - Notifies registered subscribers (React Query cache invalidation for `spaces.list`,
 *   `session.events`, `session.children`, `host.quotas`, `accounts.list`, tasks/reminders,
 *   assistant state, unified memories, and active host agent reconciliation).
 * - Coalesces same-tick bursts and tracks monotonic `syncEpoch` for deterministic tests.
 */

export type MobileFullSyncReason = "welcome_reconnect" | "foreground_resume";

export interface MobileFullSyncEvent {
  reason: MobileFullSyncReason;
  epoch: number;
  clearStaleCaches: boolean;
  at: number;
}

export type MobileFullSyncListener = (event: MobileFullSyncEvent) => void;

/** React Query key prefixes invalidated on full reconnect / foreground resume sync. */
export const MOBILE_RECONNECT_INVALIDATE_QUERY_KEYS: readonly (readonly string[])[] = [
  ["spaces.list"],
  ["session.events"],
  ["session.children"],
  ["host.quotas"],
  ["host.usage"],
  ["accounts.list"],
  ["agent.models"],
  ["agent.runtime"],
];

export interface MobileReconnectSyncController {
  onFullSync: (listener: MobileFullSyncListener) => () => void;
  triggerFullSync: (reason: MobileFullSyncReason, opts?: { clearStaleCaches?: boolean }) => MobileFullSyncEvent;
  getSyncEpoch: () => number;
  getLastEvent: () => MobileFullSyncEvent | null;
  reset: () => void;
}

export function createMobileReconnectSyncController(
  now: () => number = () => Date.now(),
): MobileReconnectSyncController {
  const listeners = new Set<MobileFullSyncListener>();
  let epoch = 0;
  let lastEvent: MobileFullSyncEvent | null = null;

  return {
    onFullSync(listener: MobileFullSyncListener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    triggerFullSync(reason: MobileFullSyncReason, opts?: { clearStaleCaches?: boolean }): MobileFullSyncEvent {
      epoch += 1;
      const event: MobileFullSyncEvent = {
        reason,
        epoch,
        clearStaleCaches: opts?.clearStaleCaches ?? true,
        at: now(),
      };
      lastEvent = event;
      for (const fn of [...listeners]) {
        try {
          fn(event);
        } catch {
          // Isolate subscriber errors so every state domain still resyncs cleanly.
        }
      }
      return event;
    },
    getSyncEpoch: () => epoch,
    getLastEvent: () => lastEvent,
    reset() {
      epoch = 0;
      lastEvent = null;
    },
  };
}

export const mobileReconnectSync = createMobileReconnectSyncController();

export function onMobileFullSync(listener: MobileFullSyncListener): () => void {
  return mobileReconnectSync.onFullSync(listener);
}

export function triggerMobileFullSync(
  reason: MobileFullSyncReason,
  opts?: { clearStaleCaches?: boolean },
): MobileFullSyncEvent {
  return mobileReconnectSync.triggerFullSync(reason, opts);
}

/**
 * Coordinates the full foreground/reconnect state sweep invoked from `SocketLink`:
 * clears stale ETag / session-event watermarks, triggers QueryClient invalidations,
 * refreshes assistant/workspace/config, resyncs open session streams, and reconciles
 * devices & live agents when recovering on a surviving socket.
 */
export function runMobileSocketFullSync(deps: {
  reason: MobileFullSyncReason;
  isClosed: () => boolean;
  clearWatermarks: () => void;
  refreshAssistantAndConfig: () => void;
  refreshDevices: () => void;
  resyncSessionStreams: () => void;
  refreshOnlineHostAgents: () => void;
}): MobileFullSyncEvent {
  deps.clearWatermarks();
  const ev = triggerMobileFullSync(deps.reason, { clearStaleCaches: true });
  if (deps.reason === "foreground_resume" && !deps.isClosed()) {
    deps.refreshAssistantAndConfig();
    deps.refreshDevices();
    deps.resyncSessionStreams();
    deps.refreshOnlineHostAgents();
  }
  return ev;
}
