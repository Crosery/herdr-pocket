import {
  computeTaskTriggerAt,
  evaluateDetailScheduleDraft,
  hasValidScheduledTimeOrder,
  resolveRetypedWakePreference,
  type TaskCard,
  type TaskExecutionTrace,
  type TaskExecutor,
  type TaskPriority,
  type TaskStatus,
} from "./taskBoardStore";
import { resolveTaskExecutor } from "../components/taskboard/taskCalendarFilter";
import {
  adoptRemoteFieldInDraft,
  computeDetailSavePlan,
  createDetailDraft,
  editDetailDraftField,
  reconcileDetailDraftOnRemoteUpdate,
  type DetailDraftState,
  type DetailEditableField,
} from "./taskSyncUi";

export type DetailPropField =
  | "title"
  | "status"
  | "priority"
  | "executor"
  | "dateKey"
  | "scheduledTime"
  | "triggerAssistant";

export type DetailAnyField = DetailPropField | DetailEditableField;

export interface DetailPropValues {
  title: string;
  status: TaskStatus;
  priority: TaskPriority;
  executor: TaskExecutor;
  dateKey: string;
  scheduledTime: string;
  triggerAssistant: boolean;
}

export interface DetailTransactionState {
  taskId: string;
  /** Backwards-compatible text draft (`goal`, `notes`, `executionResult`). */
  textDraft: DetailDraftState;
  /** Staged property values (`title`, `status`, `priority`, `executor`, `dateKey`, `scheduledTime`, `triggerAssistant`). */
  props: DetailPropValues;
  /** Base snapshot of property values when opened / last saved / last reconciled. */
  baseProps: DetailPropValues;
  /** Per-property dirty flags so untouched properties follow remote updates and dirty properties never get clobbered. */
  dirtyProps: Record<DetailPropField, boolean>;
  /** Concurrent remote updates detected on dirty property fields. */
  remoteChangedProps: Partial<Record<DetailPropField, string | boolean>>;
  /** Local UI state for schedule toggle & wake preference across clear/retype. */
  rangeEnabled: boolean;
  wakePref: boolean | null;
  /** Monotonic edit sequence incremented on every user edit (used for rebase-after-save). */
  editSeq: number;
}

const DEFAULT_START_TIME = "09:30";
const ALL_PROP_FIELDS: readonly DetailPropField[] = [
  "title",
  "status",
  "priority",
  "executor",
  "dateKey",
  "scheduledTime",
  "triggerAssistant",
] as const;

export function readDetailPropValues(task: TaskCard): DetailPropValues {
  const executor = resolveTaskExecutor(task);
  const scheduledTime = task.scheduledTime ?? "";
  const triggerAssistant = executor === "assistant" && Boolean(task.triggerAssistant);
  return {
    title: task.title,
    status: task.status,
    priority: task.priority,
    executor,
    dateKey: task.dateKey,
    scheduledTime,
    triggerAssistant,
  };
}

export function createDetailTransaction(task: TaskCard): DetailTransactionState {
  const props = readDetailPropValues(task);
  return {
    taskId: task.id,
    textDraft: createDetailDraft(task),
    props: { ...props },
    baseProps: { ...props },
    dirtyProps: {
      title: false,
      status: false,
      priority: false,
      executor: false,
      dateKey: false,
      scheduledTime: false,
      triggerAssistant: false,
    },
    remoteChangedProps: {},
    rangeEnabled: Boolean(props.scheduledTime.trim()),
    wakePref: typeof task.triggerAssistant === "boolean" ? task.triggerAssistant : null,
    editSeq: 0,
  };
}

