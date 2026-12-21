import type { BoardSync, TaskCard } from "./taskBoardStore";

export const TASK_CONFLICT_KEY_PREFIX = "task:";
export const SOURCE_CONFLICT_KEY_PREFIX = "source:";

export function taskConflictKey(taskId: string): string {
  return taskId.startsWith(TASK_CONFLICT_KEY_PREFIX) ? taskId : `${TASK_CONFLICT_KEY_PREFIX}${taskId}`;
}

export function sourceConflictKey(sourceId: string): string {
  return sourceId.startsWith(SOURCE_CONFLICT_KEY_PREFIX) ? sourceId : `${SOURCE_CONFLICT_KEY_PREFIX}${sourceId}`;
}

export function parseConflictKey(rawKey: string): {
  kind: "task" | "source" | "record";
  id: string;
  rawKey: string;
} {
  if (rawKey.startsWith(TASK_CONFLICT_KEY_PREFIX)) {
    return { kind: "task", id: rawKey.slice(TASK_CONFLICT_KEY_PREFIX.length), rawKey };
  }
  if (rawKey.startsWith(SOURCE_CONFLICT_KEY_PREFIX)) {
    return { kind: "source", id: rawKey.slice(SOURCE_CONFLICT_KEY_PREFIX.length), rawKey };
  }
  return { kind: "record", id: rawKey, rawKey };
}

/**
 * Matches a task's conflict entry in `sync.conflicts`, supporting canonical composite keys
 * (`task:<id>`) emitted by `WorkspaceReplica` while also matching bare `<id>` safely.
 * Returns the exact key stored in `sync.conflicts` so callers pass it verbatim to `resolveBoardConflict`.
 */
export function findTaskConflictKey(taskId: string, conflicts?: readonly string[]): string | undefined {
  if (!conflicts || conflicts.length === 0) return undefined;
  const composite = taskConflictKey(taskId);
  if (conflicts.includes(composite)) return composite;
  if (conflicts.includes(taskId)) return taskId;
  return undefined;
}

export type DetailEditableField = "goal" | "notes" | "executionResult";

export interface DetailFieldValues {
  goal: string;
  notes: string;
  executionResult: string;
}

export interface DetailDraftState {
  taskId: string;
  values: DetailFieldValues;
  base: DetailFieldValues;
  dirty: Record<DetailEditableField, boolean>;
  remoteChanged: Record<DetailEditableField, string | null>;
}

export function readTaskDetailFields(task: Pick<TaskCard, "goal" | "notes" | "trace">): DetailFieldValues {
  return {
    goal: task.goal ?? "",
    notes: task.notes ?? "",
    executionResult: task.trace?.executionResult ?? "",
  };
}

export function createDetailDraft(task: Pick<TaskCard, "id" | "goal" | "notes" | "trace">): DetailDraftState {
  const initial = readTaskDetailFields(task);
  return {
    taskId: task.id,
    values: { ...initial },
    base: { ...initial },
    dirty: { goal: false, notes: false, executionResult: false },
    remoteChanged: { goal: null, notes: null, executionResult: null },
  };
}

export function editDetailDraftField(
  draft: DetailDraftState,
  field: DetailEditableField,
  nextValue: string,
): DetailDraftState {
  const isDirty = nextValue !== draft.base[field];
  return {
    ...draft,
    values: { ...draft.values, [field]: nextValue },
    dirty: { ...draft.dirty, [field]: isDirty },
    remoteChanged: isDirty ? draft.remoteChanged : { ...draft.remoteChanged, [field]: null },
  };
}

/**
 * Reconciles an open Task Detail modal draft when the underlying task updates remotely:
 * - Unedited (non-dirty) fields adopt the latest remote value & advance their base snapshot.
 * - Dirty fields whose remote value also diverged from the original base snapshot flag
 *   `remoteChanged[field]` so saving will NOT silently clobber concurrent same-field edits.
 */
export function reconcileDetailDraftOnRemoteUpdate(
  draft: DetailDraftState,
  remoteTask: Pick<TaskCard, "id" | "goal" | "notes" | "trace">,
): DetailDraftState {
  if (draft.taskId !== remoteTask.id) {
    return createDetailDraft(remoteTask);
  }
  const latest = readTaskDetailFields(remoteTask);
  const nextValues: DetailFieldValues = { ...draft.values };
  const nextBase: DetailFieldValues = { ...draft.base };
  const nextDirty: Record<DetailEditableField, boolean> = { ...draft.dirty };
  const nextRemoteChanged: Record<DetailEditableField, string | null> = { ...draft.remoteChanged };

  const fields: DetailEditableField[] = ["goal", "notes", "executionResult"];
  for (const f of fields) {
    if (!draft.dirty[f]) {
      nextValues[f] = latest[f];
      nextBase[f] = latest[f];
      nextRemoteChanged[f] = null;
    } else if (latest[f] !== draft.base[f]) {
      if (latest[f] === draft.values[f]) {
        // Remote converged to the exact value user typed locally.
        nextBase[f] = latest[f];
        nextDirty[f] = false;
        nextRemoteChanged[f] = null;
      } else {
        nextRemoteChanged[f] = latest[f];
      }
    } else {
      nextRemoteChanged[f] = null;
    }
  }

  return {
    taskId: draft.taskId,
    values: nextValues,
    base: nextBase,
    dirty: nextDirty,
    remoteChanged: nextRemoteChanged,
  };
}

