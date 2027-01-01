/**
 * Bridge & Migration Helpers for Unified Dual-Tier Memory (= Memo).
 *
 * Keeps `assistant.ts` and `unifiedMemoryService.ts` concise and below file-size limits:
 * - Zero-data-loss idempotent migration from `assistant_memos` into `MemoryMeshStore`
 * - `rememberUserFact` ADD / UPDATE / MERGE write bridge
 * - `recall_memories` SQLite FTS5 hybrid hit blending
 */
import {
  ASSISTANT_MEMORY_LIMITS,
  UNIFIED_MEMORY_CATEGORY_META,
  classifyUnifiedMemoryCategory,
  deriveMemoTitleAndExcerpt,
  parseExplicitUnifiedCategory,
  toStoredCategoryLabel,
  type AssistantMemoryAuthority,
  type AssistantMemoryEdge,
  type AssistantMemoryEdgeRelation,
  type AssistantMemoryMeshStats,
  type AssistantMemoryNode,
  type AssistantMemorySearchHit,
  type AssistantMemorySource,
  type AssistantMemoryTemporalKind,
  type UnifiedMemoryCategory,
  type UnifiedMemoryMigrationReport,
  type UnifiedMemorySearchRequest,
  type UnifiedMemorySearchResponse,
} from "@herdr-pocket/protocol";
import type { MemoryMeshStore } from "./memoryStore.ts";
import type { AssistantMemoStore } from "./memoStore.ts";
import { resolveMemoryMetadata } from "./memoryMetadata.ts";
import { decideUnifiedWriteAction } from "./unifiedMemoryConsolidation.ts";

interface UnifiedMemorySearch {
  search(req: UnifiedMemorySearchRequest, opts?: { scopes?: readonly string[]; nowMs?: number }): UnifiedMemorySearchResponse;
}

export const CHECKLIST_LINE_RE = /^\s*[-*]\s+\[[ xX]\]\s+/m;
const SUMMARY_MAX_CHARS = 64;

export function needsVerbatimMemoBacking(content: string): boolean {
  return content.length > ASSISTANT_MEMORY_LIMITS.maxFactChars || CHECKLIST_LINE_RE.test(content);
}

export function summarizeForFact(content: string): { fact: string; summary: string } {
  const trimmed = content.trim();
  const { title } = deriveMemoTitleAndExcerpt(trimmed);
  const summary = title.slice(0, SUMMARY_MAX_CHARS);
  if (trimmed.length <= ASSISTANT_MEMORY_LIMITS.maxFactChars) {
    return { fact: trimmed, summary };
  }
  const compact = trimmed.replace(/\r\n?/g, "\n").slice(0, ASSISTANT_MEMORY_LIMITS.maxFactChars - 1).trimEnd();
  return { fact: `${compact}…`, summary };
}

export function resolveCategoryInput(
  raw: UnifiedMemoryCategory | string | undefined,
  content: string,
  pinned: boolean,
): UnifiedMemoryCategory {
  const explicit = parseExplicitUnifiedCategory(raw);
  if (explicit) return explicit;
  return classifyUnifiedMemoryCategory({
    category: typeof raw === "string" ? raw : undefined,
    pinned,
    content,
    sourceType: CHECKLIST_LINE_RE.test(content) ? "memo" : "memory",
  });
}

export function normalizeMemoIdArg(id: string): string | null {
  const trimmed = id.trim();
  if (trimmed.startsWith("memo:")) return trimmed.slice("memo:".length).trim() || null;
  if (trimmed.startsWith("memo_")) return trimmed;
  return null;
}

/**
 * Idempotently migrates unlinked active legacy memos (`assistant_memos`) into canonical
 * unified memory nodes (`assistant_memories`) with 1:1 `linked_memory_node_id` binding.
 */
export function migrateLegacyMemosToUnified(deps: {
  memoryMesh: MemoryMeshStore;
  memoStore: AssistantMemoStore;
  assistantId: string;
  nowMs: number;
}): UnifiedMemoryMigrationReport {
  const { memoryMesh, memoStore, assistantId, nowMs } = deps;
  const activeMemos = memoStore.list({ assistantId, includeDeleted: false }).memos;
  let migratedCount = 0;
  let skippedAlreadyLinked = 0;
  let skippedEmpty = 0;

  for (const memo of activeMemos) {
    if (memo.linkedMemoryNodeId && memoryMesh.get(memo.linkedMemoryNodeId, nowMs)) {
      skippedAlreadyLinked += 1;
      continue;
    }
    const trimmed = memo.content.trim();
    if (!trimmed) {
      skippedEmpty += 1;
      continue;
    }
    const { fact, summary } = summarizeForFact(trimmed);
    const category = classifyUnifiedMemoryCategory({
      pinned: memo.pinned,
      sourceType: "memo",
      content: trimmed,
    });
    const storedCategory = toStoredCategoryLabel(category);
    const temporalKind = UNIFIED_MEMORY_CATEGORY_META[category].defaultTemporalKind;
    const scope =
      memo.aiScope === "project" && memo.projectId?.trim()
        ? `project:${memo.projectId.trim().toLowerCase()}`
        : "global";
    const created = memoryMesh.create(
      {
        fact,
        summary,
        category: storedCategory,
        tags: [storedCategory],
        temporalKind,
        authority: "owner",
        pinned: memo.pinned,
        scope,
        sources: [{ kind: "manual", excerpt: summary, at: memo.updatedAt || nowMs }],
      },
      {
        nowMs: memo.updatedAt || nowMs,
        defaultAuthority: "owner",
        explicitRemember: true,
        distinct: true,
      },
    );
    memoStore.setLinkedMemoryNodeId(memo.id, created.node.id);
    migratedCount += 1;
  }

  return {
    migratedCount,
    skippedAlreadyLinked,
    skippedEmpty,
    revision: memoryMesh.stats(nowMs).revision + memoStore.getRevision(),
  };
}

