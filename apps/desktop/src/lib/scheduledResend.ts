/**
 * Rate-limit reset countdown parser and idempotent scheduled-resend controller.
 * Lets users schedule an automatic follow-up message once a provider rate-limit
 * window resets, holds with bounded backoff if the session is busy at due time,
 * supports 1-click cancellation, and guarantees each schedule dispatches at most once.
 */

/** Base re-check delay (ms) when a due scheduled resend finds the session still busy. */
export const SCHEDULED_RESEND_BUSY_HOLD_RETRY_MS = 3_000;
/** Upper bound on exponential backoff (ms) while holding for a busy session to settle. */
export const SCHEDULED_RESEND_BUSY_HOLD_MAX_BACKOFF_MS = 30_000;
/** Maximum consecutive busy-hold retries before expiring a stuck schedule cleanly. */
export const SCHEDULED_RESEND_MAX_HOLD_RETRIES = 60;
/** Small safety margin (ms) added past the provider reset boundary to avoid firing early. */
export const SCHEDULED_RESEND_SAFETY_BUFFER_MS = 2_000;
/** Lower bound (ms) for a valid parsed rate-limit countdown. */
export const SCHEDULED_RESEND_MIN_DELAY_MS = 1_000;
/** Upper bound (ms) for a valid parsed rate-limit countdown (24 hours). */
export const SCHEDULED_RESEND_MAX_DELAY_MS = 24 * 60 * 60 * 1_000;
/** Hard upper bound on simultaneously tracked agent schedules to prevent memory leaks. */
export const MAX_SCHEDULED_RESEND_AGENTS = 128;
/** Default follow-up prompt when the user schedules auto-resend without custom text. */
export const DEFAULT_SCHEDULED_RESEND_PROMPT = "继续";

export interface RateLimitResetHint {
  resetAtMs: number;
  delayMs: number;
  sourceText: string;
  label: string;
}

export type ScheduledResendStatus = "scheduled" | "holding" | "sending" | "sent" | "cancelled" | "failed";

export interface ScheduledResendEntry {
  scheduleId: number;
  agentKey: string;
  prompt: string;
  dueAtMs: number;
  createdAtMs: number;
  status: ScheduledResendStatus;
  holdAttempts: number;
  nextCheckAtMs: number;
  sourceLabel?: string;
  error?: string;
}

export interface ScheduledResendControllerDeps {
  isBusy: (agentKey: string) => boolean;
  send: (agentKey: string, prompt: string) => Promise<void> | void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  onChange?: (entry: ScheduledResendEntry | null, agentKey: string) => void;
  safetyBufferMs?: number;
  busyHoldRetryMs?: number;
  busyHoldMaxBackoffMs?: number;
  maxHoldRetries?: number;
  maxTrackedAgents?: number;
}

const RATE_LIMIT_CONTEXT_RE =
  /(?:rate[- ]?limit|quota|limit\s+reached|too\s+many\s+requests|429|resets?\s+(?:in|at)|retry[- ]?after|try\s+again\s+(?:in|at)|限流|额度|配额|冷却|重置|稍后再试|后重试)/i;

const ISO_RESET_RE =
  /(?:reset(?:s|_at|\s+at)?|retry[-_ ]?at|until)\s*[:=：]?\s*(\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)/i;

const RETRY_AFTER_MS_RE = /retry[-_ ]?after[-_ ]?ms\s*[:=]\s*(\d{3,10})\b/i;

const RELATIVE_EN_RE =
  /(?:resets?\s+in|try\s+again\s+in|retry\s+(?:after|in)|available\s+in|wait)\s+(?:about\s+|approx\.?\s*)?((?:\d+\s*(?:h|hr|hrs|hour|hours|m|min|mins|minute|minutes|s|sec|secs|second|seconds)\s*){1,3})/i;

const RELATIVE_ZH_RE =
  /(?:约\s*)?(\d+\s*(?:小时|分钟|分|秒)(?:\s*\d+\s*(?:分钟|分|秒))?)\s*后(?:重置|恢复|重试|可用)/i;

const WALL_CLOCK_RE =
  /(?:resets?\s+at|try\s+again\s+at|将于|将在)\s*(\d{1,2}):(\d{2})(?:\s*(AM|PM))?(?:\s*重置)?/i;