export function adoptRemoteFieldInDraft(
  draft: DetailDraftState,
  field: DetailEditableField,
  remoteTask: Pick<TaskCard, "goal" | "notes" | "trace">,
): DetailDraftState {
  const latest = readTaskDetailFields(remoteTask);
  return {
    ...draft,
    values: { ...draft.values, [field]: latest[field] },
    base: { ...draft.base, [field]: latest[field] },
    dirty: { ...draft.dirty, [field]: false },
    remoteChanged: { ...draft.remoteChanged, [field]: null },
  };
}

export interface DetailSavePlan {
  blockedByConcurrentFields: DetailEditableField[];
  cardPatch: Partial<Pick<TaskCard, "goal" | "notes">>;
  hasCardPatch: boolean;
  executionResultUpdate?: string;
}

/**
 * Computes a minimal, field-scoped save plan from an open Task Detail modal:
 * - Only patches fields the user actually dirtied locally.
 * - Never writes untouched fields (preserving concurrent remote edits to sibling fields).
 * - Blocks silent overwrite of a same-field concurrent remote edit unless `forceOverwrite` is true.
 */
export function computeDetailSavePlan(
  draft: DetailDraftState,
  currentTask: Pick<TaskCard, "goal" | "notes" | "trace">,
  opts?: { forceOverwrite?: boolean },
): DetailSavePlan {
  const latest = readTaskDetailFields(currentTask);
  const blocked: DetailEditableField[] = [];
  const fields: DetailEditableField[] = ["goal", "notes", "executionResult"];

  for (const f of fields) {
    if (!draft.dirty[f]) continue;
    const remoteDiverged = latest[f] !== draft.base[f] && latest[f] !== draft.values[f];
    if (remoteDiverged && !opts?.forceOverwrite) {
      blocked.push(f);
    }
  }

  if (blocked.length > 0) {
    return {
      blockedByConcurrentFields: blocked,
      cardPatch: {},
      hasCardPatch: false,
    };
  }

  const cardPatch: Partial<Pick<TaskCard, "goal" | "notes">> = {};
  let hasCardPatch = false;
  if (draft.dirty.goal) {
    const trimmed = draft.values.goal.trim();
    if (trimmed !== latest.goal.trim()) {
      cardPatch.goal = trimmed || undefined;
      hasCardPatch = true;
    }
  }
  if (draft.dirty.notes) {
    const trimmed = draft.values.notes.trim();
    if (trimmed !== latest.notes.trim()) {
      cardPatch.notes = trimmed || undefined;
      hasCardPatch = true;
    }
  }

  let executionResultUpdate: string | undefined;
  if (draft.dirty.executionResult) {
    const trimmed = draft.values.executionResult.trim();
    if (trimmed !== latest.executionResult.trim()) {
      executionResultUpdate = trimmed;
    }
  }

  return {
    blockedByConcurrentFields: [],
    cardPatch,
    hasCardPatch,
    ...(executionResultUpdate !== undefined ? { executionResultUpdate } : {}),
  };
}

export type BoardSyncBannerKind =
  | "demo"
  | "conflict"
  | "storage_failed"
  | "error"
  | "pending_offline"
  | "pending"
  | "offline"
  | "synced";

export interface BoardSyncBanner {
  kind: BoardSyncBannerKind;
  label: string;
  tone: "mint" | "sky" | "warn" | "danger" | "neutral";
  retryable: boolean;
  detail: string;
}

export type TaskTraceSyncStatus =
  | "conflict"
  | "synced"
  | "demo"
  | "storage_failed"
  | "failed"
  | "pending"
  | "empty";

export interface TaskTraceSyncPresentation {
  status: TaskTraceSyncStatus;
  hasCloudReceipt: boolean;
  hasConflict: boolean;
  hasLocalTrace: boolean;
  cardTitle: string;
  modalHeading: string;
  archivedSessionNote: string;
}

