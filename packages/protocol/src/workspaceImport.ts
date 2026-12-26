/** A space in the desktop herdr app on one computer. */
export interface SpaceInfo {
  id: string;
  name: string;
  /** Folder its terminals started in. */
  folder?: string;
  tabs: number;
  terminals: number;
  /** Desktop Herdr App accent color token (e.g. `ansi1`..`ansi6` or hex), from `shared.json`. */
  color?: string;
  /** Whether this space is the active space in desktop Herdr App. */
  active?: boolean;
  /** Whether this space backs a git worktree in Herdr App. */
  isWorktree?: boolean;
}

/** A preview names folders but grants no permission to start or trust a project. */
export interface DiscoverImportableRequest {
  roots?: string[];
  archivePath?: string;
}

export interface WorkspaceImportCandidate {
  candidateId: string;
  name: string;
  folder: string;
  groupName?: string;
  conflict: "none" | "same_folder" | "same_name_diff_folder" | "unreadable";
  existingSpaceId?: string;
}

export interface WorkspaceImportPlan {
  planId: string;
  sourceKind: "directory" | "archive";
  candidates: WorkspaceImportCandidate[];
}

export interface ImportSpacesRequest {
  planId: string;
  candidateIds: string[];
  /** User-reviewed replacements, indexed by opaque candidate id. */
  renames?: Record<string, string>;
}

export interface WorkspaceImportResult {
  importId: string;
  created: Array<Pick<WorkspaceImportCandidate, "candidateId" | "name" | "folder" | "groupName"> & { spaceId: string }>;
  skipped: Array<{ candidateId: string; reason: "same_folder" | "same_name_diff_folder" | "unreadable" }>;
}

export interface WorkspaceUndoResult {
  undone: string[];
  skipped: Array<{ spaceId: string; reason: "missing" | "modified" | "active" | "not_empty" | "unverified" }>;
}

export interface DiscoverImportableRpc { params: DiscoverImportableRequest; result: WorkspaceImportPlan }
export interface ImportSpacesRpc { params: ImportSpacesRequest; result: WorkspaceImportResult }
export interface UndoImportRpc { params: { importId: string }; result: WorkspaceUndoResult }
