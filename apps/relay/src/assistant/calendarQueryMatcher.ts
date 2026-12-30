/**
 * Date/period/clock query window parser and calendar-reply factual consistency verifier.
 *
 * Pure helpers (zero I/O, zero side effects) shared by:
 *  - `structuredTurnOutcomeVerifier.ts` (verifying model replies after `list_calendar_tasks`
 *    and verifying model confirmation replies after `create_calendar_task`), and
 *  - `outcomeCopyAndBackfill.ts` (scoping authorized 1-shot read-only calendar backfill to
 *    the exact date and time-of-day window the user asked about).
 */
import type { WorkspaceTask } from "@herdr-pocket/protocol";
import { resolveScheduledTaskDueAt } from "./quietRuns.ts";
import { clip, oneLine } from "./speech.ts";
import { zonedDateKey, zonedParts } from "./timezone.ts";

export interface CalendarPeriodWindow {
  readonly startMin: number;
  readonly endMin: number;
  readonly label: string;
}

export interface CalendarClockTime {
  readonly hour: number;
  readonly minute: number;
}

export interface CalendarTimeWindow {
  readonly dateKey: string | null;
  readonly dateLabel: string | null;
  readonly period: CalendarPeriodWindow | null;
  readonly clock: CalendarClockTime | null;
  readonly scopeLabel: string | null;
}

const CN_DIGITS: Readonly<Record<string, number>> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
};

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function addDaysToDateKey(dateKey: string, days: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) return dateKey;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

function parseCnHourToken(raw: string): number | null {
  if (/^\d{1,2}$/.test(raw)) {
    const n = Number(raw);
    return n >= 0 && n <= 23 ? n : null;
  }
  if (raw.length === 1 && raw in CN_DIGITS) return CN_DIGITS[raw]!;
  if (raw.length === 2 && raw[0] === "十" && raw[1]! in CN_DIGITS) return 10 + CN_DIGITS[raw[1]!]!;
  if (raw === "二十") return 20;
  if (raw.length === 3 && raw[0] === "二" && raw[1] === "十" && raw[2]! in CN_DIGITS) return 20 + CN_DIGITS[raw[2]!]!;
  return null;
}

/** Parses an explicit local clock time (`09:00`, `明早九点`, `明天上午十点`, `下午3点半`, `九点一刻`) into `{ hour, minute }`. */
export function parseExplicitClockTime(text: string): CalendarClockTime | null {
  const numeric = /(上午|早上|明早|今早|清晨|凌晨|中午|下午|傍晚|晚上|今晚|明晚|后晚)?\s*([01]?\d|2[0-3]):([0-5]\d)\b/.exec(text);
  if (numeric) {
    let hour = Number(numeric[2]);
    const minute = Number(numeric[3]);
    const period = numeric[1] ?? "";
    if (/(?:下午|傍晚|晚上|今晚|明晚|后晚)/.test(period) && hour >= 1 && hour <= 11) hour += 12;
    if (period === "中午" && hour >= 1 && hour <= 5) hour += 12;
    return { hour, minute };
  }
  const cn = /(上午|早上|明早|今早|清晨|凌晨|中午|下午|傍晚|晚上|今晚|明晚|后晚)?([零〇一二两三四五六七八九十\d]{1,3})点(半|一刻|三刻|([0-5]?\d)分?)?/.exec(text);
  if (!cn) return null;
  let hour = parseCnHourToken(cn[2]!);
  if (hour === null) return null;
  const period = cn[1] ?? "";
  if (/(?:下午|傍晚|晚上|今晚|明晚|后晚)/.test(period) && hour >= 1 && hour <= 11) hour += 12;
  if (period === "中午" && hour >= 1 && hour <= 5) hour += 12;
  let minute = 0;
  if (cn[3] === "半") minute = 30;
  else if (cn[3] === "一刻") minute = 15;
  else if (cn[3] === "三刻") minute = 45;
  else if (cn[4]) minute = Number(cn[4]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour, minute };
}

