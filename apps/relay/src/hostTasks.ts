/**
 * Narrow host-callable task endpoint helpers (`/v1/host/tasks`).
 *
 * Security boundary:
 * - `/v1/assistant/*` remains 100% viewer/admin-only (assistant chat, memory, prompts, keys, sources).
 * - `/v1/host/tasks` exposes ONLY `WorkspaceTask` rows (never `source` rows or assistant state).
 * - Every task written by a host is forced to `source: "hrp"`; existing non-`hrp` tasks cannot be
 *   overwritten by id (`409 conflict`).
 */
import { randomUUID } from "node:crypto";
import {
  HOST_TASKS_DEFAULT_LIST_LIMIT,
  HOST_TASKS_MAX_BATCH,
  HOST_TASKS_MAX_LIST_LIMIT,
  TASK_SCHEDULED_TIME_RE,
  WORKSPACE_LIMITS,
  isValidCalendarDateKey,
  resolveCalendarWallClockToEpochMs,
  sanitizeTaskMultilineText,
  sanitizeTaskSingleLineText,
  type HostTasksListResponse,
  type TaskExecutor,
  type TaskPriority,
  type TaskSource,
  type TaskStatus,
  type WorkspaceTask,
} from "@herdr-pocket/protocol";
import { ConfigError } from "./assistant/configContract.ts";
import { timeZone, utcOffset, zonedDateKey } from "./assistant/timezone.ts";

const TASK_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/;
const VALID_STATUSES = new Set<TaskStatus>(["todo", "doing", "review", "done"]);
const VALID_PRIORITIES = new Set<TaskPriority>(["p0", "p1", "p2"]);
const VALID_SOURCES = new Set<TaskSource>(["manual", "assistant", "hrp", "upstream"]);

const TITLE_MAX_CHARS = 160;
const GOAL_MAX_CHARS = 400;
const NOTES_MAX_CHARS = 2000;
const REF_MAX_CHARS = 160;
const URL_MAX_CHARS = 500;
const ASSIGNEE_KEY_MAX_CHARS = 200;

export interface HostTaskListFilter {
  dateKey?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  source?: TaskSource;
  query?: string;
  limit: number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === "object" && !Array.isArray(v);
}

function firstString(obj: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string") return v;
  }
  return undefined;
}

function firstDefined(obj: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const k of keys) {
    if (k in obj && obj[k] !== undefined) return obj[k];
  }
  return undefined;
}

function cleanSingleLine(raw: string, maxChars: number): string {
  return sanitizeTaskSingleLineText(raw, maxChars);
}

function cleanMultiline(raw: string, maxChars: number): string {
  return sanitizeTaskMultilineText(raw, maxChars);
}

