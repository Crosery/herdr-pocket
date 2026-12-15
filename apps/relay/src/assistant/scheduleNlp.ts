/** Fixed-offset wall clock. No host timezone, ambient clock, network or model. */
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;
const DAYS_PER_WEEK = 7;
const SECOND_MS = 1_000;
const SECONDS_PER_MINUTE = 60;
const MINUTE_MS = SECONDS_PER_MINUTE * SECOND_MS;
export { MINUTE_MS as SCHEDULE_MINUTE_MS };
const HOUR_MS = MINUTES_PER_HOUR * MINUTE_MS;
const DAY_MS = HOURS_PER_DAY * HOUR_MS;
const HALF_HOUR = MINUTES_PER_HOUR / 2;
const QUARTER_HOUR = MINUTES_PER_HOUR / 4;
const NOON = HOURS_PER_DAY / 2;
// In a 12-hour expression 中午 denotes the hours adjacent to noon (11, 12, 1, 2).
const MIDDAY_HOURS = new Set([11, 12, 1, 2]);
const MAX_OFFSET = 14 * MINUTES_PER_HOUR; // UTC+14 is the largest civil offset.
const GREGORIAN_CYCLE = 400; // Weekdays and leap days repeat exactly.
const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const MAX_YEAR = 9999; // Workspace date keys have four digits.
const MAX_EXPRESSION_CHARS = 512; // More than a full list of each allowed Cron field.
const DATE_END = "YYYY-MM-DD".length;
const CLOCK_END = "YYYY-MM-DDTHH:MM".length;
export const DEFAULT_SCHEDULE_OFFSET_MINUTES = 8 * MINUTES_PER_HOUR;
export const DEFAULT_SCHEDULE_HORIZON_DAYS = 3650;

export interface ScheduleTimeOptions {
  nowMs: number;
  tzOffsetMinutes?: number;
  maxHorizonDays?: number;
}

export interface ParsedScheduleTime {
  ok: true;
  ambiguous: false;
  dueMs: number;
  dateKey: string;
  scheduledTime: string;
  /** Only recurrent times have one of these fields. Intervals are anchored at dueMs. */
  cronExpr?: string;
  intervalMs?: number;
}

const CLARIFY = {
  "invalid-clock": "请检查当前时间、时区和可安排的天数。",
  "invalid-time": "请给出一个明确且有效的日期和时间，例如明天上午九点或两小时后。",
  "invalid-cron": "请检查五段 Cron 的分钟、小时、日期、月份和星期。",
  "past": "这个时间已经到了，请给出一个未来的时间。",
  "horizon-exceeded": "这个时间超过了可安排的范围，请选择更近的日期。",
} as const;
type ScheduleIssue = keyof typeof CLARIFY;
export type ScheduleTimeResult = ParsedScheduleTime | {
  ok: false; ambiguous: true; reason: ScheduleIssue; clarifyPrompt: string;
};
function clarify(reason: ScheduleIssue): ScheduleTimeResult {
  return { ok: false, ambiguous: true, reason, clarifyPrompt: CLARIFY[reason] };
}

function validClock(ms: number, offset: number): boolean {
  return Number.isSafeInteger(ms) && Number.isInteger(offset) && Math.abs(offset) <= MAX_OFFSET &&
    ms >= 0 && new Date(ms + offset * MINUTE_MS).getUTCFullYear() <= MAX_YEAR;
}

function cronField(field: string, min: number, max: number): number[] {
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const match = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part);
    if (!match || (match[1] === "*" && match[2])) throw new RangeError("invalid Cron field");
    const start = match[1] === "*" ? min : Number(match[1]);
    const end = match[2] ? Number(match[2]) : match[1] === "*" || match[3] ? max : start;
    const step = Number(match[3] ?? 1);
    if (start < min || end > max || start > end || !Number.isSafeInteger(step) || step < 1) {
      throw new RangeError("Cron field out of range");
    }
    for (let value = start; value <= end; value += step) values.add(value);
  }
  return [...values].sort((a, b) => a - b);
}

/** Strictly after afterMs. Like the schedule core, all five fields must match,
 * including both day filters. Sunday accepts 0 and 7. Invalid rules throw. */
