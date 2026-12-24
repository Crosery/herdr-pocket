import { ASSISTANT_FIVE_LAYER_LIMITS, diffCalendarDaysUtc, isValidCalendarDateKey, type MemoryConsolidationResult } from "@herdr-pocket/protocol";
import {
  DEFAULT_SCHEDULE_OFFSET_MINUTES,
  SCHEDULE_MINUTE_MS,
  nextCronOccurrence,
} from "./scheduleNlp.ts";
import { zonedDateKey, zonedParts } from "./timezone.ts";

export type TaskRecurrenceKind = "daily" | "weekdays" | "weekly" | "interval" | "cron";

export interface TaskRecurrenceSpec {
  kind: TaskRecurrenceKind;
  /** Optional list of HH:MM times per matching day (e.g. ["09:15", "13:05", "14:35"]). */
  times?: string[];
  /** Days of week 0 (Sun) .. 6 (Sat) when kind === "weekly". */
  daysOfWeek?: number[];
  /** Optional alias for `daysOfWeek` when kind === "weekly". */
  weekdays?: number[];
  /** Positive integer day stride when kind === "interval". */
  intervalDays?: number;
  /** Standard 5-field cron expression when kind === "cron". */
  cronExpr?: string;
  /** Explicit YYYY-MM-DD dates to skip (e.g. ["2027-01-01"]). */
  excludeDates?: string[];
  /** Skip Saturdays & Sundays (implicit when kind === "weekdays"). */
  skipWeekends?: boolean;
  /** Skip statutory public holidays (New Year, Labor Day, National Day, etc.). */
  skipPublicHolidays?: boolean;
  /** Fixed UTC offset in minutes; defaults to +480 (Asia/Shanghai). */
  tzOffsetMinutes?: number;
  /** Pause recurring progression without deleting the task. */
  paused?: boolean;
  /** Optional single upcoming dateKey skipped by the user ("跳过下次"). */
  skipNextDateKey?: string;
}

export interface TaskScheduledActionSpec {
  kind: "send_to_agent";
  agentKey: string;
  text: string;
  enter?: boolean;
  /** Wait/warn if agent is currently blocked/offline rather than interrupting blindly. */
  waitIdle?: boolean;
  /** True once user explicitly requested or approved deterministic delivery. */
  approvedByUser?: boolean;
}

export interface ComputedOccurrence {
  dateKey: string;
  scheduledTime: string;
  triggerAt: number;
}

const HHMM_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * SCHEDULE_MINUTE_MS;
const MAX_SEARCH_DAYS = 400;
const MAX_CRON_ITERATIONS = 512;

/** Fixed solar statutory holidays (MM-DD) skipped when `skipPublicHolidays: true`. */
const FIXED_PUBLIC_HOLIDAY_MMDD = new Set<string>([
  "01-01", // New Year's Day (元旦)
  "05-01", // Labor Day (劳动节)
  "10-01", // National Day (国庆节)
  "10-02",
  "10-03",
]);

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function normalizeHHMM(raw: string): string | null {
  const m = HHMM_RE.exec(raw.trim());
  if (!m) return null;
  return `${pad2(Number(m[1]))}:${m[2]}`;
}

export function formatLocalDateTime(epochMs: number, tzOffsetMinutes = DEFAULT_SCHEDULE_OFFSET_MINUTES): {
  dateKey: string;
  scheduledTime: string;
  dayOfWeek: number;
  mmdd: string;
} {
  const d = new Date(epochMs + tzOffsetMinutes * SCHEDULE_MINUTE_MS);
  const y = d.getUTCFullYear();
  const mon = pad2(d.getUTCMonth() + 1);
  const day = pad2(d.getUTCDate());
  const hh = pad2(d.getUTCHours());
  const mm = pad2(d.getUTCMinutes());
  return {
    dateKey: `${y}-${mon}-${day}`,
    scheduledTime: `${hh}:${mm}`,
    dayOfWeek: d.getUTCDay(),
    mmdd: `${mon}-${day}`,
  };
}

