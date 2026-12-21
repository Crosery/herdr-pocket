/**
 * Pure foreground reconnect & weak-network priority isolation state machine for Mobile clients.
 *
 * Responsibilities:
 * 1. Immediate foreground recovery on `AppState -> "active"`:
 *    - If the socket is closed, closing, missing, or stuck in `CONNECTING` from before leaving
 *      the foreground (tracked via monotonic `foregroundEpoch`, zero guessed causality windows),
 *      trigger immediate reconnect with an anti-storm cooldown guard.
 *    - If the socket still claims `OPEN`, trigger a fast liveness probe (`FOREGROUND_RESUME_PROBE_TIMEOUT_MS`)
 *      so half-open dead cellular sockets recover in ~1.5s instead of waiting 18s for 2x9s heartbeats
 *      or hitting `1006` on the user's next message send.
 * 2. Weak-network priority isolation:
 *    - During foreground recovery (`probing` / `stabilizing`) and while an assistant turn is actively
 *      sending, busy, or streaming, gracefully defer non-critical background probes (`direct.offer`,
 *      `webrtc.offer`, `host.metrics`) so assistant frames own the link first.
 *    - Once recovery stabilizes and assistant streaming completes, listeners wake automatically to
 *      resume deferred probes without dropping them permanently.
 *
 * Zero React Native imports so Node unit and chaos stress tests run directly against this module.
 */

/** Fast foreground liveness probe deadline (ms) to catch half-open cellular sockets after app resume. */
export const FOREGROUND_RESUME_PROBE_TIMEOUT_MS = 1_500;

/** Post-resume stabilization hold (ms) giving assistant hydration/send first priority over background probes. */
export const FOREGROUND_RECOVERY_DEFER_MS = 1_500;

/** Anti-storm cooldown floor (ms) coalescing rapid OS background/active flapping into bounded reconnects. */
export const FOREGROUND_RECONNECT_COOLDOWN_MS = 400;

/** Brief post-turn drain grace (ms) after assistant finishes streaming before resuming speculative probes. */
export const ASSISTANT_PRIORITY_RELEASE_GRACE_MS = 300;

/** Non-critical background probe RPC methods that yield bandwidth during recovery & assistant turns. */
export const BACKGROUND_PROBE_RPC_METHODS: ReadonlySet<string> = new Set([
  "direct.offer",
  "webrtc.offer",
  "host.metrics",
]);

/** Standard WebSocket readyState numeric constants (mirrors DOM / React Native WebSocket). */
export const SOCKET_READY_STATE = {
  CONNECTING: 0,
  OPEN: 1,
  CLOSING: 2,
  CLOSED: 3,
} as const;

export type MobileAppLifecycleState = "active" | "background" | "inactive" | (string & {});
export type MobileSocketReadyState = 0 | 1 | 2 | 3 | null;
export type MobileRecoveryPhase = "idle" | "probing" | "stabilizing" | "ready";
export type MobileBackgroundProbeKind = "direct" | "direct.offer" | "webrtc.offer" | "host.metrics";

export type MobileForegroundResumeAction =
  | { kind: "ignore" }
  | { kind: "suspend" }
  | { kind: "probe_fast"; timeoutMs: number }
  | { kind: "reconnect_now" }
  | { kind: "defer_reconnect"; delayMs: number };

export interface MobileLinkPrioritySnapshot {
  appState: "active" | "background" | "inactive";
  foregroundEpoch: number;
  socketOpenedEpoch: number;
  recoveryPhase: MobileRecoveryPhase;
  assistantPendingSends: number;
  assistantBusy: boolean;
  assistantStreaming: boolean;
  assistantGraceActive: boolean;
  assistantPriorityActive: boolean;
  deferringBackgroundProbes: boolean;
}

export interface MobileLinkPriorityOptions {
  now?: () => number;
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
  foregroundProbeTimeoutMs?: number;
  foregroundRecoveryDeferMs?: number;
  foregroundReconnectCooldownMs?: number;
  assistantReleaseGraceMs?: number;
}

