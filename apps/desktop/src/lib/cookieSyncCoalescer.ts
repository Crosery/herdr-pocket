/**
 * Coalesces high-frequency automatic native browser cookie diff sync triggers
 * (e.g. repeated `first-panel` opens across browser tabs and paired `focus` +
 * `visibilitychange` events) to eliminate `browser.cookie.diff >=200ms` spam
 * while preserving immediate initial sync after `needs_panel` and manual syncs.
 */

/** Minimum interval (ms) between non-manual `first-panel` / `space-open` native cookie diffs after an initial sync succeeded. */
export const NATIVE_COOKIE_AUTO_SYNC_COALESCE_MS = 60_000;
/** Trailing burst-merge window (ms) for rapid `focus` + `visibilitychange` events. */
export const NATIVE_COOKIE_FOCUS_DEBOUNCE_MS = 350;

export interface CookieDiffCoalesceDecisionInput {
  target: string;
  trigger: "startup" | "first-panel" | "space-open" | "focus" | "manual";
  force?: boolean;
  interactive?: boolean;
  hasExistingSyncRecord: boolean;
  lastCheckAtMs?: number;
  nowMs: number;
  coalesceMs?: number;
}

/**
 * Returns true when an automatic `first-panel` / `space-open` native cookie sync should be
 * coalesced (throttled) because the target already synced successfully and was just checked
 * within `NATIVE_COOKIE_AUTO_SYNC_COALESCE_MS`.
 */
export function shouldCoalesceNativeAutoCookieSync(input: CookieDiffCoalesceDecisionInput): boolean {
  if (input.force || input.interactive || input.trigger === "manual") return false;
  if (input.target !== "native") return false;
  if (input.trigger !== "first-panel" && input.trigger !== "space-open") return false;
  if (!input.hasExistingSyncRecord) return false;
  if (typeof input.lastCheckAtMs !== "number") return false;
  const windowMs = input.coalesceMs ?? NATIVE_COOKIE_AUTO_SYNC_COALESCE_MS;
  return input.nowMs - input.lastCheckAtMs < windowMs;
}

/** Creates a debounced invoker that collapses paired `focus` + `visibilitychange` events into one call. */
export function createBurstFocusCoalescer(
  fn: () => void,
  debounceMs = NATIVE_COOKIE_FOCUS_DEBOUNCE_MS,
): { trigger: () => void; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const cancel = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const trigger = () => {
    cancel();
    timer = setTimeout(() => {
      timer = null;
      fn();
    }, debounceMs);
    if (typeof (timer as { unref?: () => void }).unref === "function") {
      (timer as { unref: () => void }).unref();
    }
  };
  return { trigger, cancel };
}
