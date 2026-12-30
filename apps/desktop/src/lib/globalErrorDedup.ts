/**
 * Shared global JS error / unhandledrejection deduplication coordinator between
 * `actionTelemetry.ts` (`app.error`, enriched with L1/L2/L3 pagePath) and
 * `bridge.ts` (`app.js`, early boot fallback + capture-phase resource errors).
 *
 * Guarantees every uncaught error or promise rejection is logged strictly once.
 */

let actionErrorReporterDepth = 0;
const handledErrorEvents = new WeakSet<object>();

/** Marks `actionTelemetry`'s enriched global error/rejection listener as installed/disposed. */
export function setActionErrorReporterActive(active: boolean): void {
  if (active) {
    actionErrorReporterDepth += 1;
  } else {
    actionErrorReporterDepth = Math.max(0, actionErrorReporterDepth - 1);
  }
}

/** True while `installGlobalActionTelemetry()` is actively capturing window error/rejection events. */
export function isActionErrorReporterActive(): boolean {
  return actionErrorReporterDepth > 0;
}

/** Records that a specific DOM `ErrorEvent` / `PromiseRejectionEvent` object has already been reported. */
export function markGlobalErrorEventHandled(ev: unknown): void {
  if (ev && typeof ev === "object") {
    handledErrorEvents.add(ev);
  }
}

/** True if this exact event object was already logged by another global error listener. */
export function hasGlobalErrorEventBeenHandled(ev: unknown): boolean {
  return Boolean(ev && typeof ev === "object" && handledErrorEvents.has(ev));
}

/** Resets coordinator depth for isolated unit tests. */
export function resetGlobalErrorDedupForTest(): void {
  actionErrorReporterDepth = 0;
}

/**
 * Formats an optional millisecond metric without ever producing malformed `"n/ams"` strings.
 * Returns `"<rounded>ms"` for finite numbers, or `"n/a"` when null/undefined/NaN.
 */
export function formatOptionalMs(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "n/a";
  return `${Math.round(value)}ms`;
}
