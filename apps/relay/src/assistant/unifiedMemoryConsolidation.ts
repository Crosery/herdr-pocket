/**
 * Write-Time Deduplication & Consolidation Engine (`ADD / UPDATE / MERGE / NOOP`).
 *
 * Ensures manual notes and assistant captures converge onto clean, non-redundant entries:
 * - `NOOP`: exact or near-identical paraphrase already stored.
 * - `UPDATE`: same canonical `topicKey` or explicit replacement/evolution of an existing fact.
 * - `MERGE`: same topic/subject carrying complementary, non-contradictory detail that can be
 *   synthesized cleanly into one cohesive record without losing clauses or duplicating prefixes.
 * - `ADD`: genuinely novel fact, opposite polarity rule, or distinct numbered/timed entity.
 */
import type {
  AssistantMemoryAuthority,
  AssistantMemoryNode,
  UnifiedMemoryCategory,
  UnifiedMemoryWriteAction,
} from "@herdr-pocket/protocol";
import { classifyUnifiedMemoryCategory } from "@herdr-pocket/protocol";
import {
  RECONCILE_NOOP_CONTAINMENT_MIN,
  RECONCILE_NOOP_JACCARD_MIN,
  RECONCILE_UPDATE_JACCARD_MIN,
  RECONCILE_UPDATE_MIN_SHARED_TOKENS,
  computeSemanticOverlap,
  detectNegationPolarity,
  extractDistinctiveIdentifiers,
  extractSemanticTokens,
} from "./memoryPolicy.ts";

export interface UnifiedWriteCandidate {
  content: string;
  category?: UnifiedMemoryCategory;
  topicKey?: string;
  authority: AssistantMemoryAuthority;
  /** Optional explicit intent hint when a caller intentionally replaces vs merges. */
  evolutionReason?: string;
}

export interface UnifiedWriteDecision {
  action: UnifiedMemoryWriteAction;
  targetId?: string;
  mergedContent?: string;
  similarity: number;
  reason: string;
}

// ---------------------------------------------------------------------------
// Documented Consolidation Thresholds
// ---------------------------------------------------------------------------

/** Minimum Jaccard similarity for complementary same-category `MERGE`. */
const MERGE_JACCARD_MIN = 0.28;
/** Minimum containment ratio for complementary same-category `MERGE`. */
const MERGE_CONTAINMENT_MIN = 0.5;
/** Minimum shared semantic tokens required before merging two distinct entries. */
const MERGE_MIN_SHARED_TOKENS = 2;
/** Maximum merged character count kept inside a concise unified memory fact. */
const MERGE_MAX_CHARS = 480;

const EXPLICIT_REPLACEMENT_SIGNAL_RE =
  /(?:改为|改成|改到|改在|换成|换到|变更为|更新为|不再|取消|作废|以此为准|改期|搬到|移到|\bchanged\s+to\b|\breplaced\s+by\b|\bmoved\s+to\b)/i;

const CLAUSE_SPLIT_RE = /[。！？!?;；\r\n]+/;
const TOPIC_PREFIX_SPLIT_RE = /^([^：:]{2,18})[：:]\s*(.+)$/;
const SIGNED_NUM_RE = /[+-]\d+(?:\.\d+)?/g;

function hasSignedNumberConflict(a: string, b: string): boolean {
  const numsA = [...a.matchAll(SIGNED_NUM_RE)].map((m) => m[0]);
  const numsB = [...b.matchAll(SIGNED_NUM_RE)].map((m) => m[0]);
  if (numsA.length === 0 || numsB.length === 0) return false;
  const setB = new Set(numsB);
  return numsA.some((n) => !setB.has(n));
}

function normalizeClauseCompare(text: string): string {
  return text
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/[\s，,。！？!?;；、]+/g, "");
}