export function deriveBoardSyncBanner(input: {
  sync?: BoardSync;
  online: boolean;
  isDemo: boolean;
}): BoardSyncBanner {
  const { sync, online, isDemo } = input;
  if (isDemo) {
    return {
      kind: "demo",
      label: "演示本地",
      tone: "neutral",
      retryable: false,
      detail: "演示模式仅保存在本机，不会上传云端",
    };
  }
  const conflictCount = sync?.conflicts.length ?? 0;
  if (conflictCount > 0) {
    return {
      kind: "conflict",
      label: `同步冲突 ${conflictCount}`,
      tone: "warn",
      retryable: true,
      detail: "多设备同时修改了同一记录，请选择保留本机或采用云端版本",
    };
  }
  if (sync?.storageFailed) {
    return {
      kind: "storage_failed",
      label: "本机存储失败",
      tone: "danger",
      retryable: true,
      detail: sync.error || "本机缓存写入失败，未上传修改可能在退出后丢失，请点击重试云端同步",
    };
  }
  if (sync?.error) {
    return {
      kind: "error",
      label: "同步失败 · 重试",
      tone: "danger",
      retryable: true,
      detail: sync.error,
    };
  }
  const pending = sync?.pending ?? 0;
  if (pending > 0) {
    if (!online) {
      return {
        kind: "pending_offline",
        label: `待同步 ${pending}（离线）`,
        tone: "warn",
        retryable: true,
        detail: "当前离线，未上传修改已暂存本机，恢复连接后自动同步",
      };
    }
    return {
      kind: "pending",
      label: `待同步 ${pending}`,
      tone: "sky",
      retryable: true,
      detail: "等待云端确认回执，点击可立即重试同步",
    };
  }
  if (!online) {
    return {
      kind: "offline",
      label: "离线",
      tone: "neutral",
      retryable: true,
      detail: "当前未连接云端中继，恢复连接后将自动同步",
    };
  }
  return {
    kind: "synced",
    label: "已云端同步",
    tone: "mint",
    retryable: true,
    detail: "任务与来源已与云端保持同步，点击立即刷新",
  };
}

export function deriveTaskTraceSyncState(input: {
  task: Pick<TaskCard, "id" | "trace"> & { status?: TaskCard["status"] };
  sync?: BoardSync;
  isDemo: boolean;
}): TaskTraceSyncPresentation {
  const { task, sync, isDemo } = input;
  const hasConflict = Boolean(findTaskConflictKey(task.id, sync?.conflicts));
  const hasCloudReceipt = Boolean(task.trace?.cloudSyncedAt);
  const hasLocalTrace = Boolean(
    task.trace &&
      (Boolean(task.trace.executionResult?.trim()) ||
        (task.trace.messages?.length ?? 0) > 0 ||
        Boolean(task.trace.sessionSnapshot) ||
        Boolean(task.status === "done" && task.trace.completionReceipt)),
  );

  if (hasConflict) {
    return {
      status: "conflict",
      hasCloudReceipt,
      hasConflict: true,
      hasLocalTrace,
      cardTitle: "存在云端同步冲突，请点击解决",
      modalHeading: "执行追溯 · 同步冲突",
      archivedSessionNote: "会话已离线/结束 · 本地与云端存在冲突，请先选择保留版本",
    };
  }

  if (isDemo) {
    return {
      status: "demo",
      hasCloudReceipt: false,
      hasConflict: false,
      hasLocalTrace,
      cardTitle: "演示模式本地追溯记录",
      modalHeading: "执行追溯 · 演示本地",
      archivedSessionNote: "会话已离线/结束 · 演示本地快照",
    };
  }

  if (hasCloudReceipt) {
    return {
      status: "synced",
      hasCloudReceipt: true,
      hasConflict: false,
      hasLocalTrace,
      cardTitle: "已收到云端回执，跨设备可追溯",
      modalHeading: "执行追溯 · 已云端同步",
      archivedSessionNote: "会话已离线/结束 · 云端快照仍可追溯",
    };
  }

  if (sync?.storageFailed) {
    return {
      status: "storage_failed",
      hasCloudReceipt: false,
      hasConflict: false,
      hasLocalTrace,
      cardTitle: "本机存储写入失败，尚未同步至云端",
      modalHeading: "执行追溯 · 本机未落盘且未同步",
      archivedSessionNote: "会话已离线/结束 · 本机存储不可用，请重试上传云端",
    };
  }

  if (sync?.error) {
    return {
      status: "failed",
      hasCloudReceipt: false,
      hasConflict: false,
      hasLocalTrace,
      cardTitle: `云端同步失败：${sync.error}`,
      modalHeading: "执行追溯 · 同步失败",
      archivedSessionNote: "会话已离线/结束 · 本地快照尚未同步至云端",
    };
  }

  if ((sync?.pending ?? 0) > 0 || hasLocalTrace) {
    return {
      status: "pending",
      hasCloudReceipt: false,
      hasConflict: false,
      hasLocalTrace,
      cardTitle: "待云端同步（尚未收到服务端回执）",
      modalHeading: "执行追溯 · 待云端同步",
      archivedSessionNote: "会话已离线/结束 · 本地快照待同步至云端",
    };
  }

  return {
    status: "empty",
    hasCloudReceipt: false,
    hasConflict: false,
    hasLocalTrace: false,
    cardTitle: "暂无追溯记录",
    modalHeading: "执行追溯",
    archivedSessionNote: "会话已离线/结束 · 本地快照待同步",
  };
}