function parseDurationTokenMs(expr: string): number {
  let totalMs = 0;
  const re = /(\d+)\s*(hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s|小时|分钟|分|秒)/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(expr)) !== null) {
    const value = Number(match[1]);
    if (!Number.isFinite(value) || value < 0) continue;
    const unit = match[2]!.toLowerCase();
    if (unit.startsWith("h") || unit === "小时") totalMs += value * 3_600_000;
    else if (unit.startsWith("m") || unit === "分钟" || unit === "分") totalMs += value * 60_000;
    else if (unit.startsWith("s") || unit === "秒") totalMs += value * 1_000;
  }
  return totalMs;
}

/** Formats a remaining duration in ms into concise Chinese countdown text. */
export function formatResendCountdown(remainMs: number): string {
  const clamped = Math.max(0, Math.ceil(remainMs / 1_000));
  if (clamped <= 0) return "即将就绪";
  const hours = Math.floor(clamped / 3600);
  const mins = Math.floor((clamped % 3600) / 60);
  const secs = clamped % 60;
  if (hours > 0) return mins > 0 ? `${hours} 小时 ${mins} 分` : `${hours} 小时`;
  if (mins > 0) return secs > 0 ? `${mins} 分 ${String(secs).padStart(2, "0")} 秒` : `${mins} 分钟`;
  return `${secs} 秒`;
}

/**
 * Extracts a rate-limit reset timestamp from an error / quota status string.
 * Supports relative countdowns (`Resets in 14m`, `14 分钟后重置`), explicit ISO
 * timestamps, `retry_after_ms`, and wall-clock reset times (`Resets at 15:30`).
 */
export function detectRateLimitResetHint(
  rawText: string | undefined,
  nowMs = Date.now(),
): RateLimitResetHint | null {
  const text = (rawText || "").trim();
  if (!text || !RATE_LIMIT_CONTEXT_RE.test(text)) return null;

  const finalize = (resetAtMs: number, sourceText: string): RateLimitResetHint | null => {
    const delayMs = resetAtMs - nowMs;
    if (!Number.isFinite(delayMs) || delayMs < SCHEDULED_RESEND_MIN_DELAY_MS || delayMs > SCHEDULED_RESEND_MAX_DELAY_MS) {
      return null;
    }
    return {
      resetAtMs,
      delayMs,
      sourceText: sourceText.trim(),
      label: `${formatResendCountdown(delayMs)}后重置`,
    };
  };

  const isoMatch = ISO_RESET_RE.exec(text);
  if (isoMatch) {
    const parsed = Date.parse(isoMatch[1]!.replace(" ", "T"));
    if (Number.isFinite(parsed)) {
      const hint = finalize(parsed, isoMatch[0]);
      if (hint) return hint;
    }
  }

  const msMatch = RETRY_AFTER_MS_RE.exec(text);
  if (msMatch) {
    const ms = Number(msMatch[1]);
    if (Number.isFinite(ms)) {
      const hint = finalize(nowMs + ms, msMatch[0]);
      if (hint) return hint;
    }
  }

  const relEn = RELATIVE_EN_RE.exec(text);
  if (relEn) {
    const ms = parseDurationTokenMs(relEn[1]!);
    if (ms > 0) {
      const hint = finalize(nowMs + ms, relEn[0]);
      if (hint) return hint;
    }
  }

  const relZh = RELATIVE_ZH_RE.exec(text);
  if (relZh) {
    const ms = parseDurationTokenMs(relZh[1]!);
    if (ms > 0) {
      const hint = finalize(nowMs + ms, relZh[0]);
      if (hint) return hint;
    }
  }

  const clockMatch = WALL_CLOCK_RE.exec(text);
  if (clockMatch) {
    let hour = Number(clockMatch[1]);
    const minute = Number(clockMatch[2]);
    const meridiem = clockMatch[3]?.toUpperCase();
    if (Number.isInteger(hour) && Number.isInteger(minute) && minute >= 0 && minute <= 59) {
      if (meridiem === "PM" && hour >= 1 && hour <= 11) hour += 12;
      else if (meridiem === "AM" && hour === 12) hour = 0;
      if (hour >= 0 && hour <= 23) {
        const d = new Date(nowMs);
        d.setHours(hour, minute, 0, 0);
        if (d.getTime() <= nowMs) d.setDate(d.getDate() + 1);
        const hint = finalize(d.getTime(), clockMatch[0]);
        if (hint) return hint;
      }
    }
  }

  return null;
}

