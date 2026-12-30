/**
 * Pure zero-React reactive registry of open file panes containing unsaved edits.
 *
 * Shared by `WorkbenchView` (`FileViewer`), `ShellWork` (`requestCloseShellTabs`),
 * `shellStore` (`closeTabsForSpace`), and `ShellSidebar` (`confirmDeleteSpace`) so closing
 * a tab or deleting a space never silently destroys unsaved user edits.
 */
import { createStore } from "../lib/store";

export interface DirtyFilePaneEntry {
  paneId: string;
  title: string;
  path: string;
  saveEdit?: () => Promise<boolean> | void;
}

/** Reactive registry of open file panes containing unsaved edits (powers tab dots & close guards). */
export const dirtyFilePanesStore = createStore<Record<string, DirtyFilePaneEntry>>({});

export function setDirtyFilePaneState(
  paneId: string,
  entry: Omit<DirtyFilePaneEntry, "paneId"> | null,
): void {
  dirtyFilePanesStore.set((prev) => {
    const existing = prev[paneId];
    if (!entry) {
      if (!existing) return prev;
      const next = { ...prev };
      delete next[paneId];
      return next;
    }
    if (
      existing &&
      existing.title === entry.title &&
      existing.path === entry.path &&
      existing.saveEdit === entry.saveEdit
    ) {
      return prev;
    }
    return { ...prev, [paneId]: { paneId, ...entry } };
  });
}
