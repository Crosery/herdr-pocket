import type { Notice } from "@herdr-pocket/protocol";

/**
 * Clock 1: Suppresses cold-start / reconnect burst alerts during the first 20s
 * after relay process startup or a newly launched session.
 */
export const PUSH_GATE_STARTUP_SILENCE_MS = 20_000;

/**
 * Clock 2: Coalesces repeated user-intervention / attention-blocking notifications
 * for the same session & incident fingerprint within a 120s window.
 */
export const PUSH_GATE_BLOCKING_COALESCE_WINDOW_MS = 120_000;

/**
 * Clock 3: Enforces a 60s cooldown between completion notifications for the same
 * session so rapid back-to-back sub-completions do not spam the phone.
 */
export const PUSH_GATE_COMPLETION_COOLDOWN_MS = 60_000;

/**
 * Hard upper bound on tracked session/key entries inside `PushAlertGate` so
 * long-running relays maintain strictly O(1) bounded memory.
 */
export const PUSH_GATE_MAX_TRACKED_KEYS = 1_024;

/**
 * Stale tracking entries idle longer than 30m are eligible for eviction on sweep.
 */
export const PUSH_GATE_STALE_ENTRY_TTL_MS = 30 * 60 * 1_000;

export type PushAlertCategory = "blocking" | "completion" | "reminder" | "info";

export type PushAlertRejectReason =
  | "suppressed_startup_silence"
  | "suppressed_blocking_coalesce"
  | "suppressed_completion_cooldown";

export interface PushAlertCandidate {
  /** Logical session or agent identifier used as the primary rate-limit partition key. */
  sessionKey: string;
  /** Semantic alert bucket governing which noise-reduction clock applies. */
  category: PushAlertCategory;
  /** Optional fine-grained fingerprint for blocking alerts so distinct incidents do not mask each other. */
  dedupFingerprint?: string;
  /** Optional timestamp (ms) when this session/process started; enforces per-session 20s startup silence. */
  sessionStartedAtMs?: number;
  /** Explicit user-scheduled alarms (e.g. reminders) may bypass cold-start silence. */
  bypassStartupSilence?: boolean;
}

export interface PushAlertDecision {
  allow: boolean;
  reason: "allowed" | PushAlertRejectReason;
  /** Milliseconds remaining until a matching alert would next be allowed (`0` when allowed). */
  retryAfterMs: number;
  /** Number of alerts suppressed in the current window before this evaluation. */
  suppressedCount: number;
}

export interface PushAlertGateOptions {
  /** Injectable clock for deterministic testing; defaults to `Date.now`. */
  now?: () => number;
  /** Override for Clock 1 startup silence window (default `PUSH_GATE_STARTUP_SILENCE_MS`). */
  startupSilenceMs?: number;
  /** Override for Clock 2 blocking coalesce window (default `PUSH_GATE_BLOCKING_COALESCE_WINDOW_MS`). */
  blockingCoalesceWindowMs?: number;
  /** Override for Clock 3 completion cooldown window (default `PUSH_GATE_COMPLETION_COOLDOWN_MS`). */
  completionCooldownMs?: number;
  /** Hard upper bound on tracked keys (default `PUSH_GATE_MAX_TRACKED_KEYS`). */
  maxTrackedKeys?: number;
  /** Idle TTL for pruning stale tracking entries (default `PUSH_GATE_STALE_ENTRY_TTL_MS`). */
  staleEntryTtlMs?: number;
  /** Explicit relay startup timestamp (defaults to `now()` at construction time). */
  startedAtMs?: number;
}

interface BlockingWindowEntry {
  lastAllowedAtMs: number;
  suppressedCount: number;
  lastTouchedAtMs: number;
}

interface CompletionWindowEntry {
  lastAllowedAtMs: number;
  suppressedCount: number;
  lastTouchedAtMs: number;
}

const BLOCKING_NOTICE_RE =
  /(?:等你|等待确认|需要授权|需要你|阻塞|权限|审批|出错|失败|配额|额度用尽|rate[- ]?limit|blocked|permission|approval|needs?_?input|auth)/i;
const COMPLETION_NOTICE_RE =
  /(?:跑完了|已完成|完成|已停下|已交付|就绪|finished|completed|done)/i;

function sanitizeDurationMs(raw: number | undefined, fallback: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return fallback;
  return Math.floor(raw);
}

function normalizeKey(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? "").trim();
  return cleaned || fallback;
}

/**
 * Classifies a `Notice` into a `PushAlertCandidate` for the three-clock
 * phone push noise-reduction gate.
 */
