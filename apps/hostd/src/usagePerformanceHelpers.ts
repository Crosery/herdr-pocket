/**
 * High-load performance & resilience helpers for `agent.usage`, `host.quotas`, and
 * post-switch live quota probing:
 * 1. `SessionUsageSwrCache`: single-flight coalescing + `updated_at`-aware SWR cache
 *    eliminating repeated multi-MB `/v1/sessions/<id>/usage` decodes across multi-window polls.
 * 2. `QuotaSourceCircuitBreaker`: per-source HTTP 429 (`Retry-After`) backoff and 401/403
 *    auth failure tracking with instant reset on account switch or explicit `forceRefresh`.
 * 3. Bounded primary-source refresh waiters so `host.quotas(forceRefresh)` and
 *    `accounts.switch` resolve fresh Claude/Codex/Google probes without stalling indefinitely.
 */

import type { Agent, AgentQuotaBar, ManagedAccountProvider } from "@herdr-pocket/protocol";

/** Freshness TTL (ms) for lightweight `agent.usage(lite:true)` session usage reads. */
export const SESSION_USAGE_LITE_TTL_MS = 15_000;
/** Freshness TTL (ms) for full `agent.usage` (with models/subagents) reads. */
export const SESSION_USAGE_FULL_TTL_MS = 10_000;
/** Max age (ms) a warm `lite` session usage snapshot may be served while revalidating in background. */
export const SESSION_USAGE_SWR_MAX_AGE_MS = 45_000;
/** Bounded FIFO capacity for cached `sessionUsage` entries. */
export const MAX_SESSION_USAGE_CACHE_ENTRIES = 128;

/** Minimum circuit-breaker backoff (ms) after HTTP 429 when `Retry-After` is absent or shorter. */
export const QUOTA_RATE_LIMIT_MIN_BACKOFF_MS = 60_000;
/** Maximum circuit-breaker backoff (ms) accepted from an upstream `Retry-After` header (15 min). */
export const QUOTA_RATE_LIMIT_MAX_BACKOFF_MS = 15 * 60_000;
/** Bounded wait deadline (ms) for explicit `host.quotas(forceRefresh)` / post-switch live probes. */
export const EXPLICIT_QUOTA_REFRESH_WAIT_MS = 5_000;
/** HTTP 429 Too Many Requests status code. */
export const HTTP_STATUS_TOO_MANY_REQUESTS = 429;

export type SessionUsageReadMode = "lite" | "full";

interface CachedSessionUsageEntry<T> {
  data: T;
  fetchedAt: number;
  sessionUpdatedAt?: number;
}

/**
 * Single-flight coalescing + `updated_at`-aware SWR cache for Uniflo `sessionUsage()` reads.
 * Prevents 50+ open panes or dual desktop clients from repeatedly fetching & parsing multi-MB
 * `/v1/sessions/<id>/usage` payloads when the underlying transcript hasn't advanced.
 */
export class SessionUsageSwrCache<T> {
  private readonly cache = new Map<string, CachedSessionUsageEntry<T>>();
  private readonly inFlight = new Map<string, Promise<T>>();
  private readonly now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  private key(sessionKey: string, mode: SessionUsageReadMode): string {
    return `${sessionKey}\0${mode}`;
  }

  async getOrFetch(
    sessionKey: string,
    mode: SessionUsageReadMode,
    sessionUpdatedAt: number | undefined,
    fetcher: () => Promise<T>,
  ): Promise<T> {
    const k = this.key(sessionKey, mode);
    const nowMs = this.now();
    const ttlMs = mode === "lite" ? SESSION_USAGE_LITE_TTL_MS : SESSION_USAGE_FULL_TTL_MS;
    const hit = this.cache.get(k);

    if (hit) {
      const ageMs = nowMs - hit.fetchedAt;
      const unchangedSinceFetch =
        sessionUpdatedAt !== undefined &&
        hit.sessionUpdatedAt !== undefined &&
        sessionUpdatedAt === hit.sessionUpdatedAt;
      if (ageMs < ttlMs || (unchangedSinceFetch && ageMs < SESSION_USAGE_SWR_MAX_AGE_MS)) {
        return hit.data;
      }
      if (mode === "lite" && ageMs < SESSION_USAGE_SWR_MAX_AGE_MS) {
        // Serve warm snapshot immediately in <1ms and coalesce background refresh.
        void this.runFlight(k, sessionUpdatedAt, fetcher).catch(() => undefined);
        return hit.data;
      }
    }

    return this.runFlight(k, sessionUpdatedAt, fetcher);
  }

