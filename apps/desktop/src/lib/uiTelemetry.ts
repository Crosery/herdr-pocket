import { log, type LogLevel } from "./log";

export interface TelemetryModifierState {
  supported: boolean;
  meta: boolean;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

const FOCUS_FLIP_WINDOW_MS = 5_000;
const FOCUS_FLIP_WARN_THRESHOLD = 3;
/** Power-of-2 capacity for the O(1) FocusFlipTracker ring buffer (handles >200 flips/sec within 5s in 8 KiB). */
const FOCUS_FLIP_RING_CAPACITY = 1_024;
const FOCUS_FLIP_RING_MASK = FOCUS_FLIP_RING_CAPACITY - 1;
const THROTTLE_MS = 1_500;
const SESSION_UNBOUND_TELEMETRY_COOLDOWN_MS = 30_000;
/** Hard cap on throttle keys retained by `lastEmittedAt` so high-cardinality tags never leak. */
export const MAX_TELEMETRY_KEYS = 512;
/** Idle expiry horizon (2x longest throttle window) for pruning stale throttle keys from the Map head. */
const TELEMETRY_KEY_EXPIRE_MS = SESSION_UNBOUND_TELEMETRY_COOLDOWN_MS * 2;
export const TERMINAL_LAYOUT_JUMP_MIN_COL_DELTA = 20;
export const TERMINAL_LAYOUT_JUMP_MAX_BOX_DELTA_PX = 4;
const lastEmittedAt = new Map<string, number>();

function evictStaleTelemetryKeys(now: number): void {
  if (lastEmittedAt.size === 0) return;
  const cutoff = now - TELEMETRY_KEY_EXPIRE_MS;
  // Keys are refreshed via delete+set on emit, so expired entries sit monotonically at the Map head.
  for (const [key, ts] of lastEmittedAt) {
    if (ts >= cutoff) break;
    lastEmittedAt.delete(key);
  }
  while (lastEmittedAt.size >= MAX_TELEMETRY_KEYS) {
    const oldest = lastEmittedAt.keys().next().value;
    if (oldest === undefined) break;
    lastEmittedAt.delete(oldest);
  }
}

function emitThrottled(
  throttleKey: string,
  level: LogLevel,
  scope: string,
  msg: string,
  data?: Record<string, unknown>,
  minIntervalMs = THROTTLE_MS,
): boolean {
  const now = Date.now();
  const prev = lastEmittedAt.get(throttleKey);
  if (prev !== undefined && minIntervalMs > 0 && now - prev < minIntervalMs) {
    return false;
  }
  if (prev !== undefined) {
    lastEmittedAt.delete(throttleKey);
  } else if (lastEmittedAt.size >= MAX_TELEMETRY_KEYS) {
    evictStaleTelemetryKeys(now);
  } else if (lastEmittedAt.size > 0) {
    const head = lastEmittedAt.entries().next();
    if (!head.done && head.value[1] < now - TELEMETRY_KEY_EXPIRE_MS) {
      evictStaleTelemetryKeys(now);
    }
  }
  lastEmittedAt.set(throttleKey, now);
  log(level, scope, msg, data);
  return true;
}

export interface ModifierHudShowMeta {
  trigger?: "keydown" | "os_poll";
  lastInputEvent?: "clipboard" | "ime" | "none";
  sinceLastPasteOrImeMs?: number | null;
}

/** Records when the modifier shortcut hint HUD becomes visible, with causal trigger & input context. */
export function trackModifierHudShow(chord: string, meta?: ModifierHudShowMeta): void {
  log("info", "ui", "ui.modifier.show", {
    chord,
    ...(meta?.trigger ? { trigger: meta.trigger } : {}),
    ...(meta?.lastInputEvent ? { lastInputEvent: meta.lastInputEvent } : {}),
    ...(meta && "sinceLastPasteOrImeMs" in meta
      ? {
          sinceLastPasteOrImeMs:
            typeof meta.sinceLastPasteOrImeMs === "number" && Number.isFinite(meta.sinceLastPasteOrImeMs)
              ? Math.max(0, Math.round(meta.sinceLastPasteOrImeMs))
              : null,
        }
      : {}),
  });
}

/** Records throttled privacy-safe diagnostics when a visible chat pane shows `session_unbound`. */
export function trackSessionUnbound(meta: {
  harness?: string;
  status?: string;
  source?: string;
  bindAttempt?: number;
}): void {
  const harness = meta.harness?.trim() || "unknown";
  const status = meta.status?.trim() || "unknown";
  emitThrottled(
    `session:unbound:${harness}:${status}`,
    "info",
    "session",
    "session.unbound",
    {
      harness,
      status,
      ...(meta.source ? { source: meta.source } : {}),
      ...(typeof meta.bindAttempt === "number" ? { bindAttempt: meta.bindAttempt } : {}),
    },
    SESSION_UNBOUND_TELEMETRY_COOLDOWN_MS,
  );
}

/** Records when the user clicks "重试关联" on an unbound chat pane. */
export function trackSessionBindRetry(meta: {
  harness?: string;
  status?: string;
  source?: string;
  attempt: number;
}): void {
  log("info", "session", "session.bind.retry", {
    harness: meta.harness?.trim() || "unknown",
    status: meta.status?.trim() || "unknown",
    ...(meta.source ? { source: meta.source } : {}),
    attempt: meta.attempt,
  });
}

/** Records why and after how long the modifier shortcut hint HUD closed. */
export function trackModifierHudHide(chord: string, heldMs: number, reason: string): void {
  log("info", "ui", "ui.modifier.hide", {
    chord,
    heldMs: Math.max(0, Math.round(heldMs)),
    reason,
  });
}

/**
 * Logs a warning when DOM saw a held modifier timer elapse, but OS HID or DOM state
 * proved the physical modifier key is NOT held down (catching phantom Command popups).
 */
export function trackModifierGhostBlocked(
  domChord: string,
  osState: TelemetryModifierState,
  source: "os_hid" | "dom_mismatch" | "unfocused" = "os_hid",
): void {
  emitThrottled(
    `ghost:${domChord}:${source}`,
    "warn",
    "ui",
    "ui.modifier.ghost_blocked",
    {
      domChord,
      source,
      supported: osState.supported,
      osMeta: osState.meta,
      osCtrl: osState.ctrl,
      osAlt: osState.alt,
      osShift: osState.shift,
    },
    600,
  );
}

/** Privacy-safe terminal IME / paste recovery telemetry (never logs text contents). */
export function trackTerminalImeEvent(
  event: "rescue_xpc" | "rescue_comp" | "paste_dedup" | "stuck_cleared",
  meta: Record<string, number | string | boolean>,
): void {
  const level: LogLevel = event === "rescue_comp" || event === "rescue_xpc" ? "info" : "debug";
  emitThrottled(`ime:${event}`, level, "term", `term.ime.${event}`, meta, 800);
}

/** Warns when a terminal mount takes excessively long before revealing its first frame. */
export function trackTerminalReveal(ms: number, mode: "local" | "relay" | "fallback"): void {
  if (ms <= 220) return;
  emitThrottled(
    `term:reveal:${mode}`,
    "warn",
    "term",
    "term.reveal.slow",
    {
      ms: Math.max(0, Math.round(ms)),
      mode,
    },
    2_000,
  );
}

/**
 * Returns whether a PTY column change qualifies as an unexpected layout jump.
 * Suppresses false positives when desktop legitimately reclaims size after an external client
 * (e.g. mobile) temporarily shrank the shared PTY (`wasExternalResize === true`).
 */
export function shouldReportTerminalLayoutJump(opts: {
  prevCols: number;
  nextCols: number;
  prevBoxW: number;
  curBoxW: number;
  wasExternalResize: boolean;
  minColDelta?: number;
  maxBoxDeltaPx?: number;
}): boolean {
  if (opts.wasExternalResize) return false;
  const minDelta = opts.minColDelta ?? TERMINAL_LAYOUT_JUMP_MIN_COL_DELTA;
  const maxBoxDelta = opts.maxBoxDeltaPx ?? TERMINAL_LAYOUT_JUMP_MAX_BOX_DELTA_PX;
  return (
    Math.abs(opts.nextCols - opts.prevCols) > minDelta &&
    opts.prevBoxW > 0 &&
    Math.abs(opts.curBoxW - opts.prevBoxW) <= maxBoxDelta
  );
}

/** Warns when an active terminal's PTY grid jumps unexpectedly without user resize drag. */
export function trackTerminalLayoutJump(meta: {
  prevCols: number;
  prevRows: number;
  cols: number;
  rows: number;
  deltaCols: number;
  deltaRows: number;
  mode: string;
}): void {
  emitThrottled("term:layout_jump", "warn", "term", "term.layout.jump", meta, 1_500);
}

/** Stateful detector for rapid unintended window focus/blur oscillation (e.g. non-panel steals). */
export class FocusFlipTracker {
  private readonly ring = new Float64Array(FOCUS_FLIP_RING_CAPACITY);
  private head = 0;
  private count = 0;
  private lastWarnAt: number | null = null;