/** Runs write-time ADD / UPDATE / MERGE consolidation for `Assistant.rememberUserFact`. */
export function writeOrMergeAssistantMemory(
  memoryMesh: MemoryMeshStore,
  input: {
    fact: string;
    summary?: string;
    category?: string;
    tags?: string[];
    temporalKind?: AssistantMemoryTemporalKind;
    authority: AssistantMemoryAuthority;
    pinned?: boolean;
    sourceQuote?: string;
    topicKey?: string;
    sources?: AssistantMemorySource[];
    linkedTaskIds?: string[];
    evolutionReason?: string;
    scope?: string;
    linkTo?: Array<{ targetId: string; relation: AssistantMemoryEdgeRelation }>;
  },
  opts: { nowMs: number; reconcileSemantic?: boolean; explicitRemember?: boolean },
): { node: AssistantMemoryNode; edges: AssistantMemoryEdge[]; stats: AssistantMemoryMeshStats; replaced: boolean } {
  if (opts.reconcileSemantic) {
    const targetScope = resolveMemoryMetadata({
      scope: input.scope,
      category: input.category,
      temporalKind: input.temporalKind,
      sources: input.sources,
    }).scope;
    const peers = memoryMesh
      .list({ nowMs: opts.nowMs, activeOnly: true })
      .nodes.filter((n) => (n.scope || "global") === targetScope);
    const decision = decideUnifiedWriteAction(
      {
        content: input.fact,
        topicKey: input.topicKey,
        authority: input.authority,
        evolutionReason: input.evolutionReason,
      },
      peers,
    );
    if (decision.action === "MERGE" && decision.targetId && decision.mergedContent) {
      const target = memoryMesh.get(decision.targetId, opts.nowMs);
      const updated = memoryMesh.update(
        decision.targetId,
        {
          fact: decision.mergedContent,
          ...(input.summary ? { summary: input.summary } : {}),
          ...(input.category ? { category: input.category } : {}),
          ...(input.tags?.length ? { tags: [...new Set([...(target?.tags ?? []), ...input.tags])] } : {}),
          ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
          ...(input.topicKey ? { topicKey: input.topicKey } : {}),
          ...(input.sources?.length ? { sources: input.sources } : {}),
          ...(input.linkedTaskIds?.length
            ? { linkedTaskIds: [...new Set([...(target?.linkedTaskIds ?? []), ...input.linkedTaskIds])] }
            : {}),
          evolutionReason: input.evolutionReason ?? "同主题自动合并补充",
        },
        { nowMs: opts.nowMs, explicitRemember: opts.explicitRemember },
      );
      return { ...updated, replaced: true };
    }
  }
  return memoryMesh.create(input, {
    nowMs: opts.nowMs,
    defaultAuthority: input.authority,
    explicitRemember: opts.explicitRemember,
    reconcileSemantic: opts.reconcileSemantic,
  });
}

/** Appends novel SQLite FTS5 hybrid hits into `recall_memories` output without duplicating existing hits. */
export function blendFtsRecallHits(
  unifiedMemory: UnifiedMemorySearch,
  hits: AssistantMemorySearchHit[],
  opts: { query: string; limit: number; scopes: readonly string[]; nowMs: number },
): void {
  if (hits.length >= opts.limit) return;
  const seenIds = new Set(hits.map((h) => h.node.id));
  const ftsExtra = unifiedMemory.search(
    { query: opts.query, limit: opts.limit, recordRecall: true },
    { scopes: opts.scopes, nowMs: opts.nowMs },
  ).hits;
  for (const item of ftsExtra) {
    if (hits.length >= opts.limit) break;
    if (!item.node || seenIds.has(item.node.id)) continue;
    seenIds.add(item.node.id);
    hits.push({
      node: item.node,
      score: item.matchScore ?? 0.5,
      lexicalScore: item.matchScore ?? 0.5,
      graphScore: 0,
      recencyScore: 0.5,
      hop: 0,
      viaNodeIds: [],
      viaEdgeIds: [],
      matchedTerms: item.matchedTerms ?? [opts.query],
    });
  }
}