function parseDateFromText(text: string, nowMs: number): { dateKey: string; dateLabel: string } | null {
  const today = zonedDateKey(nowMs);
  const iso = /\b(\d{4})-(\d{2})-(\d{2})\b/.exec(text);
  if (iso) {
    const dk = `${iso[1]}-${iso[2]}-${iso[3]}`;
    return { dateKey: dk, dateLabel: `${Number(iso[2])}月${Number(iso[3])}日` };
  }
  const md = /(\d{1,2})月(\d{1,2})[日号]/.exec(text);
  if (md) {
    const month = Number(md[1]);
    const day = Number(md[2]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      const todayYear = Number(today.slice(0, 4));
      const todayMonth = Number(today.slice(5, 7));
      const year = todayMonth === 12 && month <= 2 ? todayYear + 1 : todayYear;
      return { dateKey: `${year}-${pad2(month)}-${pad2(day)}`, dateLabel: `${month}月${day}日` };
    }
  }
  if (/大后天/.test(text)) return { dateKey: addDaysToDateKey(today, 3), dateLabel: "大后天" };
  if (/后天|后日|后晚/.test(text)) return { dateKey: addDaysToDateKey(today, 2), dateLabel: "后天" };
  if (/明天|明日|明早|明晨|明晚/.test(text)) return { dateKey: addDaysToDateKey(today, 1), dateLabel: "明天" };
  if (/今天|今日|今早|今晨|今晚/.test(text)) return { dateKey: today, dateLabel: "今天" };
  if (/前天/.test(text)) return { dateKey: addDaysToDateKey(today, -2), dateLabel: "前天" };
  if (/昨天|昨日/.test(text)) return { dateKey: addDaysToDateKey(today, -1), dateLabel: "昨天" };
  return null;
}

function parsePeriodFromText(text: string): CalendarPeriodWindow | null {
  if (/凌晨/.test(text)) return { startMin: 0, endMin: 6 * 60, label: "凌晨" };
  if (/上午/.test(text)) return { startMin: 5 * 60, endMin: 12 * 60, label: "上午" };
  if (/明早|今早|早上|早晨|清晨|明晨|今晨/.test(text)) return { startMin: 5 * 60, endMin: 12 * 60, label: "上午" };
  if (/中午/.test(text)) return { startMin: 11 * 60, endMin: 14 * 60, label: "中午" };
  if (/下午/.test(text)) return { startMin: 12 * 60, endMin: 18 * 60, label: "下午" };
  if (/傍晚/.test(text)) return { startMin: 17 * 60, endMin: 20 * 60, label: "傍晚" };
  if (/明晚|今晚|后晚|晚上|夜间|夜里/.test(text)) return { startMin: 18 * 60, endMin: 24 * 60, label: "晚上" };
  return null;
}

/** Extracts target date, time-of-day period, and explicit clock from the latest paragraph of `text`. */
export function parseCalendarTimeWindow(text: string, nowMs: number): CalendarTimeWindow | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const focus = trimmed.split(/\n{2,}/).map((s) => s.trim()).filter(Boolean).at(-1) ?? trimmed;
  const date = parseDateFromText(focus, nowMs);
  const period = parsePeriodFromText(focus);
  const clock = parseExplicitClockTime(focus);
  if (!date && !period && !clock) return null;
  const scopeLabel =
    date && period
      ? `${date.dateLabel}${period.label}`
      : date
        ? date.dateLabel
        : period
          ? period.label
          : null;
  return {
    dateKey: date?.dateKey ?? null,
    dateLabel: date?.dateLabel ?? null,
    period,
    clock,
    scopeLabel,
  };
}