function recomputePropDirty(
  nextProps: DetailPropValues,
  baseProps: DetailPropValues,
  prevRemote: Partial<Record<DetailPropField, string | boolean>>,
): {
  dirtyProps: Record<DetailPropField, boolean>;
  remoteChangedProps: Partial<Record<DetailPropField, string | boolean>>;
} {
  const dirtyProps = {} as Record<DetailPropField, boolean>;
  const remoteChangedProps: Partial<Record<DetailPropField, string | boolean>> = {};
  for (const f of ALL_PROP_FIELDS) {
    const isDirty = nextProps[f] !== baseProps[f];
    dirtyProps[f] = isDirty;
    if (isDirty && prevRemote[f] !== undefined) {
      remoteChangedProps[f] = prevRemote[f];
    }
  }
  return { dirtyProps, remoteChangedProps };
}

export function editDetailTxTextField(
  tx: DetailTransactionState,
  field: DetailEditableField,
  value: string,
): DetailTransactionState {
  return {
    ...tx,
    textDraft: editDetailDraftField(tx.textDraft, field, value),
    editSeq: tx.editSeq + 1,
  };
}

export function stageDetailTxProps(
  tx: DetailTransactionState,
  patch: Partial<DetailPropValues>,
  opts?: { rangeEnabled?: boolean; wakePref?: boolean | null },
): DetailTransactionState {
  const nextProps: DetailPropValues = { ...tx.props, ...patch };
  if (patch.dateKey === "backlog") {
    nextProps.scheduledTime = "";
    nextProps.triggerAssistant = false;
  }
  const { dirtyProps, remoteChangedProps } = recomputePropDirty(
    nextProps,
    tx.baseProps,
    tx.remoteChangedProps,
  );
  return {
    ...tx,
    props: nextProps,
    dirtyProps,
    remoteChangedProps,
    rangeEnabled:
      opts?.rangeEnabled !== undefined
        ? opts.rangeEnabled
        : patch.dateKey === "backlog"
          ? false
          : tx.rangeEnabled,
    wakePref: opts?.wakePref !== undefined ? opts.wakePref : tx.wakePref,
    editSeq: tx.editSeq + 1,
  };
}

/**
 * Stages switching executor (`human` <-> `assistant`) inside the local transaction draft
 * with ZERO immediate store/DB writes.
 */
export function stageDetailTxExecutor(
  tx: DetailTransactionState,
  nextExec: TaskExecutor,
): { tx: DetailTransactionState; feedback: string } {
  if (nextExec === "human") {
    return {
      tx: stageDetailTxProps(
        tx,
        { executor: "human", triggerAssistant: false },
        { wakePref: false },
      ),
      feedback: "已暂存切换为「我来做」（保存后生效）",
    };
  }
  if (tx.props.dateKey === "backlog") {
    return {
      tx: stageDetailTxProps(
        tx,
        { executor: "assistant", triggerAssistant: false },
        { wakePref: true },
      ),
      feedback: "已暂存为「助理自动做」，请补充排期日期与执行时间",
    };
  }
  const nextTime = tx.props.scheduledTime.trim() || DEFAULT_START_TIME;
  if (!hasValidScheduledTimeOrder(nextTime) || computeTaskTriggerAt(tx.props.dateKey, nextTime) === undefined) {
    return {
      tx: stageDetailTxProps(
        tx,
        { executor: "assistant", triggerAssistant: false },
        { wakePref: true },
      ),
      feedback: "已暂存为「助理自动做」，请先设置有效执行时间",
    };
  }
  return {
    tx: stageDetailTxProps(
      tx,
      { executor: "assistant", scheduledTime: nextTime, triggerAssistant: true },
      { rangeEnabled: true, wakePref: true },
    ),
    feedback: "已暂存为「助理自动做」（保存后生效）",
  };
}

/**
 * Stages schedule time edits inside the local transaction draft with ZERO immediate DB writes.
 * Preserves `human` ownership when editing time on a human task (P0-3 compatibility).
 */
