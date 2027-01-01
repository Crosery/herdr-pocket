import { makeFallbackStore } from "./dirtyFilePanes";
import * as storeMod from "../lib/store";
import { listLeaves, removeSplitLeaf, type SplitNode } from "./splitTree";
import type { ShellTab } from "../lib/workspaceModel";

const createStore = typeof storeMod.createStore === "function" ? storeMod.createStore : makeFallbackStore;

/** Top-level destination remembered before opening the standalone Tasks page. */
export type StandaloneTasksReturnMode = "work" | "assistant";

export interface OpenTasksPageOptions {
  /** Optional task ID to select, scroll into view, and highlight upon landing on Tasks. */
  taskId?: string | null;
  /** Explicit return destination override (`"work"` or `"assistant"`). */
  returnMode?: StandaloneTasksReturnMode;
}

export interface TasksPageNavState {
  /** Top-level mode restored by the 1-click return control (`"work"` or `"assistant"`). */
  returnMode: StandaloneTasksReturnMode;
  /** Pending target task ID requested by chat notices, memory provenance links, or reminders. */
  focusTaskId: string | null;
  /** Monotonic sequence so repeated jumps to the same task still trigger focus & highlight. */
  focusSeq: number;
}

export const tasksPageStore = createStore<TasksPageNavState>({
  returnMode: "work",
  focusTaskId: null,
  focusSeq: 0,
});

/**
 * Ref-counted registry of mounted top-level shells (`DesktopShell`, `MobileAppShell`) that render
 * the standalone Tasks page directly. Legacy `openTasksTab()` callers route to `openTasksPage()`
 * whenever a standalone host is mounted, while headless legacy tab unit harnesses stay compatible.
 */
let standaloneTasksHostCount = 0;

export function registerStandaloneTasksHost(): () => void {
  standaloneTasksHostCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    standaloneTasksHostCount = Math.max(0, standaloneTasksHostCount - 1);
  };
}

export function hasStandaloneTasksHost(): boolean {
  return standaloneTasksHostCount > 0;
}

export function normalizeOpenTasksTarget(
  target?: string | OpenTasksPageOptions | null,
): OpenTasksPageOptions {
  if (!target) return {};
  if (typeof target === "string") {
    const clean = target.trim();
    return clean ? { taskId: clean } : {};
  }
  const clean = typeof target.taskId === "string" ? target.taskId.trim() : "";
  return {
    ...(clean ? { taskId: clean } : {}),
    ...(target.returnMode === "work" || target.returnMode === "assistant"
      ? { returnMode: target.returnMode }
      : {}),
  };
}

/**
 * Records a target task ID right before a caller invokes an untyped `onOpenTask()` callback
 * so the standalone Tasks page can jump to and highlight that exact task on landing.
 */
export function setPendingTasksFocusId(taskId?: string | null): void {
  const clean = typeof taskId === "string" ? taskId.trim() : "";
  if (!clean) return;
  tasksPageStore.set((prev) => ({
    ...prev,
    focusTaskId: clean,
    focusSeq: prev.focusSeq + 1,
  }));
}

export function consumePendingTasksFocusId(expectedTaskId?: string | null): void {
  tasksPageStore.set((prev) => {
    if (!prev.focusTaskId) return prev;
    if (expectedTaskId && prev.focusTaskId !== expectedTaskId) return prev;
    return { ...prev, focusTaskId: null };
  });
}

/**
 * Updates `tasksPageStore` for a transition into the standalone Tasks page and returns
 * the resolved return destination (`"work"` or `"assistant"`).
 */
export function prepareOpenTasksPageTransition(
  currentWorkbenchMode: "work" | "assistant" | "tasks",
  target?: string | OpenTasksPageOptions | null,
): StandaloneTasksReturnMode {
  const opts = normalizeOpenTasksTarget(target);
  const prev = tasksPageStore.get();
  const returnMode: StandaloneTasksReturnMode =
    opts.returnMode ??
    (currentWorkbenchMode === "assistant"
      ? "assistant"
      : currentWorkbenchMode === "work"
        ? "work"
        : prev.returnMode);
  const nextTaskId = opts.taskId ?? prev.focusTaskId;
  const nextFocusSeq = opts.taskId ? prev.focusSeq + 1 : prev.focusSeq;
  if (
    prev.returnMode !== returnMode ||
    prev.focusTaskId !== nextTaskId ||
    prev.focusSeq !== nextFocusSeq
  ) {
    tasksPageStore.set({
      returnMode,
      focusTaskId: nextTaskId ?? null,
      focusSeq: nextFocusSeq,
    });
  }
  return returnMode;
}

export function getTasksReturnMode(): StandaloneTasksReturnMode {
  return tasksPageStore.get().returnMode;
}

export function resolveTasksReturnLabel(returnMode: StandaloneTasksReturnMode): string {
  return returnMode === "assistant" ? "返回助理" : "返回工作台";
}

/** Zero-allocation counter of incomplete (`status !== "done"`) tasks for sidebar & mobile badges. */
export function selectIncompleteTasksCount(state: {
  tasks: ReadonlyArray<{ status: string }>;
}): number {
  let count = 0;
  for (let i = 0; i < state.tasks.length; i += 1) {
    if (state.tasks[i]!.status !== "done") count += 1;
  }
  return count;
}

