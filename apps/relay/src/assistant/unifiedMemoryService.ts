/**
 * Unified Dual-Tier Memory (= Memo) Service.
 *
 * Bridges cloud sealed `MemoryMeshStore` (`assistant_memories`) and verbatim user notes
 * (`assistant_memos`) into ONE consistent memory engine:
 * - Zero-data-loss idempotent migration of legacy memos into unified memory nodes while
 *   keeping 1:1 `linked_memory_node_id` pointers for checklists & long verbatim text.
 * - Tier 1 (Core Memory): pinned & `core`-category entries bounded by `UNIFIED_MEMORY_CORE_TOKEN_BUDGET`.
 * - Tier 2 (Recall Memory): offline SQLite FTS5 BM25 + recency decay + pin + category/tag hybrid search.
 * - Write-time consolidation (`ADD / UPDATE / MERGE / NOOP`) preventing duplicate bloat while
 *   ensuring user UI writes and assistant tool writes operate on the exact same records.
 */
import {
  UNIFIED_MEMORY_CATEGORY_META,
  UNIFIED_MEMORY_CORE_TOKEN_BUDGET,
  matchesUnifiedMemoryFilter,
  parseExplicitUnifiedCategory,
  projectMemoToUnifiedItem,
  projectNodeToUnifiedItem,
  selectBudgetedCoreMemories,
  toStoredCategoryLabel,
  type AssistantMemoRecord,
  type AssistantMemoryAuthority,
  type AssistantMemoryNode,
  type AssistantMemorySource,
  type UnifiedMemoryCategory,
  type UnifiedMemoryCreateInput,
  type UnifiedMemoryFilterId,
  type UnifiedMemoryItem,
  type UnifiedMemoryListResponse,
  type UnifiedMemoryMigrationReport,
  type UnifiedMemoryOrigin,
  type UnifiedMemoryPatchInput,
  type UnifiedMemorySearchRequest,
  type UnifiedMemorySearchResponse,
  type UnifiedMemoryWriteAction,
  type UnifiedMemoryWriteResult,
} from "@herdr-pocket/protocol";
import { ConfigError } from "./configContract.ts";
import { memoryScope } from "./memoryMetadata.ts";
import { forgetAcrossStores, syncStructuredRulesOnFactChange } from "./memoryPromptPolicy.ts";
import type { MemoryMeshStore } from "./memoryStore.ts";
import type { AssistantMemoStore } from "./memoStore.ts";
import type { StructuredMemoryStore } from "./structuredMemory.ts";
import {
  CHECKLIST_LINE_RE,
  migrateLegacyMemosToUnified,
  needsVerbatimMemoBacking,
  normalizeMemoIdArg,
  resolveCategoryInput,
  summarizeForFact,
} from "./unifiedMemoryBridge.ts";
import { decideUnifiedWriteAction } from "./unifiedMemoryConsolidation.ts";
import { UnifiedMemoryFtsIndex, type FtsIndexDocument } from "./unifiedMemoryFts.ts";

export interface UnifiedMemoryServiceOptions {
  memoryMesh: MemoryMeshStore;
  memoStore: AssistantMemoStore;
  structuredMemory?: StructuredMemoryStore;
  /** Lazy resolver used when `UnifiedMemoryService` is constructed before `Assistant` creates `fiveLayer.structuredMemory`. */
  getStructuredMemory?: () => StructuredMemoryStore | undefined;
  now?: () => number;
  coreTokenBudget?: number;
  /** When true (default), migrates unlinked legacy memos on first access with zero data loss. */
  autoMigrateLegacyMemos?: boolean;
}

export interface UnifiedMemoryListOptions {
  assistantId?: string;
  scopes?: readonly string[];
  q?: string;
  category?: UnifiedMemoryCategory | UnifiedMemoryFilterId;
  origin?: UnifiedMemoryOrigin;
  tier?: "core" | "recall";
  limit?: number;
  nowMs?: number;
}