export function stageDetailTxSchedule(
  tx: DetailTransactionState,
  rawTime: string,
  opts?: { rangeEnabled?: boolean },
): { tx: DetailTransactionState; warning?: string } {
  const trimmed = rawTime.trim();
  const nextRangeEnabled = opts?.rangeEnabled !== undefined ? opts.rangeEnabled : tx.rangeEnabled;
  if (!trimmed) {
    return {
      tx: stageDetailTxProps(
        tx,
        { scheduledTime: "", triggerAssistant: false },
        { rangeEnabled: nextRangeEnabled },
      ),
    };
  }
  let warning: string | undefined;
  let nextTrigger = tx.props.triggerAssistant;
  if (hasValidScheduledTimeOrder(trimmed)) {
    if (tx.props.dateKey === "backlog") {
      warning = "待排期任务没有具体日期，请先选择具体排期日期";
      nextTrigger = false;
    } else if (computeTaskTriggerAt(tx.props.dateKey, trimmed) === undefined) {
      warning = "该时段在当前时区不存在（如夏令时跳变空窗），请调整时间";
      nextTrigger = false;
    } else if (tx.props.executor === "assistant") {
      nextTrigger = resolveRetypedWakePreference(tx.wakePref, tx.props.triggerAssistant);
    } else {
      nextTrigger = false;
    }
  }
  return {
    tx: stageDetailTxProps(
      tx,
      { scheduledTime: rawTime, triggerAssistant: nextTrigger },
      { rangeEnabled: nextRangeEnabled },
    ),
    ...(warning ? { warning } : {}),
  };
}

/**
 * Reconciles an open detail transaction when the underlying task updates remotely:
 * - Clean fields adopt the latest remote value smoothly.
 * - Dirty fields (including actively typed title / custom schedule) are NEVER clobbered;
 *   concurrent remote divergence is flagged cleanly in `remoteChangedProps` / `textDraft.remoteChanged`.
 */
export function reconcileDetailTransactionOnRemoteUpdate(
  tx: DetailTransactionState,
  remoteTask: TaskCard,
  reconcileTextDraft: typeof reconcileDetailDraftOnRemoteUpdate = reconcileDetailDraftOnRemoteUpdate,
): DetailTransactionState {
  if (tx.taskId !== remoteTask.id) {
    return createDetailTransaction(remoteTask);
  }
  const nextTextDraft = reconcileTextDraft(tx.textDraft, remoteTask);
  const latest = readDetailPropValues(remoteTask);
  const nextProps: DetailPropValues = { ...tx.props };
  const nextBase: DetailPropValues = { ...tx.baseProps };
  const nextDirty: Record<DetailPropField, boolean> = { ...tx.dirtyProps };
  const nextRemote: Partial<Record<DetailPropField, string | boolean>> = {};

  for (const f of ALL_PROP_FIELDS) {
    if (!tx.dirtyProps[f]) {
      (nextProps as unknown as Record<string, unknown>)[f] = latest[f];
      (nextBase as unknown as Record<string, unknown>)[f] = latest[f];
    } else if (latest[f] !== tx.baseProps[f]) {
      if (latest[f] === tx.props[f]) {
        (nextBase as unknown as Record<string, unknown>)[f] = latest[f];
        nextDirty[f] = false;
      } else {
        nextRemote[f] = latest[f];
      }
    }
  }

  return {
    ...tx,
    textDraft: nextTextDraft,
    props: nextProps,
    baseProps: nextBase,
    dirtyProps: nextDirty,
    remoteChangedProps: nextRemote,
    rangeEnabled: tx.dirtyProps.scheduledTime ? tx.rangeEnabled : Boolean(latest.scheduledTime.trim()),
  };
}

export function adoptRemoteFieldInTransaction(
  tx: DetailTransactionState,
  field: DetailEditableField,
  remoteTask: TaskCard,
): DetailTransactionState {
  return {
    ...tx,
    textDraft: adoptRemoteFieldInDraft(tx.textDraft, field, remoteTask),
    editSeq: tx.editSeq + 1,
  };
}

