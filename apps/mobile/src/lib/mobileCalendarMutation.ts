/**
 * Pure domain guards for Mobile Calendar task persistence, optimistic concurrency control (OCC),
 * entity/projection separation, unified transactional edit drafts, conflict recovery cache,
 * and synchronous single-flight submission.
 *
 * Kept strictly free of React Native imports so every invariant is directly unit-testable in Node.
 */
import {
  resolveTaskExecutor,
  type ProjectedCalendarTask,
  type TaskExecutor,
  type TaskPriority,
  type TaskStatus,
  type WorkspaceDocument,
  type WorkspaceState,
  type WorkspaceTask,
  type WorkspaceTaskRecurrence,
} from "@herdr-pocket/protocol";

export interface WorkspaceTaskPatch {
  title?: string;
  goal?: string;
  notes?: string;
  dateKey?: string;
  scheduledTime?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  executor?: TaskExecutor;
  triggerAssistant?: boolean;
  triggerAt?: number | null;
  recurrence?: WorkspaceTaskRecurrence | null;
}

/**
 * Exact persisted key whitelist matching Relay `apps/relay/src/assistant/workspace.ts` `validChange`.
 * View-only projection fields (`recurrenceProjection`, `occurrenceState`, `projectedDateKey`,
 * `isRecurringActive`) are deliberately excluded so they can never enter wire payloads.
 */
export const WORKSPACE_TASK_PERSISTED_KEYS = [
  "id",
  "title",
  "goal",
  "notes",
  "dateKey",
  "scheduledTime",
  "triggerAt",
  "triggerAssistant",
  "executor",
  "recurrence",
  "scheduledAction",
  "lastTriggeredAt",
  "status",
  "priority",
  "assigneeAgentKey",
  "assigneeLabel",
  "spaceKey",
  "source",
  "sourceRef",
  "sourceUrl",
  "linkedMemoryIds",
  "dispatchedAt",
  "createdAt",
  "updatedAt",
  "trace",
] as const satisfies readonly (keyof WorkspaceTask)[];

const RECURRENCE_PERSISTED_KEYS = [
  "kind",
  "times",
  "daysOfWeek",
  "weekdays",
  "intervalDays",
  "cronExpr",
  "excludeDates",
  "skipWeekends",
  "skipPublicHolidays",
  "tzOffsetMinutes",
  "paused",
  "skipNextDateKey",
] as const satisfies readonly (keyof WorkspaceTaskRecurrence)[];

export type WorkspaceMutationErrorKind = "conflict" | "deleted" | "network" | "validation";

export class WorkspaceMutationError extends Error {
  readonly kind: WorkspaceMutationErrorKind;
  readonly remoteValue?: WorkspaceTask | null;
  readonly remoteVersion?: number;

  constructor(
    kind: WorkspaceMutationErrorKind,
    message: string,
    opts?: { remoteValue?: WorkspaceTask | null; remoteVersion?: number },
  ) {
    super(message);
    this.name = "WorkspaceMutationError";
    this.kind = kind;
    this.remoteValue = opts?.remoteValue;
    this.remoteVersion = opts?.remoteVersion;
  }
}

export interface WorkspaceMutationOptions {
  /** Locked snapshot version seen by the user before editing, deleting, or toggling. */
  expectedBase?: number;
  /** Rejects instead of resurrecting when the item no longer exists on the cloud replica. */
  requireExisting?: boolean;
  /** When true, reconciles lost-ACKs, rolls back unconfirmed local state, and throws on failure/conflict. */
  strict?: boolean;
}

export type RemoteTaskDrift = "none" | "updated" | "deleted";

export interface RawWorkspaceTaskEntry {
  task: WorkspaceTask;
  version: number;
}

/** Unified transactional local edit draft covering ALL editable task fields without side-effect RPCs. */
export interface TaskEditDraft {
  title: string;
  goal: string;
  notes: string;
  dateKey: string;
  scheduledTime: string;
  status: TaskStatus;
  priority: TaskPriority;
  executor: TaskExecutor;
  triggerAssistant: boolean;
}