export class UnifiedMemoryService {
  private readonly memoryMesh: MemoryMeshStore;
  private readonly memoStore: AssistantMemoStore;
  private readonly structuredMemory?: StructuredMemoryStore;
  private readonly getStructuredMemory?: () => StructuredMemoryStore | undefined;
  private readonly nowFn: () => number;
  private readonly coreTokenBudget: number;
  private readonly autoMigrateLegacyMemos: boolean;
  private readonly fts = new UnifiedMemoryFtsIndex();
  private lastMeshRevision = -1;
  private lastMemoRevision = -1;
  private migratedOnBoot = false;

  constructor(opts: UnifiedMemoryServiceOptions) {
    this.memoryMesh = opts.memoryMesh;
    this.memoStore = opts.memoStore;
    this.structuredMemory = opts.structuredMemory;
    this.getStructuredMemory = opts.getStructuredMemory;
    this.nowFn = opts.now ?? (() => Date.now());
    this.coreTokenBudget = Math.max(32, Math.floor(opts.coreTokenBudget ?? UNIFIED_MEMORY_CORE_TOKEN_BUDGET));
    this.autoMigrateLegacyMemos = opts.autoMigrateLegacyMemos !== false;
  }

  private resolveStructuredMemory(): StructuredMemoryStore | undefined {
    return this.getStructuredMemory?.() ?? this.structuredMemory;
  }

  private now(override?: number): number {
    return typeof override === "number" && Number.isFinite(override) ? override : this.nowFn();
  }

  get tokenBudget(): number {
    return this.coreTokenBudget;
  }

  getRevision(nowMs?: number): number {
    return this.memoryMesh.stats(this.now(nowMs)).revision + this.memoStore.getRevision();
  }

  /**
   * Idempotently migrates unlinked active legacy memos (`assistant_memos`) into canonical
   * unified memory nodes (`assistant_memories`) with 1:1 `linked_memory_node_id` binding.
   * Preserves verbatim memo content, checklists, timestamps, and pin state with zero data loss.
   */
  migrateLegacyMemos(opts?: { assistantId?: string; nowMs?: number }): UnifiedMemoryMigrationReport {
    const report = migrateLegacyMemosToUnified({
      memoryMesh: this.memoryMesh,
      memoStore: this.memoStore,
      assistantId: (opts?.assistantId ?? "main").trim() || "main",
      nowMs: this.now(opts?.nowMs),
    });
    this.migratedOnBoot = true;
    this.invalidateIndex();
    return report;
  }

  private invalidateIndex(): void {
    this.lastMeshRevision = -1;
    this.lastMemoRevision = -1;
  }

  private buildUnifiedSnapshot(opts?: {
    assistantId?: string;
    scopes?: readonly string[];
    nowMs?: number;
  }): {
    items: UnifiedMemoryItem[];
    nodesById: Map<string, AssistantMemoryNode>;
    linkedMemosByNodeId: Map<string, AssistantMemoRecord>;
    stats: ReturnType<MemoryMeshStore["stats"]>;
  } {
    const assistantId = (opts?.assistantId ?? "main").trim() || "main";
    const now = this.now(opts?.nowMs);
    if (this.autoMigrateLegacyMemos && !this.migratedOnBoot && assistantId === "main") {
      this.migrateLegacyMemos({ assistantId: "main", nowMs: now });
    }

    const activeMemos = this.memoStore.list({ assistantId, includeDeleted: false }).memos;
    const linkedMemosByNodeId = new Map<string, AssistantMemoRecord>();
    const unlinkedMemos: AssistantMemoRecord[] = [];
    for (const memo of activeMemos) {
      if (memo.linkedMemoryNodeId) {
        linkedMemosByNodeId.set(memo.linkedMemoryNodeId, memo);
      } else {
        unlinkedMemos.push(memo);
      }
    }

    const listed = this.memoryMesh.list({
      nowMs: now,
      activeOnly: true,
      ...(opts?.scopes ? { scopes: opts.scopes } : {}),
    });
    const nodesById = new Map<string, AssistantMemoryNode>();
    const items: UnifiedMemoryItem[] = [];

    if (assistantId === "main") {
      for (const node of listed.nodes) {
        nodesById.set(node.id, node);
        const linkedMemo = linkedMemosByNodeId.get(node.id) ?? null;
        items.push(projectNodeToUnifiedItem(node, { linkedMemo, assistantId: "main" }));
      }
    }

    for (const memo of unlinkedMemos) {
      items.push(projectMemoToUnifiedItem(memo));
    }

    return { items, nodesById, linkedMemosByNodeId, stats: listed.stats };
  }

