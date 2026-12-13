/**
 * Pure data-safe state helpers for large multi-line file editor logical select-all,
 * guarded async cut (`Cmd+X`), and bounded undo/redo history.
 *
 * Guarantees:
 * - Zero data loss: `Cmd+X` NEVER clears the draft before clipboard write succeeds.
 * - Late/stale write fencing: if the draft changed, the user exited editing, switched tabs,
 *   or another edit/cut superseded the request while clipboard write was in flight, the late
 *   resolution does NOT clobber the active editor.
 * - Reversible edits: logical cut, delete, paste-replace, and overwrite record undo snapshots
 *   so `Cmd+Z` / `Cmd+Shift+Z` restore the exact prior text instantaneously.
 */

/** Line count above which native `<textarea>` select-all triggers multi-second multi-line selection paint in WebKit & Chromium. */
export const LARGE_EDITOR_VIRTUAL_SELECT_LINES = 250;
/** Character count above which editor select-all uses logical selection to avoid full-document DOM selection geometry. */
export const LARGE_EDITOR_VIRTUAL_SELECT_CHARS = 32_768;
/** Selection length above which copy bypasses native attributed-string serialization. */
export const LARGE_EDITOR_FAST_COPY_CHARS = 4_096;
/** Bounded snapshot count for logical-edit undo/redo stacks (prevents unbounded RAM retention on large files). */
export const MAX_LOGICAL_UNDO_ENTRIES = 8;

export interface LogicalUndoEntry {
  before: string;
  after: string;
}

export interface LogicalHistoryState {
  undo: LogicalUndoEntry[];
  redo: LogicalUndoEntry[];
}

export function createLogicalHistory(): LogicalHistoryState {
  return { undo: [], redo: [] };
}

/**
 * Extracts plain-text paste payload for logical-select-all replacement.
 * Returns `null` for non-text clipboard payloads (e.g. HTML-only, image-only, or files)
 * so pasting an image/rich-HTML item never wipes the selected document to 0 bytes.
 */
export function extractLogicalPlainTextPaste(
  clipboardData: Pick<DataTransfer, "types" | "getData"> | null | undefined,
): string | null {
  if (!clipboardData) return null;
  const types = Array.from(clipboardData.types ?? []);
  if (!types.includes("text/plain")) return null;
  const text = clipboardData.getData("text/plain");
  return text.length > 0 ? text : null;
}

export function shouldUseLogicalEditorSelectAll(text: string): boolean {
  if (text.length >= LARGE_EDITOR_VIRTUAL_SELECT_CHARS) return true;
  let lines = 1;
  let idx = -1;
  while ((idx = text.indexOf("\n", idx + 1)) !== -1) {
    lines += 1;
    if (lines >= LARGE_EDITOR_VIRTUAL_SELECT_LINES) return true;
  }
  return false;
}

export function pushLogicalUndo(
  history: LogicalHistoryState,
  before: string,
  after: string,
): LogicalHistoryState {
  if (before === after) return history;
  const nextUndo = [...history.undo, { before, after }];
  if (nextUndo.length > MAX_LOGICAL_UNDO_ENTRIES) {
    nextUndo.splice(0, nextUndo.length - MAX_LOGICAL_UNDO_ENTRIES);
  }
  return { undo: nextUndo, redo: [] };
}

export function popLogicalUndo(
  history: LogicalHistoryState,
  currentDraft: string,
): { matched: boolean; nextDraft: string; history: LogicalHistoryState } {
  const top = history.undo[history.undo.length - 1];
  if (!top || top.after !== currentDraft) {
    return { matched: false, nextDraft: currentDraft, history };
  }
  const nextUndo = history.undo.slice(0, -1);
  const nextRedo = [...history.redo, top].slice(-MAX_LOGICAL_UNDO_ENTRIES);
  return {
    matched: true,
    nextDraft: top.before,
    history: { undo: nextUndo, redo: nextRedo },
  };
}

export function popLogicalRedo(
  history: LogicalHistoryState,
  currentDraft: string,
): { matched: boolean; nextDraft: string; history: LogicalHistoryState } {
  const top = history.redo[history.redo.length - 1];
  if (!top || top.before !== currentDraft) {
    return { matched: false, nextDraft: currentDraft, history };
  }
  const nextRedo = history.redo.slice(0, -1);
  const nextUndo = [...history.undo, top].slice(-MAX_LOGICAL_UNDO_ENTRIES);
  return {
    matched: true,
    nextDraft: top.after,
    history: { undo: nextUndo, redo: nextRedo },
  };
}

export interface GuardedLogicalCutContext {
  snapshot: string;
  cutGen: number;
  tabKey: string;
  writeClipboard: (text: string) => Promise<boolean>;
  isStillMounted: () => boolean;
  isStillEditingSameTab: (tabKey: string) => boolean;
  getCurrentGen: () => number;
  getCurrentDraft: () => string;
  applyCut: (snapshot: string) => void;
}

export type GuardedLogicalCutOutcome =
  | "cut"
  | "copy_failed"
  | "stale_unmounted"
  | "stale_context"
  | "stale_gen"
  | "stale_draft";

/**
 * Awaits clipboard write confirmation before mutating the draft, and refuses to cut if
 * the editor unmounted, switched tabs, exited edit mode, bumped generation, or changed text.
 */
export async function runGuardedLogicalCut(
  ctx: GuardedLogicalCutContext,
): Promise<GuardedLogicalCutOutcome> {
  let ok = false;
  try {
    ok = Boolean(await ctx.writeClipboard(ctx.snapshot));
  } catch {
    ok = false;
  }
  if (!ok) return "copy_failed";
  if (!ctx.isStillMounted()) return "stale_unmounted";
  if (!ctx.isStillEditingSameTab(ctx.tabKey)) return "stale_context";
  if (ctx.getCurrentGen() !== ctx.cutGen) return "stale_gen";
  if (ctx.getCurrentDraft() !== ctx.snapshot) return "stale_draft";
  ctx.applyCut(ctx.snapshot);
  return "cut";
}
