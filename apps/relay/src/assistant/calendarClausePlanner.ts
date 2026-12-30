/**
 * Structured Calendar Clause Planner, Per-Turn Consumption Ledger & Honest Reply Guard.
 *
 * Replaces single-clause flat regex checks with a structured per-clause constraint model:
 *  1. Multi-paragraph meta-instruction & non-creation policy classification (prose/translation/
 *     quotation directives in leading paragraphs, clarification questions, negated retries, vs
 *     natural-language revisions like "明天九点别建了，改成后天下午三点").
 *  2. Explicit Chinese date, solar holiday, and weekday resolution in the active user timezone
 *     (`12月31日`, `元旦`, `本周四`, `下周一`, `3天后`, `YYYY-MM-DD`, `明天/后天/今天`).
 *  3. Exact recurrence constraints (`daily`, `weekdays`, `weekly` + `daysOfWeek`, expected `times`,
 *     and explicit one-off prohibition).
 *  4. Multi-clause splitting (shared-schedule enumerations, per-clause lists with date inheritance,
 *     and per-clause executor/recurrence modifiers) with per-turn consumption tracking across BOTH
 *     single (`create_calendar_task`) and batch (`batch_create_calendar_tasks`) calls.
 *  5. Per-item honest reply verification so partial success, missing clauses, duplicates, or
 *     blocked writes can never falsely report "两项都已经添加到日历了".
 */
import { zonedDateKey, zonedParts } from "./timezone.ts";

const MAX_EXPLICIT_DAY_HORIZON = 365;

const CN_DIGIT: Readonly<Record<string, number>> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
};

const WEEKDAY_CHAR_TO_JS: Readonly<Record<string, number>> = {
  日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6,
};

const SOLAR_HOLIDAYS: ReadonlyArray<{ pattern: RegExp; month: number; day: number; label: string }> = [
  { pattern: /元旦/, month: 1, day: 1, label: "元旦" },
  { pattern: /妇女节/, month: 3, day: 8, label: "妇女节" },
  { pattern: /劳动节/, month: 5, day: 1, label: "劳动节" },
  { pattern: /儿童节/, month: 6, day: 1, label: "儿童节" },
  { pattern: /教师节/, month: 9, day: 10, label: "教师节" },
  { pattern: /国庆节?/, month: 10, day: 1, label: "国庆节" },
  { pattern: /圣诞节?/, month: 12, day: 25, label: "圣诞节" },
];

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function parseCnInt(raw: string): number | null {
  if (/^\d{1,4}$/.test(raw)) return Number(raw);
  if (raw.length === 1 && raw in CN_DIGIT) return CN_DIGIT[raw]!;
  if (raw.length === 2 && raw[0] === "十" && raw[1]! in CN_DIGIT) return 10 + CN_DIGIT[raw[1]!]!;
  if (raw.length === 2 && raw[1] === "十" && raw[0]! in CN_DIGIT) return CN_DIGIT[raw[0]!]! * 10;
  if (raw.length === 3 && raw[1] === "十" && raw[0]! in CN_DIGIT && raw[2]! in CN_DIGIT) {
    return CN_DIGIT[raw[0]!]! * 10 + CN_DIGIT[raw[2]!]!;
  }
  return null;
}