/** Parses and strictly validates query parameters for `GET /v1/host/tasks`. */
export function parseHostTaskListQuery(params: URLSearchParams, now: number): HostTaskListFilter {
  const rawDate = (params.get("dateKey") ?? params.get("date_key") ?? params.get("date") ?? "").trim();
  let dateKey: string | undefined;
  if (rawDate) {
    if (rawDate === "today") dateKey = zonedDateKey(now);
    else if (rawDate === "backlog" || isValidCalendarDateKey(rawDate)) dateKey = rawDate;
    else throw new ConfigError(400, "bad_request", `无效的日期筛选 "${rawDate}"（需要 YYYY-MM-DD、today 或 backlog）`);
  }

  const rawStatus = (params.get("status") ?? "").trim().toLowerCase();
  let status: TaskStatus | undefined;
  if (rawStatus) {
    if (!VALID_STATUSES.has(rawStatus as TaskStatus)) {
      throw new ConfigError(400, "bad_request", `无效的 status "${rawStatus}"（仅支持 todo|doing|review|done）`);
    }
    status = rawStatus as TaskStatus;
  }

  const rawPriority = (params.get("priority") ?? "").trim().toLowerCase();
  let priority: TaskPriority | undefined;
  if (rawPriority) {
    if (!VALID_PRIORITIES.has(rawPriority as TaskPriority)) {
      throw new ConfigError(400, "bad_request", `无效的 priority "${rawPriority}"（仅支持 p0|p1|p2）`);
    }
    priority = rawPriority as TaskPriority;
  }

  const rawSource = (params.get("source") ?? "").trim().toLowerCase();
  let source: TaskSource | undefined;
  if (rawSource) {
    if (!VALID_SOURCES.has(rawSource as TaskSource)) {
      throw new ConfigError(400, "bad_request", `无效的 source "${rawSource}"（仅支持 manual|assistant|hrp|upstream）`);
    }
    source = rawSource as TaskSource;
  }

  const query = (params.get("q") ?? params.get("query") ?? "").trim().toLowerCase() || undefined;

  const rawLimit = (params.get("limit") ?? "").trim();
  let limit = HOST_TASKS_DEFAULT_LIST_LIMIT;
  if (rawLimit) {
    if (!/^\d+$/.test(rawLimit)) {
      throw new ConfigError(400, "bad_request", `无效的 limit "${rawLimit}"（需要 1-${HOST_TASKS_MAX_LIST_LIMIT} 之间的正整数）`);
    }
    const n = Number.parseInt(rawLimit, 10);
    if (n < 1 || n > HOST_TASKS_MAX_LIST_LIMIT) {
      throw new ConfigError(400, "bad_request", `limit 必须在 1-${HOST_TASKS_MAX_LIST_LIMIT} 之间（当前 ${n}）`);
    }
    limit = n;
  }

  return {
    ...(dateKey ? { dateKey } : {}),
    ...(status ? { status } : {}),
    ...(priority ? { priority } : {}),
    ...(source ? { source } : {}),
    ...(query ? { query } : {}),
    limit,
  };
}

function taskSortDueAt(task: WorkspaceTask, tz: string): number {
  if (typeof task.triggerAt === "number" && Number.isSafeInteger(task.triggerAt) && task.triggerAt > 0) {
    return task.triggerAt;
  }
  if (task.dateKey !== "backlog" && task.scheduledTime) {
    const resolved = resolveCalendarWallClockToEpochMs(task.dateKey, task.scheduledTime, tz);
    if (resolved !== null) return resolved;
  }
  return Number.MAX_SAFE_INTEGER;
}

/** Filters and deterministically sorts `WorkspaceTask` rows for `GET /v1/host/tasks`. */
export function filterAndSortHostTasks(
  allTasks: readonly WorkspaceTask[],
  filter: HostTaskListFilter,
  tz = timeZone(),
): HostTasksListResponse {
  let list = allTasks.slice();
  if (filter.dateKey) list = list.filter((t) => t.dateKey === filter.dateKey);
  if (filter.status) list = list.filter((t) => t.status === filter.status);
  if (filter.priority) list = list.filter((t) => t.priority === filter.priority);
  if (filter.source) list = list.filter((t) => t.source === filter.source);
  if (filter.query) {
    const q = filter.query;
    list = list.filter((t) => `${t.title} ${t.goal ?? ""} ${t.notes ?? ""} ${t.sourceRef ?? ""}`.toLowerCase().includes(q));
  }
  list.sort((a, b) => {
    const da = taskSortDueAt(a, tz);
    const db = taskSortDueAt(b, tz);
    return a.dateKey.localeCompare(b.dateKey) || da - db || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);
  });
  const sliced = list.slice(0, filter.limit);
  return { tasks: sliced, total: list.length, returned: sliced.length, todayKey: zonedDateKey(Date.now(), tz), timeZone: tz };
}