  private runFlight(
    k: string,
    sessionUpdatedAt: number | undefined,
    fetcher: () => Promise<T>,
  ): Promise<T> {
    const existing = this.inFlight.get(k);
    if (existing) return existing;

    let job!: Promise<T>;
    job = (async () => {
      try {
        const data = await fetcher();
        this.upsert(k, { data, fetchedAt: this.now(), sessionUpdatedAt });
        return data;
      } finally {
        if (this.inFlight.get(k) === job) {
          this.inFlight.delete(k);
        }
      }
    })();

    this.inFlight.set(k, job);
    return job;
  }

  private upsert(k: string, entry: CachedSessionUsageEntry<T>): void {
    this.cache.delete(k);
    while (this.cache.size >= MAX_SESSION_USAGE_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
    this.cache.set(k, entry);
  }

  invalidate(sessionKey?: string): void {
    if (!sessionKey) {
      this.cache.clear();
      return;
    }
    this.cache.delete(this.key(sessionKey, "lite"));
    this.cache.delete(this.key(sessionKey, "full"));
  }

  clear(): void {
    this.cache.clear();
    this.inFlight.clear();
  }
}

/**
 * Decides whether `agent.usage` RPC may skip calling `this.sessionOf(agent)` before entering
 * `usageReads`:
 * - When `agent.sessionKey` is ALREADY bound, `sessionOf` is redundant overhead.
 * - When `lite === true` (background pane/HUD polling) and `agent.sessionKey` is unbound,
 *   never stall `agent.usage` on an expensive Darwin `lsof` / Uniflo bind discovery pass;
 *   the dedicated fast bind escalator handles discovery asynchronously.
 */
export function shouldSkipSessionOfInAgentUsage(
  agent: Pick<Agent, "sessionKey">,
  lite: boolean,
): boolean {
  if (typeof agent.sessionKey === "string" && agent.sessionKey.trim().length > 0) return true;
  return lite === true;
}

/** Parses an HTTP `Retry-After` header (delta seconds or HTTP date) into bounded ms. */
export function parseQuotaRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number = Date.now(),
): number | undefined {
  if (typeof headerValue !== "string") return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(QUOTA_RATE_LIMIT_MAX_BACKOFF_MS, Math.max(0, Math.round(secs * 1_000)));
    }
  }
  const parsed = Date.parse(trimmed);
  if (Number.isFinite(parsed)) {
    return Math.min(QUOTA_RATE_LIMIT_MAX_BACKOFF_MS, Math.max(0, parsed - nowMs));
  }
  return undefined;
}

export interface QuotaRateLimitState {
  retryAfterUntilMs: number;
  statusNote: string;
  /** True when the upstream 429 explicitly supplied a `Retry-After` / backoff window. */
  explicitRetryAfter: boolean;
}

export interface QuotaCircuitSkipVerdict {
  skip: boolean;
  reason?: "rate_limited";
  retryAfterUntilMs?: number;
  remainingMs?: number;
  statusNote?: string;
}

function formatRetryWaitChinese(ms: number): string {
  const secs = Math.max(1, Math.ceil(ms / 1_000));
  if (secs < 60) return `${secs} 秒`;
  const mins = Math.ceil(secs / 60);
  return `${mins} 分钟`;
}

/** Short post-probe freshness window so a follow-up `host.quotas(forceRefresh)` right after `accounts.switch` coalesces onto the brand-new result instead of hammering upstream. */
export const FORCE_REFRESH_COALESCE_MS = 3_000;

/**
 * Per-source live quota circuit breaker protecting Codex/Claude/Google OAuth endpoints
 * from repeated HTTP 429 storms while honoring server-directed `Retry-After` until expiry,
 * account switch (`reset()`), or explicit user retry (`bypassRateLimit: true`).
 */