/** Computes exponential backoff delay (ms) while holding for a busy session. */
export function computeBusyHoldBackoffMs(
  attempt: number,
  baseMs = SCHEDULED_RESEND_BUSY_HOLD_RETRY_MS,
  maxMs = SCHEDULED_RESEND_BUSY_HOLD_MAX_BACKOFF_MS,
): number {
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const exponent = Math.min(safeAttempt - 1, 4);
  return Math.min(maxMs, baseMs * Math.pow(2, exponent));
}

interface InternalScheduleRecord {
  entry: ScheduledResendEntry;
  timer: ReturnType<typeof setTimeout> | null;
  dispatched: boolean;
}

/**
 * Manages per-agent rate-limit auto-resend timers with strict single-dispatch
 * semantics, busy-session hold + backoff re-check, 1-click cancellation, and
 * bounded memory.
 */
export class ScheduledResendController {
  private readonly deps: ScheduledResendControllerDeps;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (handle: ReturnType<typeof setTimeout>) => void;
  private readonly safetyBufferMs: number;
  private readonly busyHoldRetryMs: number;
  private readonly busyHoldMaxBackoffMs: number;
  private readonly maxHoldRetries: number;
  private readonly maxTrackedAgents: number;

  private readonly records = new Map<string, InternalScheduleRecord>();
  private nextId = 1;
  private disposed = false;

