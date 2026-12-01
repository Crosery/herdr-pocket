/**
 * When to re-subscribe a dropped/refused conversation stream.
 *
 * Production logs showed `session stream failed: not_found: 这个 agent 没有对话会话` 15+ times every
 * 4-8 s from one phone, and `stream failed: offline: 这台电脑现在不在线` bursts while the host was down.
 * - `not_found`, `bad_request`, `forbidden`, `unsupported` are terminal: retrying cannot help until the
 *   agent's session key (or the sub) changes, and the subscribing effect already re-runs on that.
 * - `offline` while we already know the host is offline: wait for the host to come back online (the
 *   effect depends on host presence), no timer.
 * - Anything else (dropped socket, timeout, host went away mid-stream): exponential backoff, 3 s .. 30 s.
 */
export type StreamRetryPlan = { retry: false; reason: "terminal" | "host_offline" } | { retry: true; delayMs: number };

const TERMINAL_CODES = new Set(["not_found", "bad_request", "forbidden", "unsupported"]);

export function planStreamRetry(code: string | undefined, opts: { hostOnline: boolean; failures: number }): StreamRetryPlan {
  if (code && TERMINAL_CODES.has(code)) return { retry: false, reason: "terminal" };
  if (code === "offline" && !opts.hostOnline) return { retry: false, reason: "host_offline" };
  const failures = typeof opts.failures === "number" && !Number.isNaN(opts.failures) ? Math.max(0, opts.failures) : 0;
  return { retry: true, delayMs: Math.min(30_000, 3000 * 2 ** failures) };
}