export interface LegacyTasksStripTreeOps<T extends ShellTab> {
  root: (tab: T) => SplitNode;
  apply: (tab: T, nextRoot: SplitNode) => T;
}

/**
 * Pure migration helper stripping legacy persisted `kind: "tasks"` tabs and split leaves:
 * - Pure `tasks` tabs (and split tabs whose leaves are ALL `tasks`) are removed cleanly.
 * - Mixed split tabs containing a legacy `tasks` leaf alongside live Agent/File/Web panes
 *   drop only the `tasks` leaf so surviving panes remain intact without orphan empty tabs.
 */
export function stripLegacyTasksTabs<T extends ShellTab>(
  tabs: readonly T[],
  treeOps: LegacyTasksStripTreeOps<T>,
): { tabs: T[]; removedIds: Set<string>; changed: boolean } {
  const removedIds = new Set<string>();
  let changed = false;
  const nextTabs: T[] = [];

  for (let i = 0; i < tabs.length; i += 1) {
    const tab = tabs[i]!;
    const leaves = listLeaves(treeOps.root(tab));
    const taskLeaves = leaves.filter((leaf) => leaf.content.kind === "tasks");
    if (taskLeaves.length === 0) {
      if (tab.kind === "tasks") {
        removedIds.add(tab.id);
        changed = true;
        continue;
      }
      nextTabs.push(tab);
      continue;
    }

    changed = true;
    if (taskLeaves.length >= leaves.length) {
      removedIds.add(tab.id);
      continue;
    }

    let root: SplitNode | null = treeOps.root(tab);
    for (const leaf of taskLeaves) {
      if (!root) break;
      root = removeSplitLeaf(root, leaf.id);
    }
    if (!root) {
      removedIds.add(tab.id);
      continue;
    }
    nextTabs.push(treeOps.apply(tab, root));
  }

  return {
    tabs: changed ? nextTabs : [...tabs],
    removedIds,
    changed,
  };
}

export interface TasksFocusTargetResult<T extends { id: string; dateKey: string; status: string }> {
  task: T;
  isBacklog: boolean;
  isDone: boolean;
  targetDateKey: string | null;
}

/** Pure locator resolving where a focused task lives so calendar/list views jump straight to it. */
export function resolveTasksFocusTarget<T extends { id: string; dateKey: string; status: string }>(
  tasks: readonly T[],
  taskId: string | null | undefined,
): TasksFocusTargetResult<T> | null {
  const clean = typeof taskId === "string" ? taskId.trim() : "";
  if (!clean) return null;
  const task = tasks.find((t) => t.id === clean);
  if (!task) return null;
  const isBacklog = !task.dateKey || task.dateKey === "backlog";
  return {
    task,
    isBacklog,
    isDone: task.status === "done",
    targetDateKey: isBacklog ? null : task.dateKey,
  };
}

export type MobileTabWorkbenchSyncAction =
  | { kind: "none" }
  | { kind: "set_tab"; tab: "assistant" | "tasks" | "agents" }
  | { kind: "set_workbench_mode"; mode: "work" | "assistant" | "tasks" };

/**
 * Pure single-source-of-truth reconciler keeping narrow mobile `tab` and desktop `workbenchMode`
 * aligned without two-effect ping-pong or clobbering `tasksPageStore.returnMode`:
 * - When `workbenchMode` changes externally (e.g. `openTasksPage({ taskId, returnMode })` or
 *   `openTasksTab(tid)`) while `tab` did not change, advance `tab` without writing back to `workbenchMode`.
 * - Otherwise, when `tab` changes (or initial narrow state differs), align `workbenchMode` to `tab`.
 */
export function reconcileMobileTabAndWorkbenchMode(input: {
  prevTab: string;
  tab: string;
  prevWorkbenchMode: "work" | "assistant" | "tasks";
  workbenchMode: "work" | "assistant" | "tasks";
}): MobileTabWorkbenchSyncAction {
  const expectedMode =
    input.tab === "assistant" ? "assistant" : input.tab === "tasks" ? "tasks" : "work";
  if (input.workbenchMode === expectedMode) return { kind: "none" };
  const modeChangedExternally =
    input.workbenchMode !== input.prevWorkbenchMode && input.tab === input.prevTab;
  if (modeChangedExternally) {
    if (input.workbenchMode === "tasks") return { kind: "set_tab", tab: "tasks" };
    if (input.workbenchMode === "assistant") return { kind: "set_tab", tab: "assistant" };
    if (input.tab === "assistant" || input.tab === "tasks") {
      return { kind: "set_tab", tab: "agents" };
    }
    return { kind: "none" };
  }
  return { kind: "set_workbench_mode", mode: expectedMode };
}

/** Test-only helper resetting standalone Tasks navigation state cleanly between cases. */
export function resetStandaloneTasksNavForTest(): void {
  tasksPageStore.set({
    returnMode: "work",
    focusTaskId: null,
    focusSeq: 0,
  });
}
