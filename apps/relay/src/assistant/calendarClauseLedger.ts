/**
 * Per-Turn Calendar Write Ledger, Clause Matching/Validation & Honest Per-Item Reply Guard.
 *
 * Paired with `calendarClausePlanner.ts`:
 *  - Tracks every satisfied clause (`Map<clauseIndex, WorkspaceTask>`), created/reused task,
 *    and rejected/blocked write across single (`create_calendar_task`) and batch
 *    (`batch_create_calendar_tasks`) calls within a turn.
 *  - Enforces unconditional cross-field invariants + exact per-clause date, clock, recurrence,
 *    executor, status, and title constraints before touching `WorkspaceStore`.
 *  - Prevents false all-done or false-success replies when any clause is missing, duplicate,
 *    extra, rejected, or blocked.
 */
import { resolveTaskExecutor, type WorkspaceTask } from "@herdr-pocket/protocol";
import {
  normalizeTitleForMatch,
  parseCalendarRequestPlan,
  type CalendarClauseSpec,
  type CalendarRequestPlan,
} from "./calendarClausePlanner.ts";
import { resolveScheduledTaskDueAt } from "./quietRuns.ts";
import { clip, oneLine } from "./speech.ts";
import { zonedDateKey, zonedDateTimeToEpochMs, zonedParts } from "./timezone.ts";

const TRIGGER_EPOCH_TOLERANCE_MS = 60_000;
const CALENDAR_CLOCK_TOLERANCE_MINUTES = 0;

