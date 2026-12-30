/**
 * Unified pre-write validation, cross-field timezone consistency, SQLite-persisted
 * retry deduplication journal, prose-only no-write guard, and reply-consistency check
 * for single, batch, and update calendar task tools (`create_calendar_task`,
 * `batch_create_calendar_tasks`, `update_calendar_task`, `batch_update_calendar_tasks`).
 *
 * Enforces:
 *  1. Prose/rewrite/polish requests ("润色这句话：...", "只改文字，不要添加任务") -> 0 mutations.
 *  2. Cross-field temporal integrity in the active user timezone:
 *     - `dateKey` vs `zonedDateKey(triggerAt)` vs explicit user date (no `backlog` leak)
 *     - `scheduledTime` start/end (no inverted range, exact minute match `0m` tolerance)
 *     - `triggerAt` instant vs `zonedDateTimeToEpochMs(dateKey, startHHMM)` (catches wrong zone/hour/day)
 *     - missing clock when user explicitly specified a clock time
 *  3. Explicit user intent constraints: recurrence (once vs daily/weekly), executor (human vs assistant),
 *     `triggerAssistant`, future-task `status !== "done"`, and title(s) match.
 *  4. Per-item SQLite retry deduplication (`assistant.calendar_task_write_journal`) across restarts
 *     for BOTH single and batch creation.
 *  5. Final reply-vs-store consistency check catching fabricated times or false success after rejection.
 */
import { resolveTaskExecutor, type WorkspaceTask } from "@herdr-pocket/protocol";
import type { Store } from "../store.ts";
import {
  classifyCalendarTurnPolicy,
  normalizeTitleForMatch,
  parseCalendarRequestPlan,
} from "./calendarClausePlanner.ts";
import {
  createCalendarTurnWriteLedger,
  matchAndValidateAgainstLedger,
  resolveLedgerCalendarReplyGuard,
  validateTaskAgainstClauseSpec,
  type CalendarTurnWriteLedger,
  type ClauseValidationCode,
} from "./calendarClauseLedger.ts";
import { buildCalendarTaskFromInput } from "./quietRuns.ts";
import { clip, oneLine } from "./speech.ts";
import { zonedDateKey, zonedParts } from "./timezone.ts";
import type { WorkspaceStore } from "./workspace.ts";
import {
  extractRequestedClockTime,
  extractRequestedDateKey,
  isProseOnlyNoWriteRequest,
  isRetryQuery,
} from "./reminderValidation.ts";

export { createCalendarTurnWriteLedger, type CalendarTurnWriteLedger };

const CALENDAR_JOURNAL_SETTING_KEY = "assistant.calendar_task_write_journal";
const CALENDAR_JOURNAL_MAX_ENTRIES = 64;
const CALENDAR_RETRY_WINDOW_MS = 90 * 60_000;
/** Explicit clock times on calendar tasks must match exact minute (`09:04` != `09:00`). */
const CALENDAR_CLOCK_TOLERANCE_MINUTES = 0;
const TRIGGER_EPOCH_TOLERANCE_MS = 60_000;

export interface CalendarWriteJournalEntry {
  readonly id: string;
  readonly title: string;
  readonly dateKey: string;
  readonly scheduledTime?: string;
  readonly createdAt: number;
  turnErrored?: boolean;
}

const GENERIC_NON_TITLE_WORDS = new Set([
  "日历", "任务", "日程", "安排", "提醒", "明天", "明早", "今天", "后天", "上午", "下午", "晚上",
  "帮我", "添加", "新建", "创建", "跟进", "一下", "一个", "一条", "两条", "同时", "时间", "定时",
]);

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function addDays(dateKey: string, days: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) return dateKey;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function formatTaskHumanWhen(task: WorkspaceTask, nowMs: number): string {
  const today = zonedDateKey(nowMs);
  const tomorrow = addDays(today, 1);
  const timeStart = task.scheduledTime?.split("-")[0]?.trim() ?? "";
  const tm = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(timeStart);
  const hm = tm
    ? { hour: Number(tm[1]), minute: Number(tm[2]) }
    : task.triggerAt !== undefined
      ? zonedParts(task.triggerAt)
      : null;
  if (hm) {
    const { hour, minute: min } = hm;
    if (task.dateKey === tomorrow) {
      if (hour >= 5 && hour < 12 && min === 0) return `明早 ${hour} 点`;
      return `明天 ${pad2(hour)}:${pad2(min)}`;
    }
    if (task.dateKey === today) {
      return min === 0 ? `今天 ${hour} 点` : `今天 ${pad2(hour)}:${pad2(min)}`;
    }
    return `${task.dateKey} ${pad2(hour)}:${pad2(min)}`;
  }
  return task.dateKey === tomorrow ? "明天" : task.dateKey === today ? "今天" : task.dateKey;
}