function splitCleanClauses(text: string): string[] {
  return text
    .split(CLAUSE_SPLIT_RE)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Synthesizes complementary detail from `incoming` into `existing` without repeating shared
 * topic prefixes (`主题：...`) or redundant clauses. Returns `null` when merging would exceed
 * `MERGE_MAX_CHARS` or add zero new information.
 */
export function synthesizeMergedMemoryContent(existing: string, incoming: string): string | null {
  const base = existing.trim();
  const next = incoming.trim();
  if (!base || !next) return null;

  const basePrefix = TOPIC_PREFIX_SPLIT_RE.exec(base);
  const nextPrefix = TOPIC_PREFIX_SPLIT_RE.exec(next);
  let bodyToAppend = next;
  if (
    basePrefix &&
    nextPrefix &&
    normalizeClauseCompare(basePrefix[1]!) === normalizeClauseCompare(nextPrefix[1]!)
  ) {
    bodyToAppend = nextPrefix[2]!.trim();
  }

  const existingClauses = splitCleanClauses(base);
  const existingKeys = new Set(existingClauses.map(normalizeClauseCompare));
  const novelClauses: string[] = [];

  for (const clause of splitCleanClauses(bodyToAppend)) {
    const key = normalizeClauseCompare(clause);
    if (!key || existingKeys.has(key)) continue;
    const alreadyCovered = existingClauses.some((ex) => {
      const ov = computeSemanticOverlap(ex, clause);
      return !ov.conflictingIdentifiers && (ov.jaccard >= RECONCILE_NOOP_JACCARD_MIN || ov.containment >= RECONCILE_NOOP_CONTAINMENT_MIN);
    });
    if (alreadyCovered) continue;
    existingKeys.add(key);
    novelClauses.push(clause);
  }

  if (novelClauses.length === 0) return null;

  const strippedBase = base.replace(/[。；;]+$/u, "");
  const separator = /[\r\n]/.test(base) ? "\n" : "；";
  const combined = `${strippedBase}${separator}${novelClauses.join("；")}`;
  if (combined.length > MERGE_MAX_CHARS) return null;
  return combined;
}

function hasSharedTopicPrefix(a: string, b: string): boolean {
  const pa = TOPIC_PREFIX_SPLIT_RE.exec(a.trim());
  const pb = TOPIC_PREFIX_SPLIT_RE.exec(b.trim());
  if (!pa || !pb) return false;
  return normalizeClauseCompare(pa[1]!) === normalizeClauseCompare(pb[1]!);
}

/**
 * Checks whether two entries sharing an explicit `主题：` prefix carry genuinely complementary
 * bodies (disjoint non-contradictory sub-facts rather than opposite polarity on the same target).
 */
function areComplementarySharedPrefixBodies(a: string, b: string): boolean {
  const pa = TOPIC_PREFIX_SPLIT_RE.exec(a.trim());
  const pb = TOPIC_PREFIX_SPLIT_RE.exec(b.trim());
  if (!pa || !pb) return false;
  if (normalizeClauseCompare(pa[1]!) !== normalizeClauseCompare(pb[1]!)) return false;
  const bodyA = pa[2]!.trim();
  const bodyB = pb[2]!.trim();
  const idsA = extractDistinctiveIdentifiers(bodyA);
  const idsB = extractDistinctiveIdentifiers(bodyB);
  if (idsA.size > 0 && idsB.size > 0 && ![...idsA].some((id) => idsB.has(id))) {
    return false;
  }
  const tokA = extractSemanticTokens(bodyA);
  const tokB = extractSemanticTokens(bodyB);
  let bodyShared = 0;
  for (const t of tokA) if (tokB.has(t)) bodyShared += 1;
  // Opposite polarity over heavily overlapping body terms signals direct contradiction, not complement.
  if (detectNegationPolarity(bodyA) !== detectNegationPolarity(bodyB) && bodyShared >= MERGE_MIN_SHARED_TOKENS) {
    return false;
  }
  return true;
}

/**
 * Decides whether a new write should `ADD`, `UPDATE`, `MERGE`, or `NOOP` against active nodes.
 * Preserves owner/pinned protection: inferred automated writes never silently overwrite owner rules.
 */
export function decideUnifiedWriteAction(
  candidate: UnifiedWriteCandidate,
  existingActive: readonly Pick<
    AssistantMemoryNode,
    "id" | "fact" | "category" | "topicKey" | "authority" | "pinned" | "validity" | "temporalKind" | "memoryKind" | "tags"
  >[],
): UnifiedWriteDecision {
  const cleanIncoming = candidate.content.trim();
  const normIncoming = cleanIncoming.toLowerCase();
  if (!cleanIncoming) {
    return { action: "NOOP", similarity: 0, reason: "empty_content" };
  }

  const incomingCategory = candidate.category;
  const incomingIsReplacement =
    Boolean(candidate.evolutionReason?.trim()) || EXPLICIT_REPLACEMENT_SIGNAL_RE.test(cleanIncoming);
  const incomingNeg = detectNegationPolarity(cleanIncoming);
  const incomingIds = extractDistinctiveIdentifiers(cleanIncoming);

  let bestNode: (typeof existingActive)[number] | null = null;
  let bestScore = 0;
  let bestOverlap = { jaccard: 0, containment: 0, sharedCount: 0, conflictingIdentifiers: false };
  let bestSharedPrefix = false;

  for (const node of existingActive) {
    if (node.validity === "historical") continue;
    const nodeFact = node.fact.trim();
    const normNode = nodeFact.toLowerCase();

    // 1. Canonical topicKey match: exact duplicate -> NOOP, complementary -> MERGE, replacement -> UPDATE.
    if (candidate.topicKey && node.topicKey && node.topicKey === candidate.topicKey) {
      if (normNode === normIncoming) {
        return { action: "NOOP", targetId: node.id, similarity: 1, reason: "exact_topic_duplicate" };
      }
      if (candidate.authority === "inferred" && (node.authority === "owner" || node.pinned)) {
        continue;
      }
      const samePolarity = incomingNeg === detectNegationPolarity(nodeFact);
      const nodeIds = extractDistinctiveIdentifiers(nodeFact);
      const hasConflictingIds =
        incomingIds.size > 0 && nodeIds.size > 0 && ![...incomingIds].some((id) => nodeIds.has(id));
      if (!incomingIsReplacement && samePolarity && !hasConflictingIds) {
        const merged = synthesizeMergedMemoryContent(nodeFact, cleanIncoming);
        if (merged) {
          return {
            action: "MERGE",
            targetId: node.id,
            mergedContent: merged,
            similarity: 1,
            reason: "topic_key_complementary_merge",
          };
        }
      }
      return { action: "UPDATE", targetId: node.id, similarity: 1, reason: "canonical_topic_update" };
    }

    // 2. Exact normalized fact match -> NOOP.
    if (normNode === normIncoming) {
      return { action: "NOOP", targetId: node.id, similarity: 1, reason: "exact_fact_duplicate" };
    }

    const overlap = computeSemanticOverlap(cleanIncoming, nodeFact);
    const signedConflict = hasSignedNumberConflict(cleanIncoming, nodeFact);
    const sharedPrefix = hasSharedTopicPrefix(cleanIncoming, nodeFact);
    if (overlap.conflictingIdentifiers || signedConflict) {
      const protectedNode = candidate.authority === "inferred" && (node.authority === "owner" || node.pinned);
      if (sharedPrefix && !protectedNode) {
        if (incomingIsReplacement) {
          const tokA = extractSemanticTokens(cleanIncoming);
          const tokB = extractSemanticTokens(nodeFact);
          let shared = 0;
          for (const t of tokA) if (tokB.has(t)) shared += 1;
          if (shared >= MERGE_MIN_SHARED_TOKENS) {
            return {
              action: "UPDATE",
              targetId: node.id,
              similarity: 0.7,
              reason: "prefix_topic_replacement",
            };
          }
        } else if (areComplementarySharedPrefixBodies(cleanIncoming, nodeFact)) {
          const merged = synthesizeMergedMemoryContent(nodeFact, cleanIncoming);
          if (merged) {
            return {
              action: "MERGE",
              targetId: node.id,
              mergedContent: merged,
              similarity: 0.75,
              reason: "shared_topic_prefix_complementary_merge",
            };
          }
        }
      }
      continue;
    }

    const composite = Math.max(overlap.jaccard, overlap.containment * 0.85) + (sharedPrefix ? 0.18 : 0);
    if (composite > bestScore) {
      bestScore = composite;
      bestOverlap = overlap;
      bestNode = node;
      bestSharedPrefix = sharedPrefix;
    }
  }

  if (!bestNode) {
    return { action: "ADD", similarity: 0, reason: "novel_memory" };
  }

  const protectedTarget = candidate.authority === "inferred" && (bestNode.authority === "owner" || bestNode.pinned);

  // 3. Near-identical paraphrase -> NOOP.
  if (
    bestOverlap.jaccard >= RECONCILE_NOOP_JACCARD_MIN ||
    (bestOverlap.containment >= RECONCILE_NOOP_CONTAINMENT_MIN &&
      bestOverlap.sharedCount >= RECONCILE_UPDATE_MIN_SHARED_TOKENS &&
      cleanIncoming.length <= bestNode.fact.trim().length + 8)
  ) {
    return {
      action: "NOOP",
      targetId: bestNode.id,
      similarity: Number(Math.max(bestOverlap.jaccard, bestOverlap.containment).toFixed(3)),
      reason: "semantic_near_duplicate",
    };
  }

  if (protectedTarget) {
    return { action: "ADD", similarity: Number(bestOverlap.jaccard.toFixed(3)), reason: "protected_owner_target" };
  }

  const nodeCategory = classifyUnifiedMemoryCategory({
    category: bestNode.category,
    pinned: bestNode.pinned,
    temporalKind: bestNode.temporalKind,
    memoryKind: bestNode.memoryKind,
    tags: bestNode.tags,
    content: bestNode.fact,
  });
  const sameCategory = !incomingCategory || incomingCategory === nodeCategory;

  // 4. Explicit replacement wording with high overlap -> UPDATE in place.
  if (
    incomingIsReplacement &&
    bestOverlap.sharedCount >= RECONCILE_UPDATE_MIN_SHARED_TOKENS &&
    (bestOverlap.jaccard >= RECONCILE_UPDATE_JACCARD_MIN || bestSharedPrefix)
  ) {
    return {
      action: "UPDATE",
      targetId: bestNode.id,
      similarity: Number(Math.max(bestOverlap.jaccard, bestOverlap.containment).toFixed(3)),
      reason: "explicit_fact_update",
    };
  }

  // 5. Same topic / category carrying complementary detail -> MERGE cleanly.
  if (
    sameCategory &&
    bestOverlap.sharedCount >= MERGE_MIN_SHARED_TOKENS &&
    (bestSharedPrefix ||
      bestOverlap.jaccard >= MERGE_JACCARD_MIN ||
      bestOverlap.containment >= MERGE_CONTAINMENT_MIN)
  ) {
    const merged = synthesizeMergedMemoryContent(bestNode.fact, cleanIncoming);
    if (merged) {
      return {
        action: "MERGE",
        targetId: bestNode.id,
        mergedContent: merged,
        similarity: Number(Math.max(bestOverlap.jaccard, bestOverlap.containment).toFixed(3)),
        reason: bestSharedPrefix ? "shared_topic_prefix_merge" : "complementary_detail_merge",
      };
    }
    if (bestOverlap.jaccard >= RECONCILE_UPDATE_JACCARD_MIN) {
      return {
        action: "UPDATE",
        targetId: bestNode.id,
        similarity: Number(bestOverlap.jaccard.toFixed(3)),
        reason: "semantic_fact_refinement",
      };
    }
  }

  return {
    action: "ADD",
    similarity: Number(bestOverlap.jaccard.toFixed(3)),
    reason: "distinct_memory",
  };
}
