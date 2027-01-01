/**
 * Durable task writeback outcome classifier, read-only lost-ACK verifier,
 * idempotent draft-retry task ID registry, and composer anti-clobber helpers.
 *
 * Strictly free of React/DOM imports so every writeback state transition
 * (`synced`, `local_pending`, `uncertain`, `failed_both`) is directly unit-testable.
 */
import {
  WORKSPACE_PATH,
  type WorkspacePage,
  type WorkspaceRow,
} from "@herdr-pocket/protocol";
import type { TaskCard } from "./taskBoardModel";
import type { TaskPriority } from "@herdr-pocket/protocol";

export type TaskWritebackOutcomeKind =
  | "synced"
  | "local_pending"
  | "uncertain"
  | "failed_both";

export interface WritebackErrorMeta {
  httpStatus?: number;
  code?: string;
  name?: string;
  message?: string;
}

export interface TaskWritebackResult {
  outcome: TaskWritebackOutcomeKind;
  task: TaskCard | null;
  taskId: string;
  localSaved: boolean;
  cloudConfirmed: boolean;
  /** True when POST timed out / dropped its ACK (e.g. 504) and read-only GET confirmed the task landed on Relay. */
  verifiedAfterUncertainAck?: boolean;
  error?: string;
  /** Honest Chinese user-facing status copy (never claims "已添加任务" when unconfirmed or failed). */
  message: string;
  isWarning: boolean;
  /** True when the caller must retain the user's draft in the composer for safe retry. */
  keepDraft: boolean;
}

export interface TaskBoardWritebackAdapter {
  isDemo(): boolean;
  getConnection(): { server: string; token: string; deviceId: string } | null;
  getSessionToken(): object;
  getReplicaCursor(session: object): number;
  inspectTaskEntry(
    taskId: string,
    session: object,
  ): { exists: boolean; dirty: boolean; version: number; savedAt?: number; task: TaskCard | null };
  getLastLocalPersist(): { saved: boolean; error?: string };
  getLastSyncFailure(): WritebackErrorMeta | null;
  syncNow(): Promise<void>;
  readWorkspacePage(server: string, token: string, after: number): Promise<WorkspacePage>;
  reconcileVerifiedRow(row: WorkspaceRow, session: object): TaskCard | null;
  rollbackUnpersistedTask(taskId: string, session: object): boolean;
}

const MAX_VERIFY_PAGES = 16;
const MAX_PENDING_DRAFT_IDS = 32;
const pendingTaskIdsByDraft = new Map<string, string>();

export function extractWritebackErrorMeta(err: unknown): WritebackErrorMeta {
  if (!err || typeof err !== "object") {
    return { message: typeof err === "string" ? err : undefined };
  }
  const rec = err as {
    httpStatus?: unknown;
    status?: unknown;
    code?: unknown;
    name?: unknown;
    message?: unknown;
  };
  const httpStatus =
    typeof rec.httpStatus === "number"
      ? rec.httpStatus
      : typeof rec.status === "number"
        ? rec.status
        : undefined;
  return {
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(typeof rec.code === "string" ? { code: rec.code } : {}),
    ...(typeof rec.name === "string" ? { name: rec.name } : {}),
    ...(typeof rec.message === "string" && rec.message.trim() ? { message: rec.message.trim() } : {}),
  };
}

/**
 * True when a write failure leaves server persistence ambiguous (e.g. HTTP 504/408/502,
 * timeout, abort, or mid-flight network drop where the Relay may have already committed).
 */
export function isAmbiguousWritebackError(err: unknown): boolean {
  const meta = extractWritebackErrorMeta(err);
  if (meta.httpStatus === 408 || meta.httpStatus === 502 || meta.httpStatus === 504) return true;
  if (meta.code === "timeout" || meta.code === "network") return true;
  if (meta.name === "TimeoutError" || meta.name === "AbortError") return true;
  if (meta.httpStatus === undefined && meta.name === "TypeError") return true;
  if (meta.message && /504|gateway timeout|回执超时|timed?\s*out|aborted|network\s*error|failed to fetch/i.test(meta.message)) {
    return true;
  }
  return false;
}

/**
 * Pure late-receipt guard: clears the composer ONLY when the user has neither typed
 * nor modified the draft while the async writeback was in flight.
 */
