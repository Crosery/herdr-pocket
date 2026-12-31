/**
 * Bounded transient retry, page-size step-down, and offline/local loopback routing helpers
 * for loading older chat history (`session.events` pagination) under T-028.
 */

/** Page-size step-down ladder for background auto-fill bursts (`300 -> 120 -> 60`). */
export const OLDER_HISTORY_AUTOFILL_LIMITS = [300, 120, 60] as const;

/** Page-size step-down ladder for explicit user scroll/retry requests (`200 -> 120 -> 60`). */
export const OLDER_HISTORY_MANUAL_LIMITS = [200, 120, 60] as const;

/**
 * Fixed page-size ladder for local loopback direct reads: prevents `300 -> 120 -> 60` step-down
 * from splitting identical cursors into multiple distinct cache keys and penetrating single-flight dedupe.
 */
export const OLDER_HISTORY_LOCAL_DIRECT_LIMITS = [200, 200] as const;

/** Default client timeout budget (ms) propagated to local direct `session.events` calls for prompt abort. */
export const OLDER_HISTORY_LOCAL_DIRECT_TIMEOUT_MS = 6_000;

/** Bounded backoff delays (ms) between transient retry attempts. */
export const OLDER_HISTORY_RETRY_BACKOFF_MS = [180, 420] as const;

/** Local loopback dial wait cap (ms) when remote Relay is online and can backstop quickly. */
export const LOCAL_DIRECT_ONLINE_WAIT_MS = 350;

/**
 * Local loopback dial wait cap (ms) when remote Relay is offline or disabled (`localOnly`),
 * preventing a brief `127.0.0.1` reconnect from immediately failing over to an offline Relay.
 */
export const LOCAL_DIRECT_OFFLINE_WAIT_MS = 2_500;

const PERMANENT_ERROR_CODES = new Set([
  "not_found",
  "unauthorized",
  "forbidden",
  "bad_request",
  "unsupported",
  "offline",
]);

const TRANSIENT_ERROR_CODES = new Set([
  "timeout",
  "busy",
  "rate_limited",
  "unavailable",
  "internal",
]);

const NON_RETRYABLE_MESSAGE_RE =
  /^(?:offline|aborted|cancelled|canceled)$|session[_\s-]?not[_\s-]?found|no such session|archived|unauthorized|forbidden|not[_\s-]?found|unknown method/i;

const TRANSIENT_MESSAGE_RE =
  /\b(?:timeout|timed?\s*out|etimedout|busy|overload(?:ed)?|too\s+many|rate\s*limit|temporar(?:y|ily)|eagain|econnreset|econnrefused|epipe|socket\s+hang\s+up|fetch\s+failed|502|503|504|429)\b|响应超时|超时|久久没有响应|繁忙/i;

/**
 * Classifies whether a `session.events` older-page error is transient (timeout, busy hostd,
 * temporary backpressure, brief socket reset) and safe to retry with a smaller page limit.
 * Never retries permanent/gone/auth errors or bare `"offline"` disconnects.
 */
export function isTransientOlderHistoryError(err: unknown): boolean {
  if (!err) return false;
  const code = typeof (err as { code?: unknown }).code === "string"
    ? String((err as { code: string }).code).trim().toLowerCase()
    : "";
  const msg = (err instanceof Error ? err.message : String(err)).trim();
  if (code && PERMANENT_ERROR_CODES.has(code)) return false;
  if (msg && NON_RETRYABLE_MESSAGE_RE.test(msg)) return false;
  if (code && TRANSIENT_ERROR_CODES.has(code)) return true;
  return Boolean(msg && TRANSIENT_MESSAGE_RE.test(msg));
}

export interface OlderHistoryRetryOptions<T> {
  isAutoFill: boolean;
  isStale: () => boolean;
  fetchPage: (limit: number, attempt: number, clientTimeoutMs?: number) => Promise<T>;
  sleep?: (ms: number) => Promise<void>;
  limits?: readonly number[];
  backoffMs?: readonly number[];
  /** When true (local loopback host), disables page-size step-down splitting so single-flight caches stay warm. */
  isLocalDirect?: boolean;
  /** Explicit client timeout budget forwarded to `fetchPage` for upstream deadline abort. */
  clientTimeoutMs?: number;
}

