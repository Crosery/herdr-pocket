/**
 * Scheduled Calendar Task Timeout Recovery, Side-Effect Fence & Priority-Aware Alerting (`P0-A`).
 *
 * Prevents three production defects observed on recurring scheduled tasks:
 * 1. P2/P1 routine briefings firing `[紧急]` (`urgent: true`) alerts on transient timeout/error.
 * 2. Transient read-only timeouts immediately skipping the occurrence to tomorrow without a bounded
 *    idempotent retry, while discarding all partial findings gathered in earlier tool rounds.
 * 3. Leaving yesterday's `trace.executionResult` without structured run-status metadata, or
 *    re-running a task that had already performed a mutating write side effect (`unverified`).
 */
import type {
  AssistantTriageTier,
  ScheduledRunStatus,
  TaskExecutionTrace,
  WorkspaceTask,
  WorkspaceTaskRecurrence,
} from "@herdr-pocket/protocol";
import type { AssistantPluginMap } from "./pluginContracts.ts";
import { clip, oneLine } from "./speech.ts";
import { READ_ONLY_TOOLS } from "./toolRegistry.ts";
export {
  buildCalendarAutoMemoryOptions,
  buildCalendarInteractionToken,
  buildScheduledNoLlmFallbackText,
  extractSeamToolTargetId,
  formatCalendarTaskListOutput,
  formatCalendarTaskListProgress,
  prepareTaskTraceForNewOccurrence,
  resolveBlockedWakeOutcome,
  shouldEnforceReplyClaimGate,
} from "./scheduledTaskFormatting.ts";

/** Default bounded retries for read-only scheduled task transient failures (timeout / 429 / 5xx / empty reply). */
export const SCHEDULED_TASK_MAX_RETRIES = 2;
/** Default backoff delays (ms) before retry #1 and retry #2. */
export const SCHEDULED_TASK_RETRY_BACKOFF_MS: readonly number[] = [30_000, 90_000];
/** Maximum length of `trace.partialSummary` saved when a multi-round task fails mid-way. */
export const SCHEDULED_TASK_PARTIAL_SUMMARY_MAX_CHARS = 600;
/** Maximum length of `trace.failedStage` diagnostic tag. */
export const SCHEDULED_TASK_FAILED_STAGE_MAX_CHARS = 120;

/** Browser ops proven strictly read-only (no clicks, typing, navigation, or page mutation). */
const SCHEDULED_READ_ONLY_BROWSER_OPS = new Set([
  "spaces",
  "tabs",
  "list_tabs",
  "snapshot",
  "read",
  "screenshot",
  "extract",
  "status",
  "get",
  "inspect",
  "visual_tags",
  "visual_diff",
  "describe",
  "timeline",
  "net_list",
  "net_body",
]);

/** Tab sub-actions proven read-only (`open`, `switch`, `close`, and unknown actions mutate tab state). */
const SCHEDULED_READ_ONLY_TAB_ACTIONS = new Set(["list", "get"]);

/** Network-inspector actions proven strictly read-only (explicitly excludes `clear` and unknown actions). */
const SCHEDULED_READ_ONLY_BROWSER_NET_ACTIONS = new Set([
  "list",
  "body",
  "get",
  "read",
  "status",
  "inspect",
  "tail",
  "summary",
]);

/**
 * Strict proven-read-only allowlist (fail-closed): ONLY tools & operations explicitly proven
 * side-effect-free may auto-retry after a transient failure. Unknown tools, unknown ops/actions,
 * mutating tab sub-actions (`open`/`switch`/`close`), and write/clear operations return false.
 */
export function isScheduledToolProvenReadOnly(toolName: string, input?: unknown): boolean {
  const rec = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
  if (toolName === "browser_act") {
    if (typeof rec?.op !== "string") return false;
    const op = rec.op.trim().toLowerCase();
    if (!SCHEDULED_READ_ONLY_BROWSER_OPS.has(op)) return false;
    if (op === "tabs") {
      if (rec.tabAction === undefined || rec.tabAction === null || rec.tabAction === "") return true;
      return typeof rec.tabAction === "string" && SCHEDULED_READ_ONLY_TAB_ACTIONS.has(rec.tabAction.trim().toLowerCase());
    }
    return true;
  }
  if (toolName === "browser_net") {
    if (rec?.action === undefined || rec?.action === null || rec?.action === "") return true;
    return typeof rec.action === "string" && SCHEDULED_READ_ONLY_BROWSER_NET_ACTIONS.has(rec.action.trim().toLowerCase());
  }
  return READ_ONLY_TOOLS.has(toolName);
}

