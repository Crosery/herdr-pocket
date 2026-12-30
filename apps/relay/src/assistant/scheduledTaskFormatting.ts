/**
 * Formatting, wake-outcome, and calendar-list presentation helpers paired with
 * `scheduledTaskRecovery.ts` to keep scheduled task recovery and `assistant.ts` modular.
 */
import {
  resolveTaskExecutor,
  type AssistantMemorySource,
  type NoticeVerdict,
  type TaskExecutionTrace,
  type WorkspaceTask,
} from "@herdr-pocket/protocol";
import { clip, noEmoji, oneLine } from "./speech.ts";
import { buildCalendarTaskFromInput, resolveScheduledTaskDueAt } from "./quietRuns.ts";
import { isProseOnlyNoWriteRequest, isRetryQuery } from "./reminderValidation.ts";
import { executeValidatedCreateCalendarTask, type CalendarTurnWriteLedger } from "./calendarTaskValidation.ts";
import { fmtTime } from "./boardAndAlerts.ts";
import { zonedDateKey } from "./timezone.ts";
import type { Store } from "../store.ts";
import type { WorkspaceStore } from "./workspace.ts";

/** Clears prior-occurrence transient failure fields when a brand-new scheduled slot begins. */
export function prepareTaskTraceForNewOccurrence(
  trace: TaskExecutionTrace | undefined,
): TaskExecutionTrace | undefined {
  if (!trace) return trace;
  const {
    partialSummary: _p,
    failedStage: _f,
    retryCount: _r,
    recoverable: _rec,
    lastRunStatus: _s,
    ...rest
  } = trace;
  return rest;
}

/** Formats progress for `list_calendar_tasks` without masquerading yesterday's result as today's success. */
export function formatCalendarTaskListProgress(trace: TaskExecutionTrace | undefined): string {
  if (!trace) return "";
  const status = trace.lastRunStatus;
  const prevResult = trace.executionResult ? clip(oneLine(trace.executionResult), 60) : "";
  if (!status || status === "ok") return prevResult ? ` | 进展：${prevResult}` : "";
  const label =
    status === "timed_out"
      ? trace.recoverable ? "本次超时（待重试）" : "本次超时未完成"
      : status === "partial"
        ? "本次未完成（部分进展）"
        : status === "unverified"
          ? "本次中断待核查"
          : trace.recoverable ? "本次失败（待重试）" : "本次失败未完成";
  const parts = [` | 状态：${label}`];
  if (trace.partialSummary) parts.push(` | 本次进展：${clip(oneLine(trace.partialSummary), 60)}`);
  if (prevResult) parts.push(` | 上次成功进展：${prevResult}`);
  return parts.join("");
}

/** Filters, sorts, and renders the `list_calendar_tasks` tool response cleanly. */
export function formatCalendarTaskListOutput(
  allTasks: readonly WorkspaceTask[],
  input: Record<string, unknown>,
  nowMs: number,
): { out: string; step: string } {
  const rawDate = typeof input.date_key === "string" ? input.date_key.trim() : "";
  const filterDate = rawDate === "today" ? zonedDateKey(nowMs) : rawDate;
  const filterStatus = typeof input.status === "string" ? input.status.trim() : "";
  const onlyScheduled = input.only_scheduled === true;
  const q = typeof input.query === "string" ? input.query.trim().toLowerCase() : "";
  let list = [...allTasks];
  if (filterDate) list = list.filter((t) => t.dateKey === filterDate);
  if (filterStatus) list = list.filter((t) => t.status === filterStatus);
  if (onlyScheduled) list = list.filter((t) => Boolean(t.triggerAssistant || t.scheduledTime || t.triggerAt));
  if (q) {
    list = list.filter((t) =>
      `${t.title} ${t.goal ?? ""} ${t.notes ?? ""} ${t.sourceRef ?? ""}`.toLowerCase().includes(q),
    );
  }
  list.sort((a, b) => {
    const da = resolveScheduledTaskDueAt(a) ?? Number.MAX_SAFE_INTEGER;
    const db = resolveScheduledTaskDueAt(b) ?? Number.MAX_SAFE_INTEGER;
    return a.dateKey.localeCompare(b.dateKey) || da - db || b.updatedAt - a.updatedAt;
  });
  if (!list.length) return { out: "当前筛选条件下没有日历任务。", step: "查看了日历任务" };
  const lines = list.slice(0, 40).map((t) => {
    const sched = t.scheduledTime
      ? `定时 ${t.scheduledTime}${t.triggerAssistant ? "（到点唤醒小羊）" : ""}`
      : t.triggerAt
        ? `定时 ${fmtTime(t.triggerAt)}${t.triggerAssistant ? "（到点唤醒小羊）" : ""}`
        : "";
    const goalPart = t.goal ? ` | 目标：${clip(oneLine(t.goal), 60)}` : "";
    const resPart = formatCalendarTaskListProgress(t.trace);
    return `${t.id} | ${t.dateKey}${sched ? ` ${sched}` : ""} | ${t.status} | ${t.priority.toUpperCase()} | ${t.title}${goalPart}${resPart}`;
  });
  return { out: lines.join("\n"), step: `查看了 ${list.length} 条日历任务` };
}