export function nextCronOccurrence(cronExpr: string, afterMs: number, tzOffsetMinutes = DEFAULT_SCHEDULE_OFFSET_MINUTES): number {
  if (!validClock(afterMs, tzOffsetMinutes) || typeof cronExpr !== "string" || cronExpr.length > MAX_EXPRESSION_CHARS) {
    throw new RangeError("invalid Cron input");
  }
  const fields = cronExpr.trim().split(/\s+/);
  if (fields.length !== 5) throw new RangeError("expected five Cron fields");
  const minutes = cronField(fields[0]!, 0, MINUTES_PER_HOUR - 1);
  const hours = cronField(fields[1]!, 0, HOURS_PER_DAY - 1);
  const dates = cronField(fields[2]!, 1, Math.max(...DAYS_IN_MONTH));
  const months = cronField(fields[3]!, 1, DAYS_IN_MONTH.length);
  const weekdays = new Set(cronField(fields[4]!, 0, DAYS_PER_WEEK).map(v => v % DAYS_PER_WEEK));
  if (!months.some(month => dates[0]! <= DAYS_IN_MONTH[month - 1]!)) throw new RangeError("impossible Cron date");
  const offsetMs = tzOffsetMinutes * MINUTE_MS;
  const wallMs = afterMs + offsetMs;
  const start = new Date(wallMs);
  const firstYear = start.getUTCFullYear();
  const lastYear = Math.min(MAX_YEAR, firstYear + GREGORIAN_CYCLE);
  // Walk selected dates, never minutes of intervening months or years.
  for (let year = firstYear; year <= lastYear; year++) {
    for (const month of months) {
      if (year === firstYear && month < start.getUTCMonth() + 1) continue;
      for (const date of dates) {
        const day = new Date(Date.UTC(year, month - 1, date));
        if (day.getUTCDate() !== date) break; // Short month, including non-leap February.
        if (day.getTime() + DAY_MS <= wallMs || !weekdays.has(day.getUTCDay())) continue;
        for (const hour of hours) {
          const hourMs = day.getTime() + hour * HOUR_MS;
          if (hourMs + HOUR_MS <= wallMs) continue;
          const minute = minutes.find(m => hourMs + m * MINUTE_MS > wallMs);
          if (minute !== undefined) return hourMs + minute * MINUTE_MS - offsetMs;
        }
      }
    }
  }
  throw new RangeError("no future Cron occurrence");
}

const DIGITS = "零一二三四五六七八九";
const WEEK = "日一二三四五六";
const RELATIVE_DAYS = new Map([["今天", 0], ["今日", 0], ["明天", 1], ["明日", 1], ["后天", 2], ["后日", 2], ["大后天", 3]]);
const NUM = "[0-9零〇一二两三四五六七八九十]+";
const CLOCK = new RegExp(`^(凌晨|清晨|早上?|上午|中午|下午|傍晚|晚上?)?(${NUM})(?:[:](\\d{2})|[点时](?:([半整]|一刻|三刻)|(${NUM})分?)?)$`);
const DURATION = new RegExp(`^(?:(${NUM})个?小时)?(?:(${NUM})分钟)?后$`);
const INTERVAL = new RegExp(`^每隔(${NUM})(分钟|小时|天)(.*)$`);
const DAYS_LATER = new RegExp(`^(${NUM})天后(.*)$`);
const MONTH_DAY = new RegExp(`^(下个?月|本月|这个月|每个?月)(${NUM})[日号](.+)$`);
const CHINESE_DATE = new RegExp(`^(?:(\\d{4})年|(每年))?(${NUM})月(${NUM})[日号](.+)$`);
const ISO = /^(\d{4})([-/])(\d{1,2})\2(\d{1,2})[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})?$/i;

function integer(raw: string): number {
  if (/^\d+$/.test(raw)) return Number(raw);
  const digits = raw.replace(/两/g, "二").replace(/〇/g, "零");
  const tens = /^([一二三四五六七八九]?)十([一二三四五六七八九]?)$/.exec(digits);
  if (tens) return DIGITS.indexOf(tens[1] || "一") * DIGITS.length + DIGITS.indexOf(tens[2] || "零");
  if (/^零?[零一二三四五六七八九]$/.test(digits)) return DIGITS.indexOf(digits.at(-1)!);
  return NaN;
}

/** Returns minutes since midnight. Reject contradictory day periods instead of rolling the date. */
function clock(raw: string): number | null {
  const match = CLOCK.exec(raw);
  if (!match) return null;
  const period = match[1];
  let hour = integer(match[2]!);
  const minute = match[4] === "半" ? HALF_HOUR : match[4] === "一刻" ? QUARTER_HOUR
    : match[4] === "三刻" ? MINUTES_PER_HOUR - QUARTER_HOUR : integer(match[3] ?? match[5] ?? "0");
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour >= HOURS_PER_DAY || minute >= MINUTES_PER_HOUR) return null;
  if (period) {
    if (hour > NOON) return null;
    if (period === "凌晨" && hour === NOON) hour = 0;
    if (/^(下午|傍晚|晚上?)$/.test(period)) {
      if (!hour || hour === NOON) return null;
      hour += NOON;
    }
    if (period === "中午") {
      if (!MIDDAY_HOURS.has(hour)) return null;
      if (hour < NOON / 2) hour += NOON;
    }
    if (/^(清晨|早上?|上午)$/.test(period) && (!hour || hour === NOON)) return null;
  }
  return hour * MINUTES_PER_HOUR + minute;
}