function parseTaskWallClockMinutes(task: WorkspaceTask): number | null {
  const raw = task.scheduledTime?.trim();
  if (raw) {
    const m = /^([01]?\d|2[0-3]):([0-5]\d)/.exec(raw);
    if (m) return Number(m[1]) * 60 + Number(m[2]);
  }
  const dueAt = resolveScheduledTaskDueAt(task);
  if (dueAt !== null) {
    const parts = zonedParts(dueAt);
    return parts.hour * 60 + parts.minute;
  }
  return null;
}

function resolveTaskDateKey(task: WorkspaceTask): string | null {
  if (task.dateKey && /^\d{4}-\d{2}-\d{2}$/.test(task.dateKey.trim())) return task.dateKey.trim();
  const dueAt = resolveScheduledTaskDueAt(task);
  return dueAt !== null ? zonedDateKey(dueAt) : null;
}

/** Filters active calendar tasks strictly against the requested date/period/clock window. */
export function filterTasksForCalendarWindow(
  tasks: readonly WorkspaceTask[],
  window: CalendarTimeWindow | null,
): WorkspaceTask[] {
  const active = tasks.filter((t) => t.status !== "done");
  if (!window) return active;
  return active.filter((task) => {
    const taskDateKey = resolveTaskDateKey(task);
    const taskMin = parseTaskWallClockMinutes(task);
    if (window.dateKey) {
      if (!taskDateKey || taskDateKey !== window.dateKey) return false;
    }
    if (window.period && taskMin !== null) {
      if (taskMin < window.period.startMin || taskMin >= window.period.endMin) return false;
    }
    if (window.clock && !window.period && taskMin !== null) {
      const wantMin = window.clock.hour * 60 + window.clock.minute;
      if (Math.abs(taskMin - wantMin) > 60) return false;
    }
    return true;
  });
}

function formatTaskClockOrWhen(task: WorkspaceTask, window: CalendarTimeWindow | null, nowMs: number): string {
  const rawTime = task.scheduledTime?.trim();
  const hhmm = rawTime && /^([01]?\d|2[0-3]):([0-5]\d)/.test(rawTime) ? rawTime.slice(0, 5) : null;
  if (window?.dateKey && hhmm) return hhmm;
  const due = resolveScheduledTaskDueAt(task);
  const dk = resolveTaskDateKey(task);
  const today = zonedDateKey(nowMs);
  const tomorrow = addDaysToDateKey(today, 1);
  if (dk && hhmm) {
    const [h, m] = hhmm.split(":").map(Number) as [number, number];
    if (dk === tomorrow) return h >= 5 && h < 12 && m === 0 ? `明早 ${h} 点` : `明天 ${hhmm}`;
    if (dk === today) return m === 0 ? `今天 ${h} 点` : `今天 ${hhmm}`;
    const dm = /^\d{4}-(\d{2})-(\d{2})$/.exec(dk);
    if (dm) return `${Number(dm[1])}月${Number(dm[2])}日 ${hhmm}`;
  }
  if (due !== null) {
    const p = zonedParts(due);
    return `${pad2(p.hour)}:${pad2(p.minute)}`;
  }
  return hhmm ?? "";
}

/** Formats natural Chinese calendar readback scoped strictly to `window` (zero engineering jargon). */
export function formatScopedCalendarCopy(input: {
  tasks: readonly WorkspaceTask[];
  window: CalendarTimeWindow | null;
  nowMs: number;
  verb: "verified" | "backfill";
}): string {
  const { tasks, window, nowMs, verb } = input;
  const lead = verb === "verified" ? "刚核对过日历" : "刚帮你翻了下日历";
  if (tasks.length === 0) {
    if (window?.scopeLabel) return `${lead}，${window.scopeLabel}目前没有排好的日程`;
    return verb === "verified"
      ? `${lead}，目前里面没有排好的日程，并没有查到这个安排`
      : `${lead}，目前没有排好的日程`;
  }
  const preview = tasks.slice(0, 3).map((t) => {
    const when = formatTaskClockOrWhen(t, window, nowMs);
    return `${when ? `${when} ` : ""}「${clip(oneLine(t.title), 20)}」`;
  }).join("、");
  const suffix = tasks.length > 3 ? `等 ${tasks.length} 项` : "";
  if (window?.scopeLabel) return `${lead}，${window.scopeLabel}有 ${preview}${suffix}`;
  return `${lead}，目前有 ${preview}${suffix}`;
}