/** Executes `batch_create_calendar_tasks` through the unified single-source validator & SQLite retry journal. */
export function executeBatchCreateCalendarTasks(deps: {
  workspace: WorkspaceStore;
  store?: Store;
  rawList: unknown[];
  maxBatch: number;
  nowMs: number;
  userQuery?: string;
  skipUserQueryValidation?: boolean;
  ledger?: CalendarTurnWriteLedger;
  resolveTargetKey: (raw: string) => string;
  onTaskCreated?: (task: WorkspaceTask, persistedNew: boolean) => void;
}): { out: string; step: string; lastVersion: number | null; rejectedReason?: string; lastTask?: WorkspaceTask } {
  const { workspace, store, rawList, maxBatch, nowMs, userQuery, skipUserQueryValidation, ledger, resolveTargetKey, onTaskCreated } = deps;
  if (userQuery && !skipUserQueryValidation && !isRetryQuery(userQuery) && isProseOnlyNoWriteRequest(userQuery)) {
    if (ledger) ledger.blockedWriteAttempted = true;
    return { out: "用户没有要求批量创建日历任务，已跳过写入。", step: "跳过写入日历任务", lastVersion: null };
  }
  if (rawList.length === 0) throw new Error("tasks 不能为空数组");
  if (rawList.length > maxBatch) {
    throw new Error(`单次批量最多创建 ${maxBatch} 条任务（当前传入 ${rawList.length} 条），请分批调用`);
  }
  const todayKey = zonedDateKey(nowMs);
  const created: string[] = [];
  const errors: string[] = [];
  const rejectedReasons: string[] = [];
  let lastVersion: number | null = null;
  let lastTask: WorkspaceTask | undefined;
  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      const badReason = `第 ${i + 1} 条任务数据格式不正确，没有保存。`;
      if (ledger) ledger.rejectedWrites.push({ reason: badReason });
      errors.push(`第 ${i + 1} 条不是对象`);
      continue;
    }
    try {
      if (store) {
        const res = executeValidatedCreateCalendarTask({
          input: item as Record<string, unknown>,
          userQuery: userQuery ?? "",
          skipUserQueryValidation,
          ledger,
          nowMs: nowMs + i,
          pinnedTodayKey: todayKey,
          store,
          workspace,
          resolveTargetKey,
        });
        if (res.kind === "blocked_prose") {
          return { out: res.out, step: res.step, lastVersion };
        }
        if (res.kind === "rejected") {
          rejectedReasons.push(res.reason);
          errors.push(`第 ${i + 1} 条：${res.reason}`);
          continue;
        }
        if (res.kind === "created") lastVersion = res.version;
        lastTask = res.task;
        onTaskCreated?.(res.task, res.kind === "created");
        created.push(`${res.task.id} | ${res.task.title}${res.kind === "reused" ? "（已复用）" : ""}`);
      } else {
        const { task, schedSummary } = buildCalendarTaskFromInput(item as Record<string, unknown>, nowMs + i, todayKey, resolveTargetKey);
        const row = workspace.upsertTask(task);
        lastVersion = row.version;
        lastTask = task;
        onTaskCreated?.(task, true);
        created.push(`${task.id} | ${task.title} ${schedSummary}`);
      }
    } catch (e) {
      const msg = (e as Error).message;
      if (ledger) ledger.rejectedWrites.push({ reason: msg });
      errors.push(`第 ${i + 1} 条：${msg}`);
    }
  }
  if (created.length === 0) {
    if (rejectedReasons.length > 0) {
      return {
        out: `未创建日历任务：${rejectedReasons.join("；")}`,
        step: "未写入日历任务",
        lastVersion: null,
        rejectedReason: rejectedReasons[0],
      };
    }
    throw new Error(`批量创建失败：${errors.join("；")}`);
  }
  const errBlock = errors.length > 0 ? `\n未创建的 ${errors.length} 条：\n${errors.join("\n")}` : "";
  return {
    out: `已批量在日历中创建 ${created.length} 条任务：\n${created.join("\n")}${errBlock}`,
    step: `批量在日历创建了 ${created.length} 条任务`,
    lastVersion,
    lastTask,
  };
}