/** Returns true if executing `toolName` with `input` is NOT proven read-only (fail-closed side-effect fence). */
export function isScheduledToolWrite(toolName: string, input?: unknown): boolean {
  return !isScheduledToolProvenReadOnly(toolName, input);
}

/** Returns true when `toolName` will be synchronously blocked at the capability/plugin gate with zero side effects. */
export function isScheduledToolCapabilityBlocked(
  toolName: string,
  allow: ReadonlySet<string> | undefined,
  plugins: AssistantPluginMap,
): boolean {
  if (allow && !allow.has(toolName)) return true;
  if ((toolName === "browser_act" || toolName === "browser_run" || toolName === "browser_net") && !plugins.browser) return true;
  if ((toolName === "fetch_webpage" || toolName === "web_search") && !plugins.webfetch) return true;
  if (toolName === "inspect_workspace" && !plugins.workspace) return true;
  return false;
}

/** Thrown before tool execution when the occurrence fence was invalidated while awaiting the model. */
export class ScheduledFenceStaleError extends Error {
  readonly toolName: string;
  constructor(toolName: string) {
    super(`scheduled_fence_stale:${toolName}`);
    this.name = "ScheduledFenceStaleError";
    this.toolName = toolName;
  }
}

/** Thrown fail-closed before executing a write tool if persisting pre-write intent failed. */
export class ScheduledWriteIntentError extends Error {
  readonly toolName: string;
  constructor(toolName: string, cause?: unknown) {
    super(`scheduled_write_intent_failed:${toolName}:${cause instanceof Error ? cause.message : String(cause ?? "")}`);
    this.name = "ScheduledWriteIntentError";
    this.toolName = toolName;
  }
}

/** Per-attempt progress tracker wired into `Assistant.run(...)` so partial findings survive timeouts/errors. */
export class ScheduledRunTracker {
  lastRound = 0;
  hasSideEffectWrite = false;
  hasCapabilityError = false;
  hasSuccessfulWebFetch = false;
  lastToolName?: string;
  readonly completedSteps: string[] = [];
  readonly collectedNotes: string[] = [];
  readonly startedAtMs: number;
  private readonly onBeforeSideEffectWrite?: (toolName: string) => void;
  private readonly isFenceValid?: () => boolean;

  constructor(
    nowMs: number,
    opts?: { onBeforeSideEffectWrite?: (toolName: string) => void; isFenceValid?: () => boolean },
  ) {
    this.startedAtMs = nowMs;
    this.onBeforeSideEffectWrite = opts?.onBeforeSideEffectWrite;
    this.isFenceValid = opts?.isFenceValid;
  }

  setRound(round: number): void {
    this.lastRound = round;
  }

  /** Verifies live fence & persists pre-write intent BEFORE any non-read-only tool executes (fail-closed). */
  beforeToolCall(toolName: string, input: unknown, opts?: { capabilityBlocked?: boolean }): void {
    if (this.isFenceValid && !this.isFenceValid()) {
      throw new ScheduledFenceStaleError(toolName);
    }
    this.lastToolName = toolName;
    if (opts?.capabilityBlocked) {
      this.hasCapabilityError = true;
      return;
    }
    if (isScheduledToolWrite(toolName, input) && !this.hasSideEffectWrite) {
      try {
        this.onBeforeSideEffectWrite?.(toolName);
      } catch (err) {
        throw new ScheduledWriteIntentError(toolName, err);
      }
      this.hasSideEffectWrite = true;
    }
  }

  recordToolCall(
    toolName: string,
    input: unknown,
    isError: boolean,
    note?: string,
    step?: string,
    opts?: { capabilityBlocked?: boolean },
  ): void {
    this.lastToolName = toolName;
    if (opts?.capabilityBlocked) {
      this.hasCapabilityError = true;
      return;
    }
    if (isScheduledToolWrite(toolName, input)) {
      this.hasSideEffectWrite = true;
    }
    if (!isError) {
      if (toolName === "fetch_webpage" || toolName === "web_search" || toolName === "browser_act" || toolName === "browser_run") {
        this.hasSuccessfulWebFetch = true;
      }
      const label = step?.trim() || toolName;
      if (label && this.completedSteps.length < 16) this.completedSteps.push(clip(oneLine(label), 80));
      if (note?.trim() && this.collectedNotes.length < 8) {
        this.collectedNotes.push(clip(oneLine(note), 180));
      }
    }
  }

