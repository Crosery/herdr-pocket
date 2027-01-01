/**
 * Pure state machine governing live `session` stream health transitions across
 * `stale`, `alive`, `session_replace`, `session_cleared`, and event frames.
 *
 * Ensures transient Uniflo grace pauses (`stale`) actually drop `live` to `false`
 * so RPC fallback polling activates immediately without wiping rendered rows or
 * flashing a fake clear notice, and cleanly recover back to `live` on `alive` or
 * `session_replace`.
 */

export interface SessionStreamHealthState {
  live: boolean;
  stale: boolean;
  staleMessage: string | null;
  lastStreamEventAt: number;
  hadOpen: boolean;
}

export type SessionStreamHealthAction =
  | "ignore"
  | "enter_stale_fallback"
  | "recovered_live"
  | "replace"
  | "cleared"
  | "event";

export interface SessionStreamHealthTransition {
  next: SessionStreamHealthState;
  action: SessionStreamHealthAction;
  /** True when the caller should issue a delta `session.events` RPC catch-up immediately. */
  triggerCatchup: boolean;
  /** True when the frame should refresh `lastStreamEventAt`. */
  refreshEventClock: boolean;
}

export function createSessionStreamHealthState(): SessionStreamHealthState {
  return {
    live: false,
    stale: false,
    staleMessage: null,
    lastStreamEventAt: 0,
    hadOpen: false,
  };
}

export function applySessionStreamFrameHealth(
  state: SessionStreamHealthState,
  frame: { kind?: unknown; message?: unknown } | null | undefined,
  nowMs = Date.now(),
): SessionStreamHealthTransition {
  if (!frame || typeof frame !== "object") {
    return { next: state, action: "ignore", triggerCatchup: false, refreshEventClock: false };
  }
  const kind = frame.kind;
  if (kind === "stale") {
    const rawMsg = typeof frame.message === "string" && frame.message.trim() ? frame.message.trim() : null;
    const msg = rawMsg ?? state.staleMessage ?? "会话索引同步中，正在自动重连";
    const wasActive = state.live || !state.stale;
    return {
      next: {
        ...state,
        live: false,
        stale: true,
        staleMessage: msg,
        // Intentionally do NOT bump lastStreamEventAt on `stale` so stalled-turn detection stays honest.
      },
      action: "enter_stale_fallback",
      triggerCatchup: wasActive,
      refreshEventClock: false,
    };
  }
  if (kind === "alive") {
    const shouldCatchup = state.stale || (state.hadOpen && !state.live);
    return {
      next: {
        live: true,
        stale: false,
        staleMessage: null,
        lastStreamEventAt: nowMs,
        hadOpen: true,
      },
      action: "recovered_live",
      triggerCatchup: shouldCatchup,
      refreshEventClock: true,
    };
  }
  if (kind === "session_replace") {
    return {
      next: {
        live: true,
        stale: false,
        staleMessage: null,
        lastStreamEventAt: nowMs,
        hadOpen: true,
      },
      action: "replace",
      triggerCatchup: false,
      refreshEventClock: true,
    };
  }
  if (kind === "session_cleared") {
    return {
      next: {
        ...state,
        stale: false,
        staleMessage: null,
        lastStreamEventAt: nowMs,
      },
      action: "cleared",
      triggerCatchup: false,
      refreshEventClock: true,
    };
  }
  if (kind === "session" || kind === "session_event") {
    return {
      next: {
        live: true,
        stale: false,
        staleMessage: null,
        lastStreamEventAt: nowMs,
        hadOpen: true,
      },
      action: "event",
      triggerCatchup: false,
      refreshEventClock: true,
    };
  }
  return { next: state, action: "ignore", triggerCatchup: false, refreshEventClock: false };
}

/**
 * Pure helper coordinating the host-side `session` stream frame lifecycle on Desktop:
 * tracks `stale -> fallback polling -> alive/session_replace` recovery cleanly without
 * clearing rows or emitting phantom `session_cleared` notices.
 */
export function runSessionStreamHealthStep(opts: {
  state: SessionStreamHealthState;
  frame: {
    kind?: unknown;
    message?: unknown;
    sessionKey?: unknown;
    events?: unknown;
    reason?: unknown;
    more?: unknown;
    nextBefore?: unknown;
    event?: unknown;
    boundaryTs?: unknown;
    at?: unknown;
    ts?: unknown;
    command?: unknown;
    nextSessionKey?: unknown;
  };
  nowMs?: number;
  renderedEventsCount: number;
  onEnterStale: (msg: string, opts: { showBindingHint: boolean; triggerCatchup: boolean }) => void;
  onRecoverAlive: (opts: { triggerCatchup: boolean }) => void;
  onReplace: (frame: Record<string, unknown>) => void;
  onCleared: (frame: Record<string, unknown>) => void;
  onEvent: (frame: Record<string, unknown>) => void;
}): SessionStreamHealthState {
  const tr = applySessionStreamFrameHealth(opts.state, opts.frame, opts.nowMs);
  if (tr.action === "enter_stale_fallback") {
    opts.onEnterStale(tr.next.staleMessage ?? "会话索引同步中，正在自动重连", {
      showBindingHint: opts.renderedEventsCount === 0,
      triggerCatchup: tr.triggerCatchup,
    });
  } else if (tr.action === "recovered_live") {
    opts.onRecoverAlive({ triggerCatchup: tr.triggerCatchup });
  } else if (tr.action === "replace") {
    opts.onReplace(opts.frame as Record<string, unknown>);
  } else if (tr.action === "cleared") {
    opts.onCleared(opts.frame as Record<string, unknown>);
  } else if (tr.action === "event") {
    opts.onEvent(opts.frame as Record<string, unknown>);
  }
  return tr.next;
}