function buildOneHostTask(
  raw: unknown,
  opts: {
    now: number;
    todayKey: string;
    deviceId: string;
    existingTask: (id: string) => WorkspaceTask | null;
    tz: string;
    labelPrefix: string;
  },
): { task: WorkspaceTask; isUpdate: boolean } {
  const p = opts.labelPrefix;
  if (!isRecord(raw)) {
    throw new ConfigError(400, "bad_request", `${p}任务项必须是 JSON 对象`);
  }

  const rawTitle = firstString(raw, ["title"]);
  const title = rawTitle ? cleanSingleLine(rawTitle, TITLE_MAX_CHARS) : "";
  if (!title) {
    throw new ConfigError(400, "bad_request", `${p}title 不能为空`);
  }

  let taskId: string;
  let existing: WorkspaceTask | null = null;
  if ("id" in raw && raw.id !== undefined) {
    if (typeof raw.id !== "string" || !TASK_ID_RE.test(raw.id.trim())) {
      throw new ConfigError(400, "bad_request", `${p}id 格式无效（需以字母/数字开头，仅含字母、数字及 _ . : -，最多 160 字符）`);
    }
    taskId = raw.id.trim();
    existing = opts.existingTask(taskId);
    if (existing && existing.source !== "hrp") {
      throw new ConfigError(
        409,
        "conflict",
        `${p}任务 ${taskId} 来源为 ${existing.source}，主机端仅允许更新 source="hrp" 的任务`,
      );
    }
  } else {
    taskId = `task-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  }

  const rawDateVal = firstDefined(raw, ["dateKey", "date_key", "date"]);
  if (rawDateVal !== undefined && typeof rawDateVal !== "string") {
    throw new ConfigError(400, "bad_request", `${p}dateKey 必须是字符串（YYYY-MM-DD、today 或 backlog）`);
  }
  const rawDate = typeof rawDateVal === "string" ? rawDateVal.trim() : "";
  let dateKey: string;
  if (rawDate === "backlog") {
    dateKey = "backlog";
  } else if (!rawDate || rawDate === "today") {
    dateKey = opts.todayKey;
  } else if (isValidCalendarDateKey(rawDate)) {
    dateKey = rawDate;
  } else {
    throw new ConfigError(400, "bad_request", `${p}dateKey "${rawDate}" 不是合法日期（需要 YYYY-MM-DD、today 或 backlog）`);
  }

  const rawSchedVal = firstDefined(raw, ["scheduledTime", "scheduled_time", "time"]);
  if (rawSchedVal !== undefined && typeof rawSchedVal !== "string") {
    throw new ConfigError(400, "bad_request", `${p}scheduledTime 必须是字符串（HH:MM 或 HH:MM-HH:MM）`);
  }
  const scheduledTime = typeof rawSchedVal === "string" ? rawSchedVal.trim() : "";
  if (scheduledTime && !TASK_SCHEDULED_TIME_RE.test(scheduledTime)) {
    throw new ConfigError(400, "bad_request", `${p}scheduledTime "${scheduledTime}" 格式无效（需要 HH:MM 或 HH:MM-HH:MM，如 09:30 或 14:00-15:00）`);
  }

  const rawTriggerAt = firstDefined(raw, ["triggerAt", "trigger_at"]);
  let triggerAt: number | undefined;
  if (rawTriggerAt !== undefined && rawTriggerAt !== null) {
    if (typeof rawTriggerAt === "number") {
      if (!Number.isSafeInteger(rawTriggerAt) || rawTriggerAt <= 0) {
        throw new ConfigError(400, "bad_request", `${p}triggerAt 必须是正整数毫秒时间戳`);
      }
      triggerAt = rawTriggerAt;
    } else if (typeof rawTriggerAt === "string" && rawTriggerAt.trim()) {
      const parsed = Date.parse(rawTriggerAt.trim());
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new ConfigError(400, "bad_request", `${p}triggerAt 不是合法 ISO 时间，例如 2026-12-15T09:30:00${utcOffset(opts.now)}`);
      }
      triggerAt = Math.round(parsed);
    } else {
      throw new ConfigError(400, "bad_request", `${p}triggerAt 必须是毫秒时间戳或 ISO 时间字符串`);
    }
  } else if (scheduledTime && dateKey !== "backlog") {
    const resolved = resolveCalendarWallClockToEpochMs(dateKey, scheduledTime, opts.tz);
    if (resolved === null || !Number.isSafeInteger(resolved) || resolved < 0) {
      throw new ConfigError(
        400,
        "bad_request",
        `${p}排期时间 ${dateKey} ${scheduledTime} 在当前时区（${opts.tz}）无效或超出有效时间戳范围（需 1970-01-01 之后）`,
      );
    }
    triggerAt = resolved;
  }

  if (dateKey === "backlog" && scheduledTime && triggerAt === undefined) {
    throw new ConfigError(400, "bad_request", `${p}待排期（backlog）任务没有具体日期，不能只填 scheduledTime；请指定 YYYY-MM-DD 日期或精确 triggerAt`);
  }

  const hasScheduleTarget = Boolean(triggerAt !== undefined || (dateKey !== "backlog" && scheduledTime));
  const rawWake = firstDefined(raw, ["triggerAssistant", "trigger_assistant", "wake"]);
  if (rawWake !== undefined && typeof rawWake !== "boolean") {
    throw new ConfigError(400, "bad_request", `${p}triggerAssistant / wake 必须是布尔值`);
  }
  const rawExecutorVal = firstDefined(raw, ["executor"]);
  let explicitExecutor: TaskExecutor | undefined;
  if (rawExecutorVal !== undefined) {
    if (typeof rawExecutorVal !== "string" || (rawExecutorVal.trim() !== "human" && rawExecutorVal.trim() !== "assistant")) {
      throw new ConfigError(400, "bad_request", `${p}executor "${String(rawExecutorVal)}" 无效（仅支持 human|assistant）`);
    }
    explicitExecutor = rawExecutorVal.trim() as TaskExecutor;
  }
  const executor: TaskExecutor | undefined = explicitExecutor ?? existing?.executor;
  const triggerAssistant =
    executor === "human"
      ? false
      : typeof rawWake === "boolean"
        ? rawWake
        : hasScheduleTarget;
  if (triggerAssistant && !hasScheduleTarget) {
    throw new ConfigError(400, "bad_request", `${p}开启到点自动唤醒需要指定合法日期+时段（dateKey + scheduledTime）或精确 triggerAt`);
  }

  const rawStatusVal = firstDefined(raw, ["status"]);
  let status: TaskStatus = "todo";
  if (rawStatusVal !== undefined) {
    if (typeof rawStatusVal !== "string" || !VALID_STATUSES.has(rawStatusVal.trim().toLowerCase() as TaskStatus)) {
      throw new ConfigError(400, "bad_request", `${p}status "${String(rawStatusVal)}" 无效（仅支持 todo|doing|review|done）`);
    }
    status = rawStatusVal.trim().toLowerCase() as TaskStatus;
  }

  const rawPriorityVal = firstDefined(raw, ["priority"]);
  let priority: TaskPriority = "p1";
  if (rawPriorityVal !== undefined) {
    if (typeof rawPriorityVal !== "string" || !VALID_PRIORITIES.has(rawPriorityVal.trim().toLowerCase() as TaskPriority)) {
      throw new ConfigError(400, "bad_request", `${p}priority "${String(rawPriorityVal)}" 无效（仅支持 p0|p1|p2）`);
    }
    priority = rawPriorityVal.trim().toLowerCase() as TaskPriority;
  }

  const rawGoal = firstDefined(raw, ["goal"]);
  if (rawGoal !== undefined && typeof rawGoal !== "string") {
    throw new ConfigError(400, "bad_request", `${p}goal 必须是字符串`);
  }
  const goal = typeof rawGoal === "string" && rawGoal.trim() ? cleanMultiline(rawGoal, GOAL_MAX_CHARS) : undefined;

  const rawNotes = firstDefined(raw, ["notes", "note", "description"]);
  if (rawNotes !== undefined && typeof rawNotes !== "string") {
    throw new ConfigError(400, "bad_request", `${p}notes 必须是字符串`);
  }
  const notes = typeof rawNotes === "string" && rawNotes.trim() ? cleanMultiline(rawNotes, NOTES_MAX_CHARS) : undefined;

  const rawSourceRef = firstDefined(raw, ["sourceRef", "source_ref", "ref"]);
  if (rawSourceRef !== undefined && typeof rawSourceRef !== "string") {
    throw new ConfigError(400, "bad_request", `${p}sourceRef 必须是字符串`);
  }
  const sourceRef =
    typeof rawSourceRef === "string" && rawSourceRef.trim()
      ? cleanSingleLine(rawSourceRef, REF_MAX_CHARS)
      : `hrp:${opts.deviceId}`;

  const rawSourceUrl = firstDefined(raw, ["sourceUrl", "source_url", "url"]);
  if (rawSourceUrl !== undefined && typeof rawSourceUrl !== "string") {
    throw new ConfigError(400, "bad_request", `${p}sourceUrl 必须是字符串`);
  }
  let sourceUrl: string | undefined;
  if (typeof rawSourceUrl === "string" && rawSourceUrl.trim()) {
    const trimmedUrl = rawSourceUrl.trim().slice(0, URL_MAX_CHARS);
    if (!/^https?:\/\//i.test(trimmedUrl)) {
      throw new ConfigError(400, "bad_request", `${p}sourceUrl 必须以 http:// 或 https:// 开头`);
    }
    sourceUrl = trimmedUrl;
  }

  const rawSpaceKey = firstDefined(raw, ["spaceKey", "space_key"]);
  if (rawSpaceKey !== undefined && typeof rawSpaceKey !== "string") {
    throw new ConfigError(400, "bad_request", `${p}spaceKey 必须是字符串`);
  }
  const spaceKey = typeof rawSpaceKey === "string" && rawSpaceKey.trim() ? cleanSingleLine(rawSpaceKey, REF_MAX_CHARS) : undefined;

  const rawAssigneeKey = firstDefined(raw, ["assigneeAgentKey", "assignee_agent_key", "assignee"]);
  if (rawAssigneeKey !== undefined && typeof rawAssigneeKey !== "string") {
    throw new ConfigError(400, "bad_request", `${p}assigneeAgentKey 必须是字符串`);
  }
  const assigneeAgentKey =
    typeof rawAssigneeKey === "string" && rawAssigneeKey.trim()
      ? cleanSingleLine(rawAssigneeKey, ASSIGNEE_KEY_MAX_CHARS)
      : undefined;

  const rawAssigneeLabel = firstDefined(raw, ["assigneeLabel", "assignee_label"]);
  if (rawAssigneeLabel !== undefined && typeof rawAssigneeLabel !== "string") {
    throw new ConfigError(400, "bad_request", `${p}assigneeLabel 必须是字符串`);
  }
  const assigneeLabel =
    typeof rawAssigneeLabel === "string" && rawAssigneeLabel.trim()
      ? cleanSingleLine(rawAssigneeLabel, REF_MAX_CHARS)
      : undefined;

  const sameSchedule =
    existing !== null &&
    existing.dateKey === dateKey &&
    (existing.scheduledTime ?? "") === scheduledTime &&
    existing.triggerAt === triggerAt;

  const preservedTrace = existing?.trace
    ? existing.status === "done" && status !== "done" && existing.trace.completionReceipt
      ? (() => {
          const { completionReceipt: _stale, ...rest } = existing.trace;
          return rest;
        })()
      : existing.trace
    : undefined;

  const task: WorkspaceTask = {
    id: taskId,
    title,
    ...(goal ? { goal } : {}),
    ...(notes ? { notes } : {}),
    dateKey,
    ...(scheduledTime ? { scheduledTime } : {}),
    ...(triggerAt !== undefined ? { triggerAt } : {}),
    ...(triggerAssistant
      ? { triggerAssistant: true }
      : (rawWake === false || executor === "human") && hasScheduleTarget
        ? { triggerAssistant: false }
        : {}),
    ...(executor ? { executor } : {}),
    ...(sameSchedule && existing?.lastTriggeredAt !== undefined ? { lastTriggeredAt: existing.lastTriggeredAt } : {}),
    status,
    priority,
    ...(assigneeAgentKey ? { assigneeAgentKey } : {}),
    ...(assigneeLabel ? { assigneeLabel } : {}),
    ...(spaceKey ? { spaceKey } : {}),
    source: "hrp",
    sourceRef,
    ...(sourceUrl ? { sourceUrl } : {}),
    ...(preservedTrace ? { trace: preservedTrace } : {}),
    createdAt: existing?.createdAt ?? opts.now,
    updatedAt: opts.now,
  };
  const approxSize = Buffer.byteLength(
    JSON.stringify({ kind: "task", id: task.id, mutation: "hrp-preflight-000000000000", value: task }),
  );
  if (approxSize > WORKSPACE_LIMITS.bytes) {
    throw new ConfigError(413, "bad_request", `${p}单条日历任务过大`);
  }
  return { task, isUpdate: existing !== null };
}