function extractExplicitTaskTitles(query: string): string[] | null {
  const colon = /(?:添加|新建|创建|安排|建)(?:[一二两三四五\d]+[个条项]?)?(?:日历|定时)?(?:任务|日程)\s*[：:]\s*([^。！？!?\n]{2,120})/.exec(query);
  if (colon?.[1]) {
    const parts = colon[1].split(/[、，,；;和与]+/).map((s) => s.trim()).filter((s) => s.length >= 2);
    if (parts.length > 0) return parts;
  }
  const quoted = /(?:添加|新建|创建|安排|建)(?:[一二两三四五\d]+[个条项]?)?(?:日历|定时)?(?:任务|日程)[^「“\n]{0,6}[「“]([^」”\n]{2,80})[」”]/.exec(query);
  if (quoted?.[1]) return [quoted[1].trim()];
  return null;
}

function normalizeForMatch(s: string): string {
  return s.replace(/[\s「」『』"'`.,，。！？!?：:（）()\-_]/g, "").toLowerCase();
}

function titleMatchesUserRequest(title: string, query: string): boolean {
  if (!query || isRetryQuery(query)) return true;
  const normTitle = normalizeForMatch(title);
  if (!normTitle) return true;
  const explicitList = extractExplicitTaskTitles(query);
  if (explicitList) {
    return explicitList.some((exp) => {
      const normExp = normalizeForMatch(exp);
      return Boolean(normExp) && (normTitle.includes(normExp) || normExp.includes(normTitle));
    });
  }
  if (!/(?:添加|新建|创建|安排|跟进|提醒)/.test(query)) return true;
  const normQuery = normalizeForMatch(query);
  if (normQuery.includes(normTitle)) return true;
  if (normTitle.length < 4) return true;
  let checkedBigrams = 0;
  for (let i = 0; i <= normTitle.length - 2; i += 1) {
    const bg = normTitle.slice(i, i + 2);
    if (GENERIC_NON_TITLE_WORDS.has(bg)) continue;
    checkedBigrams += 1;
    if (normQuery.includes(bg)) return true;
  }
  return checkedBigrams === 0;
}

function parseScheduledTimeRange(scheduledTime: string | undefined): {
  startHHMM: string;
  startMin: number;
  endMin?: number;
} | null {
  if (!scheduledTime) return null;
  const parts = scheduledTime.split("-").map((s) => s.trim()).filter(Boolean);
  const sMatch = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(parts[0] ?? "");
  if (!sMatch) return null;
  const startMin = Number(sMatch[1]) * 60 + Number(sMatch[2]);
  const startHHMM = `${pad2(Number(sMatch[1]))}:${pad2(Number(sMatch[2]))}`;
  if (parts.length >= 2) {
    const eMatch = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(parts[1] ?? "");
    if (!eMatch) return null;
    const endMin = Number(eMatch[1]) * 60 + Number(eMatch[2]);
    return { startHHMM, startMin, endMin };
  }
  return { startHHMM, startMin };
}

function loadCalendarJournal(store: Store): CalendarWriteJournalEntry[] {
  const raw = store.getSetting(CALENDAR_JOURNAL_SETTING_KEY);
  return Array.isArray(raw) ? (raw as CalendarWriteJournalEntry[]) : [];
}

function saveCalendarJournal(store: Store, entries: CalendarWriteJournalEntry[]): void {
  store.putSetting(CALENDAR_JOURNAL_SETTING_KEY, entries.slice(-CALENDAR_JOURNAL_MAX_ENTRIES));
}

export function recordCalendarJournalWrite(store: Store, entry: CalendarWriteJournalEntry): void {
  const list = loadCalendarJournal(store).filter((e) => e.id !== entry.id);
  list.push(entry);
  saveCalendarJournal(store, list);
}

/** Marks calendar tasks created during a faulted/timed-out turn so retries reuse instead of duplicating. */
export function markCalendarJournalTurnErrored(store: Store, taskIds: readonly string[]): void {
  if (taskIds.length === 0) return;
  const idSet = new Set(taskIds);
  const list = loadCalendarJournal(store);
  let changed = false;
  for (const item of list) {
    if (idSet.has(item.id) && !item.turnErrored) {
      item.turnErrored = true;
      changed = true;
    }
  }
  if (changed) saveCalendarJournal(store, list);
}

export type CalendarValidationFailureCode = ClauseValidationCode;

/**
 * Validates cross-field temporal integrity AND explicit user intent constraints BEFORE persisting.
 * Shared across `create_calendar_task`, `batch_create_calendar_tasks`, and `update_calendar_task`.
 */
export function validateCalendarTaskAgainstUserQuery(
  task: WorkspaceTask,
  userQuery: string,
  nowMs: number,
  opts?: { allowPastDate?: boolean; isUpdate?: boolean; ledger?: CalendarTurnWriteLedger; pinnedTodayKey?: string },
): { ok: true; clauseIndex?: number | null } | { ok: false; code: CalendarValidationFailureCode; reason: string } {
  if (opts?.ledger && !opts.isUpdate) {
    return matchAndValidateAgainstLedger(opts.ledger, task, nowMs, opts);
  }
  const plan = parseCalendarRequestPlan(userQuery, nowMs);
  if (plan.policy.isRetry || plan.clauses.length === 0) {
    return validateTaskAgainstClauseSpec(task, null, nowMs, opts);
  }
  if (plan.clauses.length === 1) {
    return validateTaskAgainstClauseSpec(task, plan.clauses[0]!, nowMs, opts);
  }
  const matched =
    plan.clauses.find((c) => c.title && normalizeTitleForMatch(task.title).includes(normalizeTitleForMatch(c.title))) ??
    plan.clauses[0]!;
  return validateTaskAgainstClauseSpec(task, matched, nowMs, opts);
}

export type ValidatedCreateCalendarTaskResult =
  | { kind: "blocked_prose"; out: string; step: string }
  | { kind: "rejected"; reason: string; out: string; step: string }
  | { kind: "reused"; task: WorkspaceTask; out: string; step: string }
  | { kind: "created"; task: WorkspaceTask; version: number; out: string; step: string };

/** Executes single `create_calendar_task` with prose-guard, clause-ledger validation, and SQLite retry dedup. */
export function executeValidatedCreateCalendarTask(deps: {
  input: Record<string, unknown>;
  userQuery: string;
  skipUserQueryValidation?: boolean;
  ledger?: CalendarTurnWriteLedger;
  nowMs: number;
  pinnedTodayKey?: string;
  store: Store;
  workspace: WorkspaceStore;
  resolveTargetKey: (raw: string) => string;
}): ValidatedCreateCalendarTaskResult {
  const { input, userQuery, skipUserQueryValidation, ledger, nowMs, pinnedTodayKey, store, workspace, resolveTargetKey } = deps;
  const policy = skipUserQueryValidation ? null : (ledger?.plan.policy ?? classifyCalendarTurnPolicy(userQuery));

  if (!skipUserQueryValidation && policy && policy.directive !== "allow") {
    if (ledger) ledger.blockedWriteAttempted = true;
    return {
      kind: "blocked_prose",
      out: "用户没有要求写入日历任务，已跳过创建。",
      step: "跳过写入日历任务",
    };
  }

  const { task, schedSummary } = buildCalendarTaskFromInput(input, nowMs, pinnedTodayKey, resolveTargetKey);

  // 1. Validate structural + per-clause user intent constraints BEFORE touching WorkspaceStore
  const check = validateCalendarTaskAgainstUserQuery(task, skipUserQueryValidation ? "" : userQuery, nowMs, {
    ledger: skipUserQueryValidation ? undefined : ledger,
    pinnedTodayKey,
  });
  if (!check.ok) {
    if (ledger) ledger.rejectedWrites.push({ title: task.title, reason: check.reason });
    return {
      kind: "rejected",
      reason: check.reason,
      out: `未创建日历任务：${check.reason}`,
      step: "未写入日历任务",
    };
  }

  // 2. Cross-restart retry deduplication via persisted SQLite journal
  const normTitle = normalizeForMatch(task.title);
  const journal = loadCalendarJournal(store);
  const retryLike = !skipUserQueryValidation && isRetryQuery(userQuery);
  for (let i = journal.length - 1; i >= 0; i -= 1) {
    const prev = journal[i]!;
    if (nowMs - prev.createdAt > CALENDAR_RETRY_WINDOW_MS) continue;
    if (!prev.turnErrored && !retryLike) continue;
    if (normalizeForMatch(prev.title) !== normTitle) continue;
    if (prev.dateKey !== task.dateKey) continue;
    if ((prev.scheduledTime ?? "") !== (task.scheduledTime ?? "")) continue;
    const live = workspace.getTask(prev.id)?.task;
    if (live && live.status !== "done") {
      if (ledger) {
        if (typeof check.clauseIndex === "number") ledger.satisfied.set(check.clauseIndex, live);
        ledger.createdTasks.push(live);
      }
      return {
        kind: "reused",
        task: live,
        out: `这条日历任务刚才已经建好了：${live.id}（${live.title} ${schedSummary}），没有重复创建。`,
        step: "复用了已有日历任务",
      };
    }
  }

  const row = workspace.upsertTask(task);
  if (ledger) {
    if (typeof check.clauseIndex === "number") ledger.satisfied.set(check.clauseIndex, task);
    ledger.createdTasks.push(task);
  }
  recordCalendarJournalWrite(store, {
    id: task.id,
    title: task.title,
    dateKey: task.dateKey,
    ...(task.scheduledTime ? { scheduledTime: task.scheduledTime } : {}),
    createdAt: nowMs,
  });
  return {
    kind: "created",
    task,
    version: row.version,
    out: `已在日历中创建任务 ${task.id}：${task.title} ${schedSummary}`,
    step: `在日历创建了「${clip(task.title, 20)}」`,
  };
}

const HONEST_UNSAVED_RE = /(?:没(?:有)?保存|未保存|没(?:有)?(?:创建|建好|添加|写入)|对不上|已经过去了|漏掉了|不能设成|不应直接标为|配置对不上|没有开启自动唤醒|不能落到|不一致)/;

/**
 * Final reply-consistency guard for calendar writes:
 *  - Evaluates full per-turn `CalendarTurnWriteLedger` (partial/missing/duplicate/blocked claims).
 *  - Prevents claiming success after rejection or reporting a contradictory day or clock time.
 */
export function resolveCalendarWriteReplyGuard(input: {
  rejectedReason?: string;
  createdTask?: WorkspaceTask;
  ledger?: CalendarTurnWriteLedger;
  replyText: string;
  nowMs: number;
}): string | null {
  const { rejectedReason, createdTask, ledger, replyText, nowMs } = input;
  const clean = replyText.trim();
  if (!clean) return null;

  const ledgerReply = resolveLedgerCalendarReplyGuard({ ledger, replyText: clean, nowMs });
  if (ledgerReply) return ledgerReply;

  if (rejectedReason && !createdTask && (!ledger || ledger.createdTasks.length === 0)) {
    if (HONEST_UNSAVED_RE.test(clean)) return null;
    return rejectedReason;
  }

  const singleTask = createdTask ?? (ledger && ledger.createdTasks.length === 1 ? ledger.createdTasks[0] : undefined);
  if (singleTask && (!ledger || ledger.createdTasks.length <= 1)) {
    const replyDate = extractRequestedDateKey(clean, nowMs);
    const dateMismatch = Boolean(replyDate && singleTask.dateKey !== "backlog" && replyDate.dateKey !== singleTask.dateKey);
    const replyClock = extractRequestedClockTime(clean);
    const range = parseScheduledTimeRange(singleTask.scheduledTime);
    const actualMin = range
      ? range.startMin
      : singleTask.triggerAt !== undefined
        ? (() => {
            const p = zonedParts(singleTask.triggerAt);
            return p.hour * 60 + p.minute;
          })()
        : null;
    const clockMismatch = Boolean(
      replyClock &&
      actualMin !== null &&
      Math.abs(replyClock.hour * 60 + replyClock.minute - actualMin) > CALENDAR_CLOCK_TOLERANCE_MINUTES,
    );
    if (dateMismatch || clockMismatch) {
      const when = formatTaskHumanWhen(singleTask, nowMs);
      return `已经建好了「${clip(oneLine(singleTask.title), 24)}」，排在${when}。`;
    }
  }

  return null;
}
