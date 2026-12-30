/**
 * Pure zero-React reactive registry of open file panes containing unsaved edits.
 *
 * Shared by `WorkbenchView` (`FileViewer`), `ShellWork` (`requestCloseShellTabs`),
 * `shellStore` (`closeTabsForSpace`), and `ShellSidebar` (`confirmDeleteSpace`) so closing
 * a tab or deleting a space never silently destroys unsaved user edits.
 */
import * as storeMod from "../lib/store";

export interface DirtyFilePaneEntry {
  paneId: string;
  title: string;
  path: string;
  saveEdit?: () => Promise<boolean> | void;
}

export const makeFallbackStore = ((initial: unknown) => {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    set: (patch: unknown) => {
      const next = typeof patch === "function"
        ? (patch as (prev: unknown) => unknown)(state)
        : (state && typeof state === "object" && !Array.isArray(state) && patch && typeof patch === "object" && !Array.isArray(patch)
          ? { ...(state as Record<string, unknown>), ...(patch as Record<string, unknown>) }
          : patch);
      if (Object.is(next, state)) return;
      state = next;
      for (const fn of listeners) fn();
    },
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    use: <U,>(selector: (s: unknown) => U) => selector(state),
  };
}) as typeof storeMod.createStore;

const makeStore = typeof storeMod.createStore === "function" ? storeMod.createStore : makeFallbackStore;

/** Reactive registry of open file panes containing unsaved edits (powers tab dots & close guards). */
export const dirtyFilePanesStore = makeStore<Record<string, DirtyFilePaneEntry>>({});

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