/**
 * Validates a single-task or batch `{ tasks: [...] }` payload for `POST /v1/host/tasks`.
 * All items are validated before any write occurs (all-or-nothing validation), and `todayKey`
 * is pinned once for the entire batch so midnight transitions never split `"today"` tasks.
 */
export function buildHostTasksFromBody(
  body: unknown,
  opts: {
    now: number;
    deviceId: string;
    existingTask: (id: string) => WorkspaceTask | null;
    tz?: string;
  },
): { isBatch: boolean; dryRun: boolean; tasks: WorkspaceTask[]; createdCount: number; updatedCount: number; todayKey: string; timeZone: string } {
  const tz = opts.tz ?? timeZone();
  if (!isRecord(body)) {
    throw new ConfigError(400, "bad_request", "请求体必须是任务对象或 { tasks: [...] }");
  }
  if ("dryRun" in body && body.dryRun !== undefined && typeof body.dryRun !== "boolean") {
    throw new ConfigError(400, "bad_request", "dryRun 必须是布尔值");
  }
  const dryRun = body.dryRun === true;
  let todayKey = zonedDateKey(opts.now, tz);
  if ("todayKey" in body && body.todayKey !== undefined) {
    if (typeof body.todayKey !== "string" || !isValidCalendarDateKey(body.todayKey.trim())) {
      throw new ConfigError(400, "bad_request", `todayKey "${String(body.todayKey)}" 不是合法日期（需要 YYYY-MM-DD）`);
    }
    todayKey = body.todayKey.trim();
  }

  if ("tasks" in body) {
    if (!Array.isArray(body.tasks)) {
      throw new ConfigError(400, "bad_request", "tasks 必须是数组");
    }
    if (body.tasks.length === 0) {
      throw new ConfigError(400, "bad_request", "tasks 不能为空数组");
    }
    if (body.tasks.length > HOST_TASKS_MAX_BATCH) {
      throw new ConfigError(
        400,
        "bad_request",
        `单次批量最多提交 ${HOST_TASKS_MAX_BATCH} 条任务（当前 ${body.tasks.length} 条），请分批提交`,
      );
    }
    const seenIds = new Set<string>();
    const tasks: WorkspaceTask[] = [];
    let createdCount = 0;
    let updatedCount = 0;
    for (let i = 0; i < body.tasks.length; i += 1) {
      const built = buildOneHostTask(body.tasks[i], {
        now: opts.now + i,
        todayKey,
        deviceId: opts.deviceId,
        existingTask: opts.existingTask,
        tz,
        labelPrefix: `第 ${i + 1} 条任务：`,
      });
      if (seenIds.has(built.task.id)) {
        throw new ConfigError(400, "bad_request", `第 ${i + 1} 条任务：批量请求内存在重复 id "${built.task.id}"`);
      }
      seenIds.add(built.task.id);
      if (built.isUpdate) updatedCount += 1;
      else createdCount += 1;
      tasks.push(built.task);
    }
    return { isBatch: true, dryRun, tasks, createdCount, updatedCount, todayKey, timeZone: tz };
  }

  const single = buildOneHostTask(body, {
    now: opts.now,
    todayKey,
    deviceId: opts.deviceId,
    existingTask: opts.existingTask,
    tz,
    labelPrefix: "",
  });
  return {
    isBatch: false,
    dryRun,
    tasks: [single.task],
    createdCount: single.isUpdate ? 0 : 1,
    updatedCount: single.isUpdate ? 1 : 0,
    todayKey,
    timeZone: tz,
  };
}