  private toFtsDoc(item: UnifiedMemoryItem): FtsIndexDocument {
    return {
      id: item.id,
      scope: item.node ? memoryScope(item.node) : "global",
      category: item.category,
      origin: item.origin,
      title: item.title,
      content: item.content,
      tags: item.tags,
      pinned: item.pinned,
      recallCount: item.recallCount,
      usefulCount: item.usefulCount,
      updatedAt: item.updatedAt,
    };
  }

  /** Synchronizes the in-memory SQLite FTS5 index whenever either backing store changed. */
  ensureSynced(nowMs?: number): void {
    const now = this.now(nowMs);
    const meshRev = this.memoryMesh.stats(now).revision;
    const memoRev = this.memoStore.getRevision();
    if (meshRev === this.lastMeshRevision && memoRev === this.lastMemoRevision && this.fts.size >= 0) {
      return;
    }
    const { items } = this.buildUnifiedSnapshot({ assistantId: "main", nowMs: now });
    this.fts.rebuild(items.map((item) => this.toFtsDoc(item)));
    this.lastMeshRevision = this.memoryMesh.stats(now).revision;
    this.lastMemoRevision = this.memoStore.getRevision();
  }

  private runScopedFtsSearch(
    assistantId: string,
    scopedItems: readonly UnifiedMemoryItem[],
    cleanQuery: string,
    opts: { scopes?: readonly string[]; category?: UnifiedMemoryCategory; origin?: UnifiedMemoryOrigin; limit: number; nowMs: number },
  ) {
    if (assistantId === "main") return this.fts.search(cleanQuery, opts);
    const ephemeral = new UnifiedMemoryFtsIndex();
    try {
      ephemeral.rebuild(scopedItems.map((item) => this.toFtsDoc(item)));
      return ephemeral.search(cleanQuery, { category: opts.category, origin: opts.origin, limit: opts.limit, nowMs: opts.nowMs });
    } finally {
      ephemeral.close();
    }
  }

  /** Lists all active unified memories partitioned into Tier-1 Core (budgeted) and Tier-2 Recall. */
  list(opts: UnifiedMemoryListOptions = {}): UnifiedMemoryListResponse {
    const now = this.now(opts.nowMs);
    const assistantId = (opts.assistantId ?? "main").trim() || "main";
    if (assistantId === "main") this.ensureSynced(now);

    const { items: rawItems, stats } = this.buildUnifiedSnapshot({
      assistantId,
      scopes: opts.scopes,
      nowMs: now,
    });
    const budgeted = selectBudgetedCoreMemories(rawItems, this.coreTokenBudget);
    const byId = new Map(budgeted.allItems.map((it) => [it.id, it] as const));

    const cleanQuery = (opts.q ?? "").trim();
    let queryMs: number | undefined;
    let workingItems: UnifiedMemoryItem[] = budgeted.allItems;

    if (cleanQuery) {
      const searched = this.runScopedFtsSearch(assistantId, budgeted.allItems, cleanQuery, {
        scopes: opts.scopes,
        origin: opts.origin,
        limit: opts.limit ?? 60,
        nowMs: now,
      });
      queryMs = searched.queryMs;
      workingItems = [];
      for (const hit of searched.hits) {
        const item = byId.get(hit.id);
        if (!item) continue;
        workingItems.push({ ...item, matchScore: hit.score, matchedTerms: hit.matchedTerms });
      }
    }

    if (opts.category && opts.category !== "all") {
      if (opts.category === "fact") {
        workingItems = workingItems.filter((it) => it.category === "fact");
      } else {
        workingItems = workingItems.filter((it) => matchesUnifiedMemoryFilter(it, opts.category as UnifiedMemoryFilterId));
      }
    }
    if (opts.origin) {
      workingItems = workingItems.filter((it) => it.origin === opts.origin);
    }
    if (opts.tier) {
      workingItems = workingItems.filter((it) => it.tier === opts.tier);
    }
    if (typeof opts.limit === "number" && Number.isFinite(opts.limit) && opts.limit > 0) {
      workingItems = workingItems.slice(0, Math.floor(opts.limit));
    }

    const coreItems = workingItems.filter((it) => it.tier === "core");
    const recallItems = workingItems.filter((it) => it.tier === "recall");

    return {
      items: workingItems,
      coreItems,
      recallItems,
      coreBudget: budgeted.coreBudget,
      stats,
      revision: this.getRevision(now),
      engine: "sqlite-fts5",
      ...(queryMs !== undefined ? { queryMs } : {}),
    };
  }