/** Adopts remote values for all property fields that diverged while dirty locally. */
export function adoptAllRemotePropsInTransaction(
  tx: DetailTransactionState,
  remoteTask: TaskCard,
): DetailTransactionState {
  if (tx.taskId !== remoteTask.id) return createDetailTransaction(remoteTask);
  const latest = readDetailPropValues(remoteTask);
  const nextProps: DetailPropValues = { ...tx.props };
  const nextBase: DetailPropValues = { ...tx.baseProps };
  const nextDirty: Record<DetailPropField, boolean> = { ...tx.dirtyProps };
  for (const f of ALL_PROP_FIELDS) {
    if (tx.remoteChangedProps[f] !== undefined) {
      (nextProps as unknown as Record<string, unknown>)[f] = latest[f];
      (nextBase as unknown as Record<string, unknown>)[f] = latest[f];
      nextDirty[f] = false;
    }
  }
  return {
    ...tx,
    props: nextProps,
    baseProps: nextBase,
    dirtyProps: nextDirty,
    remoteChangedProps: {},
    rangeEnabled: nextDirty.scheduledTime ? tx.rangeEnabled : Boolean(latest.scheduledTime.trim()),
    editSeq: tx.editSeq + 1,
  };
}

export function listRemotePropConflictLabels(tx: DetailTransactionState | null): string[] {
  if (!tx) return [];
  const out: string[] = [];
  for (const f of ALL_PROP_FIELDS) {
    if (tx.remoteChangedProps[f] !== undefined) out.push(FIELD_LABEL[f]);
  }
  return out;
}

export function hasDirtyTextOrTitle(tx: DetailTransactionState | null): boolean {
  if (!tx) return false;
  return Boolean(
    tx.dirtyProps.title ||
      tx.textDraft.dirty.goal ||
      tx.textDraft.dirty.notes ||
      tx.textDraft.dirty.executionResult,
  );
}

export function hasDirtyPropertyFields(tx: DetailTransactionState | null): boolean {
  if (!tx) return false;
  return ALL_PROP_FIELDS.some((f) => tx.dirtyProps[f]);
}

export function hasAnyDirtyDetailChanges(tx: DetailTransactionState | null): boolean {
  if (!tx) return false;
  return hasDirtyPropertyFields(tx) || hasDirtyTextOrTitle(tx);
}

export function listConcurrentTransactionFields(tx: DetailTransactionState | null): DetailAnyField[] {
  if (!tx) return [];
  const out: DetailAnyField[] = [];
  for (const f of ALL_PROP_FIELDS) {
    if (tx.remoteChangedProps[f] !== undefined) out.push(f);
  }
  for (const f of ["goal", "notes", "executionResult"] as const) {
    if (tx.textDraft.remoteChanged[f] !== null) out.push(f);
  }
  return out;
}

/** Projects the live preview `TaskCard` inside the drawer from `(storedTask, tx)` without mutating the store. */
export function projectDetailDisplayTask(task: TaskCard, tx: DetailTransactionState): TaskCard {
  if (tx.taskId !== task.id) return task;
  const trimmedSched = tx.props.scheduledTime.trim();
  const nextTrace =
    task.status === "done" && tx.props.status !== "done" && task.trace?.completionReceipt
      ? (() => {
          const { completionReceipt: _drop, ...rest } = task.trace;
          return rest;
        })()
      : task.trace;
  return {
    ...task,
    title: tx.props.title,
    status: tx.props.status,
    priority: tx.props.priority,
    executor: tx.props.executor,
    dateKey: tx.props.dateKey,
    ...(trimmedSched ? { scheduledTime: trimmedSched } : { scheduledTime: undefined }),
    triggerAssistant: tx.props.executor === "assistant" && tx.props.triggerAssistant,
    ...(nextTrace ? { trace: nextTrace } : {}),
  };
}

