/**
 * Pre-write validation, Chinese clock/duration parsing, prose-only no-write guard,
 * SQLite-persisted retry deduplication journal, and reschedule resolution for `set_reminder`.
 *
 * Enforces:
 *  1. Prose/rewrite requests ("只润色文字，不创建任何提醒") produce 0 mutations.
 *  2. Long-horizon reminder support up to 365 days without silent 14-day truncation.
 *  3. Exact Chinese clock times ("九点一刻"=09:15, "三点半"=15:30) and relative durations
 *     ("一个半小时后"=90m, "半个小时以后"=30m, "5分钟后"=5m) validated BEFORE persisting.
 *  4. Cross-restart idempotent deduplication of relative/absolute reminders after turn faults,
 *     including reminders that already fired before the user retried.
 *  5. Atomic reschedule replacement when the user explicitly asks to move/replace a reminder
 *     ("改成上午十点，只提醒我一次") while preserving explicit keep-both requests.
 */
import type { Reminder } from "@herdr-pocket/protocol";
import type { Store } from "../store.ts";
import {
  classifyCalendarTurnPolicy,
  isAffirmativeRetryQuery,
  parseExplicitDateKey,
} from "./calendarClausePlanner.ts";
import { findDuplicateActiveReminder } from "./structuredTurnOutcomeVerifier.ts";
import { fmtTime } from "./boardAndAlerts.ts";
import { noEmoji } from "./speech.ts";
import { utcOffset, zoneName, zonedDateKey, zonedParts } from "./timezone.ts";

/** Max relative reminder horizon (365 days); never silently clamp shorter requests like 30 days. */
export const MAX_REMINDER_HORIZON_DAYS = 365;
const MAX_REMINDER_HORIZON_MINUTES = 60 * 24 * MAX_REMINDER_HORIZON_DAYS;
const PAST_TIME_GRACE_MS = 5_000;
const CLOCK_MATCH_TOLERANCE_MINUTES = 5;
const RETRY_JOURNAL_SETTING_KEY = "assistant.reminder_write_journal";
const RETRY_JOURNAL_MAX_ENTRIES = 48;
const RETRY_DEDUP_WINDOW_MS = 90 * 60_000;

export interface ReminderWriteJournalEntry {
  readonly id: string;
  readonly text: string;
  readonly dueAt?: number;
  readonly inMinutes?: number;
  readonly createdAt: number;
  turnErrored?: boolean;
  firedAt?: number;
}

const CN_NUMBER_MAP: Readonly<Record<string, number>> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
};

function parseSmallCnInt(raw: string): number | null {
  if (/^\d{1,3}$/.test(raw)) return Number(raw);
  if (raw.length === 1 && raw in CN_NUMBER_MAP) return CN_NUMBER_MAP[raw]!;
  if (raw.length === 2 && raw[0] === "十" && raw[1]! in CN_NUMBER_MAP) return 10 + CN_NUMBER_MAP[raw[1]!]!;
  if (raw.length === 2 && raw[1] === "十" && raw[0]! in CN_NUMBER_MAP) return CN_NUMBER_MAP[raw[0]!]! * 10;
  if (raw.length === 3 && raw[1] === "十" && raw[0]! in CN_NUMBER_MAP && raw[2]! in CN_NUMBER_MAP) {
    return CN_NUMBER_MAP[raw[0]!]! * 10 + CN_NUMBER_MAP[raw[2]!]!;
  }
  return null;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function addDays(dateKey: string, days: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) return dateKey;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

export function latestUserParagraph(rawQuery: string): string {
  const trimmed = rawQuery.trim();
  if (!trimmed) return "";
  return trimmed.split(/\n{2,}/).map((s) => s.trim()).filter(Boolean).at(-1) ?? trimmed;
}

/** True when the user explicitly requests prose polishing/rewriting/quoting or forbids state mutation. */
export function isProseOnlyNoWriteRequest(rawQuery: string): boolean {
  return classifyCalendarTurnPolicy(rawQuery).directive !== "allow";
}

/** Parses explicit local clock time including Chinese quarter-hours (`九点一刻`=09:15, `三点半`=15:30). */
export function extractRequestedClockTime(text: string): { hour: number; minute: number } | null {
  const numeric = /(上午|早上|明早|今早|清晨|凌晨|中午|下午|傍晚|晚上|明晚|今晚)?\s*([01]?\d|2[0-3]):([0-5]\d)\b/.exec(text);
  if (numeric) {
    let hour = Number(numeric[2]);
    const minute = Number(numeric[3]);
    const period = numeric[1] ?? "";
    if (/(?:下午|傍晚|晚上|明晚|今晚)/.test(period) && hour >= 1 && hour <= 11) hour += 12;
    return { hour, minute };
  }
  const cn = /(上午|早上|明早|今早|清晨|凌晨|中午|下午|傍晚|晚上|明晚|今晚)?([零〇一二两三四五六七八九十\d]{1,3})点(半|一刻|三刻|零?[零〇一二两三四五六七八九十\d]{1,3}分?)?/.exec(text);
  if (!cn) return null;
  let hour = parseSmallCnInt(cn[2]!);
  if (hour === null || hour < 0 || hour > 23) return null;
  const period = cn[1] ?? "";
  if (/(?:下午|傍晚|晚上|明晚|今晚)/.test(period) && hour >= 1 && hour <= 11) hour += 12;
  if (period === "中午" && hour >= 1 && hour <= 5) hour += 12;
  const tail = cn[3] ?? "";
  let minute = 0;
  if (tail === "半") minute = 30;
  else if (tail === "一刻") minute = 15;
  else if (tail === "三刻") minute = 45;
  else if (tail) {
    const cleanMin = tail.replace(/^零/, "").replace(/分$/, "");
    const parsedMin = parseSmallCnInt(cleanMin);
    if (parsedMin !== null && parsedMin >= 0 && parsedMin <= 59) minute = parsedMin;
  }
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour, minute };
}