const EMPTY_CALENDAR_CLAIM_RE =
  /(?:没有安排|没安排|没排(?:什么)?(?:事|事情|日程|任务)?|没有什么安排|没啥安排|没有事|没事|是空的|空的|无安排|无任务|没有日程|没有任务|没有排好)/;

const ASSERTIVE_EVENT_CLAIM_RE =
  /(?:有个|安排了|排了|有[一二两三\d]+[个项场]|(?:今天|明天|明早|后天|上午|下午|晚上)[零〇一二两三四五六七八九十\d]{1,2}点(?:半|一刻|三刻)?\s*.{0,10}(?:有|开|会|评审|讨论|面试|预约|复盘|日程|任务))/;

function normalizeTitleText(s: string): string {
  return s.toLowerCase().replace(/[\s「」『』《》""''()（）【】[\],，.。:：!！?？、\-_]+/g, "");
}

/** True when `replyText` faithfully refers to `taskTitle` (exact match or substantial keyword overlap). */
export function replyMentionsTaskTitle(replyText: string, taskTitle: string): boolean {
  const normReply = normalizeTitleText(replyText);
  const normTitle = normalizeTitleText(taskTitle);
  if (!normReply || !normTitle) return false;
  if (normReply.includes(normTitle)) return true;
  const chunks = taskTitle
    .split(/[\s，,。！？、:：()（）\-_/]+/)
    .map(normalizeTitleText)
    .filter((c) => c.length >= 2);
  if (chunks.length > 1 && chunks.some((c) => normReply.includes(c))) return true;
  if (normTitle.length >= 4) {
    let hits = 0;
    const total = normTitle.length - 1;
    for (let i = 0; i < total; i += 1) {
      if (normReply.includes(normTitle.slice(i, i + 2))) hits += 1;
    }
    if (hits / total >= 0.5) return true;
  }
  return false;
}

/**
 * Verifies an assistant reply AFTER `list_calendar_tasks` succeeded against the REAL tasks
 * falling inside the user's requested date/period window.
 */