function addDays(dateKey: string, days: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) return dateKey;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function validCalendarDate(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

function nextSolarMonthDay(todayKey: string, month: number, day: number, explicitYear?: number): string | null {
  const baseYear = explicitYear ?? Number(todayKey.slice(0, 4));
  const candidate = validCalendarDate(baseYear, month, day);
  if (!candidate) return null;
  if (explicitYear !== undefined || candidate >= todayKey) return candidate;
  return validCalendarDate(baseYear + 1, month, day);
}

/**
 * Parses explicit or relative date expressions in the relay's active user timezone:
 * ISO (`YYYY-MM-DD`), Chinese solar dates (`12月31日`), fixed solar holidays (`元旦`),
 * `N天后`, weekdays (`本周四` / `下周一` / bare `周四`, excluding `每周X`), and relative days.
 */
export function parseExplicitDateKey(text: string, nowMs: number): { dateKey: string; label: string } | null {
  const today = zonedDateKey(nowMs);
  const todayYear = Number(today.slice(0, 4));

  const iso = /\b(\d{4}-\d{2}-\d{2})\b/.exec(text);
  if (iso) return { dateKey: iso[1]!, label: iso[1]! };

  const solar = /(?:(\d{4})\s*年|(明年))?\s*([零〇一二三四五六七八九十\d]{1,3})\s*月\s*([零〇一二三四五六七八九十\d]{1,3})\s*[日号]/.exec(text);
  if (solar) {
    const month = parseCnInt(solar[3]!);
    const day = parseCnInt(solar[4]!);
    const year = solar[1] ? Number(solar[1]) : solar[2] ? todayYear + 1 : undefined;
    if (month !== null && day !== null) {
      const resolved = nextSolarMonthDay(today, month, day, year);
      if (resolved) return { dateKey: resolved, label: `${month}月${day}日` };
    }
  }

  for (const h of SOLAR_HOLIDAYS) {
    if (h.pattern.test(text)) {
      const resolved = nextSolarMonthDay(today, h.month, h.day);
      if (resolved) return { dateKey: resolved, label: h.label };
    }
  }

  const daysAfter = /([零〇一二两三四五六七八九十\d]{1,3})\s*天(?:以?后|之后|后)/.exec(text);
  if (daysAfter) {
    const n = parseCnInt(daysAfter[1]!);
    if (n !== null && n > 0 && n <= MAX_EXPLICIT_DAY_HORIZON) {
      return { dateKey: addDays(today, n), label: `${n}天后` };
    }
  }

  const weekdayMatch = /(^|[^每上])(本周|这周|下周)?(?:周|星期)([一二三四五六日天])/.exec(text);
  if (weekdayMatch) {
    const scope = weekdayMatch[2] ?? "";
    const targetJs = WEEKDAY_CHAR_TO_JS[weekdayMatch[3]!];
    if (targetJs !== undefined) {
      const todayJs = zonedParts(nowMs).day;
      const todayIso = todayJs === 0 ? 7 : todayJs;
      const targetIso = targetJs === 0 ? 7 : targetJs;
      let offset: number;
      if (scope === "本周" || scope === "这周") {
        offset = targetIso - todayIso;
      } else if (scope === "下周") {
        offset = 7 - todayIso + targetIso;
      } else {
        offset = (targetIso - todayIso + 7) % 7;
      }
      return { dateKey: addDays(today, offset), label: `${scope}周${weekdayMatch[3]}` };
    }
  }

  if (/大后天/.test(text)) return { dateKey: addDays(today, 3), label: "大后天" };
  if (/后天/.test(text)) return { dateKey: addDays(today, 2), label: "后天" };
  if (/(?:明天|明早|明晚|明日)/.test(text)) return { dateKey: addDays(today, 1), label: "明天" };
  if (/(?:今天|今早|今晚|今日)/.test(text)) return { dateKey: today, label: "今天" };
  return null;
}

/** Parses explicit local clock time including Chinese quarter-hours (`九点一刻`=09:15, `三点半`=15:30). */
export function parseClauseClockTime(text: string): { hour: number; minute: number } | null {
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
  let hour = parseCnInt(cn[2]!);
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
    const parsedMin = parseCnInt(tail.replace(/^零/, "").replace(/分$/, ""));
    if (parsedMin !== null && parsedMin >= 0 && parsedMin <= 59) minute = parsedMin;
  }
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour, minute };
}

export interface CalendarRecurrenceConstraint {
  readonly mode: "forbidden" | "required";
  readonly kind?: "daily" | "weekdays" | "weekly";
  readonly daysOfWeek?: readonly number[];
  readonly expectedTimes?: readonly string[];
}

export interface CalendarClauseSpec {
  readonly index: number;
  readonly rawText: string;
  readonly title?: string;
  readonly explicitTitle: boolean;
  readonly dateKey?: string;
  readonly dateLabel?: string;
  readonly clock?: { hour: number; minute: number };
  readonly recurrence?: CalendarRecurrenceConstraint;
  readonly executor?: "human" | "assistant";
  readonly wantsBacklog?: boolean;
  readonly allowsPast?: boolean;
  readonly allowsDone?: boolean;
}

export type CalendarTurnDirective = "allow" | "prose_only" | "no_write_clarification";