  /** Runs offline SQLite FTS5 BM25 + recency + pin + category/tag hybrid search. */
  search(req: UnifiedMemorySearchRequest, opts?: { scopes?: readonly string[]; nowMs?: number }): UnifiedMemorySearchResponse {
    const now = this.now(opts?.nowMs);
    const assistantId = (req.assistantId ?? "main").trim() || "main";
    if (assistantId === "main") this.ensureSynced(now);

    const { items: rawItems } = this.buildUnifiedSnapshot({
      assistantId,
      scopes: opts?.scopes,
      nowMs: now,
    });
    const budgeted = selectBudgetedCoreMemories(rawItems, this.coreTokenBudget);
    const byId = new Map(budgeted.allItems.map((it) => [it.id, it] as const));

    const cleanQuery = (req.query ?? "").trim();
    if (!cleanQuery) {
      return {
        query: "",
        hits: [],
        coreBudget: budgeted.coreBudget,
        revision: this.getRevision(now),
        engine: "sqlite-fts5",
        queryMs: 0,
      };
    }

    const categoryFilter =
      req.category && req.category !== "all" ? (req.category as UnifiedMemoryCategory) : undefined;
    const searched = this.runScopedFtsSearch(assistantId, budgeted.allItems, cleanQuery, {
      scopes: opts?.scopes,
      category: categoryFilter,
      origin: req.origin,
      limit: req.limit ?? 20,
      nowMs: now,
    });

    const hits: UnifiedMemoryItem[] = [];
    const recalledNodeIds: string[] = [];
    for (const hit of searched.hits) {
      const item = byId.get(hit.id);
      if (!item) continue;
      hits.push({
        ...item,
        matchScore: hit.score,
        matchedTerms: hit.matchedTerms,
      });
      if (item.sourceType === "memory" && item.linkedMemoryNodeId) {
        recalledNodeIds.push(item.linkedMemoryNodeId);
      }
    }

    if (req.recordRecall && recalledNodeIds.length > 0) {
      this.memoryMesh.recordFilteredRecall(recalledNodeIds, now);
      this.invalidateIndex();
      // Refresh recallCount on returned hits so callers immediately see the incremented counts.
      for (let i = 0; i < hits.length; i += 1) {
        const hit = hits[i]!;
        if (hit.sourceType === "memory") {
          const updatedNode = this.memoryMesh.get(hit.id, now);
          if (updatedNode) {
            hits[i] = {
              ...hit,
              recallCount: updatedNode.recallCount,
              lastRecalledAt: updatedNode.lastRecalledAt,
            };
          }
        }
      }
    }

    return {
      query: cleanQuery,
      hits,
      coreBudget: budgeted.coreBudget,
      revision: this.getRevision(now),
      engine: "sqlite-fts5",
      queryMs: searched.queryMs,
    };
  }