export function verifyCalendarReadReplyAgainstWindow(input: {
  userQuery: string;
  assertiveText: string;
  activeTasks: readonly WorkspaceTask[];
  nowMs: number;
}): { ok: true } | { ok: false; reason: string; safeFallbackText: string } {
  const { userQuery, assertiveText, activeTasks, nowMs } = input;
  const window = parseCalendarTimeWindow(userQuery, nowMs);
  const scoped = filterTasksForCalendarWindow(activeTasks, window);

  if (scoped.length === 0) {
    const claimsEmpty = EMPTY_CALENDAR_CLAIM_RE.test(assertiveText);
    const claimsPresence = !claimsEmpty && ASSERTIVE_EVENT_CLAIM_RE.test(assertiveText);
    if (claimsPresence) {
      return {
        ok: false,
        reason: window ? "calendar_claim_contradicts_empty_window" : "calendar_claim_contradicts_empty_store",
        safeFallbackText: `${formatScopedCalendarCopy({ tasks: [], window, nowMs, verb: "verified" })}。`,
      };
    }
    return { ok: true };
  }

  const mentionedTasks = scoped.filter((t) => replyMentionsTaskTitle(assertiveText, t.title));

  // 1. Model falsely claimed the queried window is empty when matching tasks exist.
  if (EMPTY_CALENDAR_CLAIM_RE.test(assertiveText) && mentionedTasks.length === 0) {
    return {
      ok: false,
      reason: "calendar_claim_false_empty",
      safeFallbackText: `${formatScopedCalendarCopy({ tasks: scoped, window, nowMs, verb: "verified" })}。`,
    };
  }

  // 2. Model fabricated an unrelated event (mentioned zero real matching tasks while asserting an event or clock).
  const replyWindow = parseCalendarTimeWindow(assertiveText, nowMs);
  if (mentionedTasks.length === 0 && (ASSERTIVE_EVENT_CLAIM_RE.test(assertiveText) || Boolean(replyWindow?.clock))) {
    return {
      ok: false,
      reason: "calendar_claim_fabricated_event",
      safeFallbackText: `${formatScopedCalendarCopy({ tasks: scoped, window, nowMs, verb: "verified" })}。`,
    };
  }

  // 3. Model mentioned a real matching task, but stated the wrong clock time or date.
  if (mentionedTasks.length > 0 && replyWindow) {
    if (replyWindow.clock) {
      const replyMin = replyWindow.clock.hour * 60 + replyWindow.clock.minute;
      const anyClockMatches = mentionedTasks.some((t) => {
        const tm = parseTaskWallClockMinutes(t);
        return tm === null || Math.abs(tm - replyMin) <= 15;
      });
      if (!anyClockMatches) {
        return {
          ok: false,
          reason: "calendar_claim_wrong_time",
          safeFallbackText: `${formatScopedCalendarCopy({ tasks: scoped, window, nowMs, verb: "verified" })}。`,
        };
      }
    }
    if (replyWindow.dateKey) {
      const anyDateMatches = mentionedTasks.some((t) => {
        const dk = resolveTaskDateKey(t);
        return dk === null || dk === replyWindow.dateKey;
      });
      if (!anyDateMatches) {
        return {
          ok: false,
          reason: "calendar_claim_wrong_date",
          safeFallbackText: `${formatScopedCalendarCopy({ tasks: scoped, window, nowMs, verb: "verified" })}。`,
        };
      }
    }
  }

  return { ok: true };
}

/**
 * Verifies that an assistant reply confirming a newly created calendar task agrees with the
 * actual persisted task's date, period, and clock time; corrects drifted replies cleanly.
 */
export function verifyCreatedTaskReplyAgainstStore(input: {
  assertiveText: string;
  createdTasks: readonly WorkspaceTask[];
  nowMs: number;
}): { ok: true } | { ok: false; reason: string; safeFallbackText: string } {
  const { assertiveText, createdTasks, nowMs } = input;
  if (createdTasks.length === 0) return { ok: true };
  const replyWindow = parseCalendarTimeWindow(assertiveText, nowMs);
  const latest = createdTasks[createdTasks.length - 1]!;
  if (!replyWindow) return { ok: true };

  const taskDateKey = resolveTaskDateKey(latest);
  const taskMin = parseTaskWallClockMinutes(latest);

  const dateMismatch = Boolean(replyWindow.dateKey && taskDateKey && replyWindow.dateKey !== taskDateKey);
  const periodMismatch = Boolean(
    replyWindow.period && taskMin !== null && (taskMin < replyWindow.period.startMin || taskMin >= replyWindow.period.endMin),
  );
  const clockMismatch = Boolean(
    replyWindow.clock && taskMin !== null && Math.abs(taskMin - (replyWindow.clock.hour * 60 + replyWindow.clock.minute)) > 15,
  );

  if (dateMismatch || periodMismatch || clockMismatch) {
    const when = formatTaskClockOrWhen(latest, null, nowMs);
    const title = clip(oneLine(latest.title), 24);
    return {
      ok: false,
      reason: "calendar_created_reply_time_mismatch",
      safeFallbackText: when
        ? `已经帮你建好了日历任务：${when}「${title}」。`
        : `已经帮你建好了日历任务：「${title}」。`,
    };
  }
  return { ok: true };
}