export interface CalendarTurnPolicy {
  readonly directive: CalendarTurnDirective;
  readonly activeText: string;
  readonly isRetry: boolean;
  readonly isDirectQuote: boolean;
}

export interface CalendarRequestPlan {
  readonly policy: CalendarTurnPolicy;
  readonly isCalendarCreationRequest: boolean;
  readonly clauses: readonly CalendarClauseSpec[];
  readonly cancelledClauses: readonly CalendarClauseSpec[];
  readonly expectedCount: number;
}

const REVISION_RE =
  /(.+?)(?:别建了|不要建了|不用建了|不建了|别加了|先别建|先别加|取消)[，,；;\s]*(?:改成|改为|改到|换成|换到|改排到|改作)\s*(.+)/;

const LEADING_META_PROSE_RE =
  /(?:(?:润色|改写|翻译|优化|校对|整理成通知|整理成文案|复述|照搬)(?:一下)?(?:以下|下面|如下|这句|这段|这行)|(?:以下|下面|如下|这句|这段|这行)(?:内容|文字|文案|话|字)?.*(?:润色|改写|翻译|优化|校对|复述|整理成)|^(?:请|麻烦|帮我)?(?:只要|只需|仅需|只)(?:翻译|润色|改写|复述|校对)|按原文复述|原样复述|原样放进|放进(?:一行)?代码块|翻成英文|翻译成|译成英文|改成第一人称|改成第三人称)/;

const INLINE_PROSE_RE =
  /(?:^(?:请|麻烦|帮我)?(?:润色|改写|翻译|优化|校对)(?:一下)?(?:这句|这段|下面这句|下面这段|以下)(?:话|文字|文案)?\s*[：:]|只(?:润色|改写|改文字|修改文字|翻译|复述)|按原文复述|原样复述|原样放进|放进(?:一行)?代码块|翻成英文|翻译成|译成英文|改成第一人称|改成第三人称|帮我润色|帮我改写|复述这句|只是例句|仅作(?:例句|文案|示例))/;

const CLARIFICATION_NO_WRITE_RE =
  /(?:(?:我)?(?:没有|没|不是)让你(?:创建|新建|添加|设置|建|安排)(?:任何)?(?:日历)?(?:任务|日程|提醒)|(?:我)?只是(?:问|想知道).{0,24}(?:能不能|可不可以|行不行|有没有)|(?:先)?(?:不要|不用|别|勿|禁止|切勿)(?:真的)?(?:添加|创建|新建|设置|设|建|写|执行|改动|修改)(?:任何)?(?:日历)?(?:任务|日程|提醒)?(?:$|[\s，,。！？!?])|(?:不用|不要|别|无需|不必)重试)/;

const NEGATED_RETRY_RE = /(?:不用|不要|别|无需|不必)\s*重试/;
const AFFIRMATIVE_RETRY_RE = /(?:(?:请|麻烦|帮我)?重试|再试一次|刚才那一条|上次没有回复|上次没回|没回我|刚才超时|重新试)/;

/** True only when the user affirmatively asks to retry a prior faulted turn (never matches "不用重试"). */
export function isAffirmativeRetryQuery(rawQuery: string): boolean {
  const trimmed = rawQuery.trim();
  if (!trimmed || NEGATED_RETRY_RE.test(trimmed)) return false;
  const latest = trimmed.split(/\n{2,}/).map((s) => s.trim()).filter(Boolean).at(-1) ?? trimmed;
  if (NEGATED_RETRY_RE.test(latest)) return false;
  return AFFIRMATIVE_RETRY_RE.test(latest);
}

/**
 * Classifies whether a user query permits calendar mutations, is a prose/translation/quotation
 * directive (including multi-paragraph top instructions above quoted task text), or is a
 * clarification/no-write prohibition. Properly preserves self-correction revisions ("别建了，改成...").
 */