/** Executes `batch_update_calendar_tasks` cleanly and returns updated task summaries + version. */
export function executeBatchUpdateCalendarTasks(deps: {
  workspace: WorkspaceStore;
  updates: unknown[];
  maxBatch: number;
  nowMs: number;
  userQuery?: string;
  newTraceMsgId: () => string;
  onTaskReopened: (taskId: string, prevTask: WorkspaceTask) => void;
  onTaskUpdated?: (task: WorkspaceTask) => void;
}): { out: string; step: string; lastVersion: number | null } {
  const { workspace, updates, maxBatch, nowMs, userQuery, newTraceMsgId, onTaskReopened, onTaskUpdated } = deps;
  if (userQuery && isProseOnlyNoWriteRequest(userQuery)) {
    return { out: "用户只要求改写文字，没有修改日历任务。", step: "跳过修改日历任务", lastVersion: null };
  }
  if (updates.length === 0) throw new Error("updates 不能为空数组");
  if (updates.length > maxBatch) {
    throw new Error(`单次批量最多更新 ${maxBatch} 条任务（当前传入 ${updates.length} 条）`);
  }
  const doneLines: string[] = [];
  const errors: string[] = [];
  let lastVersion: number | null = null;
  for (let i = 0; i < updates.length; i += 1) {
    const item = updates[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      errors.push(`第 ${i + 1} 条不是对象`);
      continue;
    }
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const existing = id ? workspace.getTask(id) : null;
    if (!existing) {
      errors.push(`第 ${i + 1} 条：未找到任务 ${id || "(空id)"}`);
      continue;
    }
    const cur = existing.task;
    const next: WorkspaceTask = { ...cur, updatedAt: nowMs + i };
    if (rec.status === "todo" || rec.status === "doing" || rec.status === "review" || rec.status === "done") {
      next.status = rec.status;
      if (rec.status === "done" && rec.trigger_assistant !== true && !next.recurrence) {
        next.triggerAssistant = false;
      }
      if (cur.status === "done" && rec.status !== "done") {
        if (next.trace?.completionReceipt) {
          const { completionReceipt: _stale, ...cleanTrace } = next.trace;
          next.trace = cleanTrace;
        }
        onTaskReopened(cur.id, cur);
      }
    }
    if (typeof rec.priority === "string" && (rec.priority === "p0" || rec.priority === "p1" || rec.priority === "p2")) {
      next.priority = rec.priority;
    }
    if (rec.executor === "human" || rec.executor === "assistant") {
      next.executor = rec.executor;
      if (rec.executor === "human") {
        next.triggerAssistant = false;
      } else if (rec.trigger_assistant === undefined && resolveScheduledTaskDueAt(next) !== null) {
        next.triggerAssistant = true;
      }
    }
    if (typeof rec.trigger_assistant === "boolean") {
      next.triggerAssistant = next.executor === "human" ? false : rec.trigger_assistant;
    }
    if (next.executor === "human" && next.triggerAssistant === true) {
      next.triggerAssistant = false;
    }
    if (typeof rec.execution_result === "string" && rec.execution_result.trim()) {
      const cleanRes = clip(noEmoji(rec.execution_result).trim(), 1200);
      const prevTrace = next.trace ?? { messages: [] };
      next.trace = {
        ...prevTrace,
        executionResult: cleanRes,
        messages: [
          ...prevTrace.messages,
          { id: newTraceMsgId(), role: "assistant" as const, text: cleanRes, ts: nowMs + i },
        ].slice(-200),
      };
    }
    const row = workspace.upsertTask(next);
    lastVersion = row.version;
    onTaskUpdated?.(next);
    doneLines.push(`${next.id} | ${next.title} -> ${next.status}`);
  }
  if (doneLines.length === 0) throw new Error(`批量更新失败：${errors.join("；")}`);
  const errTail = errors.length ? `\n未更新的 ${errors.length} 条：\n${errors.join("\n")}` : "";
  return {
    out: `已批量更新 ${doneLines.length} 条日历任务：\n${doneLines.join("\n")}${errTail}`,
    step: `批量更新了 ${doneLines.length} 条日历任务`,
    lastVersion,
  };
}