/** Parses explicit Chinese/numeric relative durations (`一个半小时后`=90m, `半个小时以后`=30m, `5分钟后`=5m). */
export function extractRequestedRelativeDurationMinutes(text: string): number | null {
  const hoursAndHalf = /([零〇一二两三四五六七八九十\d]{1,3})\s*个?半\s*小时(?:以?后|之后|后)/.exec(text);
  if (hoursAndHalf) {
    const h = parseSmallCnInt(hoursAndHalf[1]!);
    if (h !== null && h >= 1) return h * 60 + 30;
  }
  const hoursHalfSuffix = /([零〇一二两三四五六七八九十\d]{1,3})\s*个?小时半(?:以?后|之后|后)/.exec(text);
  if (hoursHalfSuffix) {
    const h = parseSmallCnInt(hoursHalfSuffix[1]!);
    if (h !== null && h >= 1) return h * 60 + 30;
  }
  const hoursAndMins = /([零〇一二两三四五六七八九十\d]{1,3})\s*个?小时零?([零〇一二两三四五六七八九十\d]{1,3})\s*分钟?(?:以?后|之后|后)/.exec(text);
  if (hoursAndMins) {
    const h = parseSmallCnInt(hoursAndMins[1]!);
    const m = parseSmallCnInt(hoursAndMins[2]!);
    if (h !== null && m !== null) return h * 60 + m;
  }
  if (/半个?小时(?:以?后|之后|后)/.test(text)) return 30;
  if (/一刻钟(?:以?后|之后|后)/.test(text)) return 15;
  const decimalHours = /(\d+(?:\.\d+)?)\s*个?小时(?:以?后|之后|后)/.exec(text);
  if (decimalHours) {
    const h = Number(decimalHours[1]);
    if (Number.isFinite(h) && h > 0) return Math.round(h * 60);
  }
  const cnHours = /([零〇一二两三四五六七八九十]{1,3})\s*个?小时(?:以?后|之后|后)/.exec(text);
  if (cnHours) {
    const h = parseSmallCnInt(cnHours[1]!);
    if (h !== null && h > 0) return h * 60;
  }
  const mins = /([零〇一二两三四五六七八九十\d]{1,3})\s*分钟?(?:以?后|之后|后)/.exec(text);
  if (mins) {
    const m = parseSmallCnInt(mins[1]!);
    if (m !== null && m > 0) return m;
  }
  return null;
}

export function extractRequestedDateKey(query: string, nowMs: number): { dateKey: string; label: string } | null {
  return parseExplicitDateKey(query, nowMs);
}

