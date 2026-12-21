/**
 * Pure task calendar classification, noise-layering filter, daily onboarding preset
 * recurrence planner, and dynamic semantic badge formatting for Mobile Calendar.
 *
 * Kept strictly free of React Native runtime imports so every helper is directly
 * unit-testable in Node.
 */
import {
  resolveCalendarWallClockToEpochMs,
  type TaskPriority,
  type WorkspaceTask,
  type WorkspaceTaskRecurrence,
} from "@herdr-pocket/protocol";
import { addDaysToDateKey, formatDateKey } from "./mobileCalendar";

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
  { value: "mine", label: "我的待办" },
  { value: "routine", label: "助理例行" },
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

const GROUP_SOURCE_REF_RE =
  /^(?:从助理|group:|chat:|feishu:|lark:|wechat:|qq:|slack:|telegram:|im:|channel:)|群聊|群消息|飞书|微信|钉钉|企微|提炼/i;

const CHANNEL_PREFIX_LABELS: Readonly<Record<string, string>> = {
  group: "群聊",
  chat: "对话",
  feishu: "飞书",
  lark: "Lark",
  wechat: "微信",
  qq: "QQ",
  slack: "Slack",
  telegram: "Telegram",
  im: "群聊",
  channel: "渠道",
};

function normalizeHHMM(raw: string | undefined): string {
  if (!raw) return "";
  const first = raw.split("-")[0]?.trim() ?? "";
  const m = HHMM_RE.exec(first);
  if (!m) return "";
  return `${String(Number(m[1])).padStart(2, "0")}:${m[2]}`;
}

export function buildMobileDailyPresetRecurrence(
  scheduledTime: string,
  now: number = Date.now(),
): WorkspaceTaskRecurrence {
  const norm = normalizeHHMM(scheduledTime) || "09:30";
  const offset = -new Date(now).getTimezoneOffset();
  return {
    kind: "daily",
    times: [norm],
    tzOffsetMinutes: offset === 0 ? 0 : offset,
  };
}

export function isMobilePresetTask(task: Pick<WorkspaceTask, "sourceRef">): boolean {
  return typeof task.sourceRef === "string" && task.sourceRef.startsWith(PRESET_REF_PREFIX);
}

export function isMobileRoutineTask(task: Pick<WorkspaceTask, "sourceRef" | "recurrence">): boolean {
  return isMobilePresetTask(task) || Boolean(task.recurrence);
}

export function isMobileGroupTask(task: Pick<WorkspaceTask, "id" | "sourceRef" | "recurrence">): boolean {
  if (isMobileRoutineTask(task)) return false;
  const ref = task.sourceRef?.trim() ?? "";
  if (ref && GROUP_SOURCE_REF_RE.test(ref)) return true;
  if (task.id.startsWith("side-")) return true;
  return false;
}

export function classifyMobileTaskCategory(
  task: Pick<WorkspaceTask, "id" | "sourceRef" | "recurrence">,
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
  task: Pick<WorkspaceTask, "recurrence" | "scheduledTime" | "sourceRef">,
): string[] {
  const recTimes = task.recurrence?.times
    ?.map((t) => normalizeHHMM(t))
    .filter((t) => t.length > 0);
  if (recTimes && recTimes.length > 0) return [...new Set(recTimes)];
  const sched = normalizeHHMM(task.scheduledTime);
  if (sched) return [sched];
  if (isMobilePresetTask(task)) {
    const presetId = task.sourceRef!.slice(PRESET_REF_PREFIX.length);
    const fallback = PRESET_DEFAULT_TIME_BY_ID[presetId];
    if (fallback) return [fallback];
  }
  return [];
}

/**
 * Dynamically formats recurring/preset tasks into human-readable semantic copy
 * (e.g. `"每天 09:30 · 自动执行"`), never exposing raw `preset:*` identifiers.
 */
export function formatMobileRecurrenceBadge(
  task: Pick<WorkspaceTask, "recurrence" | "scheduledTime" | "triggerAssistant" | "sourceRef">,
): string | null {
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
      const days =
        Array.isArray(rec.daysOfWeek) && rec.daysOfWeek.length > 0
          ? rec.daysOfWeek
              .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
              .map((d) => WEEKDAY_SHORT_ZH[d]!)
              .join("/")
          : "每周";
      const dayLabel = days.startsWith("每") ? days : `每${days}`;
      prefix = timeText ? `${dayLabel} ${timeText}` : dayLabel;
    } else {
      prefix = timeText ? `周期 ${timeText}` : "周期调度";
    }
    if (rec.paused) return `${prefix} · 已暂停`;
    return task.triggerAssistant ? `${prefix} · 自动执行` : `${prefix} · 例行`;
  }

  if (isMobilePresetTask(task)) {
    const prefix = timeText ? `每天 ${timeText}` : "每日例行";
    return task.triggerAssistant !== false ? `${prefix} · 自动执行` : prefix;
  }

  return null;
}

