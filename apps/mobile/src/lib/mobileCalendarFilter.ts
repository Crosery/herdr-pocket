/**
 * Pure task calendar classification, noise-layering filter, daily onboarding preset
 * recurrence planner, human-vs-assistant ownership helpers, and dynamic semantic badge
 * formatting for Mobile Calendar.
 *
 * Kept strictly free of React Native runtime imports so every helper is directly
 * unit-testable in Node.
 */
import {
  formatTaskDisplayTitle,
  isGroupChatFollowUpTask,
  parseLegacySideScheduleMarker,
  resolveCalendarWallClockToEpochMs,
  resolveTaskExecutor,
  type TaskExecutor,
  type TaskPriority,
  type WorkspaceTask,
  type WorkspaceTaskRecurrence,
} from "@herdr-pocket/protocol";
import { addDaysToDateKey } from "./mobileCalendar";

export { formatTaskDisplayTitle, resolveTaskExecutor, type TaskExecutor };

export type MobileCalendarCategory = "all" | "mine" | "routine" | "group";
export type MobilePriorityFilter = "all" | "focus";

export interface MobileCalendarFilterState {
  category: MobileCalendarCategory;
  hideDone: boolean;
  priority: MobilePriorityFilter;
  query: string;
}

export const DEFAULT_MOBILE_CALENDAR_FILTER: Readonly<MobileCalendarFilterState> = {
  category: "all",
  hideDone: true,
  priority: "all",
  query: "",
};

export const MOBILE_CALENDAR_CATEGORY_OPTIONS: ReadonlyArray<{
  value: MobileCalendarCategory;
  label: string;
}> = [
  { value: "all", label: "全部" },
  { value: "mine", label: "我来做" },
  { value: "routine", label: "助理定时" },
  { value: "group", label: "群聊提炼" },
];

export interface MobileOnboardingPresetSpec {
  id: "daily_memory_digest" | "morning_briefing" | "rss_source_digest";
  title: string;
  scheduledTime: string;
  desc: string;
  priority: TaskPriority;
}

export const MOBILE_ONBOARDING_PRESETS: readonly MobileOnboardingPresetSpec[] = [
  {
    id: "daily_memory_digest",
    title: "每日全盘复盘与记忆整理",
    scheduledTime: "22:30",
    desc: "每晚整理今天的记忆与日程，自动沉淀重要进展。",
    priority: "p2",
  },
  {
    id: "morning_briefing",
    title: "每日早间待办与项目速览",
    scheduledTime: "09:30",
    desc: "每天早上汇总今日待办与项目进展，帮你确定优先事项。",
    priority: "p2",
  },
  {
    id: "rss_source_digest",
    title: "订阅源与动态巡检",
    scheduledTime: "14:00",
    desc: "每天定期巡检已接入的订阅源与频道动态，仅提醒重要新消息。",
    priority: "p2",
  },
] as const;

const PRESET_REF_PREFIX = "preset:";
const PRESET_DEFAULT_TIME_BY_ID: Readonly<Record<string, string>> = {
  morning_briefing: "09:30",
  rss_source_digest: "14:00",
  daily_memory_digest: "22:30",
};

const WEEKDAY_SHORT_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;
const HHMM_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const MAX_BADGE_TIMES = 2;
const MINUTE_MS = 60_000;
const HOURS_PER_DAY = 24;
const DAILY_INTERVAL_MS = HOURS_PER_DAY * 60 * MINUTE_MS;
const MIN_TZ_OFFSET_MINUTES = -720;
const MAX_TZ_OFFSET_MINUTES = 840;

const CHANNEL_PREFIX_LABELS: Readonly<Record<string, string>> = {
  group: "群聊",
  chat: "对话",
  feishu: "飞书",
  lark: "Lark",
  wechat: "微信",
  wecom: "企微",
  dingtalk: "钉钉",
  qq: "QQ",
  slack: "Slack",
  telegram: "Telegram",
  im: "群聊",
  channel: "渠道",
};

const RAW_GROUP_REF_RE =
  /^(?:group|feishu-group|lark-group|wechat-group|wecom-group|dingtalk-group|qq-group|slack-group|telegram-group|im-group|channel-group)\s*:/i;