  buildPartialSummary(): string | undefined {
    if (this.collectedNotes.length === 0 && this.completedSteps.length === 0) return undefined;
    const parts: string[] = [];
    if (this.completedSteps.length > 0) {
      parts.push(`已完成步骤：${this.completedSteps.slice(0, 6).join("；")}`);
    }
    if (this.collectedNotes.length > 0) {
      parts.push(`已收集结果：${this.collectedNotes.slice(0, 4).join(" | ")}`);
    }
    return clip(parts.join("。"), SCHEDULED_TASK_PARTIAL_SUMMARY_MAX_CHARS);
  }
}

export type ScheduledTransientKind =
  | "timeout"
  | "rate_limit_429"
  | "upstream_5xx"
  | "empty_reply"
  | "side_effect_unverified"
  | "fatal";

export interface ScheduledFailureClassification {
  readonly status: ScheduledRunStatus;
  readonly recoverable: boolean;
  readonly transientKind: ScheduledTransientKind;
  readonly failedStage: string;
  readonly reason: string;
}

const TIMEOUT_ERR_RE = /first_token_timeout|acp_stream_|timed?\s*out|\btimeout\b|etimedout|超时/i;
const RATE_LIMIT_ERR_RE = /\b429\b|rate.?limit|too many requests|quota|限流|额度/i;
const UPSTREAM_5XX_RE = /\b50[0234]\b|overloaded|service unavailable|econnreset|econnrefused|fetch failed|unconfirmed/i;

/** Classifies a scheduled task failure and strictly forbids retrying after any write side effect. */
export function classifyScheduledFailure(input: {
  err?: unknown;
  emptyReply?: boolean;
  tracker: ScheduledRunTracker;
}): ScheduledFailureClassification {
  const { err, emptyReply, tracker } = input;
  const rawMsg = err instanceof Error ? err.message : err ? String(err) : emptyReply ? "empty_reply" : "unknown_error";
  const roundTag = `round_${tracker.lastRound}`;
  const toolSuffix = tracker.lastToolName ? `:${tracker.lastToolName}` : "";

  if (err instanceof ScheduledWriteIntentError) {
    return {
      status: "failed",
      recoverable: false,
      transientKind: "fatal",
      failedStage: clip(`${roundTag}_write_intent_failed:${err.toolName}`, SCHEDULED_TASK_FAILED_STAGE_MAX_CHARS),
      reason: rawMsg,
    };
  }
  if (rawMsg === "capability_unavailable" || rawMsg.startsWith("unverified_scheduled_outcome")) {
    return {
      status: "failed",
      recoverable: false,
      transientKind: "fatal",
      failedStage: clip(`${roundTag}_${rawMsg === "capability_unavailable" ? "capability_unavailable" : "unverified_outcome"}${toolSuffix}`, SCHEDULED_TASK_FAILED_STAGE_MAX_CHARS),
      reason: rawMsg,
    };
  }
  if (tracker.hasSideEffectWrite) {
    return {
      status: "unverified",
      recoverable: false,
      transientKind: "side_effect_unverified",
      failedStage: clip(`${roundTag}_unverified${toolSuffix}`, SCHEDULED_TASK_FAILED_STAGE_MAX_CHARS),
      reason: rawMsg,
    };
  }
  if (emptyReply) {
    return {
      status: "failed",
      recoverable: true,
      transientKind: "empty_reply",
      failedStage: clip(`${roundTag}_empty_reply${toolSuffix}`, SCHEDULED_TASK_FAILED_STAGE_MAX_CHARS),
      reason: "empty_reply",
    };
  }
  if (TIMEOUT_ERR_RE.test(rawMsg)) {
    return {
      status: "timed_out",
      recoverable: true,
      transientKind: "timeout",
      failedStage: clip(`${roundTag}_timeout${toolSuffix}`, SCHEDULED_TASK_FAILED_STAGE_MAX_CHARS),
      reason: rawMsg,
    };
  }
  if (RATE_LIMIT_ERR_RE.test(rawMsg)) {
    return {
      status: "failed",
      recoverable: true,
      transientKind: "rate_limit_429",
      failedStage: clip(`${roundTag}_rate_limit${toolSuffix}`, SCHEDULED_TASK_FAILED_STAGE_MAX_CHARS),
      reason: rawMsg,
    };
  }
  if (UPSTREAM_5XX_RE.test(rawMsg)) {
    return {
      status: "failed",
      recoverable: true,
      transientKind: "upstream_5xx",
      failedStage: clip(`${roundTag}_upstream_5xx${toolSuffix}`, SCHEDULED_TASK_FAILED_STAGE_MAX_CHARS),
      reason: rawMsg,
    };
  }
  return {
    status: "failed",
    recoverable: false,
    transientKind: "fatal",
    failedStage: clip(`${roundTag}_error${toolSuffix}`, SCHEDULED_TASK_FAILED_STAGE_MAX_CHARS),
    reason: rawMsg,
  };
}

