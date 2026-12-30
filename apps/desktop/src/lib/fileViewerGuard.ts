/**
 * Pure reload-guard invariants for `FileViewer` in `WorkbenchView.tsx`.
 *
 * Prevents silent loss of unsaved user edits after a manual retry (`retryRev >= 1`)
 * or background transport/path metadata updates for the same loaded file.
 */

export interface LoadedFileInfo {
  agentKey: string;
  reqPath: string;
  resolvedPath?: string;
  streamUrl: string | null;
  retryRev: number;
}

export interface FileReloadGuardInput {
  prev: LoadedFileInfo | null;
  agentKey: string;
  tabPath: string;
  streamUrl: string | null;
  retryRev: number;
  hasData: boolean;
  isEditing: boolean;
}

/**
 * Returns `true` when the `FileViewer` load effect must NOT clear loaded state or
 * user draft/editing state because the exact same `(agentKey, path, retryRev)` is
 * already active.
 *
 * - Matches `prev.retryRev === retryRev` (not hardcoded `retryRev === 0`), so clicking
 *   "重试" once never permanently disables the guard.
 * - While `isEditing` is true for the same `(agentKey, path, retryRev)`, blocks silent
 *   resets even if `streamUrl` or sibling effect dependencies change.
 */
export function shouldSkipFileViewerReset(input: FileReloadGuardInput): boolean {
  const { prev, agentKey, tabPath, streamUrl, retryRev, hasData, isEditing } = input;
  if (!prev) return false;
  const samePath =
    prev.reqPath === tabPath ||
    (Boolean(prev.resolvedPath) && prev.resolvedPath === tabPath);
  const sameIdentity =
    prev.agentKey === agentKey &&
    prev.retryRev === retryRev &&
    samePath;
  if (!sameIdentity) return false;
  if (isEditing) return true;
  return prev.streamUrl === streamUrl && hasData;
}