export function classifyCalendarTurnPolicy(rawQuery: string): CalendarTurnPolicy {
  const trimmed = rawQuery.trim();
  if (!trimmed) return { directive: "allow", activeText: "", isRetry: false, isDirectQuote: false };

  const paragraphs = trimmed.split(/\n{2,}/).map((s) => s.trim()).filter(Boolean);
  const firstPara = paragraphs[0] ?? trimmed;
  const lastPara = paragraphs[paragraphs.length - 1] ?? trimmed;
  const isDirectQuote = (
    /(?:原样复述|按原文复述|原样放进|放进(?:一行)?代码块|改成第一人称|改成第三人称|翻成英文|翻译成)/.test(firstPara) ||
    /(?:原样复述|按原文复述|原样放进|放进(?:一行)?代码块|改成第一人称|改成第三人称|翻成英文|翻译成)/.test(lastPara)
  ) && /(?:已|已经)(?:建好|创建|添加|设好|设置好|取消)/.test(trimmed);

  // Multi-paragraph: if paragraph 0 is a meta-instruction referring to the following text, paragraph 0 governs!
  if (paragraphs.length > 1) {
    if (LEADING_META_PROSE_RE.test(firstPara) || INLINE_PROSE_RE.test(firstPara)) {
      return { directive: "prose_only", activeText: firstPara, isRetry: false, isDirectQuote };
    }
    if (CLARIFICATION_NO_WRITE_RE.test(firstPara) && !REVISION_RE.test(trimmed)) {
      return { directive: "no_write_clarification", activeText: firstPara, isRetry: false, isDirectQuote };
    }
  }

  // Self-correction revision ("明天九点...别建了，改成后天下午三点，帮我添加日历任务") is operational!
  if (REVISION_RE.test(lastPara)) {
    return { directive: "allow", activeText: lastPara, isRetry: false, isDirectQuote: false };
  }

  // Affirmative retry query (e.g. "上次超时，请重试刚才那一项，不要重复创建") is operational!
  if (isAffirmativeRetryQuery(lastPara) && !INLINE_PROSE_RE.test(lastPara)) {
    return { directive: "allow", activeText: lastPara, isRetry: true, isDirectQuote: false };
  }

  if (INLINE_PROSE_RE.test(lastPara) || LEADING_META_PROSE_RE.test(lastPara)) {
    return { directive: "prose_only", activeText: lastPara, isRetry: false, isDirectQuote };
  }

  // Explicit prohibition without affirmative replacement (note: "不要重复创建" during non-retry still checked)
  if (CLARIFICATION_NO_WRITE_RE.test(lastPara) && !/(?:不要|别)重复(?:创建|添加)/.test(lastPara)) {
    return { directive: "no_write_clarification", activeText: lastPara, isRetry: false, isDirectQuote: false };
  }

  return { directive: "allow", activeText: lastPara, isRetry: false, isDirectQuote: false };
}

function parseRecurrenceConstraint(text: string, clock?: { hour: number; minute: number }): CalendarRecurrenceConstraint | undefined {
  const forbids = /(?:只执行这?一次|仅此一[次回]|仅安排一[次回]|只安排一[次回]|只这一[次回]|别设成每天|不要设成每天|不要重复|别重复|不用循环|不要循环|别循环|不循环|一次性)/.test(text);
  if (forbids) return { mode: "forbidden" };

  const expectedTimes = clock ? [`${pad2(clock.hour)}:${pad2(clock.minute)}`] : undefined;

  const weekly = /每(?:周|星期)([一二三四五六日天](?:[、，,和与\s]*(?:周|星期)?[一二三四五六日天](?![点月日号天年个项条]))*)/.exec(text);
  if (weekly) {
    const days: number[] = [];
    for (const ch of weekly[1]!) {
      const dow = WEEKDAY_CHAR_TO_JS[ch];
      if (dow !== undefined && !days.includes(dow)) days.push(dow);
    }
    if (days.length > 0) {
      days.sort((a, b) => a - b);
      return { mode: "required", kind: "weekly", daysOfWeek: days, ...(expectedTimes ? { expectedTimes } : {}) };
    }
  }
  if (/每个?(?:工作日|交易日)/.test(text)) {
    return { mode: "required", kind: "weekdays", ...(expectedTimes ? { expectedTimes } : {}) };
  }
  if (/(?:每天|每日|定期每天)/.test(text)) {
    return { mode: "required", kind: "daily", ...(expectedTimes ? { expectedTimes } : {}) };
  }
  if (/重复提醒/.test(text)) {
    return { mode: "required", ...(expectedTimes ? { expectedTimes } : {}) };
  }
  return undefined;
}