/** Applies metadata fields (priority, goal, notes, execution_result, linked_memory_ids) onto an edited calendar task. */
export function applyCalendarTaskMetadataPatch(
  cur: WorkspaceTask,
  next: WorkspaceTask,
  input: Record<string, unknown>,
  nowMs: number,
  maxLinkedMemoryIds: number,
  newTraceMsgId: () => string,
): void {
  if (input.priority === "p0" || input.priority === "p1" || input.priority === "p2") next.priority = input.priority;
  if (typeof input.goal === "string") {
    const g = noEmoji(input.goal).trim().slice(0, 400);
    if (g) next.goal = g;
    else delete next.goal;
  }
  if (typeof input.notes === "string") {
    const n = noEmoji(input.notes).trim().slice(0, 2000);
    if (n) next.notes = n;
    else delete next.notes;
  }
  if (typeof input.execution_result === "string") {
    const resText = noEmoji(input.execution_result).trim().slice(0, 2000);
    const prevTrace = next.trace ?? { messages: [] };
    next.trace = {
      ...prevTrace,
      ...(resText ? { executionResult: resText } : {}),
      messages: resText
        ? [...prevTrace.messages, { id: newTraceMsgId(), role: "result" as const, text: resText, ts: nowMs }].slice(-200)
        : prevTrace.messages,
    };
  }
  if (Array.isArray(input.linked_memory_ids)) {
    const validIds = input.linked_memory_ids
      .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      .map((x) => x.trim())
      .slice(0, maxLinkedMemoryIds);
    if (validIds.length) next.linkedMemoryIds = [...new Set([...(cur.linkedMemoryIds ?? []), ...validIds])].slice(0, maxLinkedMemoryIds);
    else delete next.linkedMemoryIds;
  }
}

/** Deterministic interaction token for calendar wake deduplication. */
export function buildCalendarInteractionToken(task: WorkspaceTask, dueAt: number): string {
  return task.recurrence
    ? `cal-rec:${task.title}\0${task.goal ?? ""}\0${task.notes ?? ""}\0${task.sourceUrl ?? ""}`
    : `cal-once:${dueAt}:${task.title}\0${task.goal ?? ""}\0${task.notes ?? ""}\0${task.sourceUrl ?? ""}`;
}

/** Builds structured episodic memory metadata recorded after a calendar task finishes cleanly. */
export function buildCalendarAutoMemoryOptions(input: {
  task: WorkspaceTask;
  titleShort: string;
  rawReply: string;
  noticeId: string;
  noticeTs: number;
  maxSummaryChars: number;
  maxExcerptChars: number;
}): {
  summary: string;
  temporalKind: "episodic";
  authority: "inferred";
  topicKey: string;
  linkedTaskIds: string[];
  sources: AssistantMemorySource[];
  evolutionReason: string;
} {
  const { task, titleShort, rawReply, noticeId, noticeTs, maxSummaryChars, maxExcerptChars } = input;
  return {
    summary: clip(`任务进展 · ${titleShort}`, maxSummaryChars),
    temporalKind: "episodic",
    authority: "inferred",
    topicKey: `task:${task.id}`,
    linkedTaskIds: [task.id],
    sources: [
      {
        kind: "calendar_task",
        taskId: task.id,
        taskTitle: task.title,
        ...(task.spaceKey ? { spaceName: task.spaceKey } : {}),
        ...(task.assigneeAgentKey ? { agentKey: task.assigneeAgentKey } : {}),
        noticeId,
        excerpt: clip(oneLine(rawReply), maxExcerptChars),
        at: noticeTs,
      },
    ],
    evolutionReason: "日历任务到点执行后自动记录",
  };
}

/**
 * Resolves blocked-wake verdict & copy so unsubstantive blocked wakes NEVER default to
 * `verdict = "decide"` or emit `${handle} · 等你` / `${handle}在等你。` to external IM,
 * while preserving genuine live `interaction` gates (`permission`) and local voice briefings.
 */