function extractRequestedReminderSubject(query: string): string | null {
  const m = /提醒我(?:去|要|记得|帮我)?(?:核对|检查|查看|处理|提交|完成|确认|看|做|准备|发)?([^。！？!?\n，,]{2,40})/.exec(query);
  if (!m) return null;
  const fullAfterRemind = /提醒我([^。！？!?\n，,]{2,48})/.exec(query)?.[1]?.trim() ?? "";
  const core = m[1]!.replace(/^(?:一下|一会|另一份|这个|那个|这条|那条)+/, "").trim();
  if (!core || /^(?:一下|一次|一声|记得|准时|按时)$/.test(core)) return null;
  return fullAfterRemind || core;
}

function subjectMatchesUserRequest(candidateText: string, query: string): boolean {
  const requestedClause = extractRequestedReminderSubject(query);
  if (!requestedClause) return true;
  const normCandidate = candidateText.replace(/[\s「」『』"'`.,，。！？!?]/g, "").toLowerCase();
  const normRequested = requestedClause.replace(/[\s「」『』"'`.,，。！？!?]/g, "").toLowerCase();
  if (!normCandidate || !normRequested) return true;
  if (normRequested.includes(normCandidate) || normCandidate.includes(normRequested)) return true;
  const stripVerb = (s: string) => s.replace(/^(?:去|要|记得|帮我)?(?:核对|检查|查看|处理|提交|完成|确认|看|做|准备|发|另一份)+/, "");
  const coreCand = stripVerb(normCandidate);
  const coreReq = stripVerb(normRequested);
  if (!coreCand || !coreReq) return true;
  return coreReq.includes(coreCand) || coreCand.includes(coreReq);
}

/** True when the user explicitly asks to move/replace an existing reminder rather than keeping both. */
export function isReminderRescheduleRequest(query: string): boolean {
  const latest = latestUserParagraph(query);
  if (!latest) return false;
  if (/(?:都留|留下|两个都|两条都|都保留|保留两|再建一|另外再|同时保留|都留着)/.test(latest)) return false;
  return /(?:改到|改成|改为|调整到|挪到|换到|改时间|只提醒(?:我)?一次|别提醒两次|替换掉?)/.test(latest);
}

export function isRetryQuery(query: string): boolean {
  return isAffirmativeRetryQuery(query);
}

function loadJournal(store: Store): ReminderWriteJournalEntry[] {
  const raw = store.getSetting(RETRY_JOURNAL_SETTING_KEY);
  return Array.isArray(raw) ? (raw as ReminderWriteJournalEntry[]) : [];
}

function saveJournal(store: Store, entries: ReminderWriteJournalEntry[]): void {
  store.putSetting(RETRY_JOURNAL_SETTING_KEY, entries.slice(-RETRY_JOURNAL_MAX_ENTRIES));
}

export function recordReminderJournalWrite(store: Store, entry: ReminderWriteJournalEntry): void {
  const list = loadJournal(store).filter((e) => e.id !== entry.id);
  list.push(entry);
  saveJournal(store, list);
}

export function markReminderJournalTurnErrored(store: Store, reminderIds: readonly string[]): void {
  if (reminderIds.length === 0) return;
  const idSet = new Set(reminderIds);
  const list = loadJournal(store);
  let changed = false;
  for (const item of list) {
    if (idSet.has(item.id) && !item.turnErrored) {
      item.turnErrored = true;
      changed = true;
    }
  }
  if (changed) saveJournal(store, list);
}

export function markReminderJournalFired(store: Store, reminderId: string, firedAt: number): void {
  const list = loadJournal(store);
  let changed = false;
  for (const item of list) {
    if (item.id === reminderId && item.firedAt === undefined) {
      item.firedAt = firedAt;
      changed = true;
    }
  }
  if (changed) saveJournal(store, list);
}

export interface ValidatedSetReminderResult {
  readonly kind: "created" | "reused_active" | "already_fired" | "blocked_prose";
  readonly reminder?: Reminder;
  readonly firedAt?: number;
  readonly replacedIds?: readonly string[];
  readonly out: string;
  readonly step: string;
}

/**
 * Validates and executes `set_reminder` against prose-guard, user constraints, live reminders,
 * and persisted retry journal. Throws a clean user-understandable Error BEFORE writing if date,
 * clock time, relative duration, past-time, or subject mismatches.
 */
export function executeValidatedSetReminder(deps: {
  input: Record<string, unknown>;
  userQuery: string;
  nowMs: number;
  store: Store;
  reminders: readonly Reminder[];
  newId: (prefix: string) => string;
  resolveAgent: (ref: string) => { key: string };
  addReminder: (r: Reminder) => void;
  cancelReminder: (id: string) => boolean;
  onWatchCreated: (r: Reminder) => void;
}): ValidatedSetReminderResult {
  const { input, userQuery, nowMs, store, reminders, newId, resolveAgent, addReminder, cancelReminder, onWatchCreated } = deps;
  const latestQuery = latestUserParagraph(userQuery);

  // 0. Prose-only rewrite/polish requests must NEVER create a reminder!
  if (isProseOnlyNoWriteRequest(latestQuery)) {
    return {
      kind: "blocked_prose",
      out: "用户只要求改写文字，没有创建提醒。",
      step: "跳过写入提醒",
    };
  }

  const text = typeof input.text === "string" ? noEmoji(input.text).trim().slice(0, 500) : "";
  if (!text) throw new Error("提醒内容是空的");

  const r: Reminder = { id: newId("r"), text, createdAt: nowMs };
  if (typeof input.agent === "string" && input.agent) {
    const a = resolveAgent(input.agent);
    r.agent = a.key;
    r.until = input.until === "blocked" ? "blocked" : "finished";
  }

  const rawMinutes = input.in_minutes;
  const minutes = rawMinutes !== undefined && rawMinutes !== null && rawMinutes !== "" ? Number(rawMinutes) : Number.NaN;
  const hasMinutes = Number.isFinite(minutes) && minutes > 0;
  if (hasMinutes) {
    if (minutes > MAX_REMINDER_HORIZON_MINUTES) {
      throw new Error(`提醒时间跨度超过 ${MAX_REMINDER_HORIZON_DAYS} 天上限，没有保存`);
    }
    r.dueAt = nowMs + minutes * 60_000;
  } else if (typeof input.at === "string" && input.at.trim()) {
    const t = Date.parse(input.at);
    if (!Number.isFinite(t)) {
      throw new Error(`at 不是合法时间，用 ISO 格式并带时区，例如 2026-11-13T18:30:00${utcOffset(nowMs)}`);
    }
    r.dueAt = t;
  }
  if (!r.dueAt && !r.agent) throw new Error("需要 in_minutes / at，或者要盯的 agent");

  // 1. Pre-write validation: reject past time, wrong day, wrong clock time, wrong relative duration, or wrong subject!
  if (r.dueAt !== undefined && !isRetryQuery(latestQuery)) {
    if (r.dueAt <= nowMs - PAST_TIME_GRACE_MS) {
      throw new Error("REMINDER_VALIDATION:past:指定的时间已经过去了，这条提醒没有保存");
    }
    const reqDate = extractRequestedDateKey(latestQuery, nowMs);
    if (reqDate) {
      const actualDate = zonedDateKey(r.dueAt);
      if (actualDate !== reqDate.dateKey) {
        throw new Error(`REMINDER_VALIDATION:wrong_day:提醒日期和你说的${reqDate.label}对不上，这条提醒没有保存`);
      }
    }
    const reqClock = extractRequestedClockTime(latestQuery);
    if (reqClock) {
      const actual = zonedParts(r.dueAt);
      const diffMin = Math.abs(actual.hour * 60 + actual.minute - (reqClock.hour * 60 + reqClock.minute));
      if (diffMin > CLOCK_MATCH_TOLERANCE_MINUTES) {
        const hh = pad2(reqClock.hour);
        const mm = pad2(reqClock.minute);
        const label = reqClock.minute === 0 ? `${reqClock.hour}点` : `${hh}:${mm}`;
        throw new Error(`REMINDER_VALIDATION:wrong_hour:提醒时间和你说的${label}对不上，这条提醒没有保存`);
      }
    }
    const reqDurationMin = extractRequestedRelativeDurationMinutes(latestQuery);
    if (reqDurationMin !== null) {
      const actualMin = (r.dueAt - nowMs) / 60_000;
      const toleranceMin = Math.max(1, Math.min(5, reqDurationMin * 0.1));
      if (Math.abs(actualMin - reqDurationMin) > toleranceMin) {
        const durLabel = reqDurationMin % 60 === 0
          ? `${reqDurationMin / 60}小时后`
          : `${reqDurationMin}分钟后`;
        throw new Error(`REMINDER_VALIDATION:wrong_duration:提醒时长和你说的${durLabel}对不上，这条提醒没有保存`);
      }
    }
  }
  if (!r.agent && latestQuery && !isRetryQuery(latestQuery) && !subjectMatchesUserRequest(text, latestQuery)) {
    throw new Error("REMINDER_VALIDATION:wrong_object:提醒内容和你说的事项对不上，这条提醒没有保存");
  }

  // 2. Cross-restart retry deduplication (handles both still-active relative waits & already-fired retries)
  const normText = text.trim().toLowerCase();
  const journal = loadJournal(store);
  const retryLike = isRetryQuery(latestQuery);
  for (let i = journal.length - 1; i >= 0; i -= 1) {
    const prev = journal[i]!;
    if (nowMs - prev.createdAt > RETRY_DEDUP_WINDOW_MS) continue;
    if (prev.text.trim().toLowerCase() !== normText) continue;
    const sameRelative = hasMinutes && prev.inMinutes !== undefined && Math.abs(prev.inMinutes - minutes) <= 1;
    const sameAbsolute = r.dueAt !== undefined && prev.dueAt !== undefined && Math.abs(prev.dueAt - r.dueAt) <= 60_000;
    if (!sameRelative && !sameAbsolute) continue;
    if (!prev.turnErrored && !retryLike) continue;

    const liveExisting = reminders.find((x) => x.id === prev.id);
    if (liveExisting) {
      const when = liveExisting.dueAt ? `${zoneName()} ${fmtTime(liveExisting.dueAt)}` : "到点时";
      return {
        kind: "reused_active",
        reminder: liveExisting,
        out: `这条提醒已经设好了，会在 ${when} 提醒（${liveExisting.id}）。`,
        step: "复用了已有提醒",
      };
    }
    if (prev.firedAt !== undefined) {
      return {
        kind: "already_fired",
        firedAt: prev.firedAt,
        out: `刚才那条「${prev.text}」已经在 ${fmtTime(prev.firedAt)} 提醒过了，没有重复再设。`,
        step: "确认先前提醒已触发",
      };
    }
  }

  // 3. Exact duplicate check against currently active reminders
  const exactDup = findDuplicateActiveReminder(reminders, r);
  if (exactDup) {
    const when = exactDup.dueAt ? `${zoneName()} ${fmtTime(exactDup.dueAt)}` : "到点时";
    return {
      kind: "reused_active",
      reminder: exactDup,
      out: `定好了，${when}提醒（${exactDup.id}）。`,
      step: "设了一个提醒",
    };
  }

  // 4. Reschedule replacement when user explicitly asks to move/replace (never drops on keep-both!)
  const replacedIds: string[] = [];
  if (!r.agent && isReminderRescheduleRequest(latestQuery)) {
    for (const existing of [...reminders]) {
      if (existing.agent) continue;
      if (existing.text.trim().toLowerCase() === normText) {
        if (cancelReminder(existing.id)) replacedIds.push(existing.id);
      }
    }
  }

  addReminder(r);
  recordReminderJournalWrite(store, {
    id: r.id,
    text: r.text,
    ...(r.dueAt !== undefined ? { dueAt: r.dueAt } : {}),
    ...(hasMinutes ? { inMinutes: minutes } : {}),
    createdAt: nowMs,
  });
  if (r.agent && r.until === "finished") onWatchCreated(r);

  const when = r.dueAt ? `${zoneName()} ${fmtTime(r.dueAt)}` : r.until === "blocked" ? "它需要你的时候" : "它停下来的时候";
  return {
    kind: "created",
    reminder: r,
    ...(replacedIds.length ? { replacedIds } : {}),
    out: replacedIds.length
      ? `已改到 ${when} 提醒（${r.id}），原来的旧提醒已取消。`
      : `定好了，${when}提醒（${r.id}）。`,
    step: replacedIds.length ? "改期了提醒" : "设了一个提醒",
  };
}