const INTERNAL_CHAT_ID_RE =
  /^(?:oc_[a-z0-9_-]+|ou_[a-z0-9_-]+|om_[a-z0-9_-]+|chat_[a-z0-9_-]+|gid_[a-z0-9_-]+|wxid_[a-z0-9_-]+|cid_[a-z0-9_-]+|[a-z]{1,4}_[a-z0-9_-]{4,}|[a-f0-9]{16,}|-?\d{6,})$/i;

type MobileExecutorCheckTask = Pick<
  WorkspaceTask,
  | "executor"
  | "title"
  | "source"
  | "sourceRef"
  | "recurrence"
  | "scheduledAction"
  | "scheduledTime"
  | "triggerAssistant"
  | "trace"
>;

function normalizeHHMM(raw: string | undefined): string {
  if (!raw) return "";
  const first = raw.split("-")[0]?.trim() ?? "";
  const m = HHMM_RE.exec(first);
  if (!m) return "";
  return `${String(Number(m[1])).padStart(2, "0")}:${m[2]}`;
}

function resolveEffectiveTimeZone(timeZone?: string): string {
  const candidate = timeZone?.trim();
  if (candidate) {
    try {
      return new Intl.DateTimeFormat("en-US", { timeZone: candidate }).resolvedOptions().timeZone;
    } catch {
      // Fall back to runtime default timezone if invalid IANA name
    }
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** Formats an epoch timestamp into `YYYY-MM-DD` strictly in `timeZone` (independent of host OS `TZ`). */
export function formatDateKeyInTimeZone(epochMs: number, timeZone?: string): string {
  const tz = resolveEffectiveTimeZone(timeZone);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(epochMs);
  let y = "";
  let mo = "";
  let d = "";
  for (const p of parts) {
    if (p.type === "year") y = p.value;
    else if (p.type === "month") mo = p.value;
    else if (p.type === "day") d = p.value;
  }
  return `${y}-${mo}-${d}`;
}

/** Computes exact signed UTC offset in minutes for `epochMs` in `timeZone` (independent of host OS `TZ`). */
export function resolveTimeZoneOffsetMinutes(epochMs: number, timeZone?: string): number {
  const tz = resolveEffectiveTimeZone(timeZone);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(epochMs);
  let y = 0;
  let mo = 1;
  let d = 1;
  let h = 0;
  let m = 0;
  for (const p of parts) {
    if (p.type === "year") y = Number(p.value);
    else if (p.type === "month") mo = Number(p.value);
    else if (p.type === "day") d = Number(p.value);
    else if (p.type === "hour") h = Number(p.value) % HOURS_PER_DAY;
    else if (p.type === "minute") m = Number(p.value);
  }
  const asUtcMs = Date.UTC(y, mo - 1, d, h, m, 0, 0);
  const flooredUtcMs = Math.floor(epochMs / MINUTE_MS) * MINUTE_MS;
  const offsetMinutes = Math.round((asUtcMs - flooredUtcMs) / MINUTE_MS);
  if (!Number.isInteger(offsetMinutes) || offsetMinutes < MIN_TZ_OFFSET_MINUTES || offsetMinutes > MAX_TZ_OFFSET_MINUTES) {
    return 0;
  }
  return offsetMinutes === 0 ? 0 : offsetMinutes;
}

export function buildMobileDailyPresetRecurrence(
  scheduledTime: string,
  now: number = Date.now(),
  timeZone?: string,
): WorkspaceTaskRecurrence {
  const norm = normalizeHHMM(scheduledTime) || "09:30";
  return {
    kind: "daily",
    times: [norm],
    tzOffsetMinutes: resolveTimeZoneOffsetMinutes(now, timeZone),
  };
}

export function isMobilePresetTask(task: Pick<WorkspaceTask, "sourceRef">): boolean {
  return typeof task.sourceRef === "string" && task.sourceRef.startsWith(PRESET_REF_PREFIX);
}

export function isMobileRoutineTask(task: Partial<MobileExecutorCheckTask>): boolean {
  return (
    resolveTaskExecutor({
      executor: task.executor,
      title: task.title ?? "",
      source: task.source ?? "manual",
      sourceRef: task.sourceRef,
      recurrence: task.recurrence,
      scheduledAction: task.scheduledAction,
      scheduledTime: task.scheduledTime,
      triggerAssistant: task.triggerAssistant,
      trace: task.trace,
    }) === "assistant"
  );
}

export function isMobileGroupTask(
  task: Pick<WorkspaceTask, "id"> & Partial<MobileExecutorCheckTask>,
): boolean {
  if (isMobileRoutineTask(task)) return false;
  if (isGroupChatFollowUpTask({ title: task.title ?? "", sourceRef: task.sourceRef })) return true;
  const ref = task.sourceRef?.trim() ?? "";
  if (ref === "从助理") return true;
  if (task.id.startsWith("side-")) return true;
  return false;
}

export function classifyMobileTaskCategory(
  task: Pick<WorkspaceTask, "id"> & Partial<MobileExecutorCheckTask>,
): Exclude<MobileCalendarCategory, "all"> {
  if (isMobileRoutineTask(task)) return "routine";
  if (isMobileGroupTask(task)) return "group";
  return "mine";
}

export function matchesMobilePriorityFilter(
  priority: TaskPriority,
  filter: MobilePriorityFilter,
): boolean {
  if (filter === "focus") return priority === "p0" || priority === "p1";
  return true;
}

function extractMobilePrimaryTimes(
  task: Pick<WorkspaceTask, "recurrence" | "scheduledTime" | "sourceRef" | "trace">,
): string[] {
  const recTimes = task.recurrence?.times
    ?.map((t) => normalizeHHMM(t))
    .filter((t) => t.length > 0);
  if (recTimes && recTimes.length > 0) return [...new Set(recTimes)];
  const sched = normalizeHHMM(task.scheduledTime);
  if (sched) return [sched];
  const legacySide = parseLegacySideScheduleMarker(task);
  if (legacySide?.cronExpr) {
    const cronParts = legacySide.cronExpr.trim().split(/\s+/);
    if (cronParts.length === 5 && /^\d{1,2}$/.test(cronParts[0]!) && /^\d{1,2}$/.test(cronParts[1]!)) {
      const hh = Number(cronParts[1]);
      const mm = Number(cronParts[0]);
      if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) {
        return [`${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`];
      }
    }
  }
  if (isMobilePresetTask(task)) {
    const presetId = task.sourceRef!.slice(PRESET_REF_PREFIX.length);
    const fallback = PRESET_DEFAULT_TIME_BY_ID[presetId];
    if (fallback) return [fallback];
  }
  return [];
}

function formatLegacyMobileSideBadge(
  task: Pick<WorkspaceTask, "recurrence" | "scheduledTime" | "sourceRef" | "trace">,
  timeText: string,
): string | null {
  const legacySide = parseLegacySideScheduleMarker(task);
  if (!legacySide?.isRecurring) return null;
  if (legacySide.cronExpr) {
    const parts = legacySide.cronExpr.trim().split(/\s+/);
    const dow = parts.length === 5 ? parts[4]! : "";
    if (dow === "*") return timeText ? `每天 ${timeText} · 自动执行` : "每天 · 自动执行";
    if (dow === "1-5") return timeText ? `工作日 ${timeText} · 自动执行` : "工作日 · 自动执行";
    if (/^[0-7](?:,[0-7])*$/.test(dow)) {
      const days = [...new Set(dow.split(",").map((d) => Number(d) % 7))]
        .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
        .map((d) => WEEKDAY_SHORT_ZH[d]!)
        .join("/");
      const dayLabel = days ? `每${days}` : "每周";
      return timeText ? `${dayLabel} ${timeText} · 自动执行` : `${dayLabel} · 自动执行`;
    }
    return timeText ? `周期 ${timeText} · 自动执行` : "周期调度 · 自动执行";
  }
  if (legacySide.intervalMs === DAILY_INTERVAL_MS) {
    return timeText ? `每天 ${timeText} · 自动执行` : "每天 · 自动执行";
  }
  return timeText ? `周期 ${timeText} · 自动执行` : "周期定时 · 自动执行";
}

/**
 * Dynamically formats recurring/preset/legacy-side-schedule tasks into human-readable semantic copy
 * (e.g. `"每天 09:30 · 自动执行"`), never exposing raw `preset:*` identifiers.
 */
export function formatMobileRecurrenceBadge(
  task: Pick<WorkspaceTask, "recurrence" | "scheduledTime" | "triggerAssistant" | "sourceRef" | "trace" | "executor">,
): string | null {
  if (task.executor === "human") return null;
  const rec = task.recurrence;
  const times = extractMobilePrimaryTimes(task);
  const timeText =
    times.length > MAX_BADGE_TIMES
      ? `${times.slice(0, MAX_BADGE_TIMES).join("/")}等`
      : times.join("/");

  if (rec) {
    let prefix = "每天";
    if (rec.kind === "daily") {
      prefix = timeText ? `每天 ${timeText}` : "每天";
    } else if (rec.kind === "weekdays") {
      prefix = timeText ? `工作日 ${timeText}` : "工作日";
    } else if (rec.kind === "weekly") {
      const rawDays =
        Array.isArray(rec.daysOfWeek) && rec.daysOfWeek.length > 0
          ? rec.daysOfWeek
          : Array.isArray(rec.weekdays) && rec.weekdays.length > 0
            ? rec.weekdays
            : [];
      const days =
        rawDays.length > 0
          ? rawDays
              .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
              .map((d) => WEEKDAY_SHORT_ZH[d]!)
              .join("/")
          : "每周";
      const dayLabel = days.startsWith("每") ? days : `每${days}`;
      prefix = timeText ? `${dayLabel} ${timeText}` : dayLabel;
    } else if (rec.kind === "interval") {
      const stride =
        typeof rec.intervalDays === "number" && Number.isInteger(rec.intervalDays) && rec.intervalDays > 1
          ? `每${rec.intervalDays}天`
          : "每天";
      prefix = timeText ? `${stride} ${timeText}` : stride;
    } else {
      prefix = timeText ? `周期 ${timeText}` : "周期调度";
    }
    if (rec.paused) return `${prefix} · 已暂停`;
    return task.triggerAssistant !== false ? `${prefix} · 自动执行` : `${prefix} · 定时`;
  }

  if (isMobilePresetTask(task)) {
    const prefix = timeText ? `每天 ${timeText}` : "每日定时";
    return task.triggerAssistant !== false ? `${prefix} · 自动执行` : prefix;
  }

  return formatLegacyMobileSideBadge(task, timeText);
}

/**
 * Humanizes task source & `sourceRef` for mobile list badges and detail sheets.
 * Strictly strips raw internal `preset:*`, raw `*-group:*` prefixes, and opaque chat IDs (`oc_*`, etc.).
 */
export function formatMobileSourceLabel(
  task: Partial<MobileExecutorCheckTask> & Pick<WorkspaceTask, "source">,
  sourceFallbackLabels: Readonly<Record<WorkspaceTask["source"], string>> = {
    manual: "手动创建",
    assistant: "助理创建",
    hrp: "Atma 创建",
    upstream: "上游订阅",
  },
): string {
  const ref = task.sourceRef?.trim() ?? "";
  if (ref.startsWith(PRESET_REF_PREFIX)) return "助理定时";
  if (ref === "从助理") return isMobileRoutineTask(task) ? "助理定时" : "群聊提炼";
  if (ref) {
    if (RAW_GROUP_REF_RE.test(ref)) return "群聊提炼";
    const colonIdx = ref.indexOf(":");
    if (colonIdx > 0) {
      const mapped = CHANNEL_PREFIX_LABELS[ref.slice(0, colonIdx).toLowerCase()];
      const rest = ref.slice(colonIdx + 1).trim();
      if (!rest || INTERNAL_CHAT_ID_RE.test(rest)) {
        if (isGroupChatFollowUpTask({ title: task.title ?? "", sourceRef: ref })) return "群聊提炼";
        if (mapped) return mapped;
      }
      if (mapped) {
        return rest ? `${mapped} · ${rest}` : mapped;
      }
      if (isGroupChatFollowUpTask({ title: task.title ?? "", sourceRef: ref })) return "群聊提炼";
    }
    if (isGroupChatFollowUpTask({ title: task.title ?? "", sourceRef: ref }) && INTERNAL_CHAT_ID_RE.test(ref)) {
      return "群聊提炼";
    }
    return ref;
  }
  return sourceFallbackLabels[task.source] ?? "任务";
}

function matchesMobileQuery(task: WorkspaceTask, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  const recBadge = formatMobileRecurrenceBadge(task) ?? "";
  const srcLabel = formatMobileSourceLabel(task);
  const displayTitle = formatTaskDisplayTitle(task);
  const haystack = [
    task.title,
    displayTitle,
    task.goal ?? "",
    task.notes ?? "",
    task.assigneeLabel ?? "",
    srcLabel,
    recBadge,
    task.scheduledTime ?? "",
  ]
    .join("\n")
    .toLowerCase();
  return haystack.includes(normalizedQuery);
}

export function filterMobileCalendarTasks(
  tasks: readonly WorkspaceTask[],
  filter: MobileCalendarFilterState,
): WorkspaceTask[] {
  const q = filter.query.trim().toLowerCase();
  return tasks.filter((task) => {
    if (filter.hideDone && task.status === "done") return false;
    if (!matchesMobilePriorityFilter(task.priority, filter.priority)) return false;
    if (filter.category !== "all" && classifyMobileTaskCategory(task) !== filter.category) return false;
    return matchesMobileQuery(task, q);
  });
}

export function countMobileCalendarCategories(
  tasks: readonly WorkspaceTask[],
  opts: Pick<MobileCalendarFilterState, "hideDone" | "priority" | "query">,
): Record<MobileCalendarCategory, number> {
  const q = opts.query.trim().toLowerCase();
  let mine = 0;
  let routine = 0;
  let group = 0;
  for (const task of tasks) {
    if (opts.hideDone && task.status === "done") continue;
    if (!matchesMobilePriorityFilter(task.priority, opts.priority)) continue;
    if (!matchesMobileQuery(task, q)) continue;
    const cat = classifyMobileTaskCategory(task);
    if (cat === "mine") mine += 1;
    else if (cat === "routine") routine += 1;
    else group += 1;
  }
  return {
    all: mine + routine + group,
    mine,
    routine,
    group,
  };
}

export function countMobileHiddenDoneTasks(
  tasks: readonly WorkspaceTask[],
  opts: Pick<MobileCalendarFilterState, "category" | "priority" | "query">,
): number {
  const q = opts.query.trim().toLowerCase();
  let doneCount = 0;
  for (const task of tasks) {
    if (task.status !== "done") continue;
    if (!matchesMobilePriorityFilter(task.priority, opts.priority)) continue;
    if (opts.category !== "all" && classifyMobileTaskCategory(task) !== opts.category) continue;
    if (!matchesMobileQuery(task, q)) continue;
    doneCount += 1;
  }
  return doneCount;
}

export interface MobilePartitionedDayTasks<T extends WorkspaceTask = WorkspaceTask> {
  primary: T[];
  routines: T[];
}

export function partitionMobileDayTasks<T extends WorkspaceTask>(
  dayTasks: readonly T[],
  category: MobileCalendarCategory,
): MobilePartitionedDayTasks<T> {
  if (category === "routine") {
    return { primary: [...dayTasks], routines: [] };
  }
  const primary: T[] = [];
  const routines: T[] = [];
  for (const task of dayTasks) {
    if (isMobileRoutineTask(task)) routines.push(task);
    else primary.push(task);
  }
  return { primary, routines };
}

export interface MobilePresetSeedPlan {
  upserts: WorkspaceTask[];
  deleteIds: string[];
  createdIds: string[];
  existingIds: string[];
}

/**
 * Pure idempotent planner for Mobile preset task seeding & legacy self-healing:
 * ensures every requested `preset:*` task carries daily `recurrence` + `triggerAssistant: true`
 * + `executor: "assistant"`, deduplicates legacy duplicates, and revives expired/done rows
 * to today's upcoming slot or tomorrow.
 */
export function planMobilePresetSeedAndHeal(
  existingTasks: readonly WorkspaceTask[],
  presetIds: readonly string[],
  now: number = Date.now(),
  timeZone?: string,
): MobilePresetSeedPlan {
  const upserts: WorkspaceTask[] = [];
  const deleteIds: string[] = [];
  const createdIds: string[] = [];
  const existingIds: string[] = [];
  const effectiveTz = resolveEffectiveTimeZone(timeZone);
  const todayKey = formatDateKeyInTimeZone(now, effectiveTz);
  const uniqueIds = [...new Set(presetIds)];

  const resolveUpcomingSlot = (hhmm: string): { dateKey: string; triggerAt?: number } => {
    const todaySlotMs = resolveCalendarWallClockToEpochMs(todayKey, hhmm, effectiveTz);
    const nextDateKey = todaySlotMs !== null && todaySlotMs > now ? todayKey : addDaysToDateKey(todayKey, 1);
    const nextTriggerAt =
      (nextDateKey === todayKey
        ? todaySlotMs
        : resolveCalendarWallClockToEpochMs(nextDateKey, hhmm, effectiveTz)) ?? undefined;
    return { dateKey: nextDateKey, triggerAt: nextTriggerAt };
  };

  for (let i = 0; i < uniqueIds.length; i += 1) {
    const rawId = uniqueIds[i]!;
    const spec = MOBILE_ONBOARDING_PRESETS.find((p) => p.id === rawId);
    if (!spec) continue;
    const marker = `${PRESET_REF_PREFIX}${spec.id}`;

    const matches = existingTasks.filter((t) => t.sourceRef === marker);
    if (matches.length > 0) {
      const sorted = [...matches].sort((a, b) => {
        const activeDiff = Number(a.status === "done") - Number(b.status === "done");
        if (activeDiff !== 0) return activeDiff;
        const recDiff = Number(!a.recurrence) - Number(!b.recurrence);
        if (recDiff !== 0) return recDiff;
        return b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id);
      });
      const winner = sorted[0]!;
      for (const dup of sorted.slice(1)) {
        deleteIds.push(dup.id);
      }

      // Strictly respect user-paused daily preset: never unpause or flip triggerAssistant.
      if (winner.recurrence?.paused === true) {
        existingIds.push(spec.id);
        continue;
      }

      const effectiveTime =
        normalizeHHMM(winner.recurrence?.times?.[0]) ||
        normalizeHHMM(winner.scheduledTime) ||
        spec.scheduledTime;
      const targetRecurrence: WorkspaceTaskRecurrence = winner.recurrence
        ? winner.recurrence.kind === "daily" && (!winner.recurrence.times || winner.recurrence.times.length === 0)
          ? {
              ...winner.recurrence,
              times: [effectiveTime],
              ...(winner.recurrence.tzOffsetMinutes === undefined
                ? { tzOffsetMinutes: resolveTimeZoneOffsetMinutes(now, effectiveTz) }
                : {}),
            }
          : winner.recurrence
        : buildMobileDailyPresetRecurrence(effectiveTime, now, effectiveTz);

      const isHealthyActive =
        winner.status !== "done" &&
        Boolean(winner.recurrence) &&
        winner.triggerAssistant === true &&
        winner.dateKey !== "backlog" &&
        winner.dateKey >= todayKey &&
        (typeof winner.triggerAt !== "number" || (winner.lastTriggeredAt ?? 0) < winner.triggerAt) &&
        JSON.stringify(targetRecurrence) === JSON.stringify(winner.recurrence);

      if (isHealthyActive) {
        existingIds.push(spec.id);
        continue;
      }

      const needsAdvance =
        winner.status === "done" ||
        winner.dateKey === "backlog" ||
        winner.dateKey < todayKey ||
        !winner.recurrence ||
        (typeof winner.triggerAt === "number" && (winner.lastTriggeredAt ?? 0) >= winner.triggerAt);
      const upcoming = resolveUpcomingSlot(effectiveTime);

      const healed: WorkspaceTask = {
        ...winner,
        status: "todo",
        dateKey: needsAdvance ? upcoming.dateKey : winner.dateKey,
        scheduledTime: winner.scheduledTime || effectiveTime,
        ...(needsAdvance && upcoming.triggerAt !== undefined ? { triggerAt: upcoming.triggerAt } : {}),
        triggerAssistant: true,
        executor: winner.executor ?? "assistant",
        recurrence: targetRecurrence,
        updatedAt: now + i,
      };
      if (
        typeof healed.lastTriggeredAt === "number" &&
        typeof healed.triggerAt === "number" &&
        healed.lastTriggeredAt >= healed.triggerAt
      ) {
        delete healed.lastTriggeredAt;
      }
      upserts.push(healed);
      existingIds.push(spec.id);
      continue;
    }

    const recurrence = buildMobileDailyPresetRecurrence(spec.scheduledTime, now, effectiveTz);
    const upcoming = resolveUpcomingSlot(spec.scheduledTime);
    const created: WorkspaceTask = {
      id: `task-preset-${spec.id}-${(now + i).toString(36)}`,
      title: spec.title,
      goal: spec.desc,
      dateKey: upcoming.dateKey,
      scheduledTime: spec.scheduledTime,
      ...(upcoming.triggerAt !== undefined ? { triggerAt: upcoming.triggerAt } : {}),
      triggerAssistant: true,
      executor: "assistant",
      recurrence,
      status: "todo",
      priority: spec.priority,
      source: "assistant",
      sourceRef: marker,
      createdAt: now + i,
      updatedAt: now + i,
    };
    upserts.push(created);
    createdIds.push(spec.id);
  }

  return { upserts, deleteIds, createdIds, existingIds };
}
