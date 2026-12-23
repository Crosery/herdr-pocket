/**
 * Onboarding preset task definitions and idempotent startup/re-toggle self-healing.
 * Extracted from `apps/relay/src/assistant/assistant.ts` to keep the orchestrator lean.
 */
import type { TaskPriority, WorkspaceTask, WorkspaceTaskRecurrence } from "@herdr-pocket/protocol";
import { resolveScheduledTaskDueAt } from "./quietRuns.ts";
import { DEFAULT_SCHEDULE_OFFSET_MINUTES } from "./scheduleNlp.ts";
import { computeNextScheduledOccurrence, normalizeHHMM } from "./scheduledDispatch.ts";
import { timeZone, utcOffset, zonedDateKey } from "./timezone.ts";
import type { WorkspaceStore } from "./workspace.ts";

const MINUTES_PER_HOUR = 60;
const MAX_PRESET_TRACE_MESSAGES = 200;

export function utcOffsetMinutes(ts: number): number {
  const raw = utcOffset(ts);
  const m = /^([+-])(\d{2}):(\d{2})$/.exec(raw);
  if (!m) return DEFAULT_SCHEDULE_OFFSET_MINUTES;
  const sign = m[1] === "-" ? -1 : 1;
  return sign * (Number(m[2]) * MINUTES_PER_HOUR + Number(m[3]));
}

export function buildDailyPresetRecurrence(scheduledTime: string, now: number): WorkspaceTaskRecurrence {
  const firstSlot = scheduledTime.split("-")[0]?.trim() || scheduledTime.trim();
  const normalized = normalizeHHMM(firstSlot) ?? "09:30";
  return {
    kind: "daily",
    times: [normalized],
    tzOffsetMinutes: utcOffsetMinutes(now),
  };
}

export function presetWinnerCompare(a: WorkspaceTask, b: WorkspaceTask): number {
  const aActive = a.status !== "done" ? 0 : 1;
  const bActive = b.status !== "done" ? 0 : 1;
  if (aActive !== bActive) return aActive - bActive;
  const aRec = a.recurrence ? 0 : 1;
  const bRec = b.recurrence ? 0 : 1;
  if (aRec !== bRec) return aRec - bRec;
  if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
  if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
  return a.id.localeCompare(b.id);
}

export interface OnboardingPresetSpec {
  id: "daily_memory_digest" | "morning_briefing" | "rss_source_digest";
  title: string;
  description: string;
  scheduledTime: string;
  priority: TaskPriority;
  tags: string[];
}

export const ASSISTANT_ONBOARDING_PRESETS: readonly OnboardingPresetSpec[] = [
  {
    id: "daily_memory_digest",
    title: "每日全盘复盘与记忆整理",
    description:
      "每晚定时汇总今天全机项目、Agent 会话进展与对话记录，去重提炼写入云端记忆网，并检查已完成日历任务自动划掉。（动态定时任务：助理可按你的要求改期或增删）",
    scheduledTime: "22:30",
    priority: "p2",
    tags: ["preset:daily_memory_digest", "dynamic-schedule", "memory-digest"],
  },
  {
    id: "morning_briefing",
    title: "每日早间待办与项目速览",
    description:
      "每天早上汇总今日日历待办、过夜跑完的 Agent 进展以及异常告警，帮你快速决定优先事项。（动态定时任务：可随时让助理调整）",
    scheduledTime: "09:30",
    priority: "p2",
    tags: ["preset:morning_briefing", "dynamic-schedule", "briefing"],
  },
  {
    id: "rss_source_digest",
    title: "订阅源与连接器动态巡检",
    description:
      "定期检查已接入的 RSS / GitHub / IM 连接器动态，交给后台从助理评估：值得留存的记入记忆，紧急或高相关的再唤醒主助理。",
    scheduledTime: "14:00",
    priority: "p2",
    tags: ["preset:rss_source_digest", "dynamic-schedule", "rss-source"],
  },
];

/**
 * Idempotently deduplicates, backfills daily recurrence, and revives stale onboarding
 * preset tasks inside `workspace`. Returns `{ healed, deduped, revived, lastVersion }`.
 */