/**
 * Strictly maps scheduled task priority to failure notification urgency:
 * P2/P1 routine briefings NEVER emit `[紧急]` (`urgent: true`); only P0 critical tasks may escalate.
 */
export function resolveScheduledFailureAlertPolicy(
  task: Pick<WorkspaceTask, "priority">,
): { readonly triageTier: AssistantTriageTier; readonly urgent: boolean } {
  if (task.priority === "p0") {
    return { triageTier: 2, urgent: true };
  }
  return { triageTier: 1, urgent: false };
}

/** Deterministic occurrence-scoped retry dedup key (`cal-retry:${taskId}:${dueAt}`). */
export function scheduledRetryKey(taskId: string, dueAt: number): string {
  return `cal-retry:${taskId}:${dueAt}`;
}

export interface ScheduledRetryConfig {
  readonly maxRetries?: number;
  readonly backoffMs?: readonly number[];
}

/** Tracks bounded per-occurrence retry counts and timers so retries are idempotent and clean on shutdown. */
export class ScheduledRetryManager {
  private readonly maxRetries: number;
  private readonly backoffMs: readonly number[];
  private readonly attempts = new Map<string, number>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pendingMeta = new Map<string, { expireAt: number; onExpire: () => void }>();

  constructor(cfg?: ScheduledRetryConfig) {
    this.maxRetries =
      typeof cfg?.maxRetries === "number" && Number.isFinite(cfg.maxRetries) && cfg.maxRetries >= 0
        ? Math.floor(cfg.maxRetries)
        : SCHEDULED_TASK_MAX_RETRIES;
    this.backoffMs = cfg?.backoffMs && cfg.backoffMs.length > 0 ? cfg.backoffMs : SCHEDULED_TASK_RETRY_BACKOFF_MS;
  }

  getAttemptCount(taskId: string, dueAt: number): number {
    return this.attempts.get(scheduledRetryKey(taskId, dueAt)) ?? 0;
  }

  /** Seeds prior retry count recovered from persisted SQLite `task.trace.retryCount` after restart. */
  seedAttemptCount(taskId: string, dueAt: number, priorCount: number): void {
    if (!Number.isFinite(priorCount) || priorCount <= 0) return;
    const key = scheduledRetryKey(taskId, dueAt);
    const cur = this.attempts.get(key) ?? 0;
    if (priorCount > cur) this.attempts.set(key, Math.floor(priorCount));
  }