export function resolveBlockedWakeOutcome(input: {
  handle: string;
  told: { verdict: string; say?: string } | null;
  isErroredAgent: boolean;
  delegatedCompleted: boolean;
  hasExplicitBlockedWatcher: boolean;
  hasLiveInteraction?: boolean;
  liveInteractionPrompt?: string;
  hasActiveVoice?: boolean;
  errNote?: string;
  verdictTitle: Record<NoticeVerdict, string>;
}): { silent: true } | { silent: false; verdict: NoticeVerdict; title: string; say: string; localOnly: boolean } {
  const {
    handle, told, isErroredAgent, delegatedCompleted, hasExplicitBlockedWatcher,
    hasLiveInteraction = false, liveInteractionPrompt, hasActiveVoice = false, errNote, verdictTitle,
  } = input;
  if (!told && !isErroredAgent && !delegatedCompleted && !hasExplicitBlockedWatcher && !hasLiveInteraction && !hasActiveVoice) {
    return { silent: true };
  }
  if (!told && !isErroredAgent && !delegatedCompleted && (hasLiveInteraction || hasActiveVoice)) {
    const prompt = liveInteractionPrompt?.trim();
    return {
      silent: false,
      verdict: "decide",
      title: `${handle} · 等你`,
      say: prompt ? `${handle}在等你确认：${prompt}` : `${handle}在等你。`,
      localOnly: true,
    };
  }
  const substantiveDecision = Boolean(
    told && told.verdict === "decide" && told.say && !/^[^，。！？?:：]{0,24}在等你[。！]?$/.test(told.say.trim()),
  );
  const verdict: NoticeVerdict = delegatedCompleted && told
    ? "ok"
    : told && (told.verdict === "failed" || told.verdict === "paused")
      ? told.verdict
      : isErroredAgent
        ? "failed"
        : substantiveDecision
          ? "decide"
          : "paused";
  const title = verdict === "decide" ? `${handle} · 等你` : !told && !isErroredAgent ? "任务暂停待看" : `${handle} · ${verdictTitle[verdict]}`;
  const say = told?.say ?? (isErroredAgent ? (errNote ? `${handle}已暂停：${errNote}` : `${handle}出错已暂停。`) : "你关注的任务暂时停下了，目前还没有具体的待确认事项。");
  return { silent: false, verdict, title, say, localOnly: !isErroredAgent && (!told || verdict === "paused") };
}

/** Extracts a non-empty target identifier from tool arguments or call id for `ProactiveAssistantSeam`. */
export function extractSeamToolTargetId(input: Record<string, unknown>, callId: string): string {
  for (const key of ["taskId", "id", "agent", "reminderId", "threadId"] as const) {
    const v = input[key];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return callId;
}

/** Formats the calm fallback text when a scheduled calendar task fires with neither text LLM nor ACP configured. */
export function buildScheduledNoLlmFallbackText(task: Pick<WorkspaceTask, "title" | "goal">, schedLabel: string): string {
  return `日历定时任务到点了（${schedLabel}）：${task.title}${task.goal ? `。目标：${task.goal}` : ""}。当前文字模型与电脑智能体均未配置，尚未核查。`;
}

const EXPLICIT_FUTURE_FOLLOWUP_CUE_RE =
  /(?:明天|后天|今晚|下午|稍后|晚点|待会|等会|回头|一会儿?|过会|下周|到时候|有结果|完成后|查完|跑完)/;
const PAST_COMPLETED_DELIVERY_RE =
  /(?:^|[，,。！!\s])(?:我)?(?:已经|已|刚才|刚刚)(?:帮你|替你|给你)?(?:画|做|弄|生成|写|整理|发|送|完成)/;

/** Returns true when a reply claim/promise gate violation should replace the outgoing text. */
export function shouldEnforceReplyClaimGate(
  gate: { allowed: boolean; violation?: string; claimedDomain?: string; safeFallbackText?: string },
  userQuery: string,
  replyText = "",
  executedTools: readonly string[] = [],
): boolean {
  if (gate.allowed || !gate.safeFallbackText) return false;
  if (
    gate.violation === "unbacked_future_followup_promise" &&
    executedTools.length > 0 &&
    PAST_COMPLETED_DELIVERY_RE.test(replyText) &&
    !EXPLICIT_FUTURE_FOLLOWUP_CUE_RE.test(replyText)
  ) {
    return false;
  }
  if (gate.violation !== "unverified_completion_claim") return true;
  if (gate.claimedDomain && gate.claimedDomain !== "generic") return true;
  return /(?:查|看|核|日历|日程|日志|文件|代码|任务|提醒|发|处理|进度|状态|安排|确认|跟进|报|改|修|跑|部署|评审)/.test(userQuery);
}
