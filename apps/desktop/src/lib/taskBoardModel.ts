import type {
  AssistantSourceItem, WorkspaceTask, UpstreamFeedKind, TaskExecutionTrace as WireTrace,
} from "@herdr-pocket/protocol";

export interface TaskExecutionTrace extends WireTrace { cloudSyncedAt?: number }
export interface TaskCard extends WorkspaceTask { trace?: TaskExecutionTrace }

export interface UpstreamFeedItem {
  id: string;
  feedId: string;
  title: string;
  summary?: string;
  url?: string;
  publishedAt?: number;
  importedTaskId?: string;
}

export interface UpstreamFeed {
  id: string;
  name: string;
  kind: UpstreamFeedKind;
  /** Repo slug (`owner/repo`) for GitHub or full HTTP(S) RSS/Atom URL. */
  target: string;
  enabled: boolean;
  lastSyncedAt?: number;
  lastError?: string;
  items: UpstreamFeedItem[];
}

export interface TaskBoardState {
  tasks: TaskCard[];
  feeds: UpstreamFeed[];
  sources?: AssistantSourceItem[];
  sync?: BoardSync;
}

export type BoardSync = {
  pending: number;
  conflicts: string[];
  storageFailed: boolean;
  error?: string;
};
