import type {
  AssistantMemoryAuthority,
  AssistantMemoryMetadata,
  AssistantMemoryTemporalKind,
  AssistantMemoryTier,
  AssistantMemoryValidity,
} from "./memoryLifecycle.ts";

/** Typed associative relation between two memory nodes in the cloud mesh. */
export type AssistantMemoryEdgeRelation =
  | "related"
  | "support"
  | "contradict"
  | "supplement"
  | "co_recalled"
  | "supersedes";

/** Origin of an associative edge. */
export type AssistantMemoryEdgeOrigin = "auto" | "assistant" | "owner";

/** Channel/surface that originated or reinforced a memory node. */
export type AssistantMemorySourceKind =
  | "chat"
  | "voice"
  | "agent_turn"
  | "calendar_task"
  | "notice"
  | "manual";

/** Structured provenance link attached to a memory node (supports one-click jump back). */
export interface AssistantMemorySource {
  kind: AssistantMemorySourceKind;
  deviceId?: string;
  deviceName?: string;
  spaceName?: string;
  agentKey?: string;
  agentTitle?: string;
  harness?: string;
  sessionKey?: string;
  taskId?: string;
  taskTitle?: string;
  noticeId?: string;
  excerpt?: string;
  at: number;
}

/** Historical snapshot recorded whenever a memory evolves ("曾觉得… -> 现在觉得…"). */
export interface AssistantMemoryEvolution {
  version: number;
  previousFact: string;
  reason?: string;
  at: number;
}

/** One node in the assistant's cloud-DB associative memory mesh. */
export interface AssistantMemoryNode extends AssistantMemoryMetadata {
  id: string;
  fact: string;
  summary?: string;
  category?: string;
  tags: string[];
  temporalKind: AssistantMemoryTemporalKind;
  authority: AssistantMemoryAuthority;
  validity: AssistantMemoryValidity;
  /** Epistemic confidence in [0, 1]. Recall count MUST NEVER inflate confidence. */
  confidence: number;
  /** Number of independent supporting observations (>= 1). */
  sourceCount: number;
  /** Salience / attention in [0, 1] computed from Ebbinghaus decay + graph link mass. */
  attention: number;
  /** Computed heat tier from `attention` and `pinned`. */
  tier: AssistantMemoryTier;
  pinned: boolean;
  version: number;
  recallCount: number;
  lastRecalledAt?: number;
  /** Exposed rules are retained in rank without pretending that the reply cited them. */
  silentExposureCount?: number;
  /** Number of turns where this memory genuinely contributed to a reply or was explicitly used (never inflates confidence). */
  usefulCount?: number;
  lastUsedAt?: number;
  createdAt: number;
  updatedAt: number;
  sourceQuote?: string;
  appliesTo?: string;
  falsifiedBy?: string;
  /** Canonical topic/slot key for in-place evolution (prevents duplicate fragment nodes). */
  topicKey?: string;
  /** Structured provenance observations (agent turns, calendar tasks, chat, voice, manual). */
  sources?: AssistantMemorySource[];
  /** Calendar task IDs explicitly bound to this memory node. */
  linkedTaskIds?: string[];
  evolution?: AssistantMemoryEvolution[];
}

/** One weighted associative edge linking two memory nodes. */
export interface AssistantMemoryEdge {
  id: string;
  sourceId: string;
  targetId: string;
  relation: AssistantMemoryEdgeRelation;
  /** Normalized strength in (0, 1]. Strengthened via Hebbian co-activation or explicit review. */
  weight: number;
  origin: AssistantMemoryEdgeOrigin;
  reason?: string;
  createdAt: number;
  updatedAt: number;
}

/** One ranked retrieval hit from the Rust associative mesh engine. */
export interface AssistantMemorySearchHit {
  node: AssistantMemoryNode;
  /** Final fused score (lexical BM25 + HippoRAG PPR graph activation + Ebbinghaus recency + pin/authority). */
  score: number;
  lexicalScore: number;
  graphScore: number;
  recencyScore: number;
  /** 0 = direct lexical match, 1 = 1-hop associative leap, 2 = 2-hop associative leap. */
  hop: 0 | 1 | 2;
  viaNodeIds: string[];
  viaEdgeIds: string[];
  matchedTerms: string[];
}