export function runHealOnboardingPresetTasks(
  workspace: WorkspaceStore | undefined,
  now: number,
): { healed: number; deduped: number; revived: number; lastVersion: number | null } {
  if (!workspace) return { healed: 0, deduped: 0, revived: 0, lastVersion: null };
  const zone = timeZone();
  const todayKey = zonedDateKey(now, zone);
  const currentTasks = workspace.listTasks().map((entry) => entry.task);
  let healed = 0;
  let deduped = 0;
  let revived = 0;
  let lastVersion: number | null = null;

  for (const spec of ASSISTANT_ONBOARDING_PRESETS) {
    const markerRef = `preset:${spec.id}`;
    const matches = currentTasks.filter((t) => t.sourceRef === markerRef);
    if (matches.length === 0) continue;

    const sorted = [...matches].sort(presetWinnerCompare);
    const winner = sorted[0]!;
    const duplicates = sorted.slice(1);

    let mergedTrace = winner.trace;
    for (const dup of duplicates) {
      if (dup.trace) {
        const baseMsgs = mergedTrace?.messages ?? [];
        const seenIds = new Set(baseMsgs.map((m) => m.id));
        const extraMsgs = (dup.trace.messages ?? []).filter((m) => !seenIds.has(m.id));
        const combinedMsgs =
          extraMsgs.length > 0
            ? [...baseMsgs, ...extraMsgs].sort((x, y) => x.ts - y.ts || x.id.localeCompare(y.id)).slice(-MAX_PRESET_TRACE_MESSAGES)
            : baseMsgs;
        const nextExecResult = mergedTrace?.executionResult || dup.trace.executionResult;
        if (extraMsgs.length > 0 || (!mergedTrace?.executionResult && nextExecResult)) {
          mergedTrace = {
            ...(mergedTrace ?? {}),
            ...(nextExecResult ? { executionResult: nextExecResult } : {}),
            messages: combinedMsgs,
          };
        }
      }
      const deleted = workspace.deleteTask(dup.id);
      if (deleted) {
        lastVersion = deleted.version;
        deduped += 1;
      }
    }

    const rawCustomStart = winner.scheduledTime?.split("-")[0]?.trim() || "";
    const effectiveTime = normalizeHHMM(rawCustomStart) ?? spec.scheduledTime;
    const hadRecurrence = Boolean(winner.recurrence);
    let targetRecurrence: WorkspaceTaskRecurrence;
    if (winner.recurrence) {
      if (winner.recurrence.kind === "daily" && (!winner.recurrence.times || winner.recurrence.times.length === 0)) {
        targetRecurrence = {
          ...winner.recurrence,
          times: [effectiveTime],
          ...(winner.recurrence.tzOffsetMinutes === undefined ? { tzOffsetMinutes: utcOffsetMinutes(now) } : {}),
        };
      } else {
        targetRecurrence = winner.recurrence;
      }
    } else {
      targetRecurrence = buildDailyPresetRecurrence(effectiveTime, now);
    }

    let nextTask: WorkspaceTask = {
      ...winner,
      ...(mergedTrace ? { trace: mergedTrace } : {}),
      recurrence: targetRecurrence,
      ...(!hadRecurrence ? { executor: winner.executor ?? "assistant" } : {}),
    };

    if (!targetRecurrence.paused) {
      const dueAt = resolveScheduledTaskDueAt(winner, zone);
      const alreadyFiredThisSlot = dueAt !== null && (winner.lastTriggeredAt ?? 0) >= dueAt;
      const pastCalendarDate = winner.dateKey === "backlog" || winner.dateKey < todayKey;
      const legacyExpired = !hadRecurrence && (dueAt === null || dueAt <= now);
      const needsRevival =
        winner.status === "done" ||
        winner.triggerAssistant !== true ||
        dueAt === null ||
        alreadyFiredThisSlot ||
        pastCalendarDate ||
        legacyExpired;

      if (needsRevival) {
        const nextOcc = computeNextScheduledOccurrence(targetRecurrence, now, effectiveTime);
        if (nextOcc) {
          nextTask = {
            ...nextTask,
            dateKey: nextOcc.dateKey,
            scheduledTime: nextOcc.scheduledTime,
            triggerAt: nextOcc.triggerAt,
            triggerAssistant: true,
            executor: nextTask.executor ?? "assistant",
            status: "todo",
            recurrence: targetRecurrence,
          };
          if (typeof nextTask.lastTriggeredAt === "number" && nextTask.lastTriggeredAt >= nextOcc.triggerAt) {
            delete nextTask.lastTriggeredAt;
          }
          if (winner.status === "done" || pastCalendarDate || alreadyFiredThisSlot || legacyExpired) {
            revived += 1;
          }
        }
      }
    }

    const changed = JSON.stringify(nextTask) !== JSON.stringify(winner);
    if (changed) {
      const savedTask: WorkspaceTask = { ...nextTask, updatedAt: now };
      const row = workspace.upsertTask(savedTask);
      lastVersion = row.version;
      healed += 1;
    }
  }

  return { healed, deduped, revived, lastVersion };
}