export function shouldClearComposerAfterWriteback(input: {
  keepDraft: boolean;
  submittedEditSeq: number;
  currentEditSeq: number;
  submittedRaw: string;
  currentRaw: string;
  sameSession?: boolean;
}): boolean {
  if (input.keepDraft) return false;
  if (input.sameSession === false) return false;
  return input.currentEditSeq === input.submittedEditSeq && input.currentRaw === input.submittedRaw;
}

/**
 * Returns a deterministic pending `taskId` for a failed/uncertain draft so retrying
 * the same draft reuses the exact same identity and cannot create duplicate tasks.
 */
export function resolvePendingTaskIdForDraft(
  scopeKey: string,
  draftKey: string,
  makeId: () => string,
): string {
  const key = `${scopeKey}\0${draftKey.trim()}`;
  const existing = pendingTaskIdsByDraft.get(key);
  if (existing) return existing;
  const fresh = makeId();
  pendingTaskIdsByDraft.set(key, fresh);
  while (pendingTaskIdsByDraft.size > MAX_PENDING_DRAFT_IDS) {
    const oldest = pendingTaskIdsByDraft.keys().next().value;
    if (oldest === undefined) break;
    pendingTaskIdsByDraft.delete(oldest);
  }
  return fresh;
}

export function clearPendingTaskIdForDraft(scopeKey: string, draftKey: string): void {
  pendingTaskIdsByDraft.delete(`${scopeKey}\0${draftKey.trim()}`);
}

export function clearAllPendingDraftTaskIds(): void {
  pendingTaskIdsByDraft.clear();
}

export function buildTaskWritebackResult(input: {
  outcome: TaskWritebackOutcomeKind;
  task: TaskCard | null;
  taskId: string;
  title: string;
  localSaved: boolean;
  cloudConfirmed: boolean;
  verifiedAfterUncertainAck?: boolean;
  preferTodayLabel?: boolean;
  isToday?: boolean;
  error?: string;
}): TaskWritebackResult {
  const title = input.title.trim();
  if (input.outcome === "synced") {
    if (input.verifiedAfterUncertainAck) {
      return {
        outcome: "synced",
        task: input.task,
        taskId: input.taskId,
        localSaved: input.localSaved,
        cloudConfirmed: true,
        verifiedAfterUncertainAck: true,
        message: `云端回执超时，已核对确认同步：${title}`,
        isWarning: false,
        keepDraft: false,
      };
    }
    if (!input.localSaved) {
      return {
        outcome: "synced",
        task: input.task,
        taskId: input.taskId,
        localSaved: false,
        cloudConfirmed: true,
        message: `已同步到云端（本地存储已满）：${title}`,
        isWarning: false,
        keepDraft: false,
      };
    }
    return {
      outcome: "synced",
      task: input.task,
      taskId: input.taskId,
      localSaved: true,
      cloudConfirmed: true,
      message: input.preferTodayLabel && input.isToday ? "已添加到今日任务" : `已添加任务：${title}`,
      isWarning: false,
      keepDraft: false,
    };
  }

  if (input.outcome === "local_pending") {
    return {
      outcome: "local_pending",
      task: input.task,
      taskId: input.taskId,
      localSaved: true,
      cloudConfirmed: false,
      ...(input.error ? { error: input.error } : {}),
      message: `已暂存本地，待联网同步：${title}`,
      isWarning: true,
      keepDraft: false,
    };
  }

  if (input.outcome === "uncertain") {
    if (input.localSaved) {
      return {
        outcome: "uncertain",
        task: input.task,
        taskId: input.taskId,
        localSaved: true,
        cloudConfirmed: false,
        ...(input.error ? { error: input.error } : {}),
        message: `云端回执未确认，已暂存本地等待核对同步：${title}`,
        isWarning: true,
        keepDraft: false,
      };
    }
    return {
      outcome: "uncertain",
      task: null,
      taskId: input.taskId,
      localSaved: false,
      cloudConfirmed: false,
      ...(input.error ? { error: input.error } : {}),
      message: "云端回执未确认且本地存储已满，已保留草稿，请先核对后再试",
      isWarning: true,
      keepDraft: true,
    };
  }

  return {
    outcome: "failed_both",
    task: null,
    taskId: input.taskId,
    localSaved: false,
    cloudConfirmed: false,
    ...(input.error ? { error: input.error } : {}),
    message: "任务未保存：本地存储已满且云端暂不可达，已保留草稿，请稍后重试",
    isWarning: true,
    keepDraft: true,
  };
}