  /**
   * Unified write path with deterministic `ADD / UPDATE / MERGE / NOOP` consolidation.
   * Both user UI writes (`origin: "manual"`) and assistant captures (`origin: "assistant"`)
   * converge into the same canonical record set and stay indexed in SQLite FTS5.
   */
  write(
    input: UnifiedMemoryCreateInput,
    opts?: {
      nowMs?: number;
      authority?: AssistantMemoryAuthority;
      sources?: AssistantMemorySource[];
      scopes?: readonly string[];
      savedBy?: string;
      explicitRemember?: boolean;
      evolutionReason?: string;
      linkedTaskIds?: string[];
    },
  ): UnifiedMemoryWriteResult {
    const now = this.now(opts?.nowMs);
    const assistantId = (input.assistantId ?? "main").trim() || "main";
    const rawContent = typeof input.content === "string" ? input.content.trim() : "";
    if (!rawContent) {
      throw new ConfigError(400, "bad_request", "记忆内容不能为空");
    }

    // Specialist non-main seats persist scoped memos directly while honoring the same unified shape.
    if (assistantId !== "main") {
      const createdMemo = this.memoStore.create(
        {
          assistantId,
          ...(input.generationUid ? { assistantGenerationUid: input.generationUid } : {}),
          content: rawContent,
          pinned: input.pinned === true,
          aiReferenceEnabled: input.aiReferenceEnabled !== false,
        },
        opts?.savedBy,
      );
      const item = projectMemoToUnifiedItem(createdMemo.memo);
      const budgeted = selectBudgetedCoreMemories(
        this.buildUnifiedSnapshot({ assistantId, nowMs: now }).items,
        this.coreTokenBudget,
      );
      return {
        action: "ADD",
        item: budgeted.allItems.find((x) => x.id === item.id) ?? item,
        reason: "specialist_scoped_add",
        coreBudget: budgeted.coreBudget,
        revision: this.getRevision(now),
      };
    }

    const origin: UnifiedMemoryOrigin = input.origin ?? (opts?.authority === "inferred" ? "assistant" : "manual");
    const authority: AssistantMemoryAuthority =
      opts?.authority ?? (origin === "manual" ? "owner" : "assistant");
    const pinned = input.pinned === true;
    const category = resolveCategoryInput(input.category, rawContent, pinned);
    const storedCategory = toStoredCategoryLabel(category);
    const temporalKind = UNIFIED_MEMORY_CATEGORY_META[category].defaultTemporalKind;
    const { fact, summary } = summarizeForFact(rawContent);
    const finalSummary = input.summary?.trim() || summary;
    const tags = [...new Set([storedCategory, ...(input.tags ?? []).map((t) => t.trim()).filter(Boolean)])];
    const sources: AssistantMemorySource[] =
      opts?.sources && opts.sources.length > 0
        ? opts.sources
        : [{ kind: origin === "manual" ? "manual" : "chat", excerpt: finalSummary, at: now }];

    const activePeers = this.memoryMesh.list({
      nowMs: now,
      activeOnly: true,
      ...(opts?.scopes ? { scopes: opts.scopes } : {}),
    }).nodes;

    const shouldConsolidate = input.consolidate !== false && !CHECKLIST_LINE_RE.test(rawContent);
    const decision = shouldConsolidate
      ? decideUnifiedWriteAction(
          {
            content: fact,
            category,
            topicKey: input.topicKey,
            authority,
            evolutionReason: opts?.evolutionReason,
          },
          activePeers,
        )
      : { action: "ADD" as UnifiedMemoryWriteAction, similarity: 0, reason: "direct_add" };

    let savedNode: AssistantMemoryNode;
    let action: UnifiedMemoryWriteAction = decision.action;
    let mergedIntoId: string | undefined;

    if (decision.action === "NOOP" && decision.targetId) {
      const existing = this.memoryMesh.get(decision.targetId, now);
      if (existing) {
        const mergedTags = [...new Set([...existing.tags, ...tags])];
        const needsMetaUpdate =
          mergedTags.length > existing.tags.length ||
          (input.pinned !== undefined && input.pinned !== existing.pinned);
        savedNode = needsMetaUpdate
          ? this.memoryMesh.update(
              existing.id,
              {
                tags: mergedTags,
                ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
                sources,
              },
              { nowMs: now, explicitRemember: opts?.explicitRemember ?? origin === "manual" },
            ).node
          : existing;
        mergedIntoId = existing.id;
      } else {
        action = "ADD";
        savedNode = this.memoryMesh.create(
          {
            fact,
            summary: finalSummary,
            category: storedCategory,
            tags,
            temporalKind,
            authority,
            pinned,
            ...(input.topicKey ? { topicKey: input.topicKey } : {}),
            sources,
            ...(opts?.linkedTaskIds?.length ? { linkedTaskIds: opts.linkedTaskIds } : {}),
          },
          { nowMs: now, defaultAuthority: authority, explicitRemember: opts?.explicitRemember ?? origin === "manual" },
        ).node;
      }
    } else if ((decision.action === "UPDATE" || decision.action === "MERGE") && decision.targetId) {
      const targetContent = decision.action === "MERGE" && decision.mergedContent ? decision.mergedContent : fact;
      const targetSummary =
        decision.action === "MERGE"
          ? this.memoryMesh.get(decision.targetId, now)?.summary || finalSummary
          : finalSummary;
      const existingTarget = this.memoryMesh.get(decision.targetId, now);
      const mergedTags = [...new Set([...(existingTarget?.tags ?? []), ...tags])];
      const updated = this.memoryMesh.update(
        decision.targetId,
        {
          fact: targetContent,
          summary: targetSummary,
          category: storedCategory,
          tags: mergedTags,
          ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
          ...(input.topicKey ? { topicKey: input.topicKey } : {}),
          sources,
          ...(opts?.linkedTaskIds?.length
            ? { linkedTaskIds: [...new Set([...(existingTarget?.linkedTaskIds ?? []), ...opts.linkedTaskIds])] }
            : {}),
          evolutionReason:
            opts?.evolutionReason ??
            (decision.action === "MERGE" ? "同主题自动合并补充" : "同主题自动更新演进"),
        },
        { nowMs: now, explicitRemember: opts?.explicitRemember ?? origin === "manual" },
      );
      savedNode = updated.node;
      mergedIntoId = updated.node.id;
      // Keep linked verbatim memo synchronized if one exists for this node.
      const linkedMemo = this.memoStore.findByLinkedMemoryNodeId(savedNode.id);
      if (linkedMemo) {
        this.memoStore.update(
          linkedMemo.id,
          {
            content: targetContent,
            pinned: savedNode.pinned,
            aiReferenceEnabled: input.aiReferenceEnabled ?? linkedMemo.aiReferenceEnabled,
            expectedVersion: linkedMemo.version,
          },
          opts?.savedBy,
        );
      }
    } else {
      action = "ADD";
      const created = this.memoryMesh.create(
        {
          fact,
          summary: finalSummary,
          category: storedCategory,
          tags,
          temporalKind,
          authority,
          pinned,
          ...(input.topicKey ? { topicKey: input.topicKey } : {}),
          sources,
          ...(opts?.linkedTaskIds?.length ? { linkedTaskIds: opts.linkedTaskIds } : {}),
        },
        {
          nowMs: now,
          defaultAuthority: authority,
          explicitRemember: opts?.explicitRemember ?? origin === "manual",
          distinct: !shouldConsolidate,
        },
      );
      savedNode = created.node;
      if (needsVerbatimMemoBacking(rawContent)) {
        const memoRes = this.memoStore.create(
          {
            assistantId: "main",
            content: rawContent,
            pinned: savedNode.pinned,
            aiReferenceEnabled: input.aiReferenceEnabled !== false,
          },
          opts?.savedBy,
        );
        this.memoStore.setLinkedMemoryNodeId(memoRes.memo.id, savedNode.id);
      }
    }

    this.invalidateIndex();
    this.ensureSynced(now);
    const snapshot = this.buildUnifiedSnapshot({ assistantId: "main", nowMs: now });
    const budgeted = selectBudgetedCoreMemories(snapshot.items, this.coreTokenBudget);
    const projectedItem =
      budgeted.allItems.find((it) => it.id === savedNode.id) ??
      projectNodeToUnifiedItem(savedNode, {
        linkedMemo: this.memoStore.findByLinkedMemoryNodeId(savedNode.id),
        assistantId: "main",
      });

    return {
      action,
      item: projectedItem,
      ...(mergedIntoId ? { mergedIntoId } : {}),
      reason: decision.reason,
      coreBudget: budgeted.coreBudget,
      revision: this.getRevision(now),
    };
  }