export interface MobileLinkPriorityController {
  onAppStateChange: (
    nextState: MobileAppLifecycleState,
    socketReadyState: MobileSocketReadyState,
  ) => MobileForegroundResumeAction;
  onSocketConnecting: () => void;
  onSocketOpen: () => void;
  onSocketWelcome: () => void;
  onInboundActivity: () => void;
  onSocketClose: () => void;
  noteReconnectDispatched: () => void;
  setAssistantActivity: (patch: {
    pendingSendCount?: number;
    busy?: boolean;
    streaming?: boolean;
  }) => void;
  isAssistantPriorityActive: () => boolean;
  shouldDeferBackgroundProbe: (kind: MobileBackgroundProbeKind) => boolean;
  shouldDeferRpcMethod: (method: string) => boolean;
  getSnapshot: () => MobileLinkPrioritySnapshot;
  subscribe: (listener: (snapshot: MobileLinkPrioritySnapshot) => void) => () => void;
  reset: () => void;
  dispose: () => void;
}

function normalizeLifecycleState(raw: MobileAppLifecycleState): "active" | "background" | "inactive" {
  if (raw === "active") return "active";
  if (raw === "inactive") return "inactive";
  return "background";
}

export function createMobileLinkPriorityController(
  opts: MobileLinkPriorityOptions = {},
): MobileLinkPriorityController {
  const now = opts.now ?? Date.now;
  const setTimer = opts.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimeoutFn ?? ((id) => clearTimeout(id));
  const probeTimeoutMs = Math.max(250, opts.foregroundProbeTimeoutMs ?? FOREGROUND_RESUME_PROBE_TIMEOUT_MS);
  const recoveryDeferMs = Math.max(0, opts.foregroundRecoveryDeferMs ?? FOREGROUND_RECOVERY_DEFER_MS);
  const reconnectCooldownMs = Math.max(0, opts.foregroundReconnectCooldownMs ?? FOREGROUND_RECONNECT_COOLDOWN_MS);
  const assistantGraceMs = Math.max(0, opts.assistantReleaseGraceMs ?? ASSISTANT_PRIORITY_RELEASE_GRACE_MS);

  let appState: "active" | "background" | "inactive" = "active";
  let foregroundEpoch = 0;
  let socketOpenedEpoch = -1;
  let recoveryPhase: MobileRecoveryPhase = "ready";
  let assistantPendingSends = 0;
  let assistantBusy = false;
  let assistantStreaming = false;
  let assistantGraceActive = false;
  let lastReconnectAtMs = -Infinity;

  let stabilizeTimer: ReturnType<typeof setTimeout> | null = null;
  let assistantGraceTimer: ReturnType<typeof setTimeout> | null = null;
  const listeners = new Set<(snapshot: MobileLinkPrioritySnapshot) => void>();

  const scheduleTimer = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const id = setTimer(fn, ms);
    if (!opts.setTimeoutFn && id && typeof id === "object" && "unref" in id && typeof (id as { unref?: unknown }).unref === "function") {
      (id as { unref: () => void }).unref();
    }
    return id;
  };
  const clearStabilizeTimer = () => {
    if (stabilizeTimer !== null) {
      clearTimer(stabilizeTimer);
      stabilizeTimer = null;
    }
  };

  const clearAssistantGraceTimer = () => {
    if (assistantGraceTimer !== null) {
      clearTimer(assistantGraceTimer);
      assistantGraceTimer = null;
    }
  };

  const isAssistantCoreActive = () => assistantPendingSends > 0 || assistantBusy || assistantStreaming;

  const isAssistantPriorityActive = () => isAssistantCoreActive() || assistantGraceActive;

  const isDeferring = () =>
    appState !== "active" ||
    recoveryPhase === "probing" ||
    recoveryPhase === "stabilizing" ||
    isAssistantPriorityActive();

  const getSnapshot = (): MobileLinkPrioritySnapshot => ({
    appState,
    foregroundEpoch,
    socketOpenedEpoch,
    recoveryPhase,
    assistantPendingSends,
    assistantBusy,
    assistantStreaming,
    assistantGraceActive,
    assistantPriorityActive: isAssistantPriorityActive(),
    deferringBackgroundProbes: isDeferring(),
  });

  const emit = () => {
    if (listeners.size === 0) return;
    const snap = getSnapshot();
    for (const fn of [...listeners]) {
      try {
        fn(snap);
      } catch {
        // Isolate listener failures so priority state transitions never break.
      }
    }
  };

  const enterStabilizing = () => {
    clearStabilizeTimer();
    if (appState !== "active") {
      recoveryPhase = "idle";
      return;
    }
    if (recoveryDeferMs <= 0) {
      recoveryPhase = "ready";
      emit();
      return;
    }
    recoveryPhase = "stabilizing";
    emit();
    stabilizeTimer = scheduleTimer(() => {
      stabilizeTimer = null;
      if (appState !== "active") return;
      if (recoveryPhase === "stabilizing") {
        recoveryPhase = "ready";
        emit();
      }
    }, recoveryDeferMs);
  };

  const onSocketConnecting = () => {
    socketOpenedEpoch = foregroundEpoch;
    clearStabilizeTimer();
    // Only mark as probing when already recovering from suspension/disconnect; keep initial cold-start ready.
    if (recoveryPhase !== "ready") {
      const prevDefer = isDeferring();
      const prevPhase = recoveryPhase;
      recoveryPhase = appState === "active" ? "probing" : "idle";
      if (prevDefer !== isDeferring() || prevPhase !== recoveryPhase) emit();
    }
  };

  const onSocketOpen = () => {
    socketOpenedEpoch = foregroundEpoch;
    // A freshly opened socket resets the reconnect storm cooldown so a subsequent real drop recovers immediately.
    lastReconnectAtMs = -Infinity;
  };

  const onSocketWelcome = () => {
    if (appState !== "active") return;
    enterStabilizing();
  };

  const onInboundActivity = () => {
    if (appState !== "active") return;
    if (recoveryPhase === "probing") {
      enterStabilizing();
    }
  };

  const onSocketClose = () => {
    clearStabilizeTimer();
    const prevDefer = isDeferring();
    const prevPhase = recoveryPhase;
    recoveryPhase = appState === "active" ? "probing" : "idle";
    if (prevDefer !== isDeferring() || prevPhase !== recoveryPhase) emit();
  };

  const noteReconnectDispatched = () => {
    lastReconnectAtMs = now();
  };

  const onAppStateChange = (
    rawNext: MobileAppLifecycleState,
    socketReadyState: MobileSocketReadyState,
  ): MobileForegroundResumeAction => {
    const next = normalizeLifecycleState(rawNext);
    if (next !== "active") {
      const wasActive = appState === "active";
      if (wasActive) {
        foregroundEpoch += 1;
      }
      appState = next;
      clearStabilizeTimer();
      recoveryPhase = "idle";
      if (wasActive) emit();
      return { kind: "suspend" };
    }

    const isDisconnected =
      socketReadyState === null ||
      socketReadyState === SOCKET_READY_STATE.CLOSING ||
      socketReadyState === SOCKET_READY_STATE.CLOSED;

    if (appState === "active" && !isDisconnected) {
      return { kind: "ignore" };
    }

    const wasBackgroundOrInactive = appState !== "active";
    appState = "active";
    foregroundEpoch += 1;
    clearStabilizeTimer();
    recoveryPhase = "probing";
    emit();

    // A socket reporting OPEN after background sleep may be half-open dead on 4G/5G:
    // probe immediately with a short deadline instead of waiting for 2x9s heartbeat misses.
    if (wasBackgroundOrInactive && socketReadyState === SOCKET_READY_STATE.OPEN) {
      return { kind: "probe_fast", timeoutMs: probeTimeoutMs };
    }

    // Closed, closing, missing, or a CONNECTING handshake frozen from an earlier foreground epoch:
    // reconnect immediately, coalesced by cooldown so rapid background/active flapping cannot storm.
    const isStaleConnecting =
      socketReadyState === SOCKET_READY_STATE.CONNECTING && socketOpenedEpoch < foregroundEpoch;
    const needsReconnect = isDisconnected || isStaleConnecting;

    if (!needsReconnect) {
      return { kind: "ignore" };
    }

    const elapsed = now() - lastReconnectAtMs;
    if (reconnectCooldownMs > 0 && elapsed < reconnectCooldownMs) {
      return { kind: "defer_reconnect", delayMs: Math.max(1, Math.ceil(reconnectCooldownMs - elapsed)) };
    }
    lastReconnectAtMs = now();
    return { kind: "reconnect_now" };
  };

  const setAssistantActivity = (patch: {
    pendingSendCount?: number;
    busy?: boolean;
    streaming?: boolean;
  }) => {
    const wasPriority = isAssistantPriorityActive();
    const wasCore = isAssistantCoreActive();

    if (patch.pendingSendCount !== undefined) {
      assistantPendingSends = Math.max(0, Math.trunc(patch.pendingSendCount));
    }
    if (patch.busy !== undefined) {
      assistantBusy = Boolean(patch.busy);
    }
    if (patch.streaming !== undefined) {
      assistantStreaming = Boolean(patch.streaming);
    }

    const isCoreNow = isAssistantCoreActive();
    if (isCoreNow) {
      clearAssistantGraceTimer();
      assistantGraceActive = false;
      if (!wasPriority) emit();
      return;
    }

    if (wasCore && !isCoreNow) {
      clearAssistantGraceTimer();
      if (assistantGraceMs > 0) {
        assistantGraceActive = true;
        assistantGraceTimer = scheduleTimer(() => {
          assistantGraceTimer = null;
          if (!assistantGraceActive) return;
          assistantGraceActive = false;
          emit();
        }, assistantGraceMs);
        if (!wasPriority) emit();
      } else {
        assistantGraceActive = false;
        if (wasPriority) emit();
      }
      return;
    }

    if (wasPriority !== isAssistantPriorityActive()) {
      emit();
    }
  };

  const shouldDeferBackgroundProbe = (_kind: MobileBackgroundProbeKind): boolean => isDeferring();

  const shouldDeferRpcMethod = (method: string): boolean =>
    BACKGROUND_PROBE_RPC_METHODS.has(method) && isDeferring();

  const subscribe = (listener: (snapshot: MobileLinkPrioritySnapshot) => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const reset = () => {
    clearStabilizeTimer();
    clearAssistantGraceTimer();
    appState = "active";
    foregroundEpoch = 0;
    socketOpenedEpoch = -1;
    recoveryPhase = "ready";
    assistantPendingSends = 0;
    assistantBusy = false;
    assistantStreaming = false;
    assistantGraceActive = false;
    lastReconnectAtMs = -Infinity;
    emit();
  };

  const dispose = () => {
    clearStabilizeTimer();
    clearAssistantGraceTimer();
    listeners.clear();
  };

  return {
    onAppStateChange,
    onSocketConnecting,
    onSocketOpen,
    onSocketWelcome,
    onInboundActivity,
    onSocketClose,
    noteReconnectDispatched,
    setAssistantActivity,
    isAssistantPriorityActive,
    shouldDeferBackgroundProbe,
    shouldDeferRpcMethod,
    getSnapshot,
    subscribe,
    reset,
    dispose,
  };
}

/** Shared singleton coordinating Mobile foreground recovery and assistant link priority. */
export const mobileLinkPriority: MobileLinkPriorityController = createMobileLinkPriorityController();