  /** Returns true while a bounded retry timer is actively armed for any occurrence of `taskId`. */
  hasPendingRetry(taskId: string): boolean {
    const prefix = `cal-retry:${taskId}:`;
    for (const key of this.timers.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }

  /** Schedules one bounded retry if recoverable and within budget; returns `{ scheduled: false }` when exhausted. */
  scheduleRetry(
    taskId: string,
    dueAt: number,
    recoverable: boolean,
    onFire: () => void,
    opts?: { nowMs?: number; onExpire?: () => void },
  ): { scheduled: boolean; attempt: number; delayMs: number; retryKey: string } {
    const retryKey = scheduledRetryKey(taskId, dueAt);
    const prev = this.attempts.get(retryKey) ?? 0;
    if (!recoverable || prev >= this.maxRetries) {
      return { scheduled: false, attempt: prev, delayMs: 0, retryKey };
    }
    const nextAttempt = prev + 1;
    this.attempts.set(retryKey, nextAttempt);
    const delayMs = this.backoffMs[Math.min(prev, this.backoffMs.length - 1)] ?? 30_000;
    const prevTimer = this.timers.get(retryKey);
    if (prevTimer) clearTimeout(prevTimer);
    const timer = setTimeout(() => {
      this.timers.delete(retryKey);
      this.pendingMeta.delete(retryKey);
      onFire();
    }, delayMs);
    timer.unref?.();
    this.timers.set(retryKey, timer);
    if (opts?.nowMs !== undefined && opts.onExpire) {
      this.pendingMeta.set(retryKey, { expireAt: opts.nowMs + delayMs + 5 * 60_000, onExpire: opts.onExpire });
    }
    return { scheduled: true, attempt: nextAttempt, delayMs, retryKey };
  }

  /** Retires stale pending retries whose clock jumped far past their retry window (e.g. sleep/virtual clock). */
  retireExpired(nowMs: number): number {
    let retired = 0;
    for (const [key, meta] of [...this.pendingMeta.entries()]) {
      if (nowMs < meta.expireAt) continue;
      const timer = this.timers.get(key);
      if (timer) clearTimeout(timer);
      this.timers.delete(key);
      this.attempts.delete(key);
      this.pendingMeta.delete(key);
      retired += 1;
      meta.onExpire();
    }
    return retired;
  }

  clear(taskId: string, dueAt: number): void {
    const key = scheduledRetryKey(taskId, dueAt);
    this.attempts.delete(key);
    this.pendingMeta.delete(key);
    const timer = this.timers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(key);
    }
  }

  /** Cancels every armed retry timer and attempt counter for `taskId` (pause/human/disarm/reschedule). */
  cancelTask(taskId: string): void {
    const prefix = `cal-retry:${taskId}:`;
    for (const [key, timer] of this.timers.entries()) {
      if (key.startsWith(prefix)) {
        clearTimeout(timer);
        this.timers.delete(key);
      }
    }
    for (const key of [...this.attempts.keys()]) {
      if (key.startsWith(prefix)) this.attempts.delete(key);
    }
    for (const key of [...this.pendingMeta.keys()]) {
      if (key.startsWith(prefix)) this.pendingMeta.delete(key);
    }
  }

  close(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.attempts.clear();
    this.pendingMeta.clear();
  }
}

export interface ScheduledTraceMetaPatch {
  readonly lastRunStatus: ScheduledRunStatus;
  readonly failedStage?: string;
  readonly lastAttemptAt: number;
  readonly recoverable: boolean;
  readonly partialSummary?: string;
  readonly retryCount?: number;
}

/** Builds the next `TaskExecutionTrace` with clean structured run-status fields (clearing failure fields on `ok`). */
export function buildScheduledTaskTrace(
  prevTrace: TaskExecutionTrace,
  opts: {
    nowMs: number;
    messageId: string;
    replyText: string;
    nextExecutionResult?: string;
    meta?: ScheduledTraceMetaPatch;
  },
): TaskExecutionTrace {
  const {
    lastRunStatus: _prevStatus,
    failedStage: _prevStage,
    lastAttemptAt: _prevAttempt,
    recoverable: _prevRecoverable,
    partialSummary: _prevPartial,
    retryCount: _prevRetry,
    ...rest
  } = prevTrace;
  const meta = opts.meta;
  const preservedPartial = meta?.partialSummary?.trim() || prevTrace.partialSummary?.trim() || undefined;
  const statusFields = meta
    ? meta.lastRunStatus === "ok"
      ? { lastRunStatus: "ok" as const, lastAttemptAt: meta.lastAttemptAt, recoverable: false }
      : {
          lastRunStatus: meta.lastRunStatus,
          lastAttemptAt: meta.lastAttemptAt,
          recoverable: meta.recoverable,
          ...(meta.failedStage ? { failedStage: clip(meta.failedStage, SCHEDULED_TASK_FAILED_STAGE_MAX_CHARS) } : {}),
          ...(preservedPartial ? { partialSummary: clip(preservedPartial, SCHEDULED_TASK_PARTIAL_SUMMARY_MAX_CHARS) } : {}),
          ...(meta.retryCount !== undefined && meta.retryCount > 0 ? { retryCount: meta.retryCount } : {}),
        }
    : {
        ...(prevTrace.lastRunStatus ? { lastRunStatus: prevTrace.lastRunStatus } : {}),
        ...(prevTrace.failedStage ? { failedStage: prevTrace.failedStage } : {}),
        ...(prevTrace.lastAttemptAt !== undefined ? { lastAttemptAt: prevTrace.lastAttemptAt } : {}),
        ...(prevTrace.recoverable !== undefined ? { recoverable: prevTrace.recoverable } : {}),
        ...(prevTrace.partialSummary ? { partialSummary: prevTrace.partialSummary } : {}),
        ...(prevTrace.retryCount !== undefined ? { retryCount: prevTrace.retryCount } : {}),
      };
  return {
    ...rest,
    ...statusFields,
    ...(opts.nextExecutionResult ? { executionResult: opts.nextExecutionResult } : {}),
    messages: opts.replyText
      ? [
          ...prevTrace.messages,
          { id: opts.messageId, role: "assistant" as const, text: clip(opts.replyText, 2000), ts: opts.nowMs },
        ].slice(-200)
      : prevTrace.messages,
  };
}