/**
 * Humanizes task source & `sourceRef` for mobile list badges and detail sheets.
 * Strictly strips raw internal `preset:*` and channel prefixes.
 */
export function formatMobileSourceLabel(
  task: Pick<WorkspaceTask, "source" | "sourceRef" | "recurrence" | "scheduledTime" | "triggerAssistant">,
  sourceFallbackLabels: Readonly<Record<WorkspaceTask["source"], string>> = {
    manual: "手动创建",
    assistant: "助理创建",
    hrp: "HRP 创建",
    upstream: "上游订阅",
  },
): string {
  const ref = task.sourceRef?.trim() ?? "";
  if (ref.startsWith(PRESET_REF_PREFIX)) return "助理例行";
  if (ref === "从助理") return "群聊提炼";
  if (ref) {
    const colonIdx = ref.indexOf(":");
    if (colonIdx > 0) {
      const mapped = CHANNEL_PREFIX_LABELS[ref.slice(0, colonIdx).toLowerCase()];
      if (mapped) {
        const rest = ref.slice(colonIdx + 1).trim();
        return rest ? `${mapped} · ${rest}` : mapped;
      }
    }
    return ref;
  }
  return sourceFallbackLabels[task.source] ?? "任务";
}

function matchesMobileQuery(task: WorkspaceTask, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  const recBadge = formatMobileRecurrenceBadge(task) ?? "";
  const srcLabel = formatMobileSourceLabel(task);
  const haystack = [
    task.title,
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

export interface MobilePartitionedDayTasks {
  primary: WorkspaceTask[];
  routines: WorkspaceTask[];
}

export function partitionMobileDayTasks(
  dayTasks: readonly WorkspaceTask[],
  category: MobileCalendarCategory,
): MobilePartitionedDayTasks {
  if (category === "routine") {
    return { primary: [...dayTasks], routines: [] };
  }
  const primary: WorkspaceTask[] = [];
  const routines: WorkspaceTask[] = [];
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
 * ensures every requested `preset:*` task carries daily `recurrence` + `triggerAssistant: true`,
 * deduplicates legacy duplicates, and revives expired/done rows to today's upcoming slot or tomorrow.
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
  const todayKey = formatDateKey(now);
  const uniqueIds = [...new Set(presetIds)];

  for (let i = 0; i < uniqueIds.length; i += 1) {
    const rawId = uniqueIds[i]!;
    const spec = MOBILE_ONBOARDING_PRESETS.find((p) => p.id === rawId);
    if (!spec) continue;
    const marker = `${PRESET_REF_PREFIX}${spec.id}`;
    const recurrence = buildMobileDailyPresetRecurrence(spec.scheduledTime, now);
    const todaySlotMs = resolveCalendarWallClockToEpochMs(todayKey, spec.scheduledTime, timeZone);
    const nextDateKey = todaySlotMs !== null && todaySlotMs > now ? todayKey : addDaysToDateKey(todayKey, 1);
    const nextTriggerAt =
      (nextDateKey === todayKey ? todaySlotMs : resolveCalendarWallClockToEpochMs(nextDateKey, spec.scheduledTime, timeZone)) ??
      undefined;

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

      const isHealthyActive =
        winner.status !== "done" &&
        Boolean(winner.recurrence) &&
        winner.triggerAssistant === true &&
        winner.dateKey >= todayKey &&
        (typeof winner.triggerAt !== "number" || (winner.lastTriggeredAt ?? 0) < winner.triggerAt);

      if (isHealthyActive) {
        existingIds.push(spec.id);
        continue;
      }

      const healed: WorkspaceTask = {
        ...winner,
        status: "todo",
        dateKey: winner.status === "done" || winner.dateKey < todayKey || !winner.recurrence ? nextDateKey : winner.dateKey,
        scheduledTime: winner.scheduledTime || spec.scheduledTime,
        ...(nextTriggerAt !== undefined && (winner.status === "done" || winner.dateKey < todayKey || !winner.recurrence)
          ? { triggerAt: nextTriggerAt }
          : {}),
        triggerAssistant: true,
        recurrence: winner.recurrence ?? recurrence,
        updatedAt: now + i,
      };
      if (typeof healed.lastTriggeredAt === "number" && typeof healed.triggerAt === "number" && healed.lastTriggeredAt >= healed.triggerAt) {
        delete healed.lastTriggeredAt;
      }
      upserts.push(healed);
      existingIds.push(spec.id);
      continue;
    }

    const created: WorkspaceTask = {
      id: `task-preset-${spec.id}-${(now + i).toString(36)}`,
      title: spec.title,
      goal: spec.desc,
      dateKey: nextDateKey,
      scheduledTime: spec.scheduledTime,
      ...(nextTriggerAt !== undefined ? { triggerAt: nextTriggerAt } : {}),
      triggerAssistant: true,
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