function localDateTimeToEpochMs(dateKey: string, hhmm: string, tzOffsetMinutes: number): number | null {
  if (!DATE_KEY_RE.test(dateKey)) return null;
  const normTime = normalizeHHMM(hhmm);
  if (!normTime) return null;
  const [y, m, d] = dateKey.split("-").map(Number);
  const [hh, mm] = normTime.split(":").map(Number);
  const utcMs = Date.UTC(y!, m! - 1, d!, hh!, mm!, 0, 0);
  if (!Number.isFinite(utcMs)) return null;
  const check = new Date(utcMs);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() + 1 !== m || check.getUTCDate() !== d) return null;
  return utcMs - tzOffsetMinutes * SCHEDULE_MINUTE_MS;
}

export function isDateExcluded(
  dateKey: string,
  dayOfWeek: number,
  spec: TaskRecurrenceSpec,
): boolean {
  if (spec.skipNextDateKey && spec.skipNextDateKey === dateKey) return true;
  if (spec.excludeDates?.includes(dateKey)) return true;
  if ((spec.kind === "weekdays" || spec.skipWeekends) && (dayOfWeek === 0 || dayOfWeek === 6)) return true;
  if (spec.skipPublicHolidays && FIXED_PUBLIC_HOLIDAY_MMDD.has(dateKey.slice(5))) return true;
  if (spec.kind === "weekly") {
    const allowed =
      Array.isArray(spec.daysOfWeek) && spec.daysOfWeek.length > 0
        ? spec.daysOfWeek
        : Array.isArray(spec.weekdays) && spec.weekdays.length > 0
          ? spec.weekdays
          : [1];
    if (!allowed.includes(dayOfWeek)) return true;
  }
  return false;
}

/**
 * Deterministically computes the next valid occurrence strictly after `afterMs` for a structured
 * `TaskRecurrenceSpec`, cleanly skipping weekends, statutory holidays, explicit `excludeDates`,
 * and `skipNextDateKey`. Bounded so impossible specs return `null` without hanging.
 */
export function computeNextScheduledOccurrence(
  spec: TaskRecurrenceSpec,
  afterMs: number,
  fallbackTime = "09:00",
  anchorDateKey?: string,
): ComputedOccurrence | null {
  if (spec.paused) return null;
  if (!Number.isFinite(afterMs) || afterMs < 0) return null;
  const tz = Number.isInteger(spec.tzOffsetMinutes) ? spec.tzOffsetMinutes! : DEFAULT_SCHEDULE_OFFSET_MINUTES;
  if (tz < -720 || tz > 840) return null;

  if (spec.kind === "cron") {
    const expr = (spec.cronExpr ?? "").trim();
    if (!expr) return null;
    let cursor = afterMs;
    for (let i = 0; i < MAX_CRON_ITERATIONS; i++) {
      let nextMs: number;
      try {
        nextMs = nextCronOccurrence(expr, cursor, tz);
      } catch {
        return null;
      }
      const info = formatLocalDateTime(nextMs, tz);
      if (!isDateExcluded(info.dateKey, info.dayOfWeek, spec)) {
        return { dateKey: info.dateKey, scheduledTime: info.scheduledTime, triggerAt: nextMs };
      }
      cursor = nextMs;
    }
    return null;
  }

  const rawTimes = Array.isArray(spec.times) && spec.times.length > 0 ? spec.times : [fallbackTime];
  const sortedTimes = [...new Set(rawTimes.map((t) => normalizeHHMM(t)).filter((t): t is string => t !== null))].sort();
  if (sortedTimes.length === 0) return null;

  const startLocal = formatLocalDateTime(afterMs, tz);
  const startMidnightMs = localDateTimeToEpochMs(startLocal.dateKey, "00:00", tz);
  if (startMidnightMs === null) return null;

  const intervalStride =
    spec.kind === "interval"
      ? typeof spec.intervalDays === "number" && Number.isInteger(spec.intervalDays) && spec.intervalDays >= 1
        ? spec.intervalDays
        : null
      : null;
  if (spec.kind === "interval" && intervalStride === null) return null;
  const effectiveAnchor =
    anchorDateKey && isValidCalendarDateKey(anchorDateKey) ? anchorDateKey : startLocal.dateKey;

  for (let dayOffset = 0; dayOffset <= MAX_SEARCH_DAYS; dayOffset++) {
    const dayProbeMs = startMidnightMs + dayOffset * DAY_MS + 12 * 60 * SCHEDULE_MINUTE_MS;
    const dayInfo = formatLocalDateTime(dayProbeMs, tz);
    if (intervalStride !== null) {
      const diff = diffCalendarDaysUtc(dayInfo.dateKey, effectiveAnchor);
      if (diff === null || ((diff % intervalStride) + intervalStride) % intervalStride !== 0) continue;
    }
    if (isDateExcluded(dayInfo.dateKey, dayInfo.dayOfWeek, spec)) continue;
    for (const hhmm of sortedTimes) {
      const candidateMs = localDateTimeToEpochMs(dayInfo.dateKey, hhmm, tz);
      if (candidateMs !== null && candidateMs > afterMs) {
        return { dateKey: dayInfo.dateKey, scheduledTime: hhmm, triggerAt: candidateMs };
      }
    }
  }
  return null;
}