async function verifyTaskLandedOnCloudReadOnly(
  adapter: TaskBoardWritebackAdapter,
  taskId: string,
  session: object,
): Promise<TaskCard | null> {
  const conn = adapter.getConnection();
  if (!conn || adapter.getSessionToken() !== session) return null;
  let cursor = adapter.getReplicaCursor(session);
  let matched: WorkspaceRow | null = null;
  try {
    for (let i = 0; i < MAX_VERIFY_PAGES; i += 1) {
      const page = await adapter.readWorkspacePage(conn.server, conn.token, cursor);
      if (adapter.getSessionToken() !== session || !Array.isArray(page?.rows)) return null;
      for (const row of page.rows) {
        if (row.version > cursor) cursor = row.version;
        if (row.kind === "task" && row.id === taskId && row.value) {
          matched = row;
        }
      }
      if (!page.more || page.rows.length === 0) break;
    }
    if (matched && adapter.getSessionToken() === session) {
      return adapter.reconcileVerifiedRow(matched, session);
    }
  } catch {
    // Read-only probe could not reach Relay; remain uncertain without retrying POST.
  }
  return null;
}

/**
 * Executes a durable task creation against localStorage + Relay workspace sync,
 * returning one of 4 honest outcomes (`synced`, `local_pending`, `uncertain`, `failed_both`)
 * and rolling back phantom in-memory rows whenever both local and cloud persistence fail.
 */
export async function executeDurableTaskCreate(
  adapter: TaskBoardWritebackAdapter,
  createLocalCard: () => TaskCard,
  opts?: { preferTodayLabel?: boolean; todayKey?: string },
): Promise<TaskWritebackResult> {
  const session = adapter.getSessionToken();
  const isDemo = adapter.isDemo();
  const card = createLocalCard();
  const initialLocal = adapter.getLastLocalPersist();
  const isToday = opts?.todayKey ? card.dateKey === opts.todayKey : false;

  if (isDemo) {
    return buildTaskWritebackResult({
      outcome: "synced",
      task: card,
      taskId: card.id,
      title: card.title,
      localSaved: true,
      cloudConfirmed: true,
      preferTodayLabel: opts?.preferTodayLabel,
      isToday,
    });
  }

  const conn = adapter.getConnection();
  if (!conn) {
    if (initialLocal.saved) {
      return buildTaskWritebackResult({
        outcome: "local_pending",
        task: card,
        taskId: card.id,
        title: card.title,
        localSaved: true,
        cloudConfirmed: false,
        error: "尚未连接服务器",
      });
    }
    adapter.rollbackUnpersistedTask(card.id, session);
    return buildTaskWritebackResult({
      outcome: "failed_both",
      task: null,
      taskId: card.id,
      title: card.title,
      localSaved: false,
      cloudConfirmed: false,
      error: initialLocal.error || "本地存储不可用且尚未连接服务器",
    });
  }

  await adapter.syncNow();
  if (adapter.getSessionToken() !== session) {
    return buildTaskWritebackResult({
      outcome: "uncertain",
      task: null,
      taskId: card.id,
      title: card.title,
      localSaved: initialLocal.saved,
      cloudConfirmed: false,
      error: "连接已切换",
    });
  }

  const entry = adapter.inspectTaskEntry(card.id, session);
  const cloudConfirmed = Boolean(entry.exists && !entry.dirty && entry.version > 0 && entry.savedAt && entry.task);
  const latestLocal = adapter.getLastLocalPersist();
  const localSaved = initialLocal.saved || latestLocal.saved;

  if (cloudConfirmed) {
    return buildTaskWritebackResult({
      outcome: "synced",
      task: entry.task,
      taskId: card.id,
      title: card.title,
      localSaved,
      cloudConfirmed: true,
      preferTodayLabel: opts?.preferTodayLabel,
      isToday,
    });
  }

  const failure = adapter.getLastSyncFailure();
  if (isAmbiguousWritebackError(failure)) {
    const verified = await verifyTaskLandedOnCloudReadOnly(adapter, card.id, session);
    if (verified) {
      return buildTaskWritebackResult({
        outcome: "synced",
        task: verified,
        taskId: card.id,
        title: card.title,
        localSaved: localSaved || adapter.getLastLocalPersist().saved,
        cloudConfirmed: true,
        verifiedAfterUncertainAck: true,
        preferTodayLabel: opts?.preferTodayLabel,
        isToday,
      });
    }
    if (!localSaved) {
      adapter.rollbackUnpersistedTask(card.id, session);
    }
    return buildTaskWritebackResult({
      outcome: "uncertain",
      task: localSaved ? entry.task ?? card : null,
      taskId: card.id,
      title: card.title,
      localSaved,
      cloudConfirmed: false,
      error: failure?.message || "云端回执超时",
    });
  }

  if (localSaved) {
    return buildTaskWritebackResult({
      outcome: "local_pending",
      task: entry.task ?? card,
      taskId: card.id,
      title: card.title,
      localSaved: true,
      cloudConfirmed: false,
      error: failure?.message || "云端暂时不可达",
    });
  }

  adapter.rollbackUnpersistedTask(card.id, session);
  return buildTaskWritebackResult({
    outcome: "failed_both",
    task: null,
    taskId: card.id,
    title: card.title,
    localSaved: false,
    cloudConfirmed: false,
    error: failure?.message || initialLocal.error || "本地存储已满且云端暂不可达",
  });
}