export interface RetainedTaskDraftRecord {
  taskId: string;
  baseVersion: number | undefined;
  draft: TaskEditDraft;
  reason: "conflict" | "deleted" | "unsaved";
  savedAt: number;
}

const retainedTaskDrafts = new Map<string, RetainedTaskDraftRecord>();

export function saveRetainedTaskDraft(record: RetainedTaskDraftRecord): void {
  retainedTaskDrafts.set(record.taskId, {
    ...record,
    draft: { ...record.draft },
  });
}

export function getRetainedTaskDraft(taskId: string): RetainedTaskDraftRecord | null {
  const hit = retainedTaskDrafts.get(taskId);
  return hit ? { ...hit, draft: { ...hit.draft } } : null;
}

export function clearRetainedTaskDraft(taskId: string): void {
  retainedTaskDrafts.delete(taskId);
}

export function clearAllRetainedTaskDrafts(): void {
  retainedTaskDrafts.clear();
}

export function createTaskEditDraft(task: WorkspaceTask): TaskEditDraft {
  const executor = resolveTaskExecutor(task);
  return {
    title: task.title,
    goal: task.goal ?? "",
    notes: task.notes ?? "",
    dateKey: task.dateKey || "backlog",
    scheduledTime: task.scheduledTime ?? "",
    status: task.status,
    priority: task.priority,
    executor,
    triggerAssistant: executor === "assistant" && Boolean(task.triggerAssistant),
  };
}

export function applyExecutorToEditDraft(draft: TaskEditDraft, nextExecutor: TaskExecutor): TaskEditDraft {
  if (nextExecutor === "human") {
    return { ...draft, executor: "human", triggerAssistant: false };
  }
  const hasConcreteDate = Boolean(draft.dateKey.trim() && draft.dateKey.trim() !== "backlog");
  return {
    ...draft,
    executor: "assistant",
    scheduledTime: hasConcreteDate && !draft.scheduledTime.trim() ? "09:30" : draft.scheduledTime,
    triggerAssistant: hasConcreteDate,
  };
}

export function applyTriggerToggleToEditDraft(draft: TaskEditDraft, enabled: boolean): TaskEditDraft {
  if (!enabled) {
    return { ...draft, executor: "human", triggerAssistant: false };
  }
  const hasConcreteDate = Boolean(draft.dateKey.trim() && draft.dateKey.trim() !== "backlog");
  return {
    ...draft,
    executor: "assistant",
    scheduledTime: hasConcreteDate && !draft.scheduledTime.trim() ? "09:30" : draft.scheduledTime,
    triggerAssistant: hasConcreteDate,
  };
}

export function buildPatchFromTaskEditDraft(draft: TaskEditDraft): WorkspaceTaskPatch {
  const isHuman = draft.executor === "human";
  return {
    title: draft.title,
    goal: draft.goal,
    notes: draft.notes,
    dateKey: draft.dateKey,
    scheduledTime: draft.scheduledTime,
    status: draft.status,
    priority: draft.priority,
    executor: draft.executor,
    triggerAssistant: isHuman ? false : draft.triggerAssistant,
  };
}

export function isTaskEditDraftDirty(task: WorkspaceTask, draft: TaskEditDraft): boolean {
  const base = createTaskEditDraft(task);
  return (
    base.title !== draft.title ||
    base.goal !== draft.goal ||
    base.notes !== draft.notes ||
    base.dateKey !== draft.dateKey ||
    base.scheduledTime !== draft.scheduledTime ||
    base.status !== draft.status ||
    base.priority !== draft.priority ||
    base.executor !== draft.executor ||
    base.triggerAssistant !== draft.triggerAssistant
  );
}

function stripRecurrenceForPersistence(raw: WorkspaceTaskRecurrence): WorkspaceTaskRecurrence {
  const clean: Record<string, unknown> = {};
  const src = raw as unknown as Record<string, unknown>;
  for (const key of RECURRENCE_PERSISTED_KEYS) {
    if (src[key] !== undefined) clean[key] = src[key];
  }
  return clean as unknown as WorkspaceTaskRecurrence;
}