  private pruneExpired(now: number): void {
    const cutoff = now - FOCUS_FLIP_WINDOW_MS;
    while (this.count > 0 && this.ring[this.head]! < cutoff) {
      this.head = (this.head + 1) & FOCUS_FLIP_RING_MASK;
      this.count -= 1;
    }
  }

  recordBlurOrFlip(now = Date.now()): boolean {
    this.pruneExpired(now);
    if (this.count === FOCUS_FLIP_RING_CAPACITY) {
      // Overwrite oldest slot in O(1) so memory stays strictly O(1) under extreme focus-flip storms.
      this.ring[this.head] = now;
      this.head = (this.head + 1) & FOCUS_FLIP_RING_MASK;
    } else {
      const tail = (this.head + this.count) & FOCUS_FLIP_RING_MASK;
      this.ring[tail] = now;
      this.count += 1;
    }
    if (
      this.count >= FOCUS_FLIP_WARN_THRESHOLD &&
      (this.lastWarnAt === null || now - this.lastWarnAt >= FOCUS_FLIP_WINDOW_MS)
    ) {
      this.lastWarnAt = now;
      return true;
    }
    return false;
  }

  recentCount(now = Date.now()): number {
    this.pruneExpired(now);
    return this.count;
  }
}

/** Debounce settle window (ms) absorbing macOS WKWebView child-surface / popover focus handoffs before recording a real window blur. */
export const WINDOW_BLUR_DEBOUNCE_MS = 120;

/**
 * Tracks window focus/blur & rapid focus-steal oscillation without logging sensitive UI titles.
 * Debounces brief `< WINDOW_BLUR_DEBOUNCE_MS` child-surface/IME focus handoffs to eliminate
 * false `ui.window.rapid_focus_flip` storms while still detecting genuine focus-steal loops.
 */
export function installWindowFocusTelemetry(opts?: { blurDebounceMs?: number }): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }
  const blurDebounceMs = Math.max(0, opts?.blurDebounceMs ?? WINDOW_BLUR_DEBOUNCE_MS);
  const tracker = new FocusFlipTracker();
  let blurCount = 0;
  let lastState = document.hasFocus();
  let pendingBlurTimer: ReturnType<typeof setTimeout> | null = null;
  let inTransition = false;

  const cancelPendingBlur = () => {
    if (pendingBlurTimer !== null) {
      clearTimeout(pendingBlurTimer);
      pendingBlurTimer = null;
    }
  };

  const onFocusChange = (focused: boolean, via: "focus" | "blur" | "visibility") => {
    if (inTransition) return;
    if (focused === lastState && via !== "visibility") return;
    inTransition = true;
    try {
      lastState = focused;
      if (!focused) {
        blurCount += 1;
        if (tracker.recordBlurOrFlip()) {
          log("warn", "ui", "ui.window.rapid_focus_flip", {
            flipsIn5s: tracker.recentCount(),
            blurCount,
            visibility: document.visibilityState,
          });
        }
      }
      emitThrottled(
        `winfocus:${focused}`,
        "debug",
        "ui",
        "ui.window.focus",
        {
          focused,
          via,
          visibility: document.visibilityState,
          blurCount,
        },
        1_000,
      );
    } finally {
      inTransition = false;
    }
  };

  const onFocus = () => {
    cancelPendingBlur();
    onFocusChange(true, "focus");
  };
  const onBlur = (e?: Event) => {
    if (e && e.target && e.target !== window) return;
    cancelPendingBlur();
    if (blurDebounceMs === 0) {
      queueMicrotask(() => {
        if (document.visibilityState === "visible" && document.hasFocus()) return;
        onFocusChange(false, "blur");
      });
      return;
    }
    pendingBlurTimer = setTimeout(() => {
      pendingBlurTimer = null;
      if (document.visibilityState === "visible" && document.hasFocus()) return;
      onFocusChange(false, "blur");
    }, blurDebounceMs);
    if (typeof (pendingBlurTimer as { unref?: () => void }).unref === "function") {
      (pendingBlurTimer as { unref: () => void }).unref();
    }
  };
  const onVisibility = () => {
    cancelPendingBlur();
    onFocusChange(!document.hidden && document.hasFocus(), "visibility");
  };

  window.addEventListener("focus", onFocus);
  window.addEventListener("blur", onBlur);
  document.addEventListener("visibilitychange", onVisibility);

  return () => {
    cancelPendingBlur();
    window.removeEventListener("focus", onFocus);
    window.removeEventListener("blur", onBlur);
    document.removeEventListener("visibilitychange", onVisibility);
  };
}

export function resetUiTelemetryForTest(): void {
  lastEmittedAt.clear();
}