export type AtomicDetailCommitPlan =
  | {
      ok: false;
      reason: "empty_title" | "invalid_schedule" | "concurrent_conflict";
      message: string;
      blockedFields?: DetailAnyField[];
    }
  | {
      ok: true;
      hasChanges: boolean;
      atomicPatch: Partial<Omit<TaskCard, "id" | "createdAt">>;
      submittedProps: DetailPropValues;
      submittedText: DetailDraftState["values"];
    };

const FIELD_LABEL: Record<DetailAnyField, string> = {
  title: "标题",
  status: "状态",
  priority: "优先级",
  executor: "执行方",
  dateKey: "排期日期",
  scheduledTime: "触发时段",
  triggerAssistant: "自动唤醒",
  goal: "完成目标",
  notes: "详细说明",
  executionResult: "AI 执行结果",
};

/**
 * Computes ONE single atomic `updateTaskCard` patch covering all 10 editable fields
 * (including `trace.executionResult` so saving NEVER splits into two separate store writes).
 */
export function buildAtomicDetailCommitPlan(
  tx: DetailTransactionState,
  currentTask: TaskCard,
  opts?: { forceOverwrite?: boolean; computeTextPlan?: typeof computeDetailSavePlan },
): AtomicDetailCommitPlan {
  const force = Boolean(opts?.forceOverwrite);
  const runTextPlan = opts?.computeTextPlan ?? computeDetailSavePlan;

  // 1. Validate title when modified
  const trimmedTitle = tx.props.title.trim();
  if (tx.dirtyProps.title && !trimmedTitle) {
    return { ok: false, reason: "empty_title", message: "任务标题不能为空" };
  }

  // 2. Validate schedule when schedule/date/executor/wake touched or draft time non-empty
  const scheduleTouched =
    tx.dirtyProps.scheduledTime ||
    tx.dirtyProps.dateKey ||
    tx.dirtyProps.executor ||
    tx.dirtyProps.triggerAssistant;
  if (scheduleTouched) {
    const schedState = evaluateDetailScheduleDraft({
      dateKey: tx.props.dateKey,
      draftTime: tx.props.scheduledTime,
      triggerAssistant: tx.props.executor === "assistant" && tx.props.triggerAssistant,
    });
    if (schedState.isInvalid) {
      return {
        ok: false,
        reason: "invalid_schedule",
        message: `触发时段「${tx.props.scheduledTime.trim()}」无效：${schedState.helperText}`,
      };
    }
  }

  // 3. Check concurrent same-field remote conflicts across BOTH properties and text fields
  const latestProps = readDetailPropValues(currentTask);
  const textPlan = runTextPlan(tx.textDraft, currentTask, { forceOverwrite: force });
  const blocked: DetailAnyField[] = [];
  if (!force) {
    for (const f of ALL_PROP_FIELDS) {
      if (!tx.dirtyProps[f]) continue;
      if (latestProps[f] !== tx.baseProps[f] && latestProps[f] !== tx.props[f]) {
        blocked.push(f);
      }
    }
    blocked.push(...textPlan.blockedByConcurrentFields);
  }
  if (blocked.length > 0) {
    const names = blocked.map((f) => FIELD_LABEL[f]).join("、");
    return {
      ok: false,
      reason: "concurrent_conflict",
      message: `「${names}」已被另一设备更新，请先选择采用云端值或确认覆盖保存`,
      blockedFields: blocked,
    };
  }

  // 4. Assemble ONE single atomic patch
  const atomicPatch: Partial<Omit<TaskCard, "id" | "createdAt">> = {};
  let hasChanges = false;

  if (tx.dirtyProps.title && trimmedTitle !== currentTask.title) {
    atomicPatch.title = trimmedTitle;
    hasChanges = true;
  }
  if (tx.dirtyProps.status && tx.props.status !== currentTask.status) {
    atomicPatch.status = tx.props.status;
    hasChanges = true;
  }
  if (tx.dirtyProps.priority && tx.props.priority !== currentTask.priority) {
    atomicPatch.priority = tx.props.priority;
    hasChanges = true;
  }
  if (tx.dirtyProps.dateKey && tx.props.dateKey !== currentTask.dateKey) {
    atomicPatch.dateKey = tx.props.dateKey;
    hasChanges = true;
  }
  if (tx.dirtyProps.scheduledTime && tx.props.scheduledTime.trim() !== (currentTask.scheduledTime ?? "")) {
    atomicPatch.scheduledTime = tx.props.scheduledTime.trim();
    hasChanges = true;
  }
  if (tx.dirtyProps.executor) {
    atomicPatch.executor = tx.props.executor;
    hasChanges = true;
  }
  if (tx.dirtyProps.triggerAssistant || tx.dirtyProps.executor) {
    const wantWake = tx.props.executor === "assistant" && tx.props.triggerAssistant;
    if (Boolean(currentTask.triggerAssistant) !== wantWake || tx.dirtyProps.executor) {
      atomicPatch.triggerAssistant = wantWake;
      hasChanges = true;
    }
  }
  if (textPlan.hasCardPatch) {
    Object.assign(atomicPatch, textPlan.cardPatch);
    hasChanges = true;
  }
  if (textPlan.executionResultUpdate !== undefined) {
    const prevTrace = currentTask.trace;
    const trimmedResult = textPlan.executionResultUpdate.trim();
    const nextTrace: TaskExecutionTrace = {
      ...(prevTrace?.sessionSnapshot ? { sessionSnapshot: prevTrace.sessionSnapshot } : {}),
      messages: [...(prevTrace?.messages ?? [])],
      ...(trimmedResult ? { executionResult: trimmedResult } : {}),
      ...(prevTrace?.completionReceipt && (atomicPatch.status ?? currentTask.status) === "done"
        ? { completionReceipt: prevTrace.completionReceipt }
        : {}),
    };
    atomicPatch.trace = nextTrace;
    hasChanges = true;
  }

  return {
    ok: true,
    hasChanges,
    atomicPatch,
    submittedProps: { ...tx.props },
    submittedText: { ...tx.textDraft.values },
  };
}

