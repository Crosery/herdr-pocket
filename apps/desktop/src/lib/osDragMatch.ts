export interface DraggedOsItem {
  path: string;
  name: string;
  isDir: boolean;
  size: number;
}

export interface SafeDroppedFiles {
  files: File[];
  folderNames: string[];
  skippedDirs: string[];
}

export interface DropEntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (success: (file: File) => void, error?: (err: unknown) => void) => void;
  createReader?: () => {
    readEntries: (
      success: (entries: readonly DropEntryLike[]) => void,
      error?: (err: unknown) => void,
    ) => void;
  };
}

export interface DroppedDataSnapshot {
  entries: DropEntryLike[];
  files: File[];
}

function normalizeDragBasename(raw: string): string {
  const trimmed = raw.trim().replace(/[\\/]+$/g, "");
  if (!trimmed) return "";
  const slashIdx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const base = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
  return base.normalize("NFC").toLowerCase();
}

function collectSnapshotBasenames(snap: DroppedDataSnapshot): Set<string> {
  const names = new Set<string>();
  for (const file of snap.files) {
    const norm = normalizeDragBasename(file?.name ?? "");
    if (norm) names.add(norm);
  }
  for (const entry of snap.entries) {
    const norm = normalizeDragBasename(entry?.name ?? "");
    if (norm) names.add(norm);
  }
  return names;
}

function osItemBasename(item: DraggedOsItem): string {
  return normalizeDragBasename(item.name || item.path);
}

/**
 * Guards against macOS `Apple CFPasteboard drag` retaining file paths from an earlier
 * Finder drag when the current drop actually came from a browser, chat bubble, or app.
 *
 * Trust native OS drag items only when:
 * 1. The browser DataTransfer snapshot has neither files nor entries (e.g. a Finder
 *    folder or package drag where WebKit leaves `DataTransfer.files` empty), OR
 * 2. At least one OS drag item basename matches a basename present in the current
 *    DataTransfer snapshot (normalized for macOS NFD/NFC and case).
 */
export function shouldTrustOsDraggedItems(
  snap: DroppedDataSnapshot,
  osItems: readonly DraggedOsItem[],
): boolean {
  if (osItems.length === 0) return false;
  if (snap.files.length === 0 && snap.entries.length === 0) return true;
  const snapNames = collectSnapshotBasenames(snap);
  if (snapNames.size === 0) return false;
  return osItems.some((item) => {
    const base = osItemBasename(item);
    return base.length > 0 && snapNames.has(base);
  });
}

/**
 * Returns `osItems` only when they match the current drop payload; otherwise returns `[]`
 * so the caller falls back cleanly to `collectDroppedFilesSafe(snap)`.
 */
export function filterTrustedOsDraggedItems(
  snap: DroppedDataSnapshot,
  osItems: readonly DraggedOsItem[],
): DraggedOsItem[] {
  return shouldTrustOsDraggedItems(snap, osItems) ? [...osItems] : [];
}