function dayStamp(year: number, month: number, date: number): number {
  const stamp = Date.UTC(year, month - 1, date);
  const d = new Date(stamp);
  return d.getUTCFullYear() === year && d.getUTCMonth() + 1 === month && d.getUTCDate() === date ? stamp : NaN;
}

function isoInstant(m: RegExpExecArray, zone: number): number {
  const day = dayStamp(Number(m[1]), Number(m[3]), Number(m[4]));
  const time = clock(`${m[5]}:${m[6]}`);
  const seconds = Number(m[7] ?? 0);
  const millis = Number((m[8] ?? "").padEnd(3, "0"));
  const suffix = m[9];
  if (time === null || seconds >= SECONDS_PER_MINUTE) return NaN;
  if (suffix && suffix.toUpperCase() === "Z") zone = 0;
  else if (suffix) {
    const minutes = Number(suffix.slice(-2));
    zone = (Number(suffix.slice(1, 3)) * MINUTES_PER_HOUR + minutes) * (suffix[0] === "-" ? -1 : 1);
    if (minutes >= MINUTES_PER_HOUR || Math.abs(zone) > MAX_OFFSET) return NaN;
  }
  return day + (time - zone) * MINUTE_MS + seconds * SECOND_MS + millis;
}

export function scheduleWallTime(dueMs: number, tzOffsetMinutes: number) {
  if (!validClock(dueMs, tzOffsetMinutes)) throw new RangeError("invalid schedule instant");
  const iso = new Date(dueMs + tzOffsetMinutes * MINUTE_MS).toISOString();
  return { dateKey: iso.slice(0, DATE_END), scheduledTime: iso.slice(DATE_END + 1, CLOCK_END) };
}