  /** Updates any unified memory item (syncing both cloud memory node and linked verbatim memo). */
  update(
    id: string,
    patch: UnifiedMemoryPatchInput,
    opts?: { nowMs?: number; savedBy?: string },
  ): { item: UnifiedMemoryItem; coreBudget: ReturnType<typeof selectBudgetedCoreMemories>["coreBudget"]; revision: number } {
    const now = this.now(opts?.nowMs);
    const cleanId = id.trim();
    if (!cleanId) throw new ConfigError(400, "bad_request", "无效的记忆 ID");

    const memoId = normalizeMemoIdArg(cleanId);
    if (memoId) {
      const memo = this.memoStore.get(memoId);
      if (!memo || memo.deletedAt != null) {
        throw new ConfigError(404, "not_found", "没有找到这条记忆");
      }
      if (memo.linkedMemoryNodeId && this.memoryMesh.get(memo.linkedMemoryNodeId, now)) {
        return this.update(memo.linkedMemoryNodeId, patch, opts);
      }
      const updatedMemo = this.memoStore.update(
        memo.id,
        {
          ...(patch.content !== undefined ? { content: patch.content } : {}),
          ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
          ...(patch.aiReferenceEnabled !== undefined ? { aiReferenceEnabled: patch.aiReferenceEnabled } : {}),
          ...(patch.expectedVersion !== undefined ? { expectedVersion: patch.expectedVersion } : {}),
          ...(patch.generationUid ? { expectedGenerationUid: patch.generationUid } : {}),
        },
        opts?.savedBy,
      );
      this.invalidateIndex();
      const snap = this.buildUnifiedSnapshot({ assistantId: updatedMemo.memo.assistantId, nowMs: now });
      const budgeted = selectBudgetedCoreMemories(snap.items, this.coreTokenBudget);
      const item =
        budgeted.allItems.find((it) => it.linkedMemoId === updatedMemo.memo.id) ??
        projectMemoToUnifiedItem(updatedMemo.memo);
      return { item, coreBudget: budgeted.coreBudget, revision: this.getRevision(now) };
    }

    const existing = this.memoryMesh.get(cleanId, now);
    if (!existing) throw new ConfigError(404, "not_found", "没有找到这条记忆");

    let nextFact: string | undefined;
    let nextSummary: string | undefined = patch.summary;
    const rawContent = patch.content !== undefined ? patch.content.trim() : undefined;
    if (rawContent !== undefined) {
      if (!rawContent) throw new ConfigError(400, "bad_request", "记忆内容不能为空");
      const summarized = summarizeForFact(rawContent);
      nextFact = summarized.fact;
      if (nextSummary === undefined) nextSummary = summarized.summary;
    }

    const explicitCat = patch.category !== undefined ? parseExplicitUnifiedCategory(patch.category) : null;
    const nextCategory = explicitCat ? toStoredCategoryLabel(explicitCat) : patch.category;
    const nextTemporalKind = explicitCat ? UNIFIED_MEMORY_CATEGORY_META[explicitCat].defaultTemporalKind : undefined;

    const updated = this.memoryMesh.update(
      existing.id,
      {
        ...(nextFact !== undefined ? { fact: nextFact } : {}),
        ...(nextSummary !== undefined ? { summary: nextSummary } : {}),
        ...(nextCategory !== undefined ? { category: nextCategory } : {}),
        ...(nextTemporalKind !== undefined ? { temporalKind: nextTemporalKind } : {}),
        ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
        ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
        ...(patch.topicKey !== undefined ? { topicKey: patch.topicKey } : {}),
        ...(patch.evolutionReason !== undefined ? { evolutionReason: patch.evolutionReason } : {}),
      },
      { nowMs: now, explicitRemember: rawContent !== undefined },
    );
    const structured = this.resolveStructuredMemory();
    if (structured && nextFact !== undefined && nextFact !== existing.fact) {
      syncStructuredRulesOnFactChange(structured, {
        previousFact: existing.fact,
        nextFact: updated.node.fact,
        topicKey: updated.node.topicKey,
        scope: updated.node.scope,
      });
    }

    const linkedMemo = this.memoStore.findByLinkedMemoryNodeId(existing.id);
    if (linkedMemo) {
      this.memoStore.update(
        linkedMemo.id,
        {
          ...(rawContent !== undefined ? { content: rawContent } : {}),
          ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
          ...(patch.aiReferenceEnabled !== undefined ? { aiReferenceEnabled: patch.aiReferenceEnabled } : {}),
          expectedVersion: linkedMemo.version,
        },
        opts?.savedBy,
      );
    } else if (rawContent && needsVerbatimMemoBacking(rawContent)) {
      const memoRes = this.memoStore.create(
        {
          assistantId: "main",
          content: rawContent,
          pinned: updated.node.pinned,
          aiReferenceEnabled: patch.aiReferenceEnabled !== false,
        },
        opts?.savedBy,
      );
      this.memoStore.setLinkedMemoryNodeId(memoRes.memo.id, updated.node.id);
    }

    this.invalidateIndex();
    this.ensureSynced(now);
    const snap = this.buildUnifiedSnapshot({ assistantId: "main", nowMs: now });
    const budgeted = selectBudgetedCoreMemories(snap.items, this.coreTokenBudget);
    const item =
      budgeted.allItems.find((it) => it.id === updated.node.id) ??
      projectNodeToUnifiedItem(updated.node, {
        linkedMemo: this.memoStore.findByLinkedMemoryNodeId(updated.node.id),
        assistantId: "main",
      });

    return { item, coreBudget: budgeted.coreBudget, revision: this.getRevision(now) };
  }

