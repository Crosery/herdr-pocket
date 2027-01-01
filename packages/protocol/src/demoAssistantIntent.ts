/**
 * Shared deterministic demo-mode intent, Chinese/numeric date-time, reminder duration,
 * and strict target-agent resolver for both Mobile (`planDemoAssistantTurn`) and Desktop
 * (`buildDemoAssistantReply`).
 *
 * Pure functions only — zero React/DOM/Node/IO dependencies, zero silent time clamping,
 * word-boundary negation semantics (never trips on compounds like 特别/告别 or book titles
 * like 《不必着急》), and zero blind fallback to `blocked[0]`.
 */
import type { Agent } from "./agentIdentity.ts";
import type { TaskPriority } from "./assistantWorkspace.ts";

const MIN_MS = 60_000;
const MAX_RELATIVE_DURATION_MIN = 365 * 24 * 60;

const BOOK_TITLE_RE = /《[^》]+》/g;
const QUOTED_SPAN_RE = /“[^”]*”|"[^"]*"|「[^」]*」|『[^』]*』|'[^']*'/g;
const SAFE_BIE_COMPOUND_RE =
  /特别|告别|区别|分别|识别|鉴别|类别|级别|性别|个别|别人|别处|别家|别墅|别致|别扭|别针|离别|道别|临别|惜别|判别|辨别|甄别|派别|组别|班别|国别|界别|另别|久别|送别|诀别/g;

const META_TEXT_VERB_RE =
  /(?:润色|翻译|改写|扩写|缩写|校对|解释|分析|举例|示例|示范|念一下|读一下|朗读|怎么说|翻译成)/;
const META_QUOTE_NOUN_RE = /(?:这句话|这几个字|这段话|文案|英文|英语|日文|日语)/;
const HOWTO_QUESTION_RE =
  /(?:怎么|如何|怎样|步骤|教程|怎么用|如何使用|使用方法|能不能|可以吗|支持吗|是否支持|你能.{0,24}吗|你可以.{0,24}吗|你会.{0,24}吗|只想知道)/;

const EXPLICIT_NEGATION_RE =
  /(?:不要|先别|别再|别帮我|别替我|别给|别把|别将|别发|别删|别改|别加|别记|别写|别提|别提醒|别回|别同意|别批准|别重启|别执行|别去|勿|暂不|不许|禁止|拒绝|否决|不删|不发|不同意|不批准|先保留|算了|不行|不用|先不用|不必|先不|不实际|仅预览|先预览|预览一下)/;
const STANDALONE_BIE_ACTION_RE =
  /(?:^|[\s，,。；;！？!?：:我你他她它先请都还就也再却但可])别(?=\s*(?:发|删|改|加|添|记|写|排|建|提|叫|回|同|批|执|重|帮|替|给|把|将|去|再|动|管|理|弄|搞|做|干|继续|操作|提醒))/;
const EXPLICIT_CANCEL_RE =
  /(?:^|[\s，,。；;！？!?])(?:请|帮我|帮忙)?取消(?:\s*(?:把|将|刚才|这个|当前|删除|发送|重启|确认|操作|提醒|日程|任务|加到|加入|添加))/;

const CALENDAR_ADD_TARGET_RE =
  /(?:加到|加入|写进|写到|记到|记进|写入|添加到|放进|放到|排进|安排到|同步到|加进)\s*(?:演示)?(?:日历|日程|待办|任务)/;
const CALENDAR_ADD_IN_RE =
  /(?:在|到)(?:演示)?(?:日历|日程|待办|任务)(?:里|中)?(?:帮我|给我)?(?:添加|加入|创建|安排|加|添|记|排|建)/;
const CALENDAR_CREATE_EVENT_RE = /(?:建|加|添|安排)(?:一个|一条|个)?日程|帮我排期/;
const REMINDER_INTENT_RE =
  /(?:提醒我|叫我|设(?:一个|个)?提醒|定(?:一个|个)?提醒|到点提醒|记得提醒)/;
