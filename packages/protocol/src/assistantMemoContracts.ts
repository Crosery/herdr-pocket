export type AssistantMemoAiScope = "assistant" | "project" | "global";

export interface AssistantMemoRevision {
  version: number;
  content: string;
  savedAt: number;
  savedBy?: string;
}

export interface AssistantMemoRecord {
  id: string;
  /** Owner assistant seat (`"main"` or specialist `projectId`). */
  assistantId: string;
  /** Immutable incarnation UID for specialist seats (`undefined` for `"main"` or legacy pre-generation rows). */
  assistantGenerationUid?: string;
  /** Optional explicit project scope binding & its immutable incarnation UID. */
  projectId?: string;
  projectGenerationUid?: string;
  /** 100% verbatim user content (preserves emojis, symbols, checklists, line breaks). */
  content: string;
  /** Derived display title (first non-empty line, never forces user to fill a separate title). */
  title: string;
  pinned: boolean;
  /** Default `false` for manual jottings; only `true` when explicitly authorized for assistant reference. */
  aiReferenceEnabled: boolean;
  aiScope: AssistantMemoAiScope;
  /** Optional epoch ms expiry; expired notes are excluded from assistant decision reference. */
  expiresAt?: number | null;
  /** Optional pointer to a linked associative memory node when explicitly bridged. */
  linkedMemoryNodeId?: string | null;
  version: number;
  previousVersions: AssistantMemoRevision[];
  createdAt: number;
  updatedAt: number;
  /** Timestamp when `content` itself last changed (metadata-only edits like pin/restore do NOT bump this). */
  contentUpdatedAt?: number;
  /** Durable per-clause fact timestamps surviving beyond `ASSISTANT_MEMO_MAX_REVISIONS` history trimming. */
  clauseUpdatedAt?: Record<string, number>;
  /** Non-null when soft-deleted into「最近删除」; restorable or permanently removable. */
  deletedAt?: number | null;
}

export interface AssistantMemoCreateInput {
  assistantId?: string;
  assistantGenerationUid?: string;
  projectId?: string;
  projectGenerationUid?: string;
  /** Optional client-generated idempotency key so retrying the same create gesture never creates duplicates. */
  requestId?: string;
  content: string;
  pinned?: boolean;
  aiReferenceEnabled?: boolean;
  aiScope?: AssistantMemoAiScope;
  expiresAt?: number | null;
}

export interface AssistantMemoPatchInput {
  expectedVersion?: number;
  expectedGenerationUid?: string;
  content?: string;
  pinned?: boolean;
  aiReferenceEnabled?: boolean;
  aiScope?: AssistantMemoAiScope;
  projectId?: string | null;
  projectGenerationUid?: string;
  expiresAt?: number | null;
}

export interface AssistantMemoListResponse {
  memos: AssistantMemoRecord[];
  revision: number;
}

export interface AssistantMemoSearchHit {
  memo: AssistantMemoRecord;
  title: string;
  excerpt: string;
  matchTerms: string[];
  score: number;
}