/**
 * Strips all UI/calendar projection fields and returns a strictly protocol-valid `WorkspaceTask`
 * containing only persisted schema fields accepted by Relay `workspace.ts`.
 */
export function stripWorkspaceTaskForPersistence(
  raw: WorkspaceTask | ProjectedCalendarTask<WorkspaceTask>,
): WorkspaceTask {
  const clean: Record<string, unknown> = {};
  const src = raw as unknown as Record<string, unknown>;
  for (const key of WORKSPACE_TASK_PERSISTED_KEYS) {
    const val = src[key];
    if (val === undefined) continue;
    clean[key] = key === "recurrence" && val && typeof val === "object"
      ? stripRecurrenceForPersistence(val as WorkspaceTaskRecurrence)
      : val;
  }
  return clean as unknown as WorkspaceTask;
}

/** Sanitizes a `WorkspaceDocument` before persisting so task payloads never carry view-only fields. */
export function sanitizeWorkspaceDocument(doc: WorkspaceDocument): WorkspaceDocument {
  if (doc.kind === "task" && doc.value) {
    return { kind: "task", value: stripWorkspaceTaskForPersistence(doc.value) };
  }
  return doc;
}

/** Reads the canonical persisted `WorkspaceTask` and version directly from replica entries (never a projection). */
export function getRawWorkspaceTaskEntry(
  entries: WorkspaceState["entries"] | undefined,
  taskId: string,
): RawWorkspaceTaskEntry | null {
  const entry = entries?.[`task:${taskId}`];
  if (!entry || entry.kind !== "task" || !entry.value) return null;
  return {
    task: stripWorkspaceTaskForPersistence(entry.value),
    version: typeof entry.version === "number" ? entry.version : 0,
  };
}

/** Returns the current numeric version of a task entry in the replica (`undefined` when replica state is absent). */
export function getWorkspaceTaskEntryVersion(
  entries: WorkspaceState["entries"] | undefined,
  taskId: string,
): number | undefined {
  const entry = entries?.[`task:${taskId}`];
  if (!entry || typeof entry.version !== "number") return undefined;
  return entry.version;
}

/** Classifies whether another device has modified or deleted a task relative to a locked snapshot version. */
export function detectRemoteTaskDrift(
  entries: WorkspaceState["entries"] | undefined,
  taskId: string,
  lockedBaseVersion: number | undefined,
): RemoteTaskDrift {
  if (lockedBaseVersion === undefined || !entries) return "none";
  const entry = entries[`task:${taskId}`];
  if (!entry || entry.kind !== "task" || entry.value === null) return "deleted";
  if (typeof entry.version === "number" && entry.version !== lockedBaseVersion) return "updated";
  return "none";
}

export interface SingleFlightLock {
  tryAcquire(): boolean;
  release(): void;
  isLocked(): boolean;
}

/** Synchronous same-frame single-flight lock preventing duplicate submits before React re-renders. */
export function createSingleFlightLock(): SingleFlightLock {
  let locked = false;
  return {
    tryAcquire() {
      if (locked) return false;
      locked = true;
      return true;
    },
    release() {
      locked = false;
    },
    isLocked() {
      return locked;
    },
  };
}

export function formatFullTimestamp(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  const mo = d.getMonth() + 1;
  const day = d.getDate();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${mo}月${day}日 ${hh}:${mm}`;
}

export function isRedundantMobileReceiptText(
  text: string,
  receipt: NonNullable<NonNullable<WorkspaceTask["trace"]>["completionReceipt"]> | undefined,
): boolean {
  if (!receipt) return false;
  const cleanText = text.trim();
  const cleanSummary = receipt.summary.trim();
  if (!cleanText || !cleanSummary) return false;
  return (
    cleanText === cleanSummary ||
    (cleanText.startsWith("自动核销 · 来自") && cleanText.includes(cleanSummary)) ||
    (cleanText.startsWith("已划掉日历事项。") && cleanText.includes(cleanSummary))
  );
}