  constructor(deps: ScheduledResendControllerDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle));
    this.safetyBufferMs = Math.max(0, deps.safetyBufferMs ?? SCHEDULED_RESEND_SAFETY_BUFFER_MS);
    this.busyHoldRetryMs = Math.max(50, deps.busyHoldRetryMs ?? SCHEDULED_RESEND_BUSY_HOLD_RETRY_MS);
    this.busyHoldMaxBackoffMs = Math.max(
      this.busyHoldRetryMs,
      deps.busyHoldMaxBackoffMs ?? SCHEDULED_RESEND_BUSY_HOLD_MAX_BACKOFF_MS,
    );
    this.maxHoldRetries = Math.max(1, deps.maxHoldRetries ?? SCHEDULED_RESEND_MAX_HOLD_RETRIES);
    this.maxTrackedAgents = Math.max(1, deps.maxTrackedAgents ?? MAX_SCHEDULED_RESEND_AGENTS);
  }

  get activeCount(): number {
    return this.records.size;
  }

  get(agentKey: string): ScheduledResendEntry | null {
    const rec = this.records.get(agentKey);
    return rec ? { ...rec.entry } : null;
  }

  schedule(params: {
    agentKey: string;
    resetAtMs: number;
    prompt?: string;
    sourceLabel?: string;
  }): ScheduledResendEntry {
    if (this.disposed) {
      throw new Error("ScheduledResendController has been disposed");
    }
    const agentKey = params.agentKey.trim();
    if (!agentKey) throw new Error("agentKey is required");

    // Cancel any previous schedule for this agent first so timers never stack.
    this.cancel(agentKey);

    while (this.records.size >= this.maxTrackedAgents) {
      const oldest = this.records.keys().next().value;
      if (oldest === undefined) break;
      this.cancel(oldest);
    }

    const nowMs = this.now();
    const dueAtMs = Math.max(nowMs, params.resetAtMs + this.safetyBufferMs);
    const prompt = (params.prompt ?? "").trim() || DEFAULT_SCHEDULED_RESEND_PROMPT;
    const entry: ScheduledResendEntry = {
      scheduleId: this.nextId++,
      agentKey,
      prompt,
      dueAtMs,
      createdAtMs: nowMs,
      status: "scheduled",
      holdAttempts: 0,
      nextCheckAtMs: dueAtMs,
      ...(params.sourceLabel ? { sourceLabel: params.sourceLabel } : {}),
    };
    const record: InternalScheduleRecord = { entry, timer: null, dispatched: false };
    this.records.set(agentKey, record);
    this.armTimer(record, Math.max(0, dueAtMs - nowMs));
    this.emit(agentKey, entry);
    return { ...entry };
  }

  cancel(agentKey: string): boolean {
    const existing = this.records.get(agentKey);
    if (!existing) return false;
    if (existing.timer !== null) {
      this.clearTimer(existing.timer);
      existing.timer = null;
    }
    existing.dispatched = true;
    existing.entry = { ...existing.entry, status: "cancelled" };
    this.records.delete(agentKey);
    this.emit(agentKey, null);
    return true;
  }

  /** Allows the user to manually fire an armed schedule immediately without risking double send. */
  async triggerNow(agentKey: string): Promise<boolean> {
    const record = this.records.get(agentKey);
    if (!record || record.dispatched) return false;
    if (record.timer !== null) {
      this.clearTimer(record.timer);
      record.timer = null;
    }
    return this.dispatchRecord(record);
  }

  dispose(): void {
    this.disposed = true;
    for (const [key, rec] of this.records) {
      if (rec.timer !== null) {
        this.clearTimer(rec.timer);
        rec.timer = null;
      }
      rec.dispatched = true;
      this.emit(key, null);
    }
    this.records.clear();
  }

  private armTimer(record: InternalScheduleRecord, delayMs: number): void {
    if (this.disposed || record.dispatched) return;
    if (record.timer !== null) {
      this.clearTimer(record.timer);
      record.timer = null;
    }
    const expectedId = record.entry.scheduleId;
    record.timer = this.setTimer(() => {
      record.timer = null;
      void this.onDue(record.entry.agentKey, expectedId);
    }, Math.max(0, delayMs));
  }

  private async onDue(agentKey: string, expectedId: number): Promise<void> {
    if (this.disposed) return;
    const record = this.records.get(agentKey);
    if (!record || record.entry.scheduleId !== expectedId || record.dispatched) return;

    if (this.deps.isBusy(agentKey)) {
      const nextAttempt = record.entry.holdAttempts + 1;
      if (nextAttempt > this.maxHoldRetries) {
        record.dispatched = true;
        record.entry = {
          ...record.entry,
          status: "failed",
          holdAttempts: nextAttempt,
          error: "会话持续忙碌超时，已停止自动续发",
        };
        this.records.delete(agentKey);
        this.emit(agentKey, record.entry);
        return;
      }
      const backoffMs = computeBusyHoldBackoffMs(
        nextAttempt,
        this.busyHoldRetryMs,
        this.busyHoldMaxBackoffMs,
      );
      record.entry = {
        ...record.entry,
        status: "holding",
        holdAttempts: nextAttempt,
        nextCheckAtMs: this.now() + backoffMs,
      };
      this.emit(agentKey, record.entry);
      this.armTimer(record, backoffMs);
      return;
    }

    await this.dispatchRecord(record);
  }

  private async dispatchRecord(record: InternalScheduleRecord): Promise<boolean> {
    if (this.disposed || record.dispatched) return false;
    // Flip latch synchronously before awaiting `send` so concurrent triggers can NEVER double-send.
    record.dispatched = true;
    const agentKey = record.entry.agentKey;
    record.entry = { ...record.entry, status: "sending" };
    this.emit(agentKey, record.entry);
    try {
      await this.deps.send(agentKey, record.entry.prompt);
      record.entry = { ...record.entry, status: "sent" };
      if (this.records.get(agentKey)?.entry.scheduleId === record.entry.scheduleId) {
        this.records.delete(agentKey);
      }
      this.emit(agentKey, record.entry);
      return true;
    } catch (err) {
      record.entry = {
        ...record.entry,
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
      };
      if (this.records.get(agentKey)?.entry.scheduleId === record.entry.scheduleId) {
        this.records.delete(agentKey);
      }
      this.emit(agentKey, record.entry);
      return false;
    }
  }

  private emit(agentKey: string, entry: ScheduledResendEntry | null): void {
    try {
      this.deps.onChange?.(entry ? { ...entry } : null, agentKey);
    } catch {
      /* ignore listener errors */
    }
  }
}