export function classifyNoticeForPushGate(notice: Notice): PushAlertCandidate {
  const sessionKey = normalizeKey(
    notice.agent ?? notice.incidentKey ?? notice.origin?.threadId ?? notice.title,
    "global",
  );

  if (notice.kind === "reminder") {
    return {
      sessionKey,
      category: "reminder",
      dedupFingerprint: normalizeKey(notice.incidentKey ?? notice.id ?? notice.title, "reminder"),
      bypassStartupSilence: true,
    };
  }

  const combinedText = `${notice.title ?? ""} ${notice.body ?? ""}`;
  const isBlocking =
    notice.kind === "blocked" ||
    notice.urgent === true ||
    notice.verdict === "failed" ||
    notice.verdict === "paused" ||
    (Array.isArray(notice.actions) && notice.actions.length > 0) ||
    BLOCKING_NOTICE_RE.test(combinedText);

  if (isBlocking) {
    const fingerprint = normalizeKey(
      notice.incidentKey ?? `${sessionKey}:${notice.kind ?? "blocked"}:${notice.verdict ?? ""}`,
      `${sessionKey}:blocking`,
    );
    return {
      sessionKey,
      category: "blocking",
      dedupFingerprint: fingerprint,
    };
  }

  const isCompletion =
    notice.kind === "done" ||
    notice.verdict === "ok" ||
    notice.verdict === "stopped" ||
    COMPLETION_NOTICE_RE.test(combinedText);

  return {
    sessionKey,
    category: isCompletion ? "completion" : "info",
    dedupFingerprint: normalizeKey(notice.incidentKey ?? sessionKey, sessionKey),
  };
}

/**
 * Three-clock phone push noise-reduction gate:
 * 1. Startup silence (`20s`): drops bursty alerts right after process/session start.
 * 2. Blocking coalesce (`120s`): deduplicates repeated intervention prompts per incident/session.
 * 3. Completion cooldown (`60s`): throttles rapid back-to-back completion pushes per session.
 *
 * All internal state Maps are strictly bounded and LRU-evicted to guarantee
 * zero memory growth over multi-week relay uptime.
 */
export class PushAlertGate {
  private readonly now: () => number;
  private readonly startupSilenceMs: number;
  private readonly blockingCoalesceWindowMs: number;
  private readonly completionCooldownMs: number;
  private readonly maxTrackedKeys: number;
  private readonly staleEntryTtlMs: number;
  private readonly gateStartedAtMs: number;

  private readonly sessionStartTimes = new Map<string, number>();
  private readonly blockingWindows = new Map<string, BlockingWindowEntry>();
  private readonly completionWindows = new Map<string, CompletionWindowEntry>();

  constructor(opts: PushAlertGateOptions = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.startupSilenceMs = sanitizeDurationMs(opts.startupSilenceMs, PUSH_GATE_STARTUP_SILENCE_MS);
    this.blockingCoalesceWindowMs = sanitizeDurationMs(
      opts.blockingCoalesceWindowMs,
      PUSH_GATE_BLOCKING_COALESCE_WINDOW_MS,
    );
    this.completionCooldownMs = sanitizeDurationMs(
      opts.completionCooldownMs,
      PUSH_GATE_COMPLETION_COOLDOWN_MS,
    );
    this.maxTrackedKeys = Math.max(
      1,
      Math.floor(opts.maxTrackedKeys ?? PUSH_GATE_MAX_TRACKED_KEYS),
    );
    this.staleEntryTtlMs = sanitizeDurationMs(opts.staleEntryTtlMs, PUSH_GATE_STALE_ENTRY_TTL_MS);
    this.gateStartedAtMs = typeof opts.startedAtMs === "number" ? opts.startedAtMs : this.now();
  }

  get trackedBlockingCount(): number {
    return this.blockingWindows.size;
  }

  get trackedCompletionCount(): number {
    return this.completionWindows.size;
  }

  get trackedSessionStartCount(): number {
    return this.sessionStartTimes.size;
  }

  /** Records when a specific session/process booted so its 20s startup silence is enforced independently. */
  recordSessionStart(sessionKey: string, startedAtMs = this.now()): void {
    const key = normalizeKey(sessionKey, "");
    if (!key) return;
    this.setBounded(this.sessionStartTimes, key, startedAtMs);
  }

  /** Clears blocking coalesce state once the user acknowledges/answers the blocked prompt. */
  acknowledgeBlocking(sessionKey: string, dedupFingerprint?: string): void {
    const normSession = normalizeKey(sessionKey, "");
    if (!normSession) return;
    if (dedupFingerprint) {
      this.blockingWindows.delete(this.blockingKey(normSession, dedupFingerprint));
      return;
    }
    const prefix = `${normSession}\u0000`;
    for (const key of [...this.blockingWindows.keys()]) {
      if (key.startsWith(prefix)) this.blockingWindows.delete(key);
    }
  }

  /** Resets all gate clocks for a closed/restarted session. */
  resetSession(sessionKey: string): void {
    const normSession = normalizeKey(sessionKey, "");
    if (!normSession) return;
    this.sessionStartTimes.delete(normSession);
    this.completionWindows.delete(normSession);
    this.acknowledgeBlocking(normSession);
  }