const EXPLICIT_DISPATCH_VERB_RE =
  /(?:(?:替我|帮我|请)?(?:回复给?|发消息给|给.{1,16}发消息|告诉|转告|通知|发给))/;

const CN_DIGIT: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** Formats local wall-clock date as `YYYY-MM-DD` (never UTC `toISOString()`). */
export function formatDemoIntentLocalDateKey(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export function addDaysToDemoDateKey(dateKey: string, deltaDays: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) return dateKey;
  const dt = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays, 12, 0, 0, 0);
  return formatDemoIntentLocalDateKey(dt);
}

function isExactGregorianDate(year: number, month1: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month1) || !Number.isInteger(day)) return false;
  if (month1 < 1 || month1 > 12 || day < 1 || day > 31) return false;
  const dt = new Date(year, month1 - 1, day, 12, 0, 0, 0);
  return dt.getFullYear() === year && dt.getMonth() === month1 - 1 && dt.getDate() === day;
}

function parseCnOrArabicInt(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  if (s.length === 1 && s in CN_DIGIT) return CN_DIGIT[s]!;
  if (s === "十") return 10;
  const tenIdx = s.indexOf("十");
  if (tenIdx >= 0) {
    const left = s.slice(0, tenIdx);
    const right = s.slice(tenIdx + 1);
    const tens = left ? CN_DIGIT[left] : 1;
    const ones = right ? CN_DIGIT[right] : 0;
    if (tens === undefined || ones === undefined || left.length > 1 || right.length > 1) return null;
    return tens * 10 + ones;
  }
  return null;
}

function maskBookTitles(text: string): string {
  return text.replace(BOOK_TITLE_RE, " 书名 ");
}

function stripQuotedSpans(text: string): { outer: string; hasQuote: boolean } {
  let hasQuote = false;
  const outer = text.replace(QUOTED_SPAN_RE, () => {
    hasQuote = true;
    return " ";
  });
  return { outer, hasQuote };
}

export type DemoNonActionableKind = "meta_text" | "question" | "negation";

/**
 * Classifies non-actionable requests (translation/polishing of quoted commands,
 * how-to/capability questions, or explicit negation/cancel/preview-only directives)
 * while respecting Chinese word boundaries (`特别`, `《不必着急》`).
 */
export function classifyDemoNonActionableIntent(text: string): DemoNonActionableKind | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  const { outer, hasQuote } = stripQuotedSpans(trimmed);
  const outerNoBooks = maskBookTitles(outer);
  if (META_TEXT_VERB_RE.test(outerNoBooks)) return "meta_text";
  if (hasQuote && META_QUOTE_NOUN_RE.test(outerNoBooks)) return "meta_text";

  const noBooks = maskBookTitles(trimmed);
  const safeNegScan = noBooks.replace(SAFE_BIE_COMPOUND_RE, " 词 ");
  if (
    EXPLICIT_NEGATION_RE.test(safeNegScan) ||
    STANDALONE_BIE_ACTION_RE.test(safeNegScan) ||
    EXPLICIT_CANCEL_RE.test(safeNegScan)
  ) {
    return "negation";
  }

  if (HOWTO_QUESTION_RE.test(noBooks)) return "question";
  return null;
}

export function hasDemoCalendarAddIntent(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || classifyDemoNonActionableIntent(trimmed) !== null) return false;
  const { outer } = stripQuotedSpans(maskBookTitles(trimmed));
  return (
    CALENDAR_ADD_TARGET_RE.test(outer) ||
    CALENDAR_ADD_IN_RE.test(outer) ||
    CALENDAR_CREATE_EVENT_RE.test(outer)
  );
}

export function hasDemoReminderIntent(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || classifyDemoNonActionableIntent(trimmed) !== null) return false;
  const { outer } = stripQuotedSpans(maskBookTitles(trimmed));
  return REMINDER_INTENT_RE.test(outer);
}