export interface AssistantMemoryMeshStats {
  totalNodes: number;
  totalEdges: number;
  byTier: Record<AssistantMemoryTier, number>;
  byValidity: Record<AssistantMemoryValidity, number>;
  pinnedCount: number;
  revision: number;
  engine: "rust-wasm" | "ts-fallback";
  indexBuildMs: number;
  lastQueryMs: number;
  /** Real memory utilization & quality metrics (optional for backwards compatibility). */
  recalledNodes?: number;
  neverRecalledNodes?: number;
  durableNodes?: number;
  transientNodes?: number;
  totalRecallHits?: number;
  recalledRatePct?: number;
  /** Memory V2 tiered & honest utilization breakdown. */
  coreNodes?: number;
  archivalNodes?: number;
  usefulNodes?: number;
  totalUsefulHits?: number;
  effectiveUtilizationPct?: number;
  admissionBlockedCount?: number;
  /** Unified hit-rate visualization summary (optional for backwards compatibility). */
  activeNodes?: number;
  totalRecalls?: number;
  totalUseful?: number;
  utilizationRatePct?: number;
  highHitNodes?: number;
  needsVerificationNodes?: number;
  unhitNodes?: number;
}

/**
 * Shared thresholds & scaling constants for memory hit-rate classification and sorting.
 * - `percentScale`: converts [0, 1] ratios to integer 0..100 percentages.
 * - `highHitRatePctThreshold`: minimum adoption/recall percentage (>= 50%) considered high-hit.
 * - `attentionTieEpsilon`: float epsilon separating attention scores in canonical ordering.
 */
export const ASSISTANT_MEMORY_HIT_RATE = {
  percentScale: 100,
  highHitRatePctThreshold: 50,
  attentionTieEpsilon: 1e-6,
} as const;

export type AssistantMemoryHitBucket = "high_hit" | "needs_verification" | "never_recalled";

export type AssistantMemorySortKey =
  | "default"
  | "hit_rate_desc"
  | "useful_desc"
  | "recall_desc"
  | "updated_desc";

export interface AssistantMemoryHitSummary {
  totalNodes: number;
  activeNodes: number;
  recalledNodes: number;
  neverRecalledNodes: number;
  usefulNodes: number;
  unhitNodes: number;
  highHitNodes: number;
  needsVerificationNodes: number;
  totalRecalls: number;
  totalUseful: number;
  utilizationRatePct: number;
  recalledRatePct: number;
  effectiveUtilizationPct: number;
}