  /** Deletes a unified memory item from both cloud memory storage and any linked memo row. */
  delete(
    id: string,
    opts?: { nowMs?: number; generationUid?: string | null },
  ): { ok: true; removedId: string; coreBudget: ReturnType<typeof selectBudgetedCoreMemories>["coreBudget"]; revision: number } {
    const now = this.now(opts?.nowMs);
    const cleanId = id.trim();
    if (!cleanId) throw new ConfigError(400, "bad_request", "无效的记忆 ID");

    const memoId = normalizeMemoIdArg(cleanId);
    if (memoId) {
      const memo = this.memoStore.get(memoId);
      if (!memo || memo.deletedAt != null) throw new ConfigError(404, "not_found", "没有找到这条记忆");
      const linkedNodeId = memo.linkedMemoryNodeId;
      this.memoStore.softDelete(memo.id, memo.version, opts?.generationUid ?? undefined);
      const structured = this.resolveStructuredMemory();
      if (linkedNodeId && this.memoryMesh.get(linkedNodeId, now)) {
        if (structured) {
          forgetAcrossStores(this.memoryMesh, structured, linkedNodeId, now);
        } else {
          this.memoryMesh.forgetByQuery(linkedNodeId, { nowMs: now });
        }
      }
      this.invalidateIndex();
      const snap = this.buildUnifiedSnapshot({ assistantId: memo.assistantId, nowMs: now });
      const budgeted = selectBudgetedCoreMemories(snap.items, this.coreTokenBudget);
      return { ok: true, removedId: cleanId, coreBudget: budgeted.coreBudget, revision: this.getRevision(now) };
    }

    const existing = this.memoryMesh.get(cleanId, now);
    if (!existing) throw new ConfigError(404, "not_found", "没有找到这条记忆");

    const linkedMemo = this.memoStore.findByLinkedMemoryNodeId(existing.id);
    if (linkedMemo) {
      this.memoStore.softDelete(linkedMemo.id, linkedMemo.version);
    }
    const structured = this.resolveStructuredMemory();
    if (structured) {
      forgetAcrossStores(this.memoryMesh, structured, existing.id, now);
    } else {
      this.memoryMesh.forgetByQuery(existing.id, { nowMs: now });
    }

    this.invalidateIndex();
    this.ensureSynced(now);
    const snap = this.buildUnifiedSnapshot({ assistantId: "main", nowMs: now });
    const budgeted = selectBudgetedCoreMemories(snap.items, this.coreTokenBudget);
    return { ok: true, removedId: existing.id, coreBudget: budgeted.coreBudget, revision: this.getRevision(now) };
  }

  close(): void {
    this.fts.close();
  }
}