const GENERIC_NON_TITLE_WORDS = new Set([
  "日历", "任务", "日程", "安排", "提醒", "明天", "明早", "今天", "后天", "上午", "下午", "晚上",
  "帮我", "添加", "增加", "新建", "创建", "跟进", "一下", "一个", "一条", "两条", "两项", "同时", "时间", "定时",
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

export interface CalendarTurnWriteLedger {
  readonly plan: CalendarRequestPlan;
  readonly satisfied: Map<number, WorkspaceTask>;
  readonly createdTasks: WorkspaceTask[];
  readonly rejectedWrites: Array<{ title?: string; reason: string }>;
  blockedWriteAttempted: boolean;
}

export function createCalendarTurnWriteLedger(rawQuery: string, nowMs: number): CalendarTurnWriteLedger {
  return {
    plan: parseCalendarRequestPlan(rawQuery, nowMs),
    satisfied: new Map(),
    createdTasks: [],
    rejectedWrites: [],
    blockedWriteAttempted: false,
  };
}

function parseScheduledRange(scheduledTime: string | undefined): { startHHMM: string; startMin: number; endMin?: number } | null {
  if (!scheduledTime) return null;
  const parts = scheduledTime.split("-").map((s) => s.trim()).filter(Boolean);
  const sMatch = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(parts[0] ?? "");
  if (!sMatch) return null;
  const startMin = Number(sMatch[1]) * 60 + Number(sMatch[2]);
  const startHHMM = `${pad2(Number(sMatch[1]))}:${pad2(Number(sMatch[2]))}`;
  if (parts.length >= 2) {
    const eMatch = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(parts[1] ?? "");
    if (!eMatch) return null;
    return { startHHMM, startMin, endMin: Number(eMatch[1]) * 60 + Number(eMatch[2]) };
  }
  return { startHHMM, startMin };
}

function titleMatchesClause(taskTitle: string, clause: CalendarClauseSpec): boolean {
  const normTask = normalizeTitleForMatch(taskTitle);
  if (!normTask) return true;
  if (clause.title) {
    const normClause = normalizeTitleForMatch(clause.title);
    if (!normClause) return true;
    return normTask.includes(normClause) || normClause.includes(normTask);
  }
  if (!clause.explicitTitle) return true;
  const normRaw = normalizeTitleForMatch(clause.rawText);
  if (normRaw.includes(normTask)) return true;
  if (normTask.length < 4) return true;
  let checked = 0;
  for (let i = 0; i <= normTask.length - 2; i += 1) {
    const bg = normTask.slice(i, i + 2);
    if (GENERIC_NON_TITLE_WORDS.has(bg)) continue;
    checked += 1;
    if (normRaw.includes(bg)) return true;
  }
  return checked === 0;
}

export type ClauseValidationCode =
  | "inverted_range"
  | "trigger_mismatch"
  | "backlog_conflict"
  | "past"
  | "wrong_day"
  | "missing_clock"
  | "wrong_time"
  | "recurrence_mismatch"
  | "executor_mismatch"
  | "status_mismatch"
  | "wrong_title"
  | "duplicate_or_extra";

/** Validates unconditional cross-field invariants + a single resolved `CalendarClauseSpec`. */
export function validateTaskAgainstClauseSpec(
  task: WorkspaceTask,
  clause: CalendarClauseSpec | null,
  nowMs: number,
  opts?: { allowPastDate?: boolean; isUpdate?: boolean; pinnedTodayKey?: string },
): { ok: true } | { ok: false; code: ClauseValidationCode; reason: string } {
  const range = parseScheduledRange(task.scheduledTime);
  if (range && range.endMin !== undefined && range.endMin <= range.startMin) {
    return { ok: false, code: "inverted_range", reason: "任务结束时间早于或等于开始时间，这条日历任务没有保存。" };
  }
  if (task.triggerAt !== undefined) {
    if (task.dateKey === "backlog") {
      return { ok: false, code: "backlog_conflict", reason: "带具体触发时间的日程不能落到待办池，这条日历任务没有保存。" };
    }
    const triggerDateKey = zonedDateKey(task.triggerAt);
    if (/^\d{4}-\d{2}-\d{2}$/.test(task.dateKey) && triggerDateKey !== task.dateKey) {
      return { ok: false, code: "trigger_mismatch", reason: "触发日期和展示日期不一致，这条日历任务没有保存。" };
    }
    if (range && /^\d{4}-\d{2}-\d{2}$/.test(task.dateKey)) {
      const expectedEpoch = zonedDateTimeToEpochMs(task.dateKey, range.startHHMM);
      if (expectedEpoch !== null && Math.abs(task.triggerAt - expectedEpoch) > TRIGGER_EPOCH_TOLERANCE_MS) {
        return { ok: false, code: "trigger_mismatch", reason: "触发时刻和排期时间不一致，这条日历任务没有保存。" };
      }
    }
  }

  if (!clause) return { ok: true };

  // 1. Date / backlog / past check
  const today = opts?.pinnedTodayKey ?? zonedDateKey(nowMs);
  if (clause.dateKey && task.dateKey === "backlog" && !clause.wantsBacklog) {
    return { ok: false, code: "backlog_conflict", reason: `你指定了${clause.dateLabel ?? clause.dateKey}，日程不能放到待办池，这条日历任务没有保存。` };
  }
  if (!opts?.allowPastDate && !clause.allowsPast && task.dateKey !== "backlog" && /^\d{4}-\d{2}-\d{2}$/.test(task.dateKey)) {
    if (task.dateKey < today) {
      return { ok: false, code: "past", reason: "指定日期已经过去了，这条日历任务没有保存。" };
    }
    const dueAt = resolveScheduledTaskDueAt(task);
    if (dueAt !== null && dueAt <= nowMs - 60_000 && !task.recurrence) {
      return { ok: false, code: "past", reason: "指定时间已经过去了，这条日历任务没有保存。" };
    }
  }
  if (clause.dateKey && task.dateKey !== "backlog" && task.dateKey !== clause.dateKey) {
    return { ok: false, code: "wrong_day", reason: `日程日期和你说的${clause.dateLabel ?? clause.dateKey}对不上，这条日历任务没有保存。` };
  }

  // 2. Clock time check
  if (clause.clock) {
    const reqMin = clause.clock.hour * 60 + clause.clock.minute;
    const reqLabel = clause.clock.minute === 0 ? `${clause.clock.hour}点` : `${pad2(clause.clock.hour)}:${pad2(clause.clock.minute)}`;
    if (!range && task.triggerAt === undefined) {
      return { ok: false, code: "missing_clock", reason: `漏掉了你说的${reqLabel}具体时间，这条日历任务没有保存。` };
    }
    if (range && Math.abs(range.startMin - reqMin) > CALENDAR_CLOCK_TOLERANCE_MINUTES) {
      return { ok: false, code: "wrong_time", reason: `排期时间和你说的${reqLabel}对不上，这条日历任务没有保存。` };
    }
    if (task.triggerAt !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(task.dateKey)) {
      const expectedEpoch = zonedDateTimeToEpochMs(task.dateKey, `${pad2(clause.clock.hour)}:${pad2(clause.clock.minute)}`);
      if (expectedEpoch !== null && Math.abs(task.triggerAt - expectedEpoch) > TRIGGER_EPOCH_TOLERANCE_MS) {
        return { ok: false, code: "wrong_time", reason: `触发时间和你说的${reqLabel}对不上，这条日历任务没有保存。` };
      }
    }
  }

  // 3. Exact recurrence check (mode, kind, daysOfWeek, times)
  if (clause.recurrence) {
    if (clause.recurrence.mode === "forbidden" && task.recurrence) {
      return { ok: false, code: "recurrence_mismatch", reason: "你说只执行这一次，不能设成重复任务，这条日历任务没有保存。" };
    }
    if (clause.recurrence.mode === "required") {
      if (!task.recurrence && !opts?.isUpdate) {
        return { ok: false, code: "recurrence_mismatch", reason: "漏掉了你说的周期重复规则，这条日历任务没有保存。" };
      }
      if (task.recurrence) {
        if (clause.recurrence.kind && task.recurrence.kind !== clause.recurrence.kind) {
          return { ok: false, code: "recurrence_mismatch", reason: "重复周期类型和你说的对不上，这条日历任务没有保存。" };
        }
        if (clause.recurrence.daysOfWeek?.length) {
          const actualDays = [...(task.recurrence.daysOfWeek ?? task.recurrence.weekdays ?? [])].sort((a, b) => a - b);
          const expDays = [...clause.recurrence.daysOfWeek].sort((a, b) => a - b);
          if (actualDays.length !== expDays.length || actualDays.some((d, i) => d !== expDays[i])) {
            return { ok: false, code: "recurrence_mismatch", reason: "每周重复的星期和你说的对不上，这条日历任务没有保存。" };
          }
        }
        if (clause.recurrence.expectedTimes?.length && task.recurrence.times?.length) {
          const actualTimes = [...task.recurrence.times].map((t) => t.trim()).sort();
          const expTimes = [...clause.recurrence.expectedTimes].sort();
          if (actualTimes.length !== expTimes.length || actualTimes.some((t, i) => t !== expTimes[i])) {
            return { ok: false, code: "recurrence_mismatch", reason: "周期任务的触发时段和你说的对不上，这条日历任务没有保存。" };
          }
        }
      }
    }
  }

  // 4. Executor & auto-trigger check
  if (clause.executor) {
    const resolvedExec = resolveTaskExecutor(task);
    if (clause.executor === "human" && (resolvedExec !== "human" || task.triggerAssistant === true)) {
      return { ok: false, code: "executor_mismatch", reason: "你说由你自己来做、不让助理自动执行，配置对不上，这条日历任务没有保存。" };
    }
    if (clause.executor === "assistant" && (resolvedExec !== "assistant" || task.triggerAssistant !== true)) {
      return { ok: false, code: "executor_mismatch", reason: "你说届时由助理自动执行，但没有开启自动唤醒，这条日历任务没有保存。" };
    }
  }

  // 5. Status check
  if (!opts?.isUpdate && task.status === "done" && !clause.allowsDone) {
    return { ok: false, code: "status_mismatch", reason: "新建的未来日程不应直接标为已完成，这条日历任务没有保存。" };
  }

  // 6. Title check
  if (!opts?.isUpdate && !titleMatchesClause(task.title, clause)) {
    return { ok: false, code: "wrong_title", reason: "任务标题和你说的事项对不上，这条日历任务没有保存。" };
  }

  return { ok: true };
}

/**
 * Matches an incoming task candidate against the per-turn `CalendarTurnWriteLedger`:
 *  - Rejects duplicates of already-satisfied clauses and unrequested extra items.
 *  - Matches out-of-order batch or separate single calls to their exact clause by title.
 *  - Validates strictly against that clause's date, clock, executor, and recurrence rules.
 */
export function matchAndValidateAgainstLedger(
  ledger: CalendarTurnWriteLedger,
  task: WorkspaceTask,
  nowMs: number,
  opts?: { allowPastDate?: boolean; isUpdate?: boolean; pinnedTodayKey?: string },
): { ok: true; clauseIndex: number | null } | { ok: false; code: ClauseValidationCode; reason: string } {
  const { plan, satisfied } = ledger;
  if (plan.policy.isRetry || plan.clauses.length === 0) {
    const structural = validateTaskAgainstClauseSpec(task, null, nowMs, opts);
    return structural.ok ? { ok: true, clauseIndex: null } : structural;
  }

  // Unenumerated bulk imports (e.g. "把 tasks.md 40 条任务批量导入日历" / "批量建 60 条今天的任务") have no
  // enumerated item titles; validate each item without capping the turn at 1–2 generic clauses.
  const hasExplicitTitlePlan = plan.clauses.some((c) => Boolean(c.title));
  if (!hasExplicitTitlePlan) {
    const normTitle = normalizeTitleForMatch(task.title);
    const exactDup = ledger.createdTasks.find(
      (prev) =>
        normalizeTitleForMatch(prev.title) === normTitle &&
        prev.dateKey === task.dateKey &&
        (prev.scheduledTime ?? "") === (task.scheduledTime ?? ""),
    );
    if (exactDup) {
      return {
        ok: false,
        code: "duplicate_or_extra",
        reason: `「${clip(oneLine(task.title), 20)}」已经创建过了，没有重复保存。`,
      };
    }
    const preferred = plan.clauses.find((c) => c.dateKey === task.dateKey) ?? plan.clauses[plan.clauses.length - 1]!;
    const check = validateTaskAgainstClauseSpec(task, preferred, nowMs, opts);
    return check.ok ? { ok: true, clauseIndex: null } : check;
  }

  const unsatisfied = plan.clauses.filter((c) => !satisfied.has(c.index));
  if (unsatisfied.length === 0) {
    return {
      ok: false,
      code: "duplicate_or_extra",
      reason: `你本轮要求的日程已经全部处理完，没有额外创建「${clip(oneLine(task.title), 20)}」。`,
    };
  }

  const titleMatched = unsatisfied.find((c) => c.title && titleMatchesClause(task.title, c));
  if (titleMatched) {
    const check = validateTaskAgainstClauseSpec(task, titleMatched, nowMs, opts);
    return check.ok ? { ok: true, clauseIndex: titleMatched.index } : check;
  }

  const dupSatisfied = plan.clauses.find((c) => satisfied.has(c.index) && c.title && titleMatchesClause(task.title, c));
  if (dupSatisfied) {
    return {
      ok: false,
      code: "duplicate_or_extra",
      reason: `「${clip(oneLine(task.title), 20)}」已经创建过了，没有重复保存。`,
    };
  }

  if (unsatisfied.length === 1) {
    const check = validateTaskAgainstClauseSpec(task, unsatisfied[0]!, nowMs, opts);
    return check.ok ? { ok: true, clauseIndex: unsatisfied[0]!.index } : check;
  }

  // Freeform multi-comma prompt where clauses have no explicit task titles: validate against best-matching clause.
  const anyExplicit = unsatisfied.some((c) => c.explicitTitle || Boolean(c.title));
  if (!anyExplicit) {
    const preferred = unsatisfied.find((c) => c.dateKey === task.dateKey) ?? unsatisfied[unsatisfied.length - 1]!;
    const check = validateTaskAgainstClauseSpec(task, preferred, nowMs, opts);
    return check.ok ? { ok: true, clauseIndex: preferred.index } : check;
  }

  return {
    ok: false,
    code: "wrong_title",
    reason: `「${clip(oneLine(task.title), 20)}」不在你本轮要求的日程清单里，没有保存。`,
  };
}

const BATCH_ALL_DONE_RE =
  /(?:(?:两|二|三|四|五|\d+)(?:项|条|个)都(?:已|已经)|全部(?:都)?(?:已|已经)(?:添加|建好|创建|排好|安排)|都已经(?:添加|建好|创建|排好|安排)|都(?:建好|添加好|创建好|排好|安排好)了)/;

const ANY_TASK_SUCCESS_CLAIM_RE =
  /(?:(?:两|二|三|四|五|\d+)(?:项|条|个)都(?:已|已经)|全部(?:都)?(?:已|已经)(?:添加|建好|创建|排好|安排)|都已经(?:添加|建好|创建|排好|安排)|(?:已|已经)(?:帮你|替你|给你)?(?:建好|创建好?|新建好?|添加好?|排好|安排好?)了?(?:日历|日程)?(?:任务|日程)?)/;

function formatShortWhen(task: WorkspaceTask, nowMs: number): string {
  const today = zonedDateKey(nowMs);
  const tomorrow = addDays(today, 1);
  const dayLabel = task.dateKey === tomorrow ? "明天" : task.dateKey === today ? "今天" : task.dateKey;
  const t = task.scheduledTime?.split("-")[0]?.trim();
  if (t) return `${dayLabel} ${t}`;
  if (task.triggerAt !== undefined) {
    const p = zonedParts(task.triggerAt);
    return `${dayLabel} ${pad2(p.hour)}:${pad2(p.minute)}`;
  }
  return dayLabel;
}

/**
 * Per-item honest reply guard backed by the real `CalendarTurnWriteLedger`.
 * Ensures partial success, missing clauses, duplicates, extra-item rejections, or blocked
 * no-write/prose turns NEVER claim "两项都已经添加到日历了" or hide unsaved items.
 */
export function resolveLedgerCalendarReplyGuard(input: {
  ledger?: CalendarTurnWriteLedger;
  replyText: string;
  nowMs: number;
}): string | null {
  const { ledger, replyText, nowMs } = input;
  if (!ledger) return null;
  const clean = replyText.trim();
  if (!clean) return null;

  const { plan, satisfied, createdTasks, rejectedWrites, blockedWriteAttempted } = ledger;

  if (createdTasks.length === 0 && (blockedWriteAttempted || rejectedWrites.length > 0 || plan.policy.directive !== "allow")) {
    if (plan.policy.isDirectQuote && !blockedWriteAttempted && rejectedWrites.length === 0) return null;
    if (BATCH_ALL_DONE_RE.test(clean) || ANY_TASK_SUCCESS_CLAIM_RE.test(clean)) {
      if (rejectedWrites.length > 0) return rejectedWrites[0]!.reason;
      return "没有添加日历任务，日历里目前没有新增安排。";
    }
    return null;
  }

  if (
    plan.isCalendarCreationRequest &&
    plan.clauses.length >= 2 &&
    satisfied.size < plan.clauses.length &&
    (createdTasks.length > 0 || rejectedWrites.length > 0 || blockedWriteAttempted || BATCH_ALL_DONE_RE.test(clean) || ANY_TASK_SUCCESS_CLAIM_RE.test(clean))
  ) {
    const missingClauses = plan.clauses.filter((c) => !satisfied.has(c.index));
    const missingNames = missingClauses
      .map((c) => (c.title ? `「${clip(oneLine(c.title), 20)}」` : `第 ${c.index + 1} 项`))
      .join("、");
    if (BATCH_ALL_DONE_RE.test(clean) || !missingClauses.some((c) => c.title && clean.includes(c.title) && /(?:未|没|没有|失败|对不上)/.test(clean))) {
      if (createdTasks.length === 0) {
        return rejectedWrites[0]?.reason ?? `${missingNames}还没有保存。`;
      }
      const savedSummary = createdTasks
        .map((t) => `「${clip(oneLine(t.title), 20)}」（${formatShortWhen(t, nowMs)}）`)
        .join("、");
      const reasonHint = rejectedWrites[0]?.reason ? `（${rejectedWrites[0].reason.replace(/，这条日历任务没有保存。?$/, "")}）` : "";
      return `目前只保存了${savedSummary}；${missingNames}还没有保存${reasonHint}。`;
    }
  }

  if (createdTasks.length === 1 && BATCH_ALL_DONE_RE.test(clean)) {
    const only = createdTasks[0]!;
    return `只保存了「${clip(oneLine(only.title), 20)}」（${formatShortWhen(only, nowMs)}），没有额外创建其他日程。`;
  }

  return null;
}