type DateParseOutcome =
  | {
      ok: true;
      year: number;
      month1: number;
      day: number;
      dateKey: string;
      dateLabel: string;
      hasExplicitDate: boolean;
      impliedPeriod?: string;
      span?: string;
    }
  | { ok: false; kind: "invalid_date"; raw: string };

function parseDemoDate(text: string, base: Date): DateParseOutcome {
  const scan = maskBookTitles(text);

  const iso = /(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(scan);
  if (iso) {
    const y = Number(iso[1]);
    const m = Number(iso[2]);
    const d = Number(iso[3]);
    if (!isExactGregorianDate(y, m, d)) return { ok: false, kind: "invalid_date", raw: iso[0] };
    const dateKey = `${String(y).padStart(4, "0")}-${pad2(m)}-${pad2(d)}`;
    return {
      ok: true,
      year: y,
      month1: m,
      day: d,
      dateKey,
      dateLabel: dateKey,
      hasExplicitDate: true,
      span: iso[0],
    };
  }

  const cnYmd = /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/.exec(scan);
  if (cnYmd) {
    const y = Number(cnYmd[1]);
    const m = Number(cnYmd[2]);
    const d = Number(cnYmd[3]);
    if (!isExactGregorianDate(y, m, d)) return { ok: false, kind: "invalid_date", raw: cnYmd[0] };
    return {
      ok: true,
      year: y,
      month1: m,
      day: d,
      dateKey: `${String(y).padStart(4, "0")}-${pad2(m)}-${pad2(d)}`,
      dateLabel: `${y}年${m}月${d}日`,
      hasExplicitDate: true,
      span: cnYmd[0],
    };
  }

  const cnMd = /(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/.exec(scan);
  if (cnMd) {
    const y = base.getFullYear();
    const m = Number(cnMd[1]);
    const d = Number(cnMd[2]);
    if (!isExactGregorianDate(y, m, d)) return { ok: false, kind: "invalid_date", raw: cnMd[0] };
    return {
      ok: true,
      year: y,
      month1: m,
      day: d,
      dateKey: `${String(y).padStart(4, "0")}-${pad2(m)}-${pad2(d)}`,
      dateLabel: `${m}月${d}日`,
      hasExplicitDate: true,
      span: cnMd[0],
    };
  }

  const relMatch = /(大后天|大后日|后天|后日|后晚|后早|明天|明日|明早|明晚|今天|今日|今早|今晚)/.exec(scan);
  if (relMatch) {
    const tok = relMatch[1]!;
    const offset =
      tok === "大后天" || tok === "大后日"
        ? 3
        : tok === "后天" || tok === "后日" || tok === "后晚" || tok === "后早"
          ? 2
          : tok === "明天" || tok === "明日" || tok === "明早" || tok === "明晚"
            ? 1
            : 0;
    const dt = new Date(base.getFullYear(), base.getMonth(), base.getDate() + offset, 12, 0, 0, 0);
    const dayWord = offset === 3 ? "大后天" : offset === 2 ? "后天" : offset === 1 ? "明天" : "今天";
    const shortMd =
      dt.getFullYear() !== base.getFullYear()
        ? `${dt.getFullYear()}/${dt.getMonth() + 1}/${dt.getDate()}`
        : `${dt.getMonth() + 1}/${dt.getDate()}`;
    const impliedPeriod = tok.endsWith("晚") ? "晚上" : tok.endsWith("早") ? "上午" : undefined;
    return {
      ok: true,
      year: dt.getFullYear(),
      month1: dt.getMonth() + 1,
      day: dt.getDate(),
      dateKey: formatDemoIntentLocalDateKey(dt),
      dateLabel: `${dayWord}（${shortMd}）`,
      hasExplicitDate: true,
      ...(impliedPeriod ? { impliedPeriod } : {}),
      span: tok,
    };
  }

  return {
    ok: true,
    year: base.getFullYear(),
    month1: base.getMonth() + 1,
    day: base.getDate(),
    dateKey: formatDemoIntentLocalDateKey(base),
    dateLabel: `今天（${base.getMonth() + 1}/${base.getDate()}）`,
    hasExplicitDate: false,
  };
}

type ClockParseOutcome =
  | { ok: true; hour: number; minute: number; scheduledTime: string; span: string }
  | { ok: false; kind: "invalid_time"; raw: string }
  | null;

function applyDayPeriod(rawHour: number, period: string): number | null {
  if (rawHour < 0 || rawHour > 23) return null;
  let hour = rawHour;
  if ((period === "下午" || period === "晚上" || period === "傍晚") && hour >= 1 && hour <= 11) {
    hour += 12;
  } else if (period === "中午" && hour >= 1 && hour <= 5) {
    hour += 12;
  } else if (period === "凌晨" && hour === 12) {
    hour = 0;
  }
  return hour >= 0 && hour <= 23 ? hour : null;
}

function parseDemoClock(text: string, impliedPeriod?: string): ClockParseOutcome {
  const scan = maskBookTitles(text);

  const colon = /(凌晨|清晨|早上|早晨|上午|中午|下午|傍晚|晚上)?\s*(\d{1,3})\s*[:：]\s*(\d{1,3})/.exec(scan);
  if (colon) {
    const rawH = Number(colon[2]);
    const rawM = Number(colon[3]);
    if (rawH < 0 || rawH > 23 || rawM < 0 || rawM > 59) {
      return { ok: false, kind: "invalid_time", raw: colon[0].trim() };
    }
    const hour = applyDayPeriod(rawH, colon[1] || impliedPeriod || "");
    if (hour === null) return { ok: false, kind: "invalid_time", raw: colon[0].trim() };
    return { ok: true, hour, minute: rawM, scheduledTime: `${pad2(hour)}:${pad2(rawM)}`, span: colon[0] };
  }

  const cnClock =
    /(凌晨|清晨|早上|早晨|上午|中午|下午|傍晚|晚上)?\s*(\d{1,3}|[零〇一二两三四五六七八九十]{1,3})\s*点(?:\s*(半|三刻|一刻|(?:零|〇)?(?:\d{1,3}|[零〇一二两三四五六七八九十]{1,3})\s*分|整))?/.exec(
      scan,
    );
  if (cnClock) {
    const rawH = parseCnOrArabicInt(cnClock[2]!);
    if (rawH === null || rawH < 0 || rawH > 23) {
      return { ok: false, kind: "invalid_time", raw: cnClock[0].trim() };
    }
    const minTok = cnClock[3] ?? "";
    let minute = 0;
    if (minTok === "半") minute = 30;
    else if (minTok === "一刻") minute = 15;
    else if (minTok === "三刻") minute = 45;
    else if (minTok && minTok !== "整") {
      const mVal = parseCnOrArabicInt(minTok.replace(/^[零〇]/, "").replace(/\s*分$/, ""));
      if (mVal === null || mVal < 0 || mVal > 59) {
        return { ok: false, kind: "invalid_time", raw: cnClock[0].trim() };
      }
      minute = mVal;
    }
    const hour = applyDayPeriod(rawH, cnClock[1] || impliedPeriod || "");
    if (hour === null) return { ok: false, kind: "invalid_time", raw: cnClock[0].trim() };
    return { ok: true, hour, minute, scheduledTime: `${pad2(hour)}:${pad2(minute)}`, span: cnClock[0] };
  }

  return null;
}

type RelativeDelayOutcome =
  | { ok: true; minutes: number; span: string }
  | { ok: false; kind: "invalid_duration"; raw: string }
  | null;

function parseDemoRelativeDelay(text: string): RelativeDelayOutcome {
  const scan = maskBookTitles(text);

  const quarter = /(一刻钟|三刻钟)(?:之?后|以后)/.exec(scan);
  if (quarter) {
    return { ok: true, minutes: quarter[1] === "三刻钟" ? 45 : 15, span: quarter[0] };
  }

  const hourHalf = /(\d+|[零〇一二两三四五六七八九十]{1,3})\s*个半小时(?:之?后|以后)/.exec(scan);
  if (hourHalf) {
    const h = parseCnOrArabicInt(hourHalf[1]!);
    if (h === null || h <= 0) return { ok: false, kind: "invalid_duration", raw: hourHalf[0] };
    const minutes = h * 60 + 30;
    if (minutes > MAX_RELATIVE_DURATION_MIN) return { ok: false, kind: "invalid_duration", raw: hourHalf[0] };
    return { ok: true, minutes, span: hourHalf[0] };
  }

  const halfHour = /半(?:个)?小时(?:之?后|以后)/.exec(scan);
  if (halfHour) {
    return { ok: true, minutes: 30, span: halfHour[0] };
  }

  const hours = /(\d+(?:\.\d+)?|[零〇一二两三四五六七八九十]{1,3})\s*(?:个)?小时(半)?(?:之?后|以后)/.exec(scan);
  if (hours) {
    const rawNum = hours[1]!;
    const h = /^\d+(?:\.\d+)?$/.test(rawNum) ? Number(rawNum) : parseCnOrArabicInt(rawNum);
    if (h === null || !Number.isFinite(h) || h <= 0) return { ok: false, kind: "invalid_duration", raw: hours[0] };
    const minutes = Math.round(h * 60) + (hours[2] === "半" ? 30 : 0);
    if (minutes <= 0 || minutes > MAX_RELATIVE_DURATION_MIN) {
      return { ok: false, kind: "invalid_duration", raw: hours[0] };
    }
    return { ok: true, minutes, span: hours[0] };
  }

  const mins = /(\d+|[零〇一二两三四五六七八九十]{1,4})\s*(?:分钟|分)(?:之?后|以后)/.exec(scan);
  if (mins) {
    const m = parseCnOrArabicInt(mins[1]!);
    if (m === null || m <= 0 || m > MAX_RELATIVE_DURATION_MIN) {
      return { ok: false, kind: "invalid_duration", raw: mins[0] };
    }
    return { ok: true, minutes: m, span: mins[0] };
  }

  return null;
}

function removeFirstSpan(text: string, span?: string): string {
  if (!span) return text;
  const idx = text.indexOf(span);
  if (idx < 0) return text;
  return `${text.slice(0, idx)} ${text.slice(idx + span.length)}`;
}

function extractCleanScheduleTitle(raw: string, spans: ReadonlyArray<string | undefined>): string {
  let working = raw.trim();
  for (const span of spans) {
    working = removeFirstSpan(working, span);
  }
  working = working
    .replace(/(?:^|\s)P[012](?=\s|$)/gi, " ")
    .replace(/^(?:请|麻烦|帮我|帮忙|请你|给我)?\s*(?:把|将)?\s*/, "")
    .replace(/(?:在|到)(?:演示)?(?:日历|日程|待办|任务)(?:里|中)?(?:帮我|给我)?(?:添加|加入|创建|安排|加|添|记|排|建)(?:一个|一条|个)?\s*/g, " ")
    .replace(/\s*(?:加到|加入|写进|写到|记到|记进|写入|添加到|放进|放到|排进|安排到|同步到|加进)\s*(?:演示)?(?:日历|日程|待办|任务)(?:里|中|吧|好吗)?[。！？!?]*$/g, "")
    .replace(/(?:帮我|给我|请)?(?:建|加|添|安排)(?:一个|一条|个)?日程|帮我排期/g, " ")
    .replace(/(?:提醒我|叫我|设(?:一个|个)?提醒|定(?:一个|个)?提醒|到点提醒|记得提醒)/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[的\s，,。：:、]+/, "")
    .replace(/[的\s，,。：:、]+$/, "")
    .trim();
  return working.slice(0, 60);
}

export interface ParsedDemoCalendarOrReminder {
  readonly dateKey: string;
  readonly dateLabel: string;
  readonly scheduledTime?: string;
  readonly dueAtMs: number;
  readonly title: string;
  readonly priority: TaskPriority;
  readonly hasExplicitTiming: boolean;
}

export type ParseDemoScheduleOutcome =
  | { readonly ok: true; readonly spec: ParsedDemoCalendarOrReminder }
  | { readonly ok: false; readonly kind: "invalid_date" | "invalid_time" | "invalid_duration" | "empty_title" | "missing_time"; readonly raw?: string };

/**
 * Parses natural Chinese/numeric schedule & reminder directives without silent clamping.
 * Set `requireExplicitTime: true` for reminders so ambiguous prompts ("提醒我检查合同") ask for a time.
 */
export function parseDemoScheduleRequest(
  text: string,
  nowMs: number,
  opts?: { requireExplicitTime?: boolean },
): ParseDemoScheduleOutcome {
  const trimmed = text.trim();
  const base = new Date(nowMs);
  const pTag = /(?:^|\s)(P[012])(?=\s|$)/i.exec(maskBookTitles(trimmed));
  const priority: TaskPriority = pTag ? (pTag[1]!.toLowerCase() as TaskPriority) : "p1";

  const relDelay = parseDemoRelativeDelay(trimmed);
  if (relDelay && !relDelay.ok) {
    return { ok: false, kind: "invalid_duration", raw: relDelay.raw };
  }
  if (relDelay && relDelay.ok) {
    const due = new Date(nowMs + relDelay.minutes * MIN_MS);
    const title = extractCleanScheduleTitle(trimmed, [relDelay.span]);
    if (!title) return { ok: false, kind: "empty_title" };
    return {
      ok: true,
      spec: {
        dateKey: formatDemoIntentLocalDateKey(due),
        dateLabel: `${due.getMonth() + 1}月${due.getDate()}日`,
        scheduledTime: `${pad2(due.getHours())}:${pad2(due.getMinutes())}`,
        dueAtMs: due.getTime(),
        title,
        priority,
        hasExplicitTiming: true,
      },
    };
  }

  const parsedDate = parseDemoDate(trimmed, base);
  if (!parsedDate.ok) {
    return { ok: false, kind: "invalid_date", raw: parsedDate.raw };
  }

  const afterDate = removeFirstSpan(trimmed, parsedDate.span);
  const parsedClock = parseDemoClock(afterDate, parsedDate.impliedPeriod);
  if (parsedClock && !parsedClock.ok) {
    return { ok: false, kind: "invalid_time", raw: parsedClock.raw };
  }

  const hasExplicitTiming = parsedDate.hasExplicitDate || Boolean(parsedClock?.ok);
  if (opts?.requireExplicitTime && !hasExplicitTiming) {
    return { ok: false, kind: "missing_time" };
  }

  const target = new Date(
    parsedDate.year,
    parsedDate.month1 - 1,
    parsedDate.day,
    parsedClock?.ok ? parsedClock.hour : 10,
    parsedClock?.ok ? parsedClock.minute : 0,
    0,
    0,
  );
  const title = extractCleanScheduleTitle(trimmed, [parsedDate.span, parsedClock?.ok ? parsedClock.span : undefined]);
  if (!title) return { ok: false, kind: "empty_title" };

  return {
    ok: true,
    spec: {
      dateKey: parsedDate.dateKey,
      dateLabel: parsedDate.dateLabel,
      ...(parsedClock?.ok ? { scheduledTime: parsedClock.scheduledTime } : {}),
      dueAtMs: target.getTime(),
      title,
      priority,
      hasExplicitTiming,
    },
  };
}

export type DemoAgentDispatchOutcome =
  | { readonly kind: "none" }
  | { readonly kind: "matched"; readonly target: Agent; readonly targetName: string }
  | { readonly kind: "not_found"; readonly replyText: string }
  | { readonly kind: "ambiguous"; readonly candidates: readonly Agent[]; readonly replyText: string };

function agentDisplayName(a: Agent): string {
  return a.where?.split(" / ")[0]?.trim() || a.title?.trim() || a.localId;
}

function agentMatchesExplicitReference(textLower: string, a: Agent): boolean {
  const space = (a.where?.split(" / ")[0] ?? "").trim().toLowerCase();
  const title = (a.title ?? "").trim().toLowerCase();
  const localId = (a.localId ?? "").trim().toLowerCase();
  const key = (a.key ?? "").trim().toLowerCase();

  if (localId.length >= 2 && textLower.includes(localId)) return true;
  if (key.length >= 4 && textLower.includes(key)) return true;
  if (space.length >= 2 && textLower.includes(space)) return true;
  if (title.length >= 2 && textLower.includes(title)) return true;

  // Match distinctive >=2-char alphanumeric or CJK tokens from title/space (never generic words).
  const tokens = `${title} ${space}`.match(/[a-z0-9_-]{3,}|[\u4e00-\u9fff]{2,}/g) ?? [];
  const generic = new Set(["整理", "检查", "文档", "汇总", "本地", "方案", "确认", "是否", "任务", "项目", "服务"]);
  for (const tok of tokens) {
    if (generic.has(tok)) continue;
    if (textLower.includes(tok)) return true;
  }
  return false;
}

/**
 * Resolves explicit simulated agent-send requests strictly:
 * - Never triggers on meta/quoted text, questions, negations, or implicit statements without a target.
 * - Never blindly selects `blocked[0]` when the target is missing or ambiguous; asks to clarify instead.
 */
export function resolveDemoAgentDispatch(
  text: string,
  agents: readonly Agent[],
): DemoAgentDispatchOutcome {
  const trimmed = text.trim();
  if (!trimmed || classifyDemoNonActionableIntent(trimmed) !== null) return { kind: "none" };
  if (/[？?]$/.test(trimmed) || /^(?:谁|哪个|哪些|什么)/.test(trimmed)) return { kind: "none" };

  const { outer } = stripQuotedSpans(maskBookTitles(trimmed));
  if (!EXPLICIT_DISPATCH_VERB_RE.test(outer)) return { kind: "none" };

  const live = agents.filter((a) => !a.isShell);
  if (live.length === 0) {
    return {
      kind: "not_found",
      replyText: "当前演示环境里没有在线的 Agent，未发送任何消息。",
    };
  }

  const lower = outer.toLowerCase();
  const explicitMatches = live.filter((a) => agentMatchesExplicitReference(lower, a));
  if (explicitMatches.length === 1) {
    const target = explicitMatches[0]!;
    return { kind: "matched", target, targetName: agentDisplayName(target) };
  }
  if (explicitMatches.length > 1) {
    const names = explicitMatches.map((a) => `「${a.title || agentDisplayName(a)}」`).join("、");
    return {
      kind: "ambiguous",
      candidates: explicitMatches,
      replyText: `匹配到多个 Agent（${names}），为避免发错对象暂未发送，请明确告诉我具体要回复哪一个。`,
    };
  }

  const usesPronounOnly = /(?:回复|告诉|转告|通知|发消息给|发给)\s*(?:他|她|它|对方|那个(?=$|[\s，,。！？!?]))/.test(outer);
  const blocked = live.filter((a) => a.status === "blocked");
  const candidatePool = blocked.length > 0 ? blocked : live;
  const labels = candidatePool.slice(0, 4).map((a) => `「${a.title || agentDisplayName(a)}」`).join("、");

  if (usesPronounOnly) {
    return {
      kind: "ambiguous",
      candidates: candidatePool,
      replyText: `你指的“他/它”不够明确（当前有 ${labels}），我不会擅自猜第一个发送。请告诉我具体要回复哪一个 Agent。`,
    };
  }

  return {
    kind: "not_found",
    replyText: `演示环境里没有找到你提到的项目或 Agent，未执行发送。当前可用的有：${labels}，请指定具体名称后再试。`,
  };
}