/** Parse a complete expression, not a convenient substring of a conflicting request. */
export function parseScheduleTime(expr: string, {
  nowMs, tzOffsetMinutes = DEFAULT_SCHEDULE_OFFSET_MINUTES, maxHorizonDays = DEFAULT_SCHEDULE_HORIZON_DAYS,
}: ScheduleTimeOptions): ScheduleTimeResult {
  if (!validClock(nowMs, tzOffsetMinutes) || !Number.isSafeInteger(maxHorizonDays) || maxHorizonDays < 0) return clarify("invalid-clock");
  if (typeof expr !== "string" || expr.length > MAX_EXPRESSION_CHARS) return clarify("invalid-time");
  const raw = expr.normalize("NFKC").trim().replace(/\s+/g, " ");
  const offsetMs = tzOffsetMinutes * MINUTE_MS;
  const today = new Date(nowMs + offsetMs);
  const year = today.getUTCFullYear();
  const month = today.getUTCMonth() + 1;
  const midnight = dayStamp(year, month, today.getUTCDate()) - offsetMs;
  const result = (dueMs: number, rule: Pick<ParsedScheduleTime, "cronExpr" | "intervalMs"> = {}): ScheduleTimeResult => {
    if (!Number.isSafeInteger(dueMs)) return clarify("invalid-time");
    if (dueMs <= nowMs) return clarify("past");
    if (dueMs - nowMs > maxHorizonDays * DAY_MS || (rule.intervalMs ?? 0) > maxHorizonDays * DAY_MS) return clarify("horizon-exceeded");
    if (!validClock(dueMs, tzOffsetMinutes)) return clarify("invalid-time");
    return { ok: true, ambiguous: false, dueMs, ...scheduleWallTime(dueMs, tzOffsetMinutes), ...rule };
  };
  const cron = (cronExpr: string): ScheduleTimeResult => {
    try { return result(nextCronOccurrence(cronExpr, nowMs, tzOffsetMinutes), { cronExpr }); }
    catch { return clarify("invalid-cron"); }
  };
  const recurring = (time: string, dayFields: string) => {
    const minute = clock(time);
    return minute === null ? clarify("invalid-time") : cron(`${minute % MINUTES_PER_HOUR} ${Math.floor(minute / MINUTES_PER_HOUR)} ${dayFields}`);
  };
  const onDay = (start: number, time: string) => {
    const minute = clock(time);
    return minute === null ? clarify("invalid-time") : result(start + minute * MINUTE_MS);
  };

  const iso = ISO.exec(raw);
  if (iso) return result(isoInstant(iso, tzOffsetMinutes));
  if (/^[\d*,/ -]+$/.test(raw) && raw.includes(" ")) return cron(raw);
  if (/\d \d/.test(raw)) return clarify("invalid-time");
  const text = raw.replace(/ /g, "").replace(/^([今明])([早晚])/, "$1天$2");
  if (text === "半小时后" || text === "半个小时后") return result(nowMs + HALF_HOUR * MINUTE_MS);
  const duration = DURATION.exec(text);
  if (duration && (duration[1] || duration[2])) {
    return result(nowMs + integer(duration[1] ?? "0") * HOUR_MS + integer(duration[2] ?? "0") * MINUTE_MS);
  }
  const interval = INTERVAL.exec(text);
  if (interval) {
    const count = integer(interval[1]!);
    if (!Number.isSafeInteger(count) || count <= 0) return clarify("invalid-time");
    const intervalMs = count * (interval[2] === "天" ? DAY_MS : interval[2] === "小时" ? HOUR_MS : MINUTE_MS);
    if (!Number.isSafeInteger(intervalMs)) return clarify("invalid-time");
    if (interval[2] !== "天") return interval[3] ? clarify("invalid-time") : result(nowMs + intervalMs, { intervalMs });
    const time = clock(interval[3]!);
    if (time === null) return clarify("invalid-time");
    const first = midnight + time * MINUTE_MS;
    return result(first > nowMs ? first : first + intervalMs, { intervalMs });
  }
  const days = DAYS_LATER.exec(text);
  if (days) {
    const delta = integer(days[1]!) * DAY_MS;
    return days[2] ? onDay(midnight + delta, days[2]) : result(nowMs + delta);
  }
  for (const [prefix, delta] of RELATIVE_DAYS) {
    if (text.startsWith(prefix)) return onDay(midnight + delta * DAY_MS, text.slice(prefix.length));
  }
  const relativeWeek = /^(下|本|这)(?:周|星期)([一二三四五六日天])(.+)$/.exec(text);
  if (relativeWeek) {
    const mondayIndex = (today.getUTCDay() + DAYS_PER_WEEK - 1) % DAYS_PER_WEEK;
    const wanted = (WEEK.indexOf(relativeWeek[2]!.replace("天", "日")) + DAYS_PER_WEEK - 1) % DAYS_PER_WEEK;
    const delta = wanted - mondayIndex + (relativeWeek[1] === "下" ? DAYS_PER_WEEK : 0);
    return onDay(midnight + delta * DAY_MS, relativeWeek[3]!);
  }
  const monthly = MONTH_DAY.exec(text);
  if (monthly) {
    const date = integer(monthly[2]!);
    if (monthly[1]!.startsWith("每")) return recurring(monthly[3]!, `${date} * *`);
    const target = new Date(Date.UTC(year, month - 1 + Number(monthly[1]!.startsWith("下")), 1));
    return onDay(dayStamp(target.getUTCFullYear(), target.getUTCMonth() + 1, date) - offsetMs, monthly[3]!);
  }
  const absolute = CHINESE_DATE.exec(text);
  if (absolute) {
    const date = integer(absolute[4]!);
    const mon = integer(absolute[3]!);
    if (absolute[2]) return recurring(absolute[5]!, `${date} ${mon} *`);
    if (absolute[1]) return onDay(dayStamp(Number(absolute[1]), mon, date) - offsetMs, absolute[5]!);
    // A month/day without a year denotes its next actual occurrence (including Feb 29).
    const next = recurring(absolute[5]!, `${date} ${mon} *`);
    return next.ok ? result(next.dueMs) : next;
  }
  const daily = /^每(?:个)?(工作日|周末|天|日)(.+)$/.exec(text);
  if (daily) return recurring(daily[2]!, `* * ${daily[1] === "工作日" ? "1-5" : daily[1] === "周末" ? "0,6" : "*"}`);
  const weekly = /^每(?:个)?(?:周|星期)([一二三四五六日天](?:[,、]?[一二三四五六日天])*)(.+)$/.exec(text);
  if (weekly) {
    const weekdays = [...new Set([...weekly[1]!.replace(/[,、]/g, "").replace(/天/g, "日")].map(c => WEEK.indexOf(c)))];
    return recurring(weekly[2]!, `* * ${weekdays.join(",")}`);
  }
  const bare = clock(text);
  if (bare === null) return clarify("invalid-time");
  const first = midnight + bare * MINUTE_MS;
  return result(first > nowMs ? first : first + DAY_MS);
}