/** Formats natural, concise user-facing copy with zero raw diagnostic tags, title repetition, or nagging prompts. */
export function formatScheduledFailureCopy(input: {
  taskTitle: string;
  classification: ScheduledFailureClassification;
  partialSummary?: string;
  willRetry: boolean;
  attempt: number;
}): string {
  const { classification, partialSummary, willRetry } = input;
  if (classification.transientKind === "side_effect_unverified") {
    return "这次巡检在执行更改后意外中断，为避免重复操作没有自动重跑，需要时再核对一下即可。";
  }
  if (classification.transientKind === "empty_reply") {
    return willRetry
      ? "这次巡检暂时未返回有效回复，尚未得出核查结论，稍后会自动再试一次。"
      : "这次巡检暂时未返回有效回复，尚未得出核查结论。";
  }
  if (classification.transientKind === "timeout") {
    return partialSummary
      ? "这次巡检响应超时，未能全部汇总完，前面查到的进展已先记下。"
      : "这次巡检响应超时，这次未能按时完成汇总。";
  }
  if (classification.transientKind === "rate_limit_429") {
    return "这次巡检遇到模型限流，暂时未能完成汇总。";
  }
  return partialSummary
    ? "这次巡检中途未能完成，前面查到的进展已先记下。"
    : "这次巡检这次未能顺利完成。";
}

/** Formats structured internal trace note saved exclusively to `task.trace.messages` (never sent to user notices). */
export function formatScheduledTraceDiagnosticNote(input: {
  classification: ScheduledFailureClassification;
  partialSummary?: string;
  willRetry: boolean;
  attempt: number;
}): string {
  const parts = [
    `状态=${input.classification.status}`,
    `阶段=${input.classification.failedStage}`,
    ...(input.willRetry ? [`自动重试第 ${input.attempt} 次`] : []),
    ...(input.partialSummary ? [`部分进展：${input.partialSummary}`] : []),
  ];
  return parts.join("；");
}

export interface ScheduledFailurePlan {
  readonly classification: ScheduledFailureClassification;
  readonly partialSummary?: string;
  readonly copy: string;
  readonly traceNote: string;
  readonly traceMeta: ScheduledTraceMetaPatch;
  readonly retryScheduled: boolean;
  readonly retryAttempt: number;
  readonly shouldEmitNotice: boolean;
  readonly localOnly: boolean;
  readonly noticeTitle: string;
  readonly triageTier: AssistantTriageTier;
  readonly urgent: boolean;
  readonly stateFingerprintTag: string;
}