export type AssistantRoutingDecision = "self" | "delegate";

export interface RoutingEvaluation {
  decision: AssistantRoutingDecision;
  category:
    | "calendar_schedule"
    | "memory"
    | "web_research"
    | "status_telemetry"
    | "social_subscription"
    | "code_repo_work"
    | "long_local_execution";
  reason: string;
}

const CALENDAR_SCHEDULE_RE =
  /(?:定时任务|每天|每个?交易日|每工作日|每周|提醒我|排进日历|加个?日程|日历任务|到点.*(?:发|提醒|看盘|巡检)|cron|schedule|reminder)/i;
const MEMORY_RE = /(?:记住|记一下|记进记忆|查记忆|忘掉|偏好|习惯|我喜欢|以后都)/i;
const STATUS_TELEMETRY_RE =
  /(?:(?:查|看(?:一下|下)?).*(?:日志|状态|进度|额度|花费|告警|余额|用量|终端|会话)|还剩多少额度|在跑吗|卡在哪|check\s+(?:logs?|status|quotas?|costs?|alerts?))/i;
const WEB_RESEARCH_RE =
  /(?:上网|搜一下|查资料|看(?:一下|下)?(?:推特|网页|文档|新闻|release)|刷(?:一下|下)?推特|打开网页|AI\s*浏览器|web\s*search)/i;
const SOCIAL_SUB_RE = /(?:订阅|RSS|连接|社交账号|飞书|微信|Slack|Telegram|Webhook)/i;
const CODE_OR_BUILD_RE =
  /(?:改代码|修\s*bug|修复.*(?:代码|报错|编译|崩溃|bug|竞态|漏洞|缺陷)|重构|(?:写|新增|补充|实现)[^\n]{0,12}(?:单测|单元测试|测试|功能|脚本|接口|组件|模块)|跑(?:全量)?测试|提交\s*PR|合入|发版|编译|打包|构建|deploy|refactor|fix\s+(?:bug|test|build))/i;

/**
 * Deterministic routing policy distinguishing what the personal assistant MUST handle directly
 * with its own built-in tools vs what genuinely requires delegating to a computer Agent.
 */