export interface SubmitQuickTaskDurableParams {
  scopeKey: string;
  submittedRaw: string;
  title: string;
  dateKey: string;
  priority: TaskPriority;
  assignee?: { assigneeAgentKey: string; assigneeLabel: string };
  preferTodayLabel?: boolean;
  submittedEditSeq: number;
  getCurrentEditSeq: () => number;
  getCurrentRaw: () => string;
  isSameSession: () => boolean;
  clearComposer: () => void;
  toast: (msg: string, isError?: boolean) => void;
  createDurable: (input: {
    id: string;
    title: string;
    dateKey: string;
    priority: TaskPriority;
    assigneeAgentKey?: string;
    assigneeLabel?: string;
    preferTodayLabel?: boolean;
  }) => Promise<TaskWritebackResult>;
  makeId?: () => string;
  onAgentNotice?: (res: TaskWritebackResult) => void;
}

function defaultQuickTaskId(): string {
  return `task-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * Shared durable quick-task submission flow for AssistantView (direct chat, main chat send,
 * and "记任务" chip): waits for real local/cloud outcome before clearing the composer,
 * preserves any newly typed text on late receipt, and reuses deterministic task IDs on retry.
 */
export async function submitAssistantQuickTaskDurable(
  params: SubmitQuickTaskDurableParams,
): Promise<TaskWritebackResult> {
  const draftKey = `${params.dateKey}|${params.priority}|${params.title.trim()}`;
  const taskId = resolvePendingTaskIdForDraft(params.scopeKey, draftKey, params.makeId ?? defaultQuickTaskId);
  const res = await params.createDurable({
    id: taskId,
    title: params.title,
    dateKey: params.dateKey,
    priority: params.priority,
    ...(params.assignee ?? {}),
    preferTodayLabel: params.preferTodayLabel,
  });

  if (res.outcome === "synced" || res.outcome === "local_pending") {
    clearPendingTaskIdForDraft(params.scopeKey, draftKey);
  }

  if (
    shouldClearComposerAfterWriteback({
      keepDraft: res.keepDraft,
      submittedEditSeq: params.submittedEditSeq,
      currentEditSeq: params.getCurrentEditSeq(),
      submittedRaw: params.submittedRaw,
      currentRaw: params.getCurrentRaw(),
      sameSession: params.isSameSession(),
    })
  ) {
    params.clearComposer();
  }

  if (params.isSameSession()) {
    params.toast(res.message, res.isWarning);
    if (params.onAgentNotice && (res.outcome === "synced" || res.outcome === "local_pending")) {
      params.onAgentNotice(res);
    }
  }
  return res;
}

export { WORKSPACE_PATH };