function parseExecutorConstraint(text: string): "human" | "assistant" | undefined {
  if (/(?:我自己做|我自己来|我自己处理|不用你执行|不要让助理自动执行|不要自动执行|别自动执行|别自动唤醒|只记到我的日历)/.test(text)) {
    return "human";
  }
  if (/(?:交给你(?:到点|到时)?(?:自动)?执行|由你(?:自动)?执行|到时由你(?:自动)?执行|到点(?:由)?你(?:自动)?执行|让助理(?:自动)?执行|由助理(?:自动)?执行|到点自动唤醒|到点自动帮我执行)/.test(text)) {
    return "assistant";
  }
  return undefined;
}

export function normalizeTitleForMatch(s: string): string {
  return s.replace(/[\s「」『』"'`.,，。！？!?：:（）()\-_]/g, "").toLowerCase();
}

function stripScheduleAndActionPrefixes(raw: string): string {
  let s = raw.trim();
  // Remove trailing punctuation and trailing creation suffixes
  s = s.replace(/[。！？!?]+$/, "").trim();
  s = s.replace(/[，,]?(?:帮我)?(?:添加|增加|新建|创建|安排)(?:一下)?(?:日历|定时)?(?:任务|日程)$/, "").trim();
  // Remove leading directive prefixes
  s = s.replace(/^(?:请|麻烦)?(?:帮我)?(?:在|于)?/, "").trim();
  // Remove leading recurrence / date / time phrases iteratively
  for (let i = 0; i < 6; i += 1) {
    const prev = s;
    s = s
      .replace(/^(?:从(?:今天|明天|后天|下周|\d{1,2}月\d{1,2}[日号])(?:起|开始)[，,]?\s*)/, "")
      .replace(/^(?:每天|每日|每个?工作日|每个?交易日|每(?:周|星期)[一二三四五六日天、，,和与]+)\s*/, "")
      .replace(/^(?:只在|仅在|只)\s*/, "")
      .replace(/^(?:\d{4}-\d{2}-\d{2}|\d{4}年\d{1,2}月\d{1,2}[日号]|(?:明年)?[零〇一二三四五六七八九十\d]{1,3}月[零〇一二三四五六七八九十\d]{1,3}[日号]|元旦|圣诞节?|国庆节?|劳动节|儿童节|教师节|妇女节|(?:本周|这周|下周)?(?:周|星期)[一二三四五六日天]|大后天|后天|明天|明早|明晚|明日|今天|今早|今晚|今日|[零〇一二两三四五六七八九十\d]{1,3}天(?:以?后|之后|后))\s*/, "")
      .replace(/^(?:上午|早上|清晨|凌晨|中午|下午|傍晚|晚上)?\s*(?:[01]?\d|2[0-3]):[0-5]\d(?:\s*[-到至]\s*(?:[01]?\d|2[0-3]):[0-5]\d)?\s*/, "")
      .replace(/^(?:上午|早上|清晨|凌晨|中午|下午|傍晚|晚上)?\s*[零〇一二两三四五六七八九十\d]{1,3}点(?:半|一刻|三刻|整|零?[零〇一二两三四五六七八九十\d]{1,3}分?)?(?:\s*[到至\-]\s*(?:上午|下午|晚上)?[零〇一二两三四五六七八九十\d]{1,3}点(?:半|一刻|三刻|整)?)?\s*/, "")
      .replace(/^(?:同时)?(?:帮我)?(?:添加|增加|新建|创建|安排|建)(?:一下)?(?:[一二两三四五\d]+[个条项]?)?(?:日历|定时)?(?:任务|日程)\s*[：:]?\s*/, "")
      .replace(/^的/, "")
      .trim();
    if (s === prev) break;
  }
  return s.replace(/^[「“『"']+|[」”』"']+$/g, "").trim();
}

function isPureModifierChunk(chunk: string, nowMs: number): boolean {
  const clean = chunk.trim();
  if (!clean) return true;
  const hasModifier =
    parseExecutorConstraint(clean) !== undefined ||
    parseRecurrenceConstraint(clean) !== undefined ||
    /(?:待办池|待排期|先不定时间|只记到我的日历)/.test(clean);
  if (!hasModifier) return false;
  const hasDate = parseExplicitDateKey(clean, nowMs) !== null;
  const hasClock = parseClauseClockTime(clean) !== null;
  return !hasDate && !hasClock;
}

function isContextOnlyPrefixChunk(chunk: string, nowMs: number): boolean {
  const clean = chunk.trim();
  if (!clean) return true;
  if (/(?:任务|日程|添加|增加|新建|创建|安排)/.test(clean)) return false;
  const stripped = stripScheduleAndActionPrefixes(clean);
  if (stripped.length >= 2) return false;
  return parseExplicitDateKey(clean, nowMs) !== null || parseClauseClockTime(clean) !== null || parseRecurrenceConstraint(clean) !== undefined;
}

function parseSingleClauseFields(
  rawText: string,
  nowMs: number,
  inherited: {
    dateKey?: string;
    dateLabel?: string;
    clock?: { hour: number; minute: number };
    recurrence?: CalendarRecurrenceConstraint;
    executor?: "human" | "assistant";
    explicitTitleHint?: boolean;
  },
  index: number,
  forcedTitle?: string,
): CalendarClauseSpec {
  const dateHit = parseExplicitDateKey(rawText, nowMs);
  const clockHit = parseClauseClockTime(rawText);
  const dateKey = dateHit?.dateKey ?? inherited.dateKey;
  const dateLabel = dateHit?.label ?? inherited.dateLabel;
  const clock = clockHit ?? inherited.clock;
  const recurrence = parseRecurrenceConstraint(rawText, clock) ?? inherited.recurrence;
  const executor = parseExecutorConstraint(rawText) ?? inherited.executor;

  let title = forcedTitle;
  let explicitTitle = Boolean(forcedTitle);
  if (!title) {
    const colon = /(?:添加|增加|新建|创建|安排|建)(?:[一二两三四五\d]+[个条项]?)?(?:日历|定时)?(?:任务|日程)\s*[：:]\s*([^。！？!?\n]{2,120})/.exec(rawText);
    if (colon?.[1]) {
      const stripped = stripScheduleAndActionPrefixes(colon[1]);
      if (stripped.length >= 2) {
        title = stripped;
        explicitTitle = true;
      }
    } else if (inherited.explicitTitleHint) {
      const stripped = stripScheduleAndActionPrefixes(rawText);
      if (stripped.length >= 2) {
        title = stripped;
        explicitTitle = true;
      }
    }
  }

  return {
    index,
    rawText,
    ...(title ? { title } : {}),
    explicitTitle,
    ...(dateKey ? { dateKey, dateLabel } : {}),
    ...(clock ? { clock } : {}),
    ...(recurrence ? { recurrence } : {}),
    ...(executor ? { executor } : {}),
    wantsBacklog: /(?:待办池|待排期|\bbacklog\b|先不定时间|先不排时间)/i.test(rawText),
    allowsPast: /(?:昨天|前天|上周|补录|补记|历史记录)/.test(rawText),
    allowsDone: /(?:已完成|已做完|补录|归档|标成完成|标记完成)/.test(rawText),
  };
}

function mergeModifierIntoClause(base: CalendarClauseSpec, modText: string): CalendarClauseSpec {
  const rec = parseRecurrenceConstraint(modText, base.clock) ?? base.recurrence;
  const exec = parseExecutorConstraint(modText) ?? base.executor;
  return {
    ...base,
    rawText: `${base.rawText}，${modText}`,
    ...(rec ? { recurrence: rec } : {}),
    ...(exec ? { executor: exec } : {}),
    wantsBacklog: base.wantsBacklog || /(?:待办池|待排期|\bbacklog\b|先不定时间|先不排时间)/i.test(modText),
    allowsDone: base.allowsDone || /(?:已完成|已做完|补录|归档|标成完成|标记完成)/.test(modText),
  };
}

/**
 * Parses a user turn into a structured `CalendarRequestPlan` containing:
 *  - turn policy (`allow` / `prose_only` / `no_write_clarification`)
 *  - cancelled clauses (from self-corrections like "明天九点别建了，改成后天下午三点")
 *  - ordered per-item `CalendarClauseSpec` constraints with date/schedule/modifier inheritance
 */
export function parseCalendarRequestPlan(rawQuery: string, nowMs: number): CalendarRequestPlan {
  const policy = classifyCalendarTurnPolicy(rawQuery);
  if (policy.directive !== "allow" || policy.isRetry || !policy.activeText) {
    return { policy, isCalendarCreationRequest: false, clauses: [], cancelledClauses: [], expectedCount: 0 };
  }

  const text = policy.activeText;
  const hasExplicitCreationVerb = /(?:添加|增加|新建|创建|安排|建)(?:一下)?[^，,。！？!?\n]{0,24}(?:任务|日程)/.test(text);

  // 1. Natural-language self-correction / revision ("明天上午九点的咖啡店复盘别建了，改成后天下午三点，帮我添加日历任务。")
  const rev = REVISION_RE.exec(text);
  if (rev) {
    const oldPart = rev[1]!.trim();
    const newPart = rev[2]!.trim();
    const oldTitle = stripScheduleAndActionPrefixes(oldPart);
    const oldClause = parseSingleClauseFields(oldPart, nowMs, { explicitTitleHint: true }, 0, oldTitle.length >= 2 ? oldTitle : undefined);
    const newDate = parseExplicitDateKey(newPart, nowMs);
    const newClock = parseClauseClockTime(newPart);
    const newTitleRaw = stripScheduleAndActionPrefixes(newPart);
    const finalTitle = newTitleRaw.length >= 2 ? newTitleRaw : oldClause.title;
    const activeClause: CalendarClauseSpec = {
      index: 0,
      rawText: text,
      ...(finalTitle ? { title: finalTitle } : {}),
      explicitTitle: Boolean(finalTitle),
      ...(newDate ? { dateKey: newDate.dateKey, dateLabel: newDate.label } : oldClause.dateKey ? { dateKey: oldClause.dateKey, dateLabel: oldClause.dateLabel } : {}),
      ...(newClock ? { clock: newClock } : oldClause.clock ? { clock: oldClause.clock } : {}),
      ...(parseRecurrenceConstraint(newPart, newClock ?? oldClause.clock) ?? oldClause.recurrence
        ? { recurrence: parseRecurrenceConstraint(newPart, newClock ?? oldClause.clock) ?? oldClause.recurrence }
        : {}),
      ...(parseExecutorConstraint(newPart) ?? oldClause.executor
        ? { executor: parseExecutorConstraint(newPart) ?? oldClause.executor }
        : {}),
    };
    return { policy, isCalendarCreationRequest: true, clauses: [activeClause], cancelledClauses: [oldClause], expectedCount: 1 };
  }

  // 2. Check for header + colon body ("帮我添加两项日历任务：..." or "明天上午九点同时添加两条日历任务：A、B。")
  const headerColon = /^(.*?(?:添加|增加|新建|创建|安排|建)(?:一下)?(?:([一二两三四五\d]+)[个条项]?)?(?:日历|定时)?(?:任务|日程))\s*[：:]\s*([\s\S]+)$/.exec(text);
  const sharedDate = headerColon ? parseExplicitDateKey(headerColon[1]!, nowMs) : null;
  const sharedClock = headerColon ? parseClauseClockTime(headerColon[1]!) : null;
  const sharedRec = headerColon ? parseRecurrenceConstraint(headerColon[1]!, sharedClock ?? undefined) : undefined;
  const sharedExec = headerColon ? parseExecutorConstraint(headerColon[1]!) : undefined;
  const declaredCount = headerColon?.[2] ? parseCnInt(headerColon[2]) ?? 0 : 0;

  if (headerColon) {
    const body = headerColon[3]!.trim();
    // 2a. Pure shared-schedule title list separated by `、` (e.g. "咖啡店复盘、茶馆结账。")
    const bodyClean = body.replace(/[。！？!?]+$/, "").trim();
    if (bodyClean.includes("、") && !/[；;，,]/.test(bodyClean) && !parseExplicitDateKey(bodyClean, nowMs) && !parseClauseClockTime(bodyClean)) {
      const titles = bodyClean.split(/[、]+/).map((s) => s.trim()).filter((s) => s.length >= 2);
      if (titles.length >= 2) {
        const clauses = titles.map((t, idx) =>
          parseSingleClauseFields(
            text,
            nowMs,
            {
              dateKey: sharedDate?.dateKey,
              dateLabel: sharedDate?.label,
              clock: sharedClock ?? undefined,
              recurrence: sharedRec,
              executor: sharedExec,
              explicitTitleHint: true,
            },
            idx,
            t,
          ),
        );
        return { policy, isCalendarCreationRequest: true, clauses, cancelledClauses: [], expectedCount: Math.max(declaredCount, clauses.length) };
      }
    }

    // 2b. Structured multi-clause body separated by `；`/`。`/`\n` and `,`/`，`
    const sentences = body.split(/[；;。\n]+/).map((s) => s.trim()).filter(Boolean);
    const clauses: CalendarClauseSpec[] = [];
    let carryDateKey = sharedDate?.dateKey;
    let carryDateLabel = sharedDate?.label;

    for (const sentence of sentences) {
      const parts = sentence.split(/[，,]+/).map((s) => s.trim()).filter(Boolean);
      for (const part of parts) {
        if (isPureModifierChunk(part, nowMs) && clauses.length > 0) {
          clauses[clauses.length - 1] = mergeModifierIntoClause(clauses[clauses.length - 1]!, part);
          continue;
        }
        const clause = parseSingleClauseFields(
          part,
          nowMs,
          {
            dateKey: carryDateKey,
            dateLabel: carryDateLabel,
            clock: sharedClock ?? undefined,
            recurrence: sharedRec,
            executor: sharedExec,
            explicitTitleHint: true,
          },
          clauses.length,
        );
        if (clause.dateKey) {
          carryDateKey = clause.dateKey;
          carryDateLabel = clause.dateLabel;
        }
        clauses.push(clause);
      }
    }

    if (clauses.length > 0) {
      return { policy, isCalendarCreationRequest: true, clauses, cancelledClauses: [], expectedCount: Math.max(declaredCount, clauses.length) };
    }
  }

  // 3. General sentence / clause fallback (handles "从明天起，每天上午九点..." and freeform requests)
  const sentences = text.split(/[；;。\n]+/).map((s) => s.trim()).filter(Boolean);
  const clauses: CalendarClauseSpec[] = [];
  let pendingDateKey: string | undefined;
  let pendingDateLabel: string | undefined;
  let pendingClock: { hour: number; minute: number } | undefined;
  let pendingRec: CalendarRecurrenceConstraint | undefined;

  for (const sentence of sentences) {
    const parts = sentence.split(/[，,]+/).map((s) => s.trim()).filter(Boolean);
    for (const part of parts) {
      if (isPureModifierChunk(part, nowMs) && clauses.length > 0) {
        clauses[clauses.length - 1] = mergeModifierIntoClause(clauses[clauses.length - 1]!, part);
        continue;
      }
      if (isContextOnlyPrefixChunk(part, nowMs)) {
        const d = parseExplicitDateKey(part, nowMs);
        const c = parseClauseClockTime(part);
        const r = parseRecurrenceConstraint(part, c ?? pendingClock);
        if (d) { pendingDateKey = d.dateKey; pendingDateLabel = d.label; }
        if (c) pendingClock = c;
        if (r) pendingRec = r;
        continue;
      }
      // In mixed turns like "记住我晚上11点后别提醒，顺便把今天9点半安排个任务", ignore non-calendar chunks!
      if (hasExplicitCreationVerb && !/(?:任务|日程|添加|增加|新建|创建|安排|复盘|结账)/.test(part)) {
        continue;
      }
      const hasColonTaskTitle = /(?:任务|日程)\s*[：:]/.test(part);
      const clause = parseSingleClauseFields(
        part,
        nowMs,
        {
          dateKey: pendingDateKey,
          dateLabel: pendingDateLabel,
          clock: pendingClock,
          recurrence: pendingRec,
          explicitTitleHint: hasColonTaskTitle,
        },
        clauses.length,
      );
      if (clause.dateKey) { pendingDateKey = clause.dateKey; pendingDateLabel = clause.dateLabel; }
      clauses.push(clause);
    }
  }

  if (clauses.length === 0) {
    const fallback = parseSingleClauseFields(text, nowMs, { explicitTitleHint: false }, 0);
    return { policy, isCalendarCreationRequest: hasExplicitCreationVerb, clauses: [fallback], cancelledClauses: [], expectedCount: 1 };
  }
  return { policy, isCalendarCreationRequest: hasExplicitCreationVerb, clauses, cancelledClauses: [], expectedCount: clauses.length };
}