/**
 * Rebases transaction state after a successful atomic save WITHOUT swallowing any edits
 * the user continued typing while saving was in flight.
 */
export function rebaseDetailTransactionAfterSave(
  currentTx: DetailTransactionState,
  savedTask: TaskCard,
  submittedProps: DetailPropValues,
  submittedText: DetailDraftState["values"],
): DetailTransactionState {
  if (currentTx.taskId !== savedTask.id) {
    return createDetailTransaction(savedTask);
  }
  const savedProps = readDetailPropValues(savedTask);
  const nextProps: DetailPropValues = { ...currentTx.props };
  const nextDirtyProps = {} as Record<DetailPropField, boolean>;
  for (const f of ALL_PROP_FIELDS) {
    if (currentTx.props[f] === submittedProps[f]) {
      (nextProps as unknown as Record<string, unknown>)[f] = savedProps[f];
      nextDirtyProps[f] = false;
    } else {
      // User modified this property while save was in flight: preserve their newer value!
      nextDirtyProps[f] = nextProps[f] !== savedProps[f];
    }
  }

  let nextTextDraft = createDetailDraft(savedTask);
  for (const f of ["goal", "notes", "executionResult"] as const) {
    if (currentTx.textDraft.values[f] !== submittedText[f]) {
      // User continued typing while save was in flight: preserve every new keystroke!
      nextTextDraft = editDetailDraftField(nextTextDraft, f, currentTx.textDraft.values[f]);
    }
  }

  return {
    ...currentTx,
    textDraft: nextTextDraft,
    props: nextProps,
    baseProps: { ...savedProps },
    dirtyProps: nextDirtyProps,
    remoteChangedProps: {},
    rangeEnabled: nextDirtyProps.scheduledTime ? currentTx.rangeEnabled : Boolean(savedProps.scheduledTime.trim()),
  };
}