export type OlderHistoryRetryResult<T> =
  | { stale: true }
  | { stale: false; result: T; attempts: number; finalLimit: number };

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Fetches one older-history page with bounded retry and automatic page-size step-down
 * (`300 -> 120 -> 60` for remote auto-fill, `200 -> 120 -> 60` for remote manual scroll,
 * or fixed `[200, 200]` on local direct hosts to preserve single-flight cache coalescing).
 * Respects `isStale()` before every attempt, after every await, and on every catch so
 * session switches or epoch advances never leak errors or stale pages.
 */
export async function fetchOlderHistoryPageWithRetry<T>(
  opts: OlderHistoryRetryOptions<T>,
): Promise<OlderHistoryRetryResult<T>> {
  const limits = opts.limits && opts.limits.length > 0
    ? opts.limits
    : opts.isLocalDirect
      ? OLDER_HISTORY_LOCAL_DIRECT_LIMITS
      : opts.isAutoFill
        ? OLDER_HISTORY_AUTOFILL_LIMITS
        : OLDER_HISTORY_MANUAL_LIMITS;
  const backoff = opts.backoffMs ?? OLDER_HISTORY_RETRY_BACKOFF_MS;
  const sleep = opts.sleep ?? defaultSleep;
  const resolvedTimeoutMs =
    opts.clientTimeoutMs ?? (opts.isLocalDirect ? OLDER_HISTORY_LOCAL_DIRECT_TIMEOUT_MS : undefined);

  for (let attempt = 0; attempt < limits.length; attempt += 1) {
    if (opts.isStale()) return { stale: true };
    const limit = limits[attempt]!;
    try {
      const result = await opts.fetchPage(limit, attempt, resolvedTimeoutMs);
      if (opts.isStale()) return { stale: true };
      return { stale: false, result, attempts: attempt + 1, finalLimit: limit };
    } catch (err) {
      if (opts.isStale()) return { stale: true };
      const hasNext = attempt + 1 < limits.length;
      if (!hasNext || !isTransientOlderHistoryError(err)) {
        throw err;
      }
      const delayMs = backoff[Math.min(attempt, backoff.length - 1)] ?? 0;
      if (delayMs > 0) {
        await sleep(delayMs);
        if (opts.isStale()) return { stale: true };
      }
    }
  }
  return { stale: true };
}

/**
 * Computes how long `SocketClient.call` should wait for a local `127.0.0.1` loopback dial
 * before falling through. When the remote Relay is offline or disabled (`localOnly`),
 * waiting up to 2.5s avoids turning a brief loopback reconnect into a false `"offline"` error.
 */
export function computeLocalDirectWaitCapMs(opts: {
  relayReady: boolean;
  localOnly: boolean;
  timeoutMs: number;
}): number {
  if (!opts.relayReady || opts.localOnly) {
    return Math.min(LOCAL_DIRECT_OFFLINE_WAIT_MS, Math.max(LOCAL_DIRECT_ONLINE_WAIT_MS, Math.floor(opts.timeoutMs / 3)));
  }
  return Math.min(LOCAL_DIRECT_ONLINE_WAIT_MS, Math.max(50, Math.floor(opts.timeoutMs / 4)));
}

/**
 * Direct-to-Relay failover is only valid when the Relay socket is actually open and the client
 * is not in `localOnly` mode. Otherwise, preserve the original `DirectError` code (e.g. `timeout`)
 * instead of overwriting it with `"当前未连上服务器"` (`offline`).
 */
export function canFailoverDirectToRelayNow(opts: {
  relayReady: boolean;
  localOnly: boolean;
  shouldFailover: boolean;
}): boolean {
  return Boolean(opts.relayReady && !opts.localOnly && opts.shouldFailover);
}
