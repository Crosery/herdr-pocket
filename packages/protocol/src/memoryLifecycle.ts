/** Temporal decay class of a memory node in the memory lifecycle model. */
export type AssistantMemoryTemporalKind =
  | "current_state"
  | "recent_pattern"
  | "stable_preference"
  | "episodic"
  | "commitment"
  | "understanding";

/** Attention heat tier computed from Ebbinghaus recency + graph link mass. */
export type AssistantMemoryTier = "hot" | "warm" | "cold" | "dormant";

/** Epistemic validity state — strictly separate from attention/recall frequency. */
export type AssistantMemoryValidity = "current" | "needs_review" | "disputed" | "historical";

/** Provenance authority — owner rules are never silently overturned by inferred contradictions. */
export type AssistantMemoryAuthority = "owner" | "assistant" | "inferred";

/** Semantic meaning is independent of decay and of the strength of the evidence. */
export type AssistantMemoryKind = "profile" | "preference" | "rule" | "reference" | "fact" | "procedure" | "episode";
export type AssistantMemoryStatus = "active" | "candidate" | "superseded" | "forgotten";

/** Optional for pre-V3 clients. Missing fields are inferred by the relay. */
export interface AssistantMemoryMetadata {
  /** global, project:<canonicalKey> or agent:<botId>. */
  scope?: string;
  memoryKind?: AssistantMemoryKind;
  why?: string;
  memoryStatus?: AssistantMemoryStatus;
  supersededBy?: string;
}