export function normalizeMemoryHitCount(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

/** Overall or per-item adoption/recall percentage bounded cleanly to [0, 100] with zero-recall safety. */
export function computeMemoryUtilizationRatePct(totalUseful: number, totalRecalls: number): number {
  const useful = normalizeMemoryHitCount(totalUseful);
  const recalls = normalizeMemoryHitCount(totalRecalls);
  if (recalls <= 0) return 0;
  return Math.min(
    ASSISTANT_MEMORY_HIT_RATE.percentScale,
    Math.round((useful / recalls) * ASSISTANT_MEMORY_HIT_RATE.percentScale),
  );
}

/** Returns integer hit-rate percentage [0, 100] for recalled nodes, or `null` when never recalled. */
export function computeMemoryNodeHitRatePct(
  node: Pick<AssistantMemoryNode, "recallCount" | "usefulCount">,
): number | null {
  const recalls = normalizeMemoryHitCount(node.recallCount);
  if (recalls <= 0) return null;
  return computeMemoryUtilizationRatePct(node.usefulCount ?? 0, recalls);
}

/** Classifies a memory node into one of 3 disjoint hit-efficiency buckets. */
export function classifyMemoryHitBucket(
  node: Pick<AssistantMemoryNode, "recallCount" | "usefulCount">,
): AssistantMemoryHitBucket {
  const recalls = normalizeMemoryHitCount(node.recallCount);
  const useful = normalizeMemoryHitCount(node.usefulCount);
  if (recalls <= 0) {
    return useful > 0 ? "high_hit" : "never_recalled";
  }
  const ratePct = computeMemoryUtilizationRatePct(useful, recalls);
  return useful > 0 && ratePct >= ASSISTANT_MEMORY_HIT_RATE.highHitRatePctThreshold
    ? "high_hit"
    : "needs_verification";
}

/** Formats canonical per-item usage pair (`采用 N 次 · 召回 M 次`). */
export function formatMemoryUsagePair(
  node: Pick<AssistantMemoryNode, "recallCount" | "usefulCount">,
): string {
  const useful = normalizeMemoryHitCount(node.usefulCount);
  const recalls = normalizeMemoryHitCount(node.recallCount);
  return `采用 ${useful} 次 · 召回 ${recalls} 次`;
}

/** Formats honest per-item hit-rate label without `NaN%` or misleading `0%` on never-recalled items. */
export function formatMemoryHitRateBadge(
  node: Pick<AssistantMemoryNode, "recallCount" | "usefulCount">,
): string {
  const recalls = normalizeMemoryHitCount(node.recallCount);
  const useful = normalizeMemoryHitCount(node.usefulCount);
  if (recalls <= 0) {
    return useful > 0 ? `已采用 ${useful} 次` : "尚未召回";
  }
  const pct = computeMemoryUtilizationRatePct(useful, recalls);
  return `命中率 ${pct}%`;
}

/** A pre-V3 record is active unless archived. Unverified candidates never count as active hits. */
export function isMemoryNodeActive(node: Pick<AssistantMemoryNode, "validity" | "memoryStatus">): boolean {
  return node.validity !== "historical" && (node.memoryStatus === undefined || node.memoryStatus === "active");
}

/** Single-source predicate matching hit-efficiency buckets & `unhit` strictly over active nodes. */
export function matchesMemoryHitFilter(
  node: Pick<AssistantMemoryNode, "recallCount" | "usefulCount" | "validity" | "memoryStatus">,
  hitFilter: AssistantMemoryHitBucket | "unhit",
): boolean {
  if (!isMemoryNodeActive(node)) return false;
  if (hitFilter === "unhit") return normalizeMemoryHitCount(node.usefulCount) === 0;
  return classifyMemoryHitBucket(node) === hitFilter;
}

/**
 * Computes aggregate hit-rate, adoption, recall, and disjoint bucket counts strictly over active
 * (non-`historical`) memory nodes so archived duplicates never double-count or distort denominators.
 * Guarantees:
 * - `highHitNodes + needsVerificationNodes + neverRecalledNodes === activeNodes`
 * - `usefulNodes + unhitNodes === activeNodes`
 */
export function computeMemoryMeshHitSummary(
  nodes: Iterable<Pick<AssistantMemoryNode, "recallCount" | "usefulCount" | "validity" | "memoryStatus">>,
): AssistantMemoryHitSummary {
  let totalNodes = 0;
  let activeNodes = 0;
  let recalledNodes = 0;
  let neverRecalledNodes = 0;
  let usefulNodes = 0;
  let unhitNodes = 0;
  let highHitNodes = 0;
  let needsVerificationNodes = 0;
  let totalRecalls = 0;
  let totalUseful = 0;

  for (const node of nodes) {
    totalNodes += 1;
    if (!isMemoryNodeActive(node)) continue;
    activeNodes += 1;
    const rc = normalizeMemoryHitCount(node.recallCount);
    const uc = normalizeMemoryHitCount(node.usefulCount);
    totalRecalls += rc;
    totalUseful += uc;
    if (rc > 0) recalledNodes += 1;
    if (uc > 0) usefulNodes += 1;
    else unhitNodes += 1;
    const bucket = classifyMemoryHitBucket(node);
    if (bucket === "high_hit") highHitNodes += 1;
    else if (bucket === "needs_verification") needsVerificationNodes += 1;
    else neverRecalledNodes += 1;
  }

  const scale = ASSISTANT_MEMORY_HIT_RATE.percentScale;
  const recalledRatePct = activeNodes > 0 ? Number(((recalledNodes * scale) / activeNodes).toFixed(1)) : 0;
  const effectiveUtilizationPct = activeNodes > 0 ? Number(((usefulNodes * scale) / activeNodes).toFixed(1)) : 0;
  const utilizationRatePct = computeMemoryUtilizationRatePct(totalUseful, totalRecalls);

  return {
    totalNodes,
    activeNodes,
    recalledNodes,
    neverRecalledNodes,
    usefulNodes,
    unhitNodes,
    highHitNodes,
    needsVerificationNodes,
    totalRecalls,
    totalUseful,
    utilizationRatePct,
    recalledRatePct,
    effectiveUtilizationPct,
  };
}

/** Strict deterministic total-order comparator for memory list sorting across Desktop & Mobile. */
export function compareMemoryNodesBySort(
  a: AssistantMemoryNode,
  b: AssistantMemoryNode,
  sort: AssistantMemorySortKey,
): number {
  const usefulA = normalizeMemoryHitCount(a.usefulCount);
  const usefulB = normalizeMemoryHitCount(b.usefulCount);
  const recallA = normalizeMemoryHitCount(a.recallCount);
  const recallB = normalizeMemoryHitCount(b.recallCount);
  const rateRawA = computeMemoryNodeHitRatePct(a);
  const rateRawB = computeMemoryNodeHitRatePct(b);
  const rateRankA = rateRawA !== null ? rateRawA : usefulA > 0 ? ASSISTANT_MEMORY_HIT_RATE.percentScale : -1;
  const rateRankB = rateRawB !== null ? rateRawB : usefulB > 0 ? ASSISTANT_MEMORY_HIT_RATE.percentScale : -1;

  if (sort === "hit_rate_desc") {
    if (rateRankA !== rateRankB) return rateRankB - rateRankA;
    if (usefulA !== usefulB) return usefulB - usefulA;
    if (recallA !== recallB) return recallB - recallA;
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
    return a.id.localeCompare(b.id);
  }
  if (sort === "useful_desc") {
    if (usefulA !== usefulB) return usefulB - usefulA;
    if (rateRankA !== rateRankB) return rateRankB - rateRankA;
    if (recallA !== recallB) return recallB - recallA;
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
    return a.id.localeCompare(b.id);
  }
  if (sort === "recall_desc") {
    if (recallA !== recallB) return recallB - recallA;
    if (usefulA !== usefulB) return usefulB - usefulA;
    if (rateRankA !== rateRankB) return rateRankB - rateRankA;
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
    return a.id.localeCompare(b.id);
  }
  if (sort === "updated_desc") {
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
    if (usefulA !== usefulB) return usefulB - usefulA;
    return a.id.localeCompare(b.id);
  }
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  const attDiff = b.attention - a.attention;
  if (Math.abs(attDiff) > ASSISTANT_MEMORY_HIT_RATE.attentionTieEpsilon) return attDiff;
  const confDiff = b.confidence - a.confidence;
  if (Math.abs(confDiff) > ASSISTANT_MEMORY_HIT_RATE.attentionTieEpsilon) return confDiff;
  return a.id.localeCompare(b.id);
}

export interface AssistantMemoryConsolidationResult {
  archived: number;
  merged: number;
  prunedEdges: number;
  promoted: number;
  stats: AssistantMemoryMeshStats;
}

export interface AssistantMemoryResetResult {
  removedNodes: number;
  removedEdges: number;
  keptNodes: number;
  seededNodes: number;
  stats: AssistantMemoryMeshStats;
}

export interface AssistantMemoryListResponse {
  nodes: AssistantMemoryNode[];
  edges: AssistantMemoryEdge[];
  hits?: AssistantMemorySearchHit[];
  stats: AssistantMemoryMeshStats;
}

export interface AssistantMemorySearchResponse {
  query: string;
  hits: AssistantMemorySearchHit[];
  edges: AssistantMemoryEdge[];
  stats: AssistantMemoryMeshStats;
}

export interface AssistantMemoryCreateInput extends AssistantMemoryMetadata {
  fact: string;
  summary?: string;
  category?: string;
  tags?: string[];
  temporalKind?: AssistantMemoryTemporalKind;
  authority?: AssistantMemoryAuthority;
  confidence?: number;
  pinned?: boolean;
  sourceQuote?: string;
  appliesTo?: string;
  falsifiedBy?: string;
  topicKey?: string;
  sources?: AssistantMemorySource[];
  linkedTaskIds?: string[];
  evolutionReason?: string;
  linkTo?: Array<{ targetId: string; relation?: AssistantMemoryEdgeRelation; weight?: number; reason?: string }>;
}

export interface AssistantMemoryPatchInput extends AssistantMemoryMetadata {
  fact?: string;
  summary?: string;
  category?: string | null;
  tags?: string[];
  temporalKind?: AssistantMemoryTemporalKind;
  validity?: AssistantMemoryValidity;
  confidence?: number;
  pinned?: boolean;
  sourceQuote?: string | null;
  appliesTo?: string | null;
  falsifiedBy?: string | null;
  topicKey?: string | null;
  sources?: AssistantMemorySource[];
  linkedTaskIds?: string[];
  evolutionReason?: string;
}

export interface AssistantMemoryEdgeInput {
  sourceId: string;
  targetId: string;
  relation?: AssistantMemoryEdgeRelation;
  weight?: number;
  origin?: AssistantMemoryEdgeOrigin;
  reason?: string;
}

/** Centralized bounded limits for cloud associative memory mesh storage & API. */
export const ASSISTANT_MEMORY_LIMITS = {
  maxNodes: 2_000,
  maxEdges: 12_000,
  maxFactChars: 480,
  maxSummaryChars: 160,
  maxCategoryChars: 32,
  maxTagsPerNode: 12,
  maxTagChars: 32,
  maxQuoteChars: 320,
  maxTopicKeyChars: 96,
  maxSourcesPerNode: 12,
  maxLinkedTaskIds: 12,
  maxSourceExcerptChars: 200,
  maxSourceLabelChars: 96,
  maxEvolutionEntries: 12,
  maxSearchLimit: 50,
  defaultSearchLimit: 12,
  maxAutoLinksPerWrite: 6,
  halfLifeSec: {
    current_state: 6 * 3_600,
    recent_pattern: 3 * 86_400,
    commitment: 7 * 86_400,
    episodic: 14 * 86_400,
    stable_preference: 30 * 86_400,
    understanding: 30 * 86_400,
  },
} as const;