/** Coordinates failure classification, bounded retry scheduling, trace metadata, and priority-gated notice policy. */
export function buildScheduledFailurePlan(input: {
  task: Pick<WorkspaceTask, "id" | "title" | "priority" | "recurrence" | "trace">;
  dueAt: number;
  nowMs: number;
  tracker: ScheduledRunTracker;
  retryManager: ScheduledRetryManager;
  onRetryFire: () => void;
  onRetryExpire?: () => void;
  err?: unknown;
  emptyReply?: boolean;
}): ScheduledFailurePlan {
  const { task, dueAt, nowMs, tracker, retryManager, onRetryFire, onRetryExpire, err, emptyReply = false } = input;
  const classification = classifyScheduledFailure({ err, emptyReply, tracker });
  const partialSummary = tracker.buildPartialSummary() ?? task.trace?.partialSummary?.trim() ?? undefined;
  const alertPolicy = resolveScheduledFailureAlertPolicy(task);
  const retry = retryManager.scheduleRetry(task.id, dueAt, classification.recoverable, onRetryFire, { nowMs, onExpire: onRetryExpire });
  const copy = formatScheduledFailureCopy({
    taskTitle: task.title,
    classification,
    partialSummary,
    willRetry: retry.scheduled,
    attempt: retry.attempt,
  });
  const traceNote = formatScheduledTraceDiagnosticNote({
    classification,
    partialSummary,
    willRetry: retry.scheduled,
    attempt: retry.attempt,
  });
  const lastRunStatus: ScheduledRunStatus =
    !retry.scheduled && partialSummary && classification.status !== "unverified" ? "partial" : classification.status;
  const prefix = alertPolicy.urgent
    ? emptyReply
      ? "重点任务未得出结果"
      : classification.status === "unverified"
        ? "重点任务待核查"
        : "重点任务中断"
    : emptyReply
      ? "日历任务未得出结果"
      : classification.status === "unverified"
        ? "日历任务待核查"
        : "日历任务出错";
  return {
    classification,
    partialSummary,
    copy,
    traceNote,
    traceMeta: {
      lastRunStatus,
      failedStage: classification.failedStage,
      lastAttemptAt: nowMs,
      recoverable: retry.scheduled,
      partialSummary,
      retryCount: retry.attempt,
    },
    retryScheduled: retry.scheduled,
    retryAttempt: retry.attempt,
    shouldEmitNotice: !retry.scheduled || !task.recurrence,
    localOnly: !alertPolicy.urgent,
    noticeTitle: `${prefix} · ${clip(task.title, 28)}`,
    triageTier: alertPolicy.triageTier,
    urgent: alertPolicy.urgent,
    stateFingerprintTag: `${classification.transientKind}:${dueAt}:${retry.scheduled ? "pending" : "final"}`,
  };
}

/** Returns true if a pending retry for `fenceDueAt` has already been superseded by a newer occurrence (`nowMs >= nextDue`). */
export function isScheduledRetrySupersededByNextOccurrence(
  task: Pick<WorkspaceTask, "recurrence" | "scheduledTime" | "dateKey">,
  fenceDueAt: number,
  nowMs: number,
  computeNext: (
    rec: WorkspaceTaskRecurrence,
    afterMs: number,
    fallbackTime: string,
    anchorDateKey?: string,
  ) => { triggerAt: number } | null,
): boolean {
  if (!task.recurrence || task.recurrence.paused) return false;
  const fallbackTime = task.scheduledTime?.split("-")[0]?.trim() || "09:00";
  const nextOcc = computeNext(task.recurrence, fenceDueAt, fallbackTime, task.dateKey);
  return Boolean(nextOcc && nowMs >= nextOcc.triggerAt);
}

const CAPABILITY_MISSING_RE = /(?:没有|缺少|未开启|未启用|无可用|无法使用).{0,18}(?:网页|浏览器|联网|网络|工具|插件)/;
const CANNOT_COMPLETE_RE = /(?:无法|没法|不能|未能).{0,14}(?:查看|访问|核对|完成|执行|获取|打开)/;
const WEB_TASK_CUE_RE = /(?:公开网页|网页|浏览器|核对原始页面|抓取|联网)/;

/** Detects when a scheduled task failed because required web/browser capability was disabled or unavailable. */
export function detectScheduledCapabilityFailure(input: {
  task: Pick<WorkspaceTask, "title" | "goal" | "sourceUrl">;
  replyText: string;
  tracker: ScheduledRunTracker;
}): string | null {
  const { task, replyText, tracker } = input;
  if (tracker.hasCapabilityError && tracker.completedSteps.length === 0) return "capability_unavailable";
  const requiresWeb = Boolean(task.sourceUrl?.trim()) || WEB_TASK_CUE_RE.test(`${task.title} ${task.goal ?? ""}`);
  if (requiresWeb && !tracker.hasSuccessfulWebFetch && CAPABILITY_MISSING_RE.test(replyText) && CANNOT_COMPLETE_RE.test(replyText)) {
    return "capability_unavailable";
  }
  return null;
}
