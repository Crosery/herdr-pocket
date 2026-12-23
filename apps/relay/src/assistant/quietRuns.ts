/**
 * Quiet run exit handling (`NO_REPLY` / `quiet_no_update`), wake fingerprinting,
 * calendar task input parsing, and compact event rendering helpers.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  ASSISTANT_MEMORY_LIMITS,
  TASK_SCHEDULED_TIME_RE,
  isValidCalendarDateKey,
  resolveTaskExecutor,
  type ConvEvent,
  type NoticeVerdict,
  type TaskExecutor,
  type TaskPriority,
  type TaskStatus,
  type WorkspaceTask,
} from "@herdr-pocket/protocol";
import { GOAL_MODE_MAX_ROUNDS } from "./goalLoop.ts";
import type { Occasion } from "./prompts.ts";
import { computeNextScheduledOccurrence } from "./scheduledDispatch.ts";
import { clip, noEmoji, oneLine } from "./speech.ts";
import { timeZone, utcOffset, zonedDateKey, zonedDateTimeToEpochMs } from "./timezone.ts";

/** Base non-text tool rounds (call / woken / review). */
export const MAX_TOOL_ROUNDS = 8;
/** Base chat tool rounds for lightweight checks. */
export const TEXT_TOOL_ROUNDS = 12;
/** Expanded round budget for interactive browser, desktop, web, or whole-site exploration. */
export const DEEP_EXPLORATION_TEXT_TOOL_ROUNDS = 36;

export const INTERACTIVE_EXPLORATION_TOOLS = new Set([
  "browser_act",
  "browser_run",
  "browser_net",
  "computer_act",
  "computer_devices",
  "web_search",
  "fetch_webpage",
  "read_file",
  "list_files",
  "inspect_workspace",
]);