  /** Evicts expired idle entries across all bounded state maps. */
  pruneStale(nowMs = this.now()): number {
    let removed = 0;
    const cutoff = nowMs - this.staleEntryTtlMs;
    for (const [key, entry] of this.blockingWindows) {
      if (entry.lastTouchedAtMs < cutoff) {
        this.blockingWindows.delete(key);
        removed += 1;
      }
    }
    for (const [key, entry] of this.completionWindows) {
      if (entry.lastTouchedAtMs < cutoff) {
        this.completionWindows.delete(key);
        removed += 1;
      }
    }
    const sessionStartCutoff = nowMs - Math.max(this.startupSilenceMs, this.staleEntryTtlMs);
    for (const [key, startedAt] of this.sessionStartTimes) {
      if (startedAt < sessionStartCutoff) {
        this.sessionStartTimes.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  evaluate(candidate: PushAlertCandidate, nowMs = this.now()): PushAlertDecision {
    const sessionKey = normalizeKey(candidate.sessionKey, "global");

    // Clock 1: Process / session startup 20s silent grace period.
    if (!candidate.bypassStartupSilence && this.startupSilenceMs > 0) {
      const gateElapsed = nowMs - this.gateStartedAtMs;
      if (gateElapsed < this.startupSilenceMs) {
        return {
          allow: false,
          reason: "suppressed_startup_silence",
          retryAfterMs: Math.max(1, this.startupSilenceMs - Math.max(0, gateElapsed)),
          suppressedCount: 1,
        };
      }
      const sessionStartedAt = candidate.sessionStartedAtMs ?? this.sessionStartTimes.get(sessionKey);
      if (typeof sessionStartedAt === "number" && Number.isFinite(sessionStartedAt)) {
        const sessionElapsed = nowMs - sessionStartedAt;
        if (sessionElapsed < this.startupSilenceMs) {
          return {
            allow: false,
            reason: "suppressed_startup_silence",
            retryAfterMs: Math.max(1, this.startupSilenceMs - Math.max(0, sessionElapsed)),
            suppressedCount: 1,
          };
        }
      }
    }

    // Explicit reminders pass after startup bypass without blocking/completion throttling.
    if (candidate.category === "reminder") {
      return { allow: true, reason: "allowed", retryAfterMs: 0, suppressedCount: 0 };
    }

    // Clock 2: User-intervention blocking alerts coalesce within 120s.
    if (candidate.category === "blocking") {
      const key = this.blockingKey(sessionKey, candidate.dedupFingerprint ?? "blocking");
      const existing = this.blockingWindows.get(key);
      if (existing && this.blockingCoalesceWindowMs > 0) {
        const elapsed = nowMs - existing.lastAllowedAtMs;
        if (elapsed >= 0 && elapsed < this.blockingCoalesceWindowMs) {
          existing.suppressedCount += 1;
          existing.lastTouchedAtMs = nowMs;
          this.touchBounded(this.blockingWindows, key, existing);
          return {
            allow: false,
            reason: "suppressed_blocking_coalesce",
            retryAfterMs: Math.max(1, this.blockingCoalesceWindowMs - elapsed),
            suppressedCount: existing.suppressedCount,
          };
        }
      }
      const priorSuppressed = existing?.suppressedCount ?? 0;
      this.setBounded(this.blockingWindows, key, {
        lastAllowedAtMs: nowMs,
        suppressedCount: 0,
        lastTouchedAtMs: nowMs,
      });
      return {
        allow: true,
        reason: "allowed",
        retryAfterMs: 0,
        suppressedCount: priorSuppressed,
      };
    }

    // Clock 3: Completion / info notifications respect a 60s per-session cooldown.
    const existing = this.completionWindows.get(sessionKey);
    if (existing && this.completionCooldownMs > 0) {
      const elapsed = nowMs - existing.lastAllowedAtMs;
      if (elapsed >= 0 && elapsed < this.completionCooldownMs) {
        existing.suppressedCount += 1;
        existing.lastTouchedAtMs = nowMs;
        this.touchBounded(this.completionWindows, sessionKey, existing);
        return {
          allow: false,
          reason: "suppressed_completion_cooldown",
          retryAfterMs: Math.max(1, this.completionCooldownMs - elapsed),
          suppressedCount: existing.suppressedCount,
        };
      }
    }
    const priorSuppressed = existing?.suppressedCount ?? 0;
    this.setBounded(this.completionWindows, sessionKey, {
      lastAllowedAtMs: nowMs,
      suppressedCount: 0,
      lastTouchedAtMs: nowMs,
    });
    return {
      allow: true,
      reason: "allowed",
      retryAfterMs: 0,
      suppressedCount: priorSuppressed,
    };
  }

  /** Convenience entry point for Relay `/v1/notify` notice dispatch. */
  shouldDeliverNotice(notice: Notice, nowMs = this.now()): PushAlertDecision {
    return this.evaluate(classifyNoticeForPushGate(notice), nowMs);
  }

  private blockingKey(sessionKey: string, fingerprint: string): string {
    return `${sessionKey}\u0000${normalizeKey(fingerprint, "blocking")}`;
  }

  private touchBounded<T>(map: Map<string, T>, key: string, value: T): void {
    map.delete(key);
    map.set(key, value);
  }

  private setBounded<T>(map: Map<string, T>, key: string, value: T): void {
    map.delete(key);
    while (map.size >= this.maxTrackedKeys) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
    map.set(key, value);
  }
}