export function evaluateAssistantSelfVsDelegate(userText: string): RoutingEvaluation {
  const text = userText.trim();
  // Recurring/scheduled tasks — even when targeting a specific agent terminal — are owned directly
  // by the assistant's calendar + deterministic scheduled dispatch system (never dump back onto the agent!).
  if (CALENDAR_SCHEDULE_RE.test(text)) {
    return {
      decision: "self",
      category: "calendar_schedule",
      reason: "日历定时与周期性任务（含到点向指定会话投递）由助理内置调度器直接创建并托管，不应转发给目标终端自己写脚本。",
    };
  }
  if (STATUS_TELEMETRY_RE.test(text) && !/(?:改代码|修\s*bug|修复|重构|写(?:单测|测试|功能|脚本)|提交\s*PR|合入|打包)/i.test(text)) {
    return { decision: "self", category: "status_telemetry", reason: "状态、日志、额度、花费与告警由助理内置只读工具直接核查。" };
  }
  if (CODE_OR_BUILD_RE.test(text)) {
    return {
      decision: "delegate",
      category: "code_repo_work",
      reason: "涉及仓库代码改动、测试、构建或发版，应交给对应项目空间的电脑 Agent 执行并自动订阅完成提醒。",
    };
  }
  if (MEMORY_RE.test(text)) {
    return { decision: "self", category: "memory", reason: "记忆沉淀与检索由助理内置记忆工具直接完成。" };
  }
  if (WEB_RESEARCH_RE.test(text)) {
    return { decision: "self", category: "web_research", reason: "联网检索、网页阅读与 AI 浏览器浏览由助理内置工具直接完成。" };
  }
  if (SOCIAL_SUB_RE.test(text)) {
    return { decision: "self", category: "social_subscription", reason: "订阅源与外部连接消息管理由助理内置能力直接完成。" };
  }
  return {
    decision: "self",
    category: "status_telemetry",
    reason: "默认先由助理自身能力直接解答或处理，仅在需要操作本地仓库代码/长时间本地执行时派发给电脑 Agent。",
  };
}

export interface NightlyConsolidationScheduleDecision {
  shouldRun: boolean;
  dateKey: string;
  localHour: number;
}

/**
 * Determines whether the daily silent memory consolidation job should run now:
 * fires once per calendar day at or after `targetHourLocal` (default 03:00 local time).
 */
export function shouldRunNightlyMemoryConsolidation(opts: {
  nowMs: number;
  lastRunDateKey: string | null;
  targetHourLocal?: number;
  tzOffsetMinutes?: number;
}): NightlyConsolidationScheduleDecision {
  const targetHour =
    typeof opts.targetHourLocal === "number" && Number.isInteger(opts.targetHourLocal)
      ? Math.max(0, Math.min(23, opts.targetHourLocal))
      : ASSISTANT_FIVE_LAYER_LIMITS.nightlyConsolidationHourLocal;
  let dateKey: string;
  let localHour: number;
  if (typeof opts.tzOffsetMinutes === "number" && Number.isInteger(opts.tzOffsetMinutes)) {
    const local = formatLocalDateTime(opts.nowMs, opts.tzOffsetMinutes);
    dateKey = local.dateKey;
    localHour = Number(local.scheduledTime.slice(0, 2));
  } else {
    dateKey = zonedDateKey(opts.nowMs);
    localHour = zonedParts(opts.nowMs).hour;
  }
  const shouldRun = localHour >= targetHour && opts.lastRunDateKey !== dateKey;
  return { shouldRun, dateKey, localHour };
}

/** Lightweight scheduler hook invoking nightly silent memory consolidation at most once per day. */
export function createNightlyConsolidationScheduler(
  runConsolidation: (opts: { nowMs: number; dateKey: string }) => MemoryConsolidationResult,
  opts: {
    getLastRunDateKey: () => string | null;
    targetHourLocal?: number;
    tzOffsetMinutes?: number;
  },
): { tick: (nowMs: number) => MemoryConsolidationResult | null } {
  let cachedLastDateKey: string | null = null;
  return {
    tick(nowMs: number): MemoryConsolidationResult | null {
      const lastDateKey = cachedLastDateKey ?? opts.getLastRunDateKey();
      const decision = shouldRunNightlyMemoryConsolidation({
        nowMs,
        lastRunDateKey: lastDateKey,
        targetHourLocal: opts.targetHourLocal,
        tzOffsetMinutes: opts.tzOffsetMinutes,
      });
      if (!decision.shouldRun) return null;
      const result = runConsolidation({ nowMs, dateKey: decision.dateKey });
      cachedLastDateKey = result.dateKey;
      return result;
    },
  };
}