const BACKGROUND_GOAL_PROGRESS_RE = /^后台任务\s+`goal_/;
const ASSISTANT_HANDOFF_TEXT_RE =
  /(?:agentHandoff|等待用户接管|等待用户协助|把浏览器交还给我|交还\s*AI|等你接管|你先(?:登|登录|扫|扫码|验证|操作|接管|填)|请(?:先)?(?:在|到|展开|点开)?[^\n。]{0,16}(?:登录|扫码|验证|接管|完成登录|输入密码|输入验证码)|手动完成(?:登录|验证|操作)|移交人工|等待人工|交给你(?:先)?(?:登录|处理|操作|完成)|hand\s*-?\s*off|take\s+over|log\s*in\s+and\s+(?:let\s+me\s+know|tell\s+me)|complete\s+(?:the\s+)?(?:login|verification|captcha))/i;
const ASSISTANT_HANDOFF_STEP_RE = /(?:等待用户接管|handoff|agentHandoff|人工接管)/i;
const DEEP_EXPLORATION_QUERY_RE =
  /(?:整个页面|整个网站|全站|都看一遍|全部看一遍|看遍|详细看|仔细看|逐个|挨个|点开看|刷一刷|刷一下|逛一逛|深度调研|完整看|多翻几页|多看一会儿|全流程|把[^\n]{1,16}都看)/;

function extractRecentMessageText(msg: { text?: string; content?: unknown }): string {
  if (typeof msg.text === "string" && msg.text.trim()) return msg.text;
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    const parts: string[] = [];
    for (const blk of msg.content) {
      if (!blk || typeof blk !== "object") continue;
      const rec = blk as { type?: unknown; text?: unknown; content?: unknown };
      if (rec.type === "text" && typeof rec.text === "string") parts.push(rec.text);
      else if (rec.type === "tool_result" && typeof rec.content === "string") parts.push(rec.content);
    }
    return parts.join("\n");
  }
  return "";
}

export function hasRecentAssistantBrowserHandoff(
  recentMessages: ReadonlyArray<{ role?: string; text?: string; content?: unknown; steps?: readonly string[] }>,
): boolean {
  let idx = recentMessages.length - 1;
  while (idx >= 0 && recentMessages[idx]?.role === "user") idx -= 1;
  while (idx >= 0) {
    const item = recentMessages[idx]!;
    if (item.role === "user") break;
    if (item.role === "assistant") {
      const text = extractRecentMessageText(item);
      if (BACKGROUND_GOAL_PROGRESS_RE.test(text.trim())) {
        idx -= 1;
        continue;
      }
      if (ASSISTANT_HANDOFF_TEXT_RE.test(text)) return true;
      if (Array.isArray(item.steps) && item.steps.some((s) => ASSISTANT_HANDOFF_STEP_RE.test(s))) return true;
      return false;
    }
    idx -= 1;
  }
  return false;
}

export function resolveTurnRoundBudget(opts: {
  occasion: Occasion;
  explicitMaxRounds?: number;
  userQuery?: string;
  usedTools?: readonly string[];
  stagnated?: boolean;
  goalMode?: boolean;
}): number {
  if (opts.explicitMaxRounds !== undefined) return opts.explicitMaxRounds;
  if (opts.occasion !== "text" && opts.occasion !== "goal_background") return MAX_TOOL_ROUNDS;
  if (opts.stagnated) return TEXT_TOOL_ROUNDS;
  if (opts.goalMode || opts.occasion === "goal_background") return GOAL_MODE_MAX_ROUNDS;
  if (opts.userQuery && DEEP_EXPLORATION_QUERY_RE.test(opts.userQuery)) return DEEP_EXPLORATION_TEXT_TOOL_ROUNDS;
  if (opts.usedTools?.some((name) => INTERACTIVE_EXPLORATION_TOOLS.has(name))) return DEEP_EXPLORATION_TEXT_TOOL_ROUNDS;
  return TEXT_TOOL_ROUNDS;
}

export function promisesLookWithoutTools(text: string): boolean {
  const s = text.trim();
  if (!s || s.length > 200) return false;
  return /(?:我先?|现在|这就|马上|我去|我来|帮你)(?:去|先|把|给)?[^。！？\n]{0,20}(?:看看|看下|看一眼|读一遍|读一下|查一下|查查|翻一下|翻翻)/.test(s);
}

/** Canonical silent-exit tokens that suppress user-visible chat output cleanly. */
export const QUIET_NO_REPLY_TOKEN = "NO_REPLY";
export const QUIET_NO_UPDATE_TOKEN = "quiet_no_update";

/** Leading holdback window used by streaming buffers to prevent silent tokens from flashing. */
export const QUIET_STREAM_HOLDBACK_CHARS = 24;

/** Truncated SHA-256 hex digest length (96 bits) used for normalized terminal wake fingerprints. */
export const WAKE_FINGERPRINT_HASH_HEX_LEN = 24;

/** Max characters for a calendar task notice lead line before spilling details below. */
export const CALENDAR_NOTICE_BODY_MAX_CHARS = 90;

/** Non-progress verdicts suppressed from re-emitting when structured agent state has not advanced. */
export const NON_PROGRESS_WAKE_VERDICTS: ReadonlySet<NoticeVerdict> = new Set(["paused", "decide", "stopped"]);

const QUIET_EXACT_RE = /^(?:\[\s*)?(?:NO_REPLY|quiet_no_update|不用说)(?:\s*\])?[.。!！\s]*$/i;
const QUIET_ASCII_EXACT_RE = /^(?:\[\s*)?(?:NO_REPLY|quiet_no_update)(?:\s*\])?[.。!！\s]*$/i;

/**
 * Only ASCII quiet-exit sentinels are held back during live streaming; Chinese prose
 * starting with "不用..." (e.g. "不用说客气话") is NEVER held back for 24 chars.
 */
const QUIET_STREAM_CANDIDATE_PREFIXES = [
  "NO_REPLY",
  "[NO_REPLY]",
  "quiet_no_update",
  "[quiet_no_update]",
] as const;

/** Returns true when a completed model reply explicitly requests a quiet/no-op exit. */
export function isQuietNoUpdateReply(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  return QUIET_EXACT_RE.test(trimmed);
}

/**
 * Returns true while `raw` is still an ambiguous prefix of an ASCII quiet-exit sentinel
 * (`NO_REPLY`, `quiet_no_update`) so streaming buffers hold back initial bytes without
 * stalling normal Chinese replies such as "不用说客气话".
 */
export function isPotentialQuietPrefix(raw: string): boolean {
  const trimmed = raw.trimStart();
  if (!trimmed) return true;
  if (QUIET_ASCII_EXACT_RE.test(trimmed)) return true;
  if (trimmed.length > QUIET_STREAM_HOLDBACK_CHARS) return false;
  const lower = trimmed.toLowerCase();
  for (const token of QUIET_STREAM_CANDIDATE_PREFIXES) {
    if (token.toLowerCase().startsWith(lower)) {
      return true;
    }
  }
  return false;
}

export interface QuietTurnDisposition {
  readonly quiet: boolean;
  readonly reason?: "no_reply" | "quiet_no_update";
  readonly text: string;
}

/**
 * Resolves whether a finished turn should exit silently without emitting a chat bubble.
 * Quiet exits are honored on background/scheduled/woken/review channels, or when an explicit
 * `NO_REPLY` / `quiet_no_update` sentinel is emitted with no user-facing attachments or actions.
 */
export function resolveQuietTurnDisposition(
  rawText: string,
  opts: {
    occasion: Occasion;
    hasActions?: boolean;
    hasAttachments?: boolean;
  },
): QuietTurnDisposition {
  const trimmed = rawText.trim();
  if (!trimmed) return { quiet: false, text: "" };
  if (opts.hasActions || opts.hasAttachments) {
    return { quiet: false, text: rawText };
  }
  if (/^(?:\[\s*)?quiet_no_update(?:\s*\])?[.。!！\s]*$/i.test(trimmed)) {
    return { quiet: true, reason: "quiet_no_update", text: "" };
  }
  if (/^(?:\[\s*)?NO_REPLY(?:\s*\])?[.。!！\s]*$/i.test(trimmed)) {
    return { quiet: true, reason: "no_reply", text: "" };
  }
  if (
    (opts.occasion === "woken" ||
      opts.occasion === "scheduled_task" ||
      opts.occasion === "background_review") &&
    trimmed === "不用说"
  ) {
    return { quiet: true, reason: "quiet_no_update", text: "" };
  }
  return { quiet: false, text: rawText };
}

/**
 * Builds a structured background-goal progress event payload instead of spamming
 * raw `goal_xxx` heartbeat bubbles into the user's main chat thread.
 */
export function buildQuietGoalProgressEvent(info: {
  goalId: string;
  traceId: string;
  round: number;
  maxRounds: number;
  phase: "active" | "resting" | "completed" | "blocked";
  lastStep: string;
  handoffPending: boolean;
}): {
  kind: "goal.progress";
  level: "info" | "warn";
  msg: string;
  data: Record<string, unknown>;
} {
  return {
    kind: "goal.progress",
    level: info.handoffPending ? "warn" : "info",
    msg: `goal(${info.goalId}) round ${info.round}/${info.maxRounds} [${info.phase}]: ${clip(oneLine(info.lastStep), 140)}`,
    data: {
      goalId: info.goalId,
      traceId: info.traceId,
      round: info.round,
      maxRounds: info.maxRounds,
      phase: info.phase,
      lastStep: clip(oneLine(info.lastStep), 180),
      handoffPending: info.handoffPending,
    },
  };
}

/**
 * Returns the most recent unfinished `tool_call` in `events` — i.e., one that has no
 * matching `tool_result` (by `call_id`) and was NOT already superseded by an
 * `assistant_message`, `turn_end`, or newer `user_message`.
 */
export function findPendingBlockedToolCall(
  events: readonly ConvEvent[],
): Extract<ConvEvent, { kind: "tool_call" }> | undefined {
  const completedCallIds = new Set<string>();
  let sawUnmatchedToolResult = false;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i]!;
    if (e.kind === "tool_result") {
      if (e.call_id) completedCallIds.add(e.call_id);
      else sawUnmatchedToolResult = true;
      continue;
    }
    if (e.kind === "turn_end" || e.kind === "user_message") {
      return undefined;
    }
    if (e.kind === "assistant_message" && e.text.trim().length > 0) {
      return undefined;
    }
    if (e.kind === "tool_call") {
      if (e.call_id && completedCallIds.has(e.call_id)) continue;
      if (!e.call_id && sawUnmatchedToolResult) continue;
      return e;
    }
  }
  return undefined;
}

/**
 * Normalizes a terminal tail snapshot for deterministic wake fingerprinting.
 * Strips purely volatile UI chrome (ANSI escapes, spinner glyphs, wall-clock timestamps,
 * and live elapsed/countdown timers) while preserving semantic prompts, errors, and tool names.
 */
export function normalizeTerminalForWakeFingerprint(terminal: string): string {
  if (!terminal) return "";
  const stripped = terminal
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/[\u2800-\u28ff◐◓◑◒◴◷◶◵✻✽✶✳✢]/g, "")
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, "<TS>")
    .replace(/\b(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?\b/g, "<CLOCK>")
    .replace(
      /(?:用时|耗时|已用时?|已等待?|等了|运行了?|还有|剩余|等待?|约)\s*\d+(?:\.\d+)?\s*(?:小时|时|分钟|分|秒|ms|s|m|h)(?:\s*\d+(?:\.\d+)?\s*(?:分钟|分|秒|s|m))?/gi,
      "<ELAPSED>",
    )
    .replace(/\d+(?:\.\d+)?\s*(?:小时|分钟|分|秒)(?:后|之后)/g, "<ELAPSED>后")
    .replace(
      /\b(?:elapsed|waiting|for|in|after)\s+\d+(?:\.\d+)?\s*(?:ms|s|sec|secs|m|min|mins|h|hr|hrs)(?:\s+\d+(?:\.\d+)?\s*(?:s|sec|secs|m|min|mins))?\b/gi,
      "<ELAPSED>",
    )
    .replace(/\(\s*\d+(?:\.\d+)?\s*(?:ms|s|m|h)(?:\s+\d+(?:\.\d+)?\s*(?:s|m))?\s*\)/gi, "(<ELAPSED>)")
    .replace(/(?:^|[\s·|•-])\d+(?:\.\d+)?(?:h(?:\s*\d+(?:\.\d+)?m)?|m(?:\s*\d+(?:\.\d+)?s)?|ms|s)\b/gi, " <ELAPSED>");
  return stripped
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

export function normalizeNoticeTextForDedup(text: string): string {
  if (!text) return "";
  return normalizeTerminalForWakeFingerprint(text)
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, "<DATE>")
    .replace(/\s+/g, " ")
    .trim();
}

export function hashWakeContent(raw: string): string {
  if (!raw) return "";
  return createHash("sha256").update(raw).digest("hex").slice(0, WAKE_FINGERPRINT_HASH_HEX_LEN);
}

export function hashTerminalForWakeFingerprint(terminal: string): string {
  const norm = normalizeTerminalForWakeFingerprint(terminal);
  if (!norm) return "";
  return hashWakeContent(norm);
}

/** Splits a calendar task reply cleanly into lead `body` + non-duplicating `details`. */
export function splitCalendarNoticeBodyAndDetails(rawReply: string): { body: string; details?: string } {
  const normalized = rawReply.replace(/\r/g, "").trim();
  if (!normalized) return { body: "" };
  const lines = normalized.split("\n").map((l) => l.trimEnd());
  const firstNonEmptyIdx = lines.findIndex((l) => l.trim().length > 0);
  if (firstNonEmptyIdx < 0) return { body: "" };
  const firstLine = lines[firstNonEmptyIdx]!.trim();
  const restText = lines.slice(firstNonEmptyIdx + 1).join("\n").trim();
  const firstLineLen = Array.from(firstLine).length;
  if (!restText) {
    if (firstLineLen <= CALENDAR_NOTICE_BODY_MAX_CHARS) {
      return { body: firstLine };
    }
    return {
      body: clip(oneLine(firstLine), CALENDAR_NOTICE_BODY_MAX_CHARS),
      details: firstLine,
    };
  }
  if (firstLineLen <= CALENDAR_NOTICE_BODY_MAX_CHARS) {
    return { body: firstLine, details: restText };
  }
  return {
    body: clip(oneLine(firstLine), CALENDAR_NOTICE_BODY_MAX_CHARS),
    details: normalized,
  };
}

/** Resolves the exact trigger epoch ms for a calendar task, or null if not scheduled to a specific time. */
export function resolveScheduledTaskDueAt(task: WorkspaceTask, tz = timeZone()): number | null {
  if (typeof task.triggerAt === "number" && Number.isSafeInteger(task.triggerAt) && task.triggerAt > 0) {
    return task.triggerAt;
  }
  if (task.dateKey && task.dateKey !== "backlog" && task.scheduledTime && TASK_SCHEDULED_TIME_RE.test(task.scheduledTime)) {
    return zonedDateTimeToEpochMs(task.dateKey, task.scheduledTime, tz);
  }
  return null;
}

export function parseRecurrenceInput(raw: unknown): WorkspaceTask["recurrence"] | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const kind = r.kind;
  if (kind !== "daily" && kind !== "weekdays" && kind !== "weekly" && kind !== "cron") return undefined;
  const times = Array.isArray(r.times)
    ? r.times.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim()).slice(0, 12)
    : typeof r.time === "string" && r.time.trim().length > 0
      ? [r.time.trim()]
      : undefined;
  const daysOfWeek = Array.isArray(r.daysOfWeek)
    ? r.daysOfWeek.filter((x): x is number => typeof x === "number" && Number.isInteger(x) && x >= 0 && x <= 6)
    : undefined;
  const excludeDates = Array.isArray(r.excludeDates)
    ? r.excludeDates.filter((x): x is string => typeof x === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x.trim())).map((x) => x.trim()).slice(0, 64)
    : undefined;
  return {
    kind,
    ...(times?.length ? { times } : {}),
    ...(daysOfWeek?.length ? { daysOfWeek } : {}),
    ...(typeof r.cronExpr === "string" && r.cronExpr.trim() ? { cronExpr: r.cronExpr.trim() } : {}),
    ...(excludeDates?.length ? { excludeDates } : {}),
    ...(typeof r.skipWeekends === "boolean" ? { skipWeekends: r.skipWeekends } : {}),
    ...(typeof r.skipPublicHolidays === "boolean" ? { skipPublicHolidays: r.skipPublicHolidays } : {}),
    ...(typeof r.tzOffsetMinutes === "number" && Number.isInteger(r.tzOffsetMinutes) ? { tzOffsetMinutes: r.tzOffsetMinutes } : {}),
    ...(typeof r.paused === "boolean" ? { paused: r.paused } : {}),
  };
}

function fmtTaskTime(t: number): string {
  return new Date(t).toLocaleString("zh-CN", { timeZone: timeZone(), hour12: false, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function buildCalendarTaskFromInput(
  input: Record<string, unknown>,
  now: number,
  pinnedTodayKey?: string,
  resolveAgentKey?: (raw: string) => string,
): { task: WorkspaceTask; schedSummary: string } {
  const title = typeof input.title === "string" ? noEmoji(input.title).trim().slice(0, 160) : "";
  if (!title) throw new Error("任务标题不能为空");
  const recurrence = parseRecurrenceInput(input.recurrence);
  const rawAction = input.scheduled_action;
  let scheduledAction: WorkspaceTask["scheduledAction"] | undefined;
  if (rawAction && typeof rawAction === "object" && !Array.isArray(rawAction)) {
    const a = rawAction as Record<string, unknown>;
    const rawAgent = typeof a.agent === "string" ? a.agent.trim() : typeof a.agentKey === "string" ? a.agentKey.trim() : "";
    const text = typeof a.text === "string" ? a.text.trim().slice(0, 2000) : "";
    if (a.kind === "send_to_agent" && rawAgent && text) {
      const resolvedKey = resolveAgentKey ? resolveAgentKey(rawAgent) : rawAgent;
      scheduledAction = {
        kind: "send_to_agent",
        agentKey: resolvedKey,
        text,
        enter: a.enter !== false,
        approvedByUser: true,
      };
    }
  }
  const rawDate = typeof input.date_key === "string" ? input.date_key.trim() : "";
  let dateKey =
    rawDate === "backlog"
      ? "backlog"
      : rawDate === "today" || !rawDate
        ? (pinnedTodayKey ?? zonedDateKey(now))
        : isValidCalendarDateKey(rawDate)
          ? rawDate
          : (() => {
              throw new Error("date_key 需要是合法的 YYYY-MM-DD 日期、today 或 backlog");
            })();
  let rawSched = typeof input.scheduled_time === "string" ? input.scheduled_time.trim() : "";
  if (rawSched && !TASK_SCHEDULED_TIME_RE.test(rawSched)) {
    throw new Error("scheduled_time 需要是 HH:MM 或 HH:MM-HH:MM，如 09:30 或 14:00-15:00");
  }
  let triggerAt: number | undefined;
  if (typeof input.trigger_at === "number" && Number.isSafeInteger(input.trigger_at) && input.trigger_at > 0) {
    triggerAt = input.trigger_at;
  } else if (typeof input.trigger_at === "string" && input.trigger_at.trim()) {
    const parsed = Date.parse(input.trigger_at.trim());
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error(`trigger_at 不是合法 ISO 时间，例如 2026-12-14T09:30:00${utcOffset(now)}`);
    }
    triggerAt = Math.round(parsed);
  } else if (recurrence) {
    const occ = computeNextScheduledOccurrence(recurrence, now, rawSched || "09:00");
    if (!occ) throw new Error("周期规则在未来 400 天内没有可触发的时间点，请检查 Cron 或排除日期");
    dateKey = occ.dateKey;
    rawSched = occ.scheduledTime;
    triggerAt = occ.triggerAt;
  } else if (rawSched && dateKey !== "backlog") {
    const resolved = zonedDateTimeToEpochMs(dateKey, rawSched);
    if (resolved === null || !Number.isSafeInteger(resolved) || resolved < 0) {
      throw new Error(`排期时间 ${dateKey} ${rawSched} 在当前时区（${timeZone()}）不存在或超出有效时间戳范围，请调整时间或传精确 ISO trigger_at`);
    }
    triggerAt = resolved;
  }
  const hasScheduleTarget = Boolean(triggerAt !== undefined || (dateKey !== "backlog" && rawSched));
  if (dateKey === "backlog" && rawSched && triggerAt === undefined) {
    throw new Error("待排期（backlog）任务没有具体日期，不能只填时间段来开启自动唤醒；请指定 YYYY-MM-DD 日期或精确 ISO trigger_at");
  }
  const explicitExecutor: TaskExecutor | undefined =
    input.executor === "human" || input.executor === "assistant" ? input.executor : undefined;
  const triggerAssistant =
    explicitExecutor === "human"
      ? false
      : typeof input.trigger_assistant === "boolean"
        ? input.trigger_assistant
        : hasScheduleTarget;
  if (triggerAssistant && !hasScheduleTarget) {
    throw new Error("开启到点自动唤醒需要指定合法日期+时段（date_key + scheduled_time）或精确 ISO trigger_at");
  }
  const resolvedExecutor: TaskExecutor | undefined =
    explicitExecutor ??
    (resolveTaskExecutor({
      title,
      source: "assistant",
      recurrence,
      scheduledAction,
      scheduledTime: rawSched || undefined,
      triggerAssistant,
    }) === "assistant"
      ? "assistant"
      : undefined);
  const status: TaskStatus =
    input.status === "doing" || input.status === "review" || input.status === "done" ? input.status : "todo";
  const priority: TaskPriority =
    input.priority === "p0" || input.priority === "p2" ? input.priority : "p1";
  const goal = typeof input.goal === "string" && input.goal.trim() ? noEmoji(input.goal).trim().slice(0, 400) : undefined;
  const notes = typeof input.notes === "string" && input.notes.trim() ? noEmoji(input.notes).trim().slice(0, 2000) : undefined;
  const linkedMemoryIds = Array.isArray(input.linked_memory_ids)
    ? [...new Set(input.linked_memory_ids.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim()))].slice(
        0,
        ASSISTANT_MEMORY_LIMITS.maxLinkedTaskIds,
      )
    : undefined;
  const task: WorkspaceTask = {
    id: `task${Date.now().toString(36)}${randomUUID().slice(0, 6)}`,
    title,
    ...(goal ? { goal } : {}),
    ...(notes ? { notes } : {}),
    ...(linkedMemoryIds?.length ? { linkedMemoryIds } : {}),
    dateKey,
    ...(rawSched ? { scheduledTime: rawSched } : {}),
    ...(triggerAt !== undefined ? { triggerAt } : {}),
    ...(triggerAssistant
      ? { triggerAssistant: true }
      : (input.trigger_assistant === false || explicitExecutor === "human") && hasScheduleTarget
        ? { triggerAssistant: false }
        : {}),
    ...(resolvedExecutor ? { executor: resolvedExecutor } : {}),
    ...(recurrence ? { recurrence } : {}),
    ...(scheduledAction ? { scheduledAction, assigneeAgentKey: scheduledAction.agentKey } : {}),
    status,
    priority,
    source: "assistant",
    createdAt: now,
    updatedAt: now,
  };
  const schedSummary = rawSched
    ? `（${dateKey} ${rawSched}${triggerAssistant ? "，到点会自动唤醒我查看并回复" : ""}）`
    : triggerAt
      ? `（${fmtTaskTime(triggerAt)}${triggerAssistant ? "，到点会自动唤醒我查看并回复" : ""}）`
      : `（${dateKey === "backlog" ? "待排期" : dateKey}）`;
  return { task, schedSummary };
}

export function renderEvents(events: ConvEvent[]): string {
  const out: string[] = [];
  for (const e of events) {
    switch (e.kind) {
      case "user_message":
        if (!e.synthetic) out.push(`[我对它说] ${clip(e.text, 1200)}`);
        break;
      case "assistant_message":
        out.push(`[它] ${clip(e.text, 3000)}`);
        break;
      case "tool_call":
        out.push(`[它调用工具] ${e.name}：${clip(oneLine(toolInput(e.input)), 160)}`);
        break;
      case "tool_result":
        if (e.is_error) out.push(`[它的工具出错] ${clip(oneLine(e.output), 200)}`);
        break;
      case "turn_end":
        out.push("[这一轮结束]");
        break;
    }
  }
  return out.join("\n") || "（没有对话记录）";
}

export function toolInput(input: unknown): string {
  if (input && typeof input === "object") {
    const o = input as Record<string, unknown>;
    for (const k of ["command", "description", "file_path", "path", "pattern", "url", "query", "prompt"]) {
      if (typeof o[k] === "string") return o[k] as string;
    }
    return JSON.stringify(input);
  }
  return String(input ?? "");
}

export function argSummary(input: Record<string, unknown>): string {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) out[k] = typeof v === "string" ? clip(oneLine(v), 200) : v;
  return clip(JSON.stringify(out), 400);
}

export function headTail(s: string, head: number, tailN: number): string {
  const chars = Array.from(s);
  return chars.length <= head + tailN ? s : `${chars.slice(0, head).join("")}\n…（中间省略）…\n${chars.slice(-tailN).join("")}`;
}

export function tail(s: string, n: number): string {
  return s.length > n ? `…${s.slice(-n)}` : s;
}