export class QuotaSourceCircuitBreaker {
  private readonly rateLimitedUntil = new Map<string, QuotaRateLimitState>();

  shouldSkipProbe(
    source: string,
    nowMs: number = Date.now(),
    opts?: { forceRefresh?: boolean; bypassRateLimit?: boolean },
  ): QuotaCircuitSkipVerdict {
    if (opts?.bypassRateLimit) {
      this.rateLimitedUntil.delete(source);
      return { skip: false };
    }
    const state = this.rateLimitedUntil.get(source);
    if (!state) return { skip: false };
    const remainingMs = state.retryAfterUntilMs - nowMs;
    if (remainingMs <= 0) {
      this.rateLimitedUntil.delete(source);
      return { skip: false };
    }
    if (opts?.forceRefresh && !state.explicitRetryAfter) {
      return { skip: false };
    }
    return {
      skip: true,
      reason: "rate_limited",
      retryAfterUntilMs: state.retryAfterUntilMs,
      remainingMs,
      statusNote: `额度接口限流中（429），约 ${formatRetryWaitChinese(remainingMs)}后自动恢复或点击重试`,
    };
  }

  recordRateLimit(
    source: string,
    nowMs: number = Date.now(),
    retryAfterMs?: number,
  ): { retryAfterUntilMs: number; backoffMs: number; statusNote: string } {
    const explicitRetryAfter = typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0;
    const raw = explicitRetryAfter ? retryAfterMs : QUOTA_RATE_LIMIT_MIN_BACKOFF_MS;
    const backoffMs = Math.min(
      QUOTA_RATE_LIMIT_MAX_BACKOFF_MS,
      Math.max(QUOTA_RATE_LIMIT_MIN_BACKOFF_MS, Math.round(raw)),
    );
    const retryAfterUntilMs = nowMs + backoffMs;
    const statusNote = `额度接口限流中（429），约 ${formatRetryWaitChinese(backoffMs)}后自动恢复或点击重试`;
    this.rateLimitedUntil.set(source, { retryAfterUntilMs, statusNote, explicitRetryAfter });
    return { retryAfterUntilMs, backoffMs, statusNote };
  }

  recordSuccess(source: string): void {
    this.rateLimitedUntil.delete(source);
  }

  reset(source?: string): void {
    if (!source) {
      this.rateLimitedUntil.clear();
      return;
    }
    this.rateLimitedUntil.delete(source);
  }

  getState(source: string): QuotaRateLimitState | undefined {
    return this.rateLimitedUntil.get(source);
  }
}

export interface HostQuotaSyncNotification {
  source: string;
  bars: readonly AgentQuotaBar[];
  status?: "ok" | "expired" | "rate_limited" | "error";
  statusNote?: string;
  retryAfterMs?: number;
}

/** Maps a managed account provider (`claude` | `codex` | `google`) to its primary live quota source id. */
export function primaryQuotaSourceForProvider(provider: ManagedAccountProvider): "claude" | "codex" | "agy" {
  if (provider === "claude") return "claude";
  if (provider === "codex") return "codex";
  return "agy";
}

/** Maps a live quota source id back to its managed account provider when applicable. */
export function managedProviderForQuotaSource(source: string): ManagedAccountProvider | null {
  if (source === "claude") return "claude";
  if (source === "codex") return "codex";
  if (source === "agy") return "google";
  return null;
}

/**
 * Awaits a set of in-flight quota probe promises up to `timeoutMs` so explicit refreshes and
 * post-switch probes deliver fresh live bars/errors without hanging past RPC deadlines.
 */
export async function awaitBoundedQuotaProbes(
  promises: readonly Promise<unknown>[],
  timeoutMs: number = EXPLICIT_QUOTA_REFRESH_WAIT_MS,
): Promise<{ timedOut: boolean }> {
  if (promises.length === 0) return { timedOut: false };
  const boundedMs = Math.max(50, Math.floor(timeoutMs));
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), boundedMs);
    if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
      timer.unref();
    }
  });
  try {
    const outcome = await Promise.race([
      Promise.allSettled(promises).then(() => "settled" as const),
      timeoutPromise,
    ]);
    return { timedOut: outcome === "timeout" };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}
