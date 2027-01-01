/**
 * Cloud SQLite Associative Mesh Memory Store for the Personal Assistant.
 *
 * Persistence:
 * - `assistant_memories (id, created_at, updated_at, payload)` — sealed AES-256-GCM via `Sealer`.
 * - `assistant_memory_edges (id, source_id, target_id, updated_at, payload)` — sealed AES-256-GCM via `Sealer`.
 * - One-time automatic migration from legacy `settings['assistant.userMemory']` into sealed cloud nodes.
 *
 * Retrieval & Epistemic Invariants:
 * - Delegates lexical BM25, HippoRAG Personalized PageRank (PPR) multi-hop activation, Ebbinghaus
 *   recency/attention decay, and auto-link discovery to `MemoryMeshEngine` (Rust WASM + TS fallback).
 * - Recall/access count updates `recallCount`, `lastRecalledAt`, and `attention`, NEVER inflates
 *   `confidence` or `sourceCount` (RFC A1).
 * - Contradiction edges mark non-owner/unpinned nodes `validity = "disputed"`, NEVER silently revoking
 *   `authority === "owner"` or `pinned === true` memories (RFC A3).
 */
import type { DatabaseSync } from "node:sqlite";
import {
  ASSISTANT_MEMORY_LIMITS,
  compareMemoryNodesBySort,
  computeMemoryMeshHitSummary,
  matchesMemoryHitFilter,
  normalizeMemoryHitCount,
  type AssistantMemoryAuthority,
  type AssistantMemoryConsolidationResult,
  type AssistantMemoryCreateInput,
  type AssistantMemoryEdge,
  type AssistantMemoryEdgeInput,
  type AssistantMemoryEdgeOrigin,
  type AssistantMemoryEdgeRelation,
  type AssistantMemoryEvolution,
  type AssistantMemoryHitBucket,
  type AssistantMemoryListResponse,
  type AssistantMemoryMeshStats,
  type AssistantMemoryNode,
  type AssistantMemoryPatchInput,
  type AssistantMemoryResetResult,
  type AssistantMemorySearchHit,
  type AssistantMemorySearchResponse,
  type AssistantMemorySortKey,
  type AssistantMemorySourceKind,
  type AssistantMemoryTemporalKind,
  type AssistantMemoryTier,
  type AssistantMemoryValidity,
} from "@herdr-pocket/protocol";
import { ConfigError } from "./configContract.ts";
import type { Sealer } from "../sealer.ts";
import {
  MemoryMeshEngine,
  type MemoryMeshEdgeInput, type MemoryMeshNodeInput,
} from "./memoryMeshEngine.ts";
import {
  RECONCILE_NOOP_CONTAINMENT_MIN,
  RECONCILE_NOOP_JACCARD_MIN,
  RECONCILE_UPDATE_MIN_SHARED_TOKENS,
  classifyCoreMemoryBlock, computeSemanticOverlap, decideSemanticReconciliation, normalizeMemoryTemporalKind,
} from "./memoryPolicy.ts";
import {
  cleanText, cleanSingleLine, normalizeTopicKey, normalizeLinkedTaskIds, mergeMemorySources,
  normalizeMemorySources, normalizeTags, makeMemoryId,
  DEFAULT_CONFIDENCE_BY_AUTHORITY, DEFAULT_EDGE_WEIGHT_BY_RELATION,
  VALID_AUTHORITIES, VALID_EDGE_ORIGINS, VALID_EDGE_RELATIONS, VALID_HIT_BUCKETS,
  VALID_SORT_KEYS, VALID_SOURCE_KINDS, VALID_TIERS, VALID_VALIDITIES, MEMORY_ID_RE,
} from "./memoryStoreInputs.ts";
import { inMemoryScope, isActiveMemory, isSilentMemoryRule, resolveMemoryMetadata } from "./memoryMetadata.ts";
import { MemoryDismissals } from "./memoryDismissals.ts";
import { explicitMemoryRequestForFact, partitionEvolutionByQuery } from "./memoryLifecycleGuard.ts";

const LEGACY_USER_MEMORY_KEY = "assistant.userMemory";
const LEGACY_MIGRATION_MARKER_KEY = "assistant.userMemory.migrated";
const REVISION_SETTING_KEY = "assistant.memoryMesh.revision";

const MIN_EDGE_WEIGHT = 0.05;
const MAX_EDGE_WEIGHT = 1.0;
const CO_RECALL_WEIGHT_STEP = 0.08;
const CO_RECALL_MAX_PAIR_NODES = 4;
const MAX_EVOLUTION_REASON_CHARS = 160;
const MAX_EDGE_REASON_CHARS = 200;
const MAX_APPLIES_TO_CHARS = 160;
const MAX_FALSIFIED_BY_CHARS = 200;
const MAX_AUTO_LINK_SHARED_TERMS_IN_REASON = 4;
const STRUCTURAL_LINK_TASK_WEIGHT = 0.78;
const STRUCTURAL_LINK_CONTEXT_WEIGHT = 0.56;
const STALE_TRANSIENT_MEMORY_AGE_MS = 24 * 60 * 60 * 1000;
const DEAD_CO_RECALL_EDGE_MAX_WEIGHT = 0.4;
const CORROBORATION_PROMOTE_MIN_SOURCES = 3;
const CORROBORATION_PROMOTE_MIN_USEFUL = 2;
const CORROBORATION_PROMOTED_CONFIDENCE = 0.85;
type StoredMemoryRow = { id: string; created_at: number; updated_at: number; payload: string };
type StoredEdgeRow = { id: string; source_id: string; target_id: string; updated_at: number; payload: string };

/** Stored node shape inside AES-256-GCM payload (`attention` and `tier` are recomputed live). */
type StoredMemoryNode = Omit<AssistantMemoryNode, "attention" | "tier">;

export interface MemoryMeshListFilter {
  scopes?: readonly string[];
  activeOnly?: boolean;
  q?: string;
  tier?: AssistantMemoryTier;
  category?: string;
  kind?: AssistantMemoryTemporalKind;
  validity?: AssistantMemoryValidity;
  pinned?: boolean;
  sourceKind?: AssistantMemorySourceKind;
  agentKey?: string;
  taskId?: string;
  spaceName?: string;
  hitBucket?: AssistantMemoryHitBucket | "unhit";
  sort?: AssistantMemorySortKey;
  limit?: number;
  nowMs?: number;
}

export interface MemoryMeshSearchOptions {
  scopes?: readonly string[];
  limit?: number;
  nowMs?: number;
  includeDormant?: boolean;
  includeDisputed?: boolean;
  recordRecall?: boolean;
  /** Count these hits via core exposure instead, retaining genuine query associations. */
  coreExposureIds?: ReadonlySet<string>;
}

export interface MemoryMeshStoreOptions {
  engine?: MemoryMeshEngine;
  now?: () => number;
}

function clampUnit(value: number, min = 0, max = 1): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function toEngineNode(node: StoredMemoryNode): MemoryMeshNodeInput {
  return {
    id: node.id,
    fact: node.fact,
    ...(node.summary ? { summary: node.summary } : {}),
    ...(node.category ? { category: node.category } : {}),
    tags: node.tags,
    temporalKind: node.temporalKind,
    authority: node.authority,
    validity: node.validity,
    confidence: node.confidence,
    pinned: node.pinned,
    updatedAt: node.updatedAt,
    ...(node.lastRecalledAt !== undefined ? { lastRecalledAt: node.lastRecalledAt } : {}),
  };
}

function toEngineEdge(edge: AssistantMemoryEdge): MemoryMeshEdgeInput {
  return {
    id: edge.id,
    sourceId: edge.sourceId,
    targetId: edge.targetId,
    relation: edge.relation,
    weight: edge.weight,
  };
}

export class MemoryMeshStore {
  private readonly db: DatabaseSync;
  private readonly sealer: Sealer;
  private readonly engine: MemoryMeshEngine;
  private readonly dismissals: MemoryDismissals;
  private readonly nowFn: () => number;
  private readonly nodes = new Map<string, StoredMemoryNode>();
  private readonly edges = new Map<string, AssistantMemoryEdge>();
  private revision = 0;
  private admissionBlockedCount = 0;

  constructor(db: DatabaseSync, sealer: Sealer, opts: MemoryMeshStoreOptions = {}) {
    this.db = db;
    this.sealer = sealer;
    this.dismissals = new MemoryDismissals(db, sealer);
    this.engine = opts.engine ?? new MemoryMeshEngine();
    this.nowFn = opts.now ?? (() => Date.now());

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS assistant_memories (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS assistant_memory_edges (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL,
        target_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS assistant_memory_edges_source ON assistant_memory_edges (source_id);
      CREATE INDEX IF NOT EXISTS assistant_memory_edges_target ON assistant_memory_edges (target_id);
    `);

    this.loadFromDb();
    this.migrateLegacyUserMemoryIfNeeded();
    this.syncEngine();
  }

  get backend(): "rust-wasm" | "ts-fallback" {
    return this.engine.backend;
  }

  private now(override?: number): number {
    return typeof override === "number" && Number.isFinite(override) ? override : this.nowFn();
  }

  private sealJson(value: unknown): string {
    return JSON.stringify(this.sealer.seal(JSON.stringify(value)));
  }

  private openJson<T>(payload: string, label: string): T {
    let parsedEnvelope: unknown;
    try {
      parsedEnvelope = JSON.parse(payload);
    } catch {
      throw new ConfigError(500, "internal", `无法解析加密的${label}信封`);
    }
    const plain = this.sealer.open(parsedEnvelope as { iv: string; tag: string; data: string });
    if (plain === undefined) {
      throw new ConfigError(500, "internal", `无法解密${label}数据`);
    }
    return JSON.parse(plain) as T;
  }

  private loadFromDb(): void {
    this.nodes.clear();
    this.edges.clear();
    const revRow = this.db.prepare("SELECT json FROM settings WHERE key = ?").get(REVISION_SETTING_KEY) as
      | { json: string }
      | undefined;
    if (revRow) {
      try {
        const parsed = JSON.parse(revRow.json);
        if (typeof parsed === "number" && Number.isSafeInteger(parsed) && parsed >= 0) {
          this.revision = parsed;
        }
      } catch {
        this.revision = 0;
      }
    }

    const memRows = this.db
      .prepare("SELECT id, created_at, updated_at, payload FROM assistant_memories ORDER BY created_at ASC")
      .all() as unknown as StoredMemoryRow[];
    for (const row of memRows) {
      const node = this.openJson<StoredMemoryNode>(row.payload, "记忆节点");
      if (node && typeof node.id === "string" && typeof node.fact === "string") {
        this.nodes.set(node.id, {
          ...node,
          ...resolveMemoryMetadata(node),
          tags: Array.isArray(node.tags) ? node.tags : [],
          createdAt: typeof node.createdAt === "number" ? node.createdAt : row.created_at,
          updatedAt: typeof node.updatedAt === "number" ? node.updatedAt : row.updated_at,
        });
      }
    }

    const edgeRows = this.db
      .prepare("SELECT id, source_id, target_id, updated_at, payload FROM assistant_memory_edges ORDER BY updated_at ASC")
      .all() as unknown as StoredEdgeRow[];
    for (const row of edgeRows) {
      const edge = this.openJson<AssistantMemoryEdge>(row.payload, "记忆关联");
      if (
        edge &&
        typeof edge.id === "string" &&
        this.nodes.has(edge.sourceId) &&
        this.nodes.has(edge.targetId) &&
        edge.sourceId !== edge.targetId
      ) {
        this.edges.set(edge.id, edge);
      }
    }
  }

  private migrateLegacyUserMemoryIfNeeded(): void {
    const marker = this.db.prepare("SELECT json FROM settings WHERE key = ?").get(LEGACY_MIGRATION_MARKER_KEY) as
      | { json: string }
      | undefined;
    const legacyRow = this.db.prepare("SELECT json FROM settings WHERE key = ?").get(LEGACY_USER_MEMORY_KEY) as
      | { json: string }
      | undefined;
    if (!legacyRow) return;

    let legacyList: unknown;
    try {
      legacyList = JSON.parse(legacyRow.json);
    } catch {
      legacyList = null;
    }
    if (!Array.isArray(legacyList) || legacyList.length === 0) {
      if (!marker) {
        this.db
          .prepare("INSERT OR REPLACE INTO settings (key, json) VALUES (?, ?)")
          .run(LEGACY_MIGRATION_MARKER_KEY, JSON.stringify({ at: this.now(), count: 0 }));
      }
      this.db.prepare("DELETE FROM settings WHERE key = ?").run(LEGACY_USER_MEMORY_KEY);
      return;
    }

    const now = this.now();
    let migrated = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const insertMem = this.db.prepare(
        "INSERT OR REPLACE INTO assistant_memories (id, created_at, updated_at, payload) VALUES (?, ?, ?, ?)",
      );
      for (const item of legacyList) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const rec = item as Record<string, unknown>;
        const rawId = typeof rec.id === "string" ? rec.id.trim() : "";
        const id = rawId && MEMORY_ID_RE.test(rawId) ? rawId : makeMemoryId("mem");
        if (this.nodes.has(id)) continue;
        const fact = cleanText(rec.fact, ASSISTANT_MEMORY_LIMITS.maxFactChars);
        if (!fact) continue;
        const category = cleanSingleLine(rec.category, ASSISTANT_MEMORY_LIMITS.maxCategoryChars) || undefined;
        const updatedAt =
          typeof rec.updatedAt === "number" && Number.isSafeInteger(rec.updatedAt) && rec.updatedAt > 0
            ? rec.updatedAt
            : now;
        const node: StoredMemoryNode = {
          id,
          fact,
          ...(category ? { category } : {}),
          tags: category ? [category] : [],
          ...resolveMemoryMetadata({ category, temporalKind: "stable_preference" }),
          authority: "owner",
          confidence: DEFAULT_CONFIDENCE_BY_AUTHORITY.owner,
          sourceCount: 1,
          pinned: false,
          version: 1,
          recallCount: 0,
          createdAt: updatedAt,
          updatedAt,
        };
        insertMem.run(node.id, node.createdAt, node.updatedAt, this.sealJson(node));
        this.nodes.set(node.id, node);
        migrated += 1;
        if (this.nodes.size >= ASSISTANT_MEMORY_LIMITS.maxNodes) break;
      }
      if (migrated > 0) {
        this.revision += 1;
        this.db
          .prepare("INSERT OR REPLACE INTO settings (key, json) VALUES (?, ?)")
          .run(REVISION_SETTING_KEY, JSON.stringify(this.revision));
      }
      this.db
        .prepare("INSERT OR REPLACE INTO settings (key, json) VALUES (?, ?)")
        .run(LEGACY_MIGRATION_MARKER_KEY, JSON.stringify({ at: now, count: migrated }));
      // Remove plaintext legacy setting once sealed rows are safely committed.
      this.db.prepare("DELETE FROM settings WHERE key = ?").run(LEGACY_USER_MEMORY_KEY);
      this.db.exec("COMMIT");
      // Reclaim freed legacy plaintext pages on disk so migrated facts do not linger in SQLite page slack.
      try {
        this.db.exec("VACUUM");
      } catch {
        // Ignore if another connection holds a transaction; secure rows are already committed.
      }
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  private persistRevisionInTx(): void {
    this.revision += 1;
    this.db
      .prepare("INSERT OR REPLACE INTO settings (key, json) VALUES (?, ?)")
      .run(REVISION_SETTING_KEY, JSON.stringify(this.revision));
  }

  /** Scope is an index boundary, not a top-K post-filter. Excluded terms/edges must not
   * affect lexical statistics, consume slots, or become PPR bridges between projects. */
  private syncEngine(engine = this.engine, scopes?: readonly string[]): void {
    const nodes = [...this.nodes.values()].filter(n => isActiveMemory(n, scopes));
    const ids = new Set(nodes.map(n => n.id));
    const edges = [...this.edges.values()].filter(e => ids.has(e.sourceId) && ids.has(e.targetId));
    engine.sync(nodes.map(toEngineNode), edges.map(toEngineEdge));
  }

  private retrievalEngine(scopes?: readonly string[]): MemoryMeshEngine {
    if (!scopes || [...this.nodes.values()].every(n => !isActiveMemory(n) || inMemoryScope(n, scopes))) return this.engine;
    const isolated = new MemoryMeshEngine({ forceFallback: this.engine.backend === "ts-fallback" });
    this.syncEngine(isolated, scopes);
    return isolated;
  }

  private projectNodes(nowMs: number): Map<string, AssistantMemoryNode> {
    const attnMap = this.engine.computeAttention(nowMs);
    const out = new Map<string, AssistantMemoryNode>();
    for (const n of this.nodes.values()) {
      const a = attnMap.get(n.id);
      const attention = a ? clampUnit(a.attention) : n.pinned ? 1 : 0.5;
      const tier: AssistantMemoryTier = a ? a.tier : n.pinned ? "hot" : "warm";
      out.set(n.id, {
        ...n,
        recallCount: normalizeMemoryHitCount(n.recallCount),
        usefulCount: normalizeMemoryHitCount(n.usefulCount),
        attention,
        tier,
      });
    }
    return out;
  }

  private buildStats(projected: Map<string, AssistantMemoryNode>): AssistantMemoryMeshStats {
    const byTier: Record<AssistantMemoryTier, number> = { hot: 0, warm: 0, cold: 0, dormant: 0 };
    const byValidity: Record<AssistantMemoryValidity, number> = {
      current: 0,
      needs_review: 0,
      disputed: 0,
      historical: 0,
    };
    let pinnedCount = 0;
    let durableNodes = 0;
    let transientNodes = 0;
    let coreNodes = 0;
    let archivalNodes = 0;
    for (const n of projected.values()) {
      byTier[n.tier] += 1;
      byValidity[n.validity] += 1;
      if (n.pinned) pinnedCount += 1;
      if (isActiveMemory(n)) {
        if (classifyCoreMemoryBlock(n) !== null) coreNodes += 1;
        else archivalNodes += 1;
      }
      const isDurable =
        n.pinned ||
        n.authority === "owner" ||
        n.temporalKind === "stable_preference" ||
        n.temporalKind === "commitment" ||
        n.temporalKind === "understanding";
      if (isDurable && isActiveMemory(n)) durableNodes += 1;
      const isTransientAgentLog =
        !n.pinned &&
        n.authority === "inferred" &&
        (n.temporalKind === "episodic" || n.temporalKind === "current_state") &&
        Boolean(n.sources?.some((s) => s.kind === "agent_turn"));
      if (isTransientAgentLog && isActiveMemory(n)) transientNodes += 1;
    }
    const hitSummary = computeMemoryMeshHitSummary(projected.values());
    return {
      totalNodes: hitSummary.totalNodes,
      totalEdges: this.edges.size,
      byTier,
      byValidity,
      pinnedCount,
      revision: this.revision,
      engine: this.engine.backend,
      indexBuildMs: this.engine.indexBuildMs,
      lastQueryMs: this.engine.lastQueryMs,
      recalledNodes: hitSummary.recalledNodes,
      neverRecalledNodes: hitSummary.neverRecalledNodes,
      durableNodes,
      transientNodes,
      totalRecallHits: hitSummary.totalRecalls,
      recalledRatePct: hitSummary.recalledRatePct,
      coreNodes,
      archivalNodes,
      usefulNodes: hitSummary.usefulNodes,
      totalUsefulHits: hitSummary.totalUseful,
      effectiveUtilizationPct: hitSummary.effectiveUtilizationPct,
      admissionBlockedCount: this.admissionBlockedCount,
      activeNodes: hitSummary.activeNodes,
      totalRecalls: hitSummary.totalRecalls,
      totalUseful: hitSummary.totalUseful,
      utilizationRatePct: hitSummary.utilizationRatePct,
      highHitNodes: hitSummary.highHitNodes,
      needsVerificationNodes: hitSummary.needsVerificationNodes,
      unhitNodes: hitSummary.unhitNodes,
    };
  }

  stats(nowMs?: number): AssistantMemoryMeshStats {
    return this.buildStats(this.projectNodes(this.now(nowMs)));
  }

  summary(nowMs?: number): {
    totalNodes: number;
    totalEdges: number;
    hotCount: number;
    pinnedCount: number;
    revision: number;
  } {
    const s = this.stats(nowMs);
    return {
      totalNodes: s.totalNodes,
      totalEdges: s.totalEdges,
      hotCount: s.byTier.hot,
      pinnedCount: s.pinnedCount,
      revision: s.revision,
    };
  }

  get(id: string, nowMs?: number): AssistantMemoryNode | null {
    if (!this.nodes.has(id)) return null;
    return this.projectNodes(this.now(nowMs)).get(id) ?? null;
  }

  edgesForNode(id: string): AssistantMemoryEdge[] {
    const out: AssistantMemoryEdge[] = [];
    for (const e of this.edges.values()) {
      if (e.sourceId === id || e.targetId === id) out.push(e);
    }
    return out.sort((a, b) => b.weight - a.weight || b.updatedAt - a.updatedAt);
  }

  list(filter: MemoryMeshListFilter = {}): AssistantMemoryListResponse {
    const nowMs = this.now(filter.nowMs);
    const projected = this.projectNodes(nowMs);
    const stats = this.buildStats(projected);

    const query = typeof filter.q === "string" ? filter.q.trim() : "";
    let hits: AssistantMemorySearchHit[] | undefined;
    let list = [...projected.values()].filter(n => filter.activeOnly ? isActiveMemory(n, filter.scopes) : inMemoryScope(n, filter.scopes));

    if (query) {
      const searched = this.search(query, {
        limit: filter.limit ?? ASSISTANT_MEMORY_LIMITS.maxSearchLimit,
        scopes: filter.scopes,
        nowMs,
        includeDormant: true,
        includeDisputed: true,
        recordRecall: false,
      });
      hits = searched.hits;
      const hitOrder = new Map(searched.hits.map((h, i) => [h.node.id, i] as const));
      list = searched.hits.map((h) => h.node);
      list.sort((a, b) => (hitOrder.get(a.id) ?? 0) - (hitOrder.get(b.id) ?? 0));
    } else {
      list.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.attention - a.attention || b.updatedAt - a.updatedAt);
    }

    if (filter.tier && VALID_TIERS.has(filter.tier)) {
      list = list.filter((n) => n.tier === filter.tier);
    }
    const filterKind = filter.kind ? normalizeMemoryTemporalKind(filter.kind) : undefined;
    if (filterKind) {
      list = list.filter((n) => n.temporalKind === filterKind);
    }
    if (filter.validity && VALID_VALIDITIES.has(filter.validity)) {
      list = list.filter((n) => n.validity === filter.validity);
    }
    if (typeof filter.pinned === "boolean") {
      list = list.filter((n) => n.pinned === filter.pinned);
    }
    if (typeof filter.category === "string" && filter.category.trim()) {
      const want = filter.category.trim().toLowerCase();
      list = list.filter((n) => (n.category ?? "").toLowerCase() === want);
    }
    if (filter.sourceKind && VALID_SOURCE_KINDS.has(filter.sourceKind)) {
      list = list.filter((n) => n.sources?.some((s) => s.kind === filter.sourceKind));
    }
    if (typeof filter.agentKey === "string" && filter.agentKey.trim()) {
      const wantAgent = filter.agentKey.trim();
      list = list.filter((n) => n.sources?.some((s) => s.agentKey === wantAgent));
    }
    if (typeof filter.taskId === "string" && filter.taskId.trim()) {
      const wantTask = filter.taskId.trim();
      list = list.filter(
        (n) =>
          n.linkedTaskIds?.includes(wantTask) ||
          n.sources?.some((s) => s.taskId === wantTask),
      );
    }
    if (typeof filter.spaceName === "string" && filter.spaceName.trim()) {
      const wantSpace = filter.spaceName.trim().toLowerCase();
      list = list.filter((n) => n.sources?.some((s) => (s.spaceName ?? "").toLowerCase() === wantSpace));
    }
    if (filter.hitBucket && VALID_HIT_BUCKETS.has(filter.hitBucket)) {
      list = list.filter((n) => matchesMemoryHitFilter(n, filter.hitBucket!));
    }
    if (!query && filter.sort && VALID_SORT_KEYS.has(filter.sort) && filter.sort !== "default") {
      list.sort((a, b) => compareMemoryNodesBySort(a, b, filter.sort!));
    }
    if (typeof filter.limit === "number" && Number.isFinite(filter.limit) && filter.limit > 0) {
      const cap = Math.min(Math.floor(filter.limit), ASSISTANT_MEMORY_LIMITS.maxNodes);
      list = list.slice(0, cap);
    }

    const keptIds = new Set(list.map((n) => n.id));
    if (hits) {
      hits = hits.filter((h) => keptIds.has(h.node.id));
    }
    const edges = [...this.edges.values()].filter((e) => keptIds.has(e.sourceId) && keptIds.has(e.targetId));

    return {
      nodes: list,
      edges,
      ...(hits ? { hits } : {}),
      stats: {
        ...stats,
        lastQueryMs: this.engine.lastQueryMs,
      },
    };
  }

  private findEdgeBetween(a: string, b: string, relation?: AssistantMemoryEdgeRelation): AssistantMemoryEdge | undefined {
    for (const e of this.edges.values()) {
      const samePair = (e.sourceId === a && e.targetId === b) || (e.sourceId === b && e.targetId === a);
      if (!samePair) continue;
      if (relation && e.relation !== relation) continue;
      return e;
    }
    return undefined;
  }

  private applyEpistemicEdgeEffectInTx(edge: AssistantMemoryEdge, now: number): void {
    const target = this.nodes.get(edge.targetId);
    const source = this.nodes.get(edge.sourceId);
    if (!target || !source || !isActiveMemory(source) || target.scope !== source.scope) return;
    if (edge.relation === "contradict") {
      // RFC A3: NEVER silently revoke or dispute owner rules or pinned memories.
      if (target.authority === "owner" || target.pinned || target.validity === "historical") return;
      if (target.validity !== "disputed") {
        const updated: StoredMemoryNode = { ...target, validity: "disputed", updatedAt: now };
        this.nodes.set(updated.id, updated);
        this.db
          .prepare("INSERT OR REPLACE INTO assistant_memories (id, created_at, updated_at, payload) VALUES (?, ?, ?, ?)")
          .run(updated.id, updated.createdAt, updated.updatedAt, this.sealJson(updated));
      }
      return;
    }
    if (edge.relation === "supersedes") {
      if ((target.authority === "owner" || target.pinned) && edge.origin !== "owner") return;
      if (target.validity !== "historical") {
        const updated: StoredMemoryNode = { ...target, validity: "historical", memoryStatus: "superseded", supersededBy: edge.sourceId, updatedAt: now };
        this.nodes.set(updated.id, updated);
        this.db
          .prepare("INSERT OR REPLACE INTO assistant_memories (id, created_at, updated_at, payload) VALUES (?, ?, ?, ?)")
          .run(updated.id, updated.createdAt, updated.updatedAt, this.sealJson(updated));
      }
    }
  }

  private upsertEdgeInTx(
    input: AssistantMemoryEdgeInput,
    now: number,
    defaultOrigin: AssistantMemoryEdgeOrigin,
  ): AssistantMemoryEdge {
    const sourceId = typeof input.sourceId === "string" ? input.sourceId.trim() : "";
    const targetId = typeof input.targetId === "string" ? input.targetId.trim() : "";
    if (!sourceId || !targetId) {
      throw new ConfigError(400, "bad_request", "创建关联需要 sourceId 和 targetId");
    }
    if (sourceId === targetId) {
      throw new ConfigError(400, "bad_request", "不能把一条记忆关联到它自己");
    }
    if (!this.nodes.has(sourceId) || !this.nodes.has(targetId)) {
      throw new ConfigError(404, "not_found", "关联的目标记忆不存在");
    }
    const relation: AssistantMemoryEdgeRelation = input.relation ?? "related";
    if (!VALID_EDGE_RELATIONS.has(relation)) {
      throw new ConfigError(400, "bad_request", `无效的关联类型：${String(input.relation)}`);
    }
    const origin: AssistantMemoryEdgeOrigin = input.origin ?? defaultOrigin;
    if (!VALID_EDGE_ORIGINS.has(origin)) {
      throw new ConfigError(400, "bad_request", `无效的关联来源：${String(input.origin)}`);
    }
    const weight =
      input.weight !== undefined
        ? clampUnit(Number(input.weight), MIN_EDGE_WEIGHT, MAX_EDGE_WEIGHT)
        : DEFAULT_EDGE_WEIGHT_BY_RELATION[relation];
    const reason = cleanSingleLine(input.reason, MAX_EDGE_REASON_CHARS) || undefined;

    // Deduplicate identical directional/relation pair in place.
    const existing = [...this.edges.values()].find(
      (e) =>
        e.relation === relation &&
        ((e.sourceId === sourceId && e.targetId === targetId) ||
          ((relation === "related" || relation === "co_recalled") &&
            e.sourceId === targetId &&
            e.targetId === sourceId)),
    );
    if (existing) {
      const updated: AssistantMemoryEdge = {
        ...existing,
        weight: Math.max(existing.weight, weight),
        origin: origin === "owner" ? "owner" : existing.origin,
        ...(reason ? { reason } : {}),
        updatedAt: now,
      };
      this.db
        .prepare(
          "INSERT OR REPLACE INTO assistant_memory_edges (id, source_id, target_id, updated_at, payload) VALUES (?, ?, ?, ?, ?)",
        )
        .run(updated.id, updated.sourceId, updated.targetId, updated.updatedAt, this.sealJson(updated));
      this.edges.set(updated.id, updated);
      this.applyEpistemicEdgeEffectInTx(updated, now);
      return updated;
    }

    if (this.edges.size >= ASSISTANT_MEMORY_LIMITS.maxEdges) {
      throw new ConfigError(400, "bad_request", `记忆关联已达上限（${ASSISTANT_MEMORY_LIMITS.maxEdges} 条）`);
    }

    const edge: AssistantMemoryEdge = {
      id: makeMemoryId("edge"),
      sourceId,
      targetId,
      relation,
      weight,
      origin,
      ...(reason ? { reason } : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.db
      .prepare(
        "INSERT OR REPLACE INTO assistant_memory_edges (id, source_id, target_id, updated_at, payload) VALUES (?, ?, ?, ?, ?)",
      )
      .run(edge.id, edge.sourceId, edge.targetId, edge.updatedAt, this.sealJson(edge));
    this.edges.set(edge.id, edge);
    this.applyEpistemicEdgeEffectInTx(edge, now);
    return edge;
  }

  private discoverAutoLinksInTx(node: StoredMemoryNode, now: number): AssistantMemoryEdge[] {
    if (!isActiveMemory(node) || this.nodes.size < 2 || this.edges.size >= ASSISTANT_MEMORY_LIMITS.maxEdges) return [];
    const suggestions = this.engine.suggestAutoLinks(toEngineNode(node), ASSISTANT_MEMORY_LIMITS.maxAutoLinksPerWrite);
    const created: AssistantMemoryEdge[] = [];
    for (const s of suggestions) {
      if (this.edges.size >= ASSISTANT_MEMORY_LIMITS.maxEdges) break;
      if (!s.targetId || s.targetId === node.id || this.nodes.get(s.targetId)?.scope !== node.scope) continue;
      if (this.findEdgeBetween(node.id, s.targetId)) continue;
      const terms = (s.sharedTerms ?? []).slice(0, MAX_AUTO_LINK_SHARED_TERMS_IN_REASON);
      const reason = terms.length ? `共同主题：${terms.join("、")}` : "语义关联";
      const edge = this.upsertEdgeInTx(
        {
          sourceId: node.id,
          targetId: s.targetId,
          relation: s.relation ?? "related",
          weight: clampUnit(s.weight, MIN_EDGE_WEIGHT, MAX_EDGE_WEIGHT),
          origin: "auto",
          reason,
        },
        now,
        "auto",
      );
      created.push(edge);
    }
    // Structural auto-links: connect memories sharing a bound calendar task or same space/agent origin.
    if (created.length < ASSISTANT_MEMORY_LIMITS.maxAutoLinksPerWrite && this.edges.size < ASSISTANT_MEMORY_LIMITS.maxEdges) {
      const myTasks = new Set(node.linkedTaskIds ?? []);
      const myAgents = new Set((node.sources ?? []).map((s) => s.agentKey).filter((x): x is string => Boolean(x)));
      const mySpaces = new Set((node.sources ?? []).map((s) => s.spaceName?.toLowerCase()).filter((x): x is string => Boolean(x)));
      if (myTasks.size > 0 || myAgents.size > 0 || mySpaces.size > 0) {
        const peers = [...this.nodes.values()]
          .filter((other) => other.id !== node.id && other.scope === node.scope && isActiveMemory(other))
          .sort((a, b) => b.updatedAt - a.updatedAt);
        for (const other of peers) {
          if (created.length >= ASSISTANT_MEMORY_LIMITS.maxAutoLinksPerWrite) break;
          if (this.edges.size >= ASSISTANT_MEMORY_LIMITS.maxEdges) break;
          if (this.findEdgeBetween(node.id, other.id)) continue;
          const sharedTask = (other.linkedTaskIds ?? []).find((t) => myTasks.has(t));
          const sharedAgent = !sharedTask && (other.sources ?? []).some((s) => s.agentKey && myAgents.has(s.agentKey));
          const sharedSpace =
            !sharedTask &&
            !sharedAgent &&
            (other.sources ?? []).find((s) => s.spaceName && mySpaces.has(s.spaceName.toLowerCase()))?.spaceName;
          if (!sharedTask && !sharedAgent && !sharedSpace) continue;
          const edge = this.upsertEdgeInTx(
            {
              sourceId: node.id,
              targetId: other.id,
              relation: "related",
              weight: sharedTask ? STRUCTURAL_LINK_TASK_WEIGHT : STRUCTURAL_LINK_CONTEXT_WEIGHT,
              origin: "auto",
              reason: sharedTask
                ? "关联同一日历任务"
                : sharedAgent
                  ? "来自同一 Agent 会话"
                  : `同一空间：${sharedSpace}`,
            },
            now,
            "auto",
          );
          created.push(edge);
        }
      }
    }
    return created;
  }

  create(
    input: AssistantMemoryCreateInput,
    opts: {
      nowMs?: number; defaultAuthority?: AssistantMemoryAuthority; skipAutoLinks?: boolean;
      reconcileSemantic?: boolean; explicitRemember?: boolean; distinct?: boolean;
    } = {},
  ): { node: AssistantMemoryNode; edges: AssistantMemoryEdge[]; stats: AssistantMemoryMeshStats; replaced: boolean; action?: "ADD" | "UPDATE" | "NOOP" } {
    const now = this.now(opts.nowMs);
    const fact = cleanText(input?.fact, ASSISTANT_MEMORY_LIMITS.maxFactChars);
    if (!fact) {
      throw new ConfigError(400, "bad_request", "记忆内容（fact）不能为空");
    }
    const summary = cleanSingleLine(input.summary, ASSISTANT_MEMORY_LIMITS.maxSummaryChars) || undefined;
    const category = cleanSingleLine(input.category, ASSISTANT_MEMORY_LIMITS.maxCategoryChars) || undefined;
    const tags = normalizeTags(input.tags);
    const temporalKind = normalizeMemoryTemporalKind(input.temporalKind);
    if (input.temporalKind !== undefined && !temporalKind) {
      throw new ConfigError(400, "bad_request", `无效的记忆类型：${String(input.temporalKind)}`);
    }
    const authority: AssistantMemoryAuthority = input.authority ?? opts.defaultAuthority ?? "owner";
    if (!VALID_AUTHORITIES.has(authority)) {
      throw new ConfigError(400, "bad_request", `无效的记忆来源权限：${String(input.authority)}`);
    }
    const confidence =
      input.confidence !== undefined
        ? clampUnit(Number(input.confidence))
        : DEFAULT_CONFIDENCE_BY_AUTHORITY[authority];
    const pinned = input.pinned === true;
    const sourceQuote = cleanText(input.sourceQuote, ASSISTANT_MEMORY_LIMITS.maxQuoteChars) || undefined;
    const appliesTo = cleanSingleLine(input.appliesTo, MAX_APPLIES_TO_CHARS) || undefined;
    const falsifiedBy = cleanSingleLine(input.falsifiedBy, MAX_FALSIFIED_BY_CHARS) || undefined;
    const topicKey = normalizeTopicKey(input.topicKey);
    const incomingSources = normalizeMemorySources(input.sources, now);
    const metadata = resolveMemoryMetadata({
      scope: input.scope, memoryKind: input.memoryKind, memoryStatus: input.memoryStatus, supersededBy: input.supersededBy,
      category, temporalKind, sources: incomingSources,
    });
    if (metadata.memoryStatus === "forgotten") {
      throw new ConfigError(400, "bad_request", "请通过遗忘操作移除已有记忆");
    }
    const why = cleanSingleLine(input.why, ASSISTANT_MEMORY_LIMITS.maxQuoteChars);
    const chatExcerpt = incomingSources.find((s) => (s.kind === "chat" || s.kind === "voice") && s.excerpt?.trim())?.excerpt;
    const explicit =
      opts.explicitRemember === true && chatExcerpt
        ? explicitMemoryRequestForFact(chatExcerpt, fact)
        : (opts.explicitRemember ?? (authority === "owner" && incomingSources.every(s => s.kind === "manual")));
    const incomingTaskIds = normalizeLinkedTaskIds([
      ...(Array.isArray(input.linkedTaskIds) ? input.linkedTaskIds : []),
      ...incomingSources.map((s) => s.taskId).filter((x): x is string => Boolean(x)),
    ]);
    const evolutionReason = cleanSingleLine(input.evolutionReason, MAX_EVOLUTION_REASON_CHARS) || undefined;

    // 2-tier deterministic consolidation:
    // 1) Canonical topicKey match (evolves in place without fragmenting or snowball-concatenating),
    //    strictly respecting RFC A3: inferred auto-capture NEVER overwrites an owner or pinned rule.
    // 2) Exact normalized fact match (merges tags, provenance sources, and linked tasks).
    const normFact = fact.toLowerCase();
    // A provisional observation cannot overwrite a verified fact, even with the same topic key.
    const peers = opts.distinct || metadata.validity === "historical" ? [] : [...this.nodes.values()].filter(n =>
      n.scope === metadata.scope && n.memoryStatus === metadata.memoryStatus && n.validity !== "historical");
    const topicMatch = topicKey
      ? peers.find(n => n.topicKey === topicKey)
      : undefined;
    const protectedTopicOwner =
      Boolean(topicMatch) &&
      authority === "inferred" &&
      (topicMatch!.authority === "owner" || topicMatch!.pinned) &&
      topicMatch!.fact.toLowerCase() !== normFact;
    let existing = protectedTopicOwner
      ? peers.find(n => n.fact.toLowerCase() === normFact)
      : topicMatch ?? peers.find(n => n.fact.toLowerCase() === normFact);
    let reconcileAction: "ADD" | "UPDATE" | "NOOP" = existing ? "UPDATE" : "ADD";
    if (!existing && opts.reconcileSemantic) {
      const decision = decideSemanticReconciliation(
        { fact, category, topicKey, authority },
        peers,
      );
      reconcileAction = decision.action;
      if ((decision.action === "NOOP" || decision.action === "UPDATE") && decision.targetId) {
        existing = this.nodes.get(decision.targetId);
      }
    }
    if (!existing && this.nodes.size >= ASSISTANT_MEMORY_LIMITS.maxNodes) {
      throw new ConfigError(400, "bad_request", `云端记忆已达上限（${ASSISTANT_MEMORY_LIMITS.maxNodes} 条）`);
    }

    let saved: StoredMemoryNode;
    let replaced = false;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.dismissals.admit(fact, metadata.scope, explicit);
      if (existing) {
        replaced = true;
        const mergedTags = normalizeTags([...existing.tags, ...tags]);
        const { merged: mergedSources, addedCount: addedSources } = mergeMemorySources(existing.sources, incomingSources);
        const mergedTaskIds = normalizeLinkedTaskIds([...(existing.linkedTaskIds ?? []), ...incomingTaskIds]);
        const keepExistingFact = reconcileAction === "NOOP";
        const effectiveFact = keepExistingFact ? existing.fact : fact;
        const factChanged = existing.fact !== effectiveFact;
        const nextEvolution: AssistantMemoryEvolution[] | undefined = factChanged
          ? [
              ...(existing.evolution ?? []),
              {
                version: existing.version,
                previousFact: existing.fact,
                reason: evolutionReason ?? "同主题自动更新",
                at: now,
              },
            ].slice(-ASSISTANT_MEMORY_LIMITS.maxEvolutionEntries)
          : existing.evolution;
        const sourceIncrement = incomingSources.length > 0 ? addedSources : keepExistingFact ? 0 : 1;
        saved = {
          ...existing,
          fact: effectiveFact,
          ...(summary ? { summary } : existing.summary ? { summary: existing.summary } : {}),
          ...(category ? { category } : existing.category ? { category: existing.category } : {}),
          tags: mergedTags,
          ...(input.memoryKind || temporalKind ? metadata : {}),
          ...(why ? { why } : {}),
          authority: authority === "owner" ? "owner" : existing.authority,
          validity: metadata.validity,
          confidence: input.confidence !== undefined ? confidence : existing.confidence,
          sourceCount: existing.sourceCount + sourceIncrement,
          pinned: input.pinned !== undefined ? pinned : existing.pinned,
          version: factChanged ? existing.version + 1 : existing.version,
          ...(sourceQuote ? { sourceQuote } : existing.sourceQuote ? { sourceQuote: existing.sourceQuote } : {}),
          ...(appliesTo ? { appliesTo } : existing.appliesTo ? { appliesTo: existing.appliesTo } : {}),
          ...(falsifiedBy ? { falsifiedBy } : existing.falsifiedBy ? { falsifiedBy: existing.falsifiedBy } : {}),
          ...(topicKey ? { topicKey } : existing.topicKey ? { topicKey: existing.topicKey } : {}),
          ...(mergedSources.length ? { sources: mergedSources } : {}),
          ...(mergedTaskIds.length ? { linkedTaskIds: mergedTaskIds } : {}),
          ...(nextEvolution?.length ? { evolution: nextEvolution } : {}),
          updatedAt: now,
        };
      } else {
        saved = {
          id: makeMemoryId("mem"),
          fact,
          ...(summary ? { summary } : {}),
          ...(category ? { category } : {}),
          tags: tags.length ? tags : category ? [category] : [],
          ...metadata,
          ...(why ? { why } : {}),
          authority,
          confidence,
          sourceCount: Math.max(1, incomingSources.length),
          pinned,
          version: 1,
          recallCount: 0,
          createdAt: now,
          updatedAt: now,
          ...(sourceQuote ? { sourceQuote } : {}),
          ...(appliesTo ? { appliesTo } : {}),
          ...(falsifiedBy ? { falsifiedBy } : {}),
          ...(!protectedTopicOwner && topicKey ? { topicKey } : {}),
          ...(incomingSources.length ? { sources: incomingSources } : {}),
          ...(incomingTaskIds.length ? { linkedTaskIds: incomingTaskIds } : {}),
        };
      }

      this.db
        .prepare("INSERT OR REPLACE INTO assistant_memories (id, created_at, updated_at, payload) VALUES (?, ?, ?, ?)")
        .run(saved.id, saved.createdAt, saved.updatedAt, this.sealJson(saved));
      this.nodes.set(saved.id, saved);

      if (protectedTopicOwner && topicMatch) {
        this.upsertEdgeInTx(
          {
            sourceId: saved.id,
            targetId: topicMatch.id,
            relation: "supplement",
            origin: "assistant",
            reason: "同主题自动观察（保留主人钉选规则不覆盖）",
          },
          now,
          "assistant",
        );
      }
      if (Array.isArray(input.linkTo)) {
        for (const link of input.linkTo) {
          if (!link || typeof link !== "object" || typeof link.targetId !== "string") continue;
          const targetId = link.targetId.trim();
          if (!targetId || targetId === saved.id || !this.nodes.has(targetId)) continue;
          this.upsertEdgeInTx(
            {
              sourceId: saved.id,
              targetId,
              relation: link.relation ?? "related",
              weight: link.weight,
              origin: authority === "owner" ? "owner" : "assistant",
              reason: link.reason,
            },
            now,
            authority === "owner" ? "owner" : "assistant",
          );
        }
      }

      this.syncEngine();
      if (!opts.skipAutoLinks) {
        this.discoverAutoLinksInTx(saved, now);
        this.syncEngine();
      }
      this.persistRevisionInTx();
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      this.loadFromDb();
      this.syncEngine();
      throw err;
    }

    const projected = this.projectNodes(now);
    return {
      node: projected.get(saved.id)!,
      edges: this.edgesForNode(saved.id),
      stats: this.buildStats(projected),
      replaced,
      action: reconcileAction,
    };
  }

  update(
    id: string,
    patch: AssistantMemoryPatchInput,
    opts: { nowMs?: number; explicitRemember?: boolean } = {},
  ): { node: AssistantMemoryNode; edges: AssistantMemoryEdge[]; stats: AssistantMemoryMeshStats } {
    const existing = this.nodes.get(id);
    if (!existing) {
      throw new ConfigError(404, "not_found", "没有找到这条记忆");
    }
    const now = this.now(opts.nowMs);
    if (patch.memoryStatus === "forgotten") {
      const { stats } = this.forgetByQuery(id, { nowMs: now });
      const node: AssistantMemoryNode = {
        id, fact: "", tags: [], memoryStatus: "forgotten", validity: "historical",
        temporalKind: existing.temporalKind, authority: existing.authority, confidence: 0, sourceCount: 1,
        pinned: false, tier: "dormant", attention: 0, version: existing.version, recallCount: 0,
        createdAt: existing.createdAt, updatedAt: now,
      };
      return { node, stats, edges: [] };
    }
    let nextFact = existing.fact;
    let nextVersion = existing.version;
    let nextEvolution: AssistantMemoryEvolution[] | undefined = existing.evolution ? [...existing.evolution] : undefined;

    if (patch.fact !== undefined) {
      const cleaned = cleanText(patch.fact, ASSISTANT_MEMORY_LIMITS.maxFactChars);
      if (!cleaned) throw new ConfigError(400, "bad_request", "记忆内容不能为空");
      if (cleaned !== existing.fact) {
        const reason = cleanSingleLine(patch.evolutionReason, MAX_EVOLUTION_REASON_CHARS) || undefined;
        const entry: AssistantMemoryEvolution = {
          version: existing.version,
          previousFact: existing.fact,
          ...(reason ? { reason } : {}),
          at: now,
        };
        nextEvolution = [...(nextEvolution ?? []), entry].slice(-ASSISTANT_MEMORY_LIMITS.maxEvolutionEntries);
        nextVersion = existing.version + 1;
        nextFact = cleaned;
      }
    }

    const patchedTemporalKind = patch.temporalKind !== undefined ? normalizeMemoryTemporalKind(patch.temporalKind) : undefined;
    if (patch.temporalKind !== undefined && !patchedTemporalKind) {
      throw new ConfigError(400, "bad_request", `无效的记忆类型：${String(patch.temporalKind)}`);
    }
    if (patch.validity !== undefined && !VALID_VALIDITIES.has(patch.validity)) {
      throw new ConfigError(400, "bad_request", `无效的记忆状态：${String(patch.validity)}`);
    }

    const nextCategory =
      patch.category === null
        ? undefined
        : patch.category !== undefined
          ? cleanSingleLine(patch.category, ASSISTANT_MEMORY_LIMITS.maxCategoryChars) || undefined
          : existing.category;
    const nextSummary =
      patch.summary !== undefined
        ? cleanSingleLine(patch.summary, ASSISTANT_MEMORY_LIMITS.maxSummaryChars) || undefined
        : existing.summary;
    const nextSourceQuote =
      patch.sourceQuote === null
        ? undefined
        : patch.sourceQuote !== undefined
          ? cleanText(patch.sourceQuote, ASSISTANT_MEMORY_LIMITS.maxQuoteChars) || undefined
          : existing.sourceQuote;
    const nextAppliesTo =
      patch.appliesTo === null
        ? undefined
        : patch.appliesTo !== undefined
          ? cleanSingleLine(patch.appliesTo, MAX_APPLIES_TO_CHARS) || undefined
          : existing.appliesTo;
    const nextFalsifiedBy =
      patch.falsifiedBy === null
        ? undefined
        : patch.falsifiedBy !== undefined
          ? cleanSingleLine(patch.falsifiedBy, MAX_FALSIFIED_BY_CHARS) || undefined
          : existing.falsifiedBy;
    const nextTopicKey =
      patch.topicKey === null
        ? undefined
        : patch.topicKey !== undefined
          ? normalizeTopicKey(patch.topicKey)
          : existing.topicKey;
    const incomingPatchSources = patch.sources !== undefined ? normalizeMemorySources(patch.sources, now) : undefined;
    const sourceMerge =
      incomingPatchSources !== undefined
        ? mergeMemorySources(existing.sources, incomingPatchSources)
        : undefined;
    const nextSources = sourceMerge ? sourceMerge.merged : existing.sources;
    const nextLinkedTaskIds =
      patch.linkedTaskIds !== undefined
        ? normalizeLinkedTaskIds(patch.linkedTaskIds)
        : existing.linkedTaskIds;

    const memoryStatus = patch.memoryStatus ?? (patch.supersededBy || patch.validity === "historical" ? "superseded"
      : patch.validity === "current" ? "active" : existing.memoryStatus);
    const metadata = resolveMemoryMetadata({
      scope: patch.scope ?? existing.scope, category: nextCategory, sources: nextSources,
      memoryKind: patch.memoryKind ?? (patchedTemporalKind ? undefined : existing.memoryKind),
      temporalKind: patchedTemporalKind ?? (patch.memoryKind ? undefined : existing.temporalKind),
      memoryStatus, validity: patch.validity ?? (memoryStatus === existing.memoryStatus ? existing.validity : "current"),
      supersededBy: patch.supersededBy ?? existing.supersededBy,
    });
    const updated: StoredMemoryNode = {
      ...existing,
      ...metadata,
      fact: nextFact,
      ...(nextSummary ? { summary: nextSummary } : { summary: undefined }),
      ...(nextCategory ? { category: nextCategory } : { category: undefined }),
      tags: patch.tags !== undefined ? normalizeTags(patch.tags) : existing.tags,
      why: patch.why !== undefined ? cleanSingleLine(patch.why, ASSISTANT_MEMORY_LIMITS.maxQuoteChars) || undefined : existing.why,
      confidence: patch.confidence !== undefined ? clampUnit(Number(patch.confidence)) : existing.confidence,
      sourceCount: existing.sourceCount + (sourceMerge?.addedCount ?? 0),
      pinned: patch.pinned !== undefined ? patch.pinned === true : existing.pinned,
      version: nextVersion,
      updatedAt: now,
      ...(nextSourceQuote ? { sourceQuote: nextSourceQuote } : { sourceQuote: undefined }),
      ...(nextAppliesTo ? { appliesTo: nextAppliesTo } : { appliesTo: undefined }),
      ...(nextFalsifiedBy ? { falsifiedBy: nextFalsifiedBy } : { falsifiedBy: undefined }),
      ...(nextTopicKey ? { topicKey: nextTopicKey } : { topicKey: undefined }),
      ...(nextSources?.length ? { sources: nextSources } : { sources: undefined }),
      ...(nextLinkedTaskIds?.length ? { linkedTaskIds: nextLinkedTaskIds } : { linkedTaskIds: undefined }),
      ...(nextEvolution?.length ? { evolution: nextEvolution } : {}),
    };
    // Strip explicit undefined optional keys for compact sealed JSON.
    if (updated.memoryStatus !== "superseded") delete updated.supersededBy;
    if (updated.why === undefined) delete updated.why;
    if (updated.summary === undefined) delete updated.summary;
    if (updated.category === undefined) delete updated.category;
    if (updated.sourceQuote === undefined) delete updated.sourceQuote;
    if (updated.appliesTo === undefined) delete updated.appliesTo;
    if (updated.falsifiedBy === undefined) delete updated.falsifiedBy;
    if (updated.topicKey === undefined) delete updated.topicKey;
    if (updated.sources === undefined) delete updated.sources;
    if (updated.linkedTaskIds === undefined) delete updated.linkedTaskIds;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (updated.memoryStatus !== "superseded" && updated.memoryStatus !== "forgotten" && (nextFact !== existing.fact || (patch.memoryStatus !== undefined && patch.memoryStatus !== existing.memoryStatus))) this.dismissals.admit(nextFact, metadata.scope, opts.explicitRemember === true);
      this.db
        .prepare("INSERT OR REPLACE INTO assistant_memories (id, created_at, updated_at, payload) VALUES (?, ?, ?, ?)")
        .run(updated.id, updated.createdAt, updated.updatedAt, this.sealJson(updated));
      this.nodes.set(updated.id, updated);
      this.syncEngine();
      if (nextFact !== existing.fact) {
        this.discoverAutoLinksInTx(updated, now);
        this.syncEngine();
      }
      this.persistRevisionInTx();
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      this.loadFromDb();
      this.syncEngine();
      throw err;
    }

    const projected = this.projectNodes(now);
    return {
      node: projected.get(updated.id)!,
      edges: this.edgesForNode(updated.id),
      stats: this.buildStats(projected),
    };
  }

  delete(id: string, opts: { nowMs?: number } = {}): { ok: true; removedId: string; stats: AssistantMemoryMeshStats } {
    if (!this.nodes.has(id)) {
      throw new ConfigError(404, "not_found", "没有找到这条记忆");
    }
    const now = this.now(opts.nowMs);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM assistant_memories WHERE id = ?").run(id);
      this.db.prepare("DELETE FROM assistant_memory_edges WHERE source_id = ? OR target_id = ?").run(id, id);
      this.nodes.delete(id);
      for (const [edgeId, edge] of this.edges) {
        if (edge.sourceId === id || edge.targetId === id) this.edges.delete(edgeId);
      }
      this.persistRevisionInTx();
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      this.loadFromDb();
      throw err;
    }
    this.syncEngine();
    return { ok: true, removedId: id, stats: this.stats(now) };
  }

  rememberForgotten(fact: string, scope: string, nowMs: number): void {
    this.dismissals.remember(fact, scope, nowMs);
  }

  isForgotten(fact: string, scope?: string): boolean {
    return this.dismissals.has(fact, scope);
  }

  forgetByQuery(query: string, opts: { nowMs?: number; scopes?: readonly string[] } = {}) {
    return this.deleteByQuery(query, { ...opts, soft: true });
  }

  deleteByQuery(idOrKeywordRaw: string, opts: { nowMs?: number; soft?: boolean; scopes?: readonly string[] } = {}): { removed: number; stats: AssistantMemoryMeshStats } {
    const q = idOrKeywordRaw.trim().toLowerCase();
    const now = this.now(opts.nowMs);
    if (!q) return { removed: 0, stats: this.stats(now) };
    const matchedIds: string[] = [];
    for (const n of this.nodes.values()) {
      if (!inMemoryScope(n, opts.scopes)) continue;
      if (this.nodes.has(idOrKeywordRaw) ? n.id === idOrKeywordRaw : n.id.toLowerCase() === q || n.fact.toLowerCase().includes(q)) {
        matchedIds.push(n.id);
      }
    }
    if (!matchedIds.length) {
      if (!opts.soft) return { removed: 0, stats: this.stats(now) };
      const evoEdits: Array<{ node: StoredMemoryNode; kept: AssistantMemoryEvolution[]; purged: AssistantMemoryEvolution[] }> = [];
      for (const n of this.nodes.values()) {
        if (!inMemoryScope(n, opts.scopes) || !n.evolution?.length) continue;
        const part = partitionEvolutionByQuery(n.evolution, q);
        if (part.purged.length) evoEdits.push({ node: n, kept: part.kept, purged: part.purged });
      }
      if (!evoEdits.length) return { removed: 0, stats: this.stats(now) };
      let purgedCount = 0;
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const updateMem = this.db.prepare("INSERT OR REPLACE INTO assistant_memories (id, created_at, updated_at, payload) VALUES (?, ?, ?, ?)");
        for (const edit of evoEdits) {
          for (const evo of edit.purged) { this.dismissals.remember(evo.previousFact, edit.node.scope!, now); purgedCount += 1; }
          const next: StoredMemoryNode = { ...edit.node, updatedAt: now, ...(edit.kept.length ? { evolution: edit.kept } : { evolution: undefined }) };
          updateMem.run(next.id, next.createdAt, next.updatedAt, this.sealJson(next));
          this.nodes.set(next.id, next);
        }
        this.persistRevisionInTx();
        this.db.exec("COMMIT");
      } catch (err) {
        try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
        this.loadFromDb();
        throw err;
      }
      this.syncEngine();
      return { removed: purgedCount, stats: this.stats(now) };
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const delMem = this.db.prepare("DELETE FROM assistant_memories WHERE id = ?");
      const delEdge = this.db.prepare("DELETE FROM assistant_memory_edges WHERE source_id = ? OR target_id = ?");
      const dead = new Set(matchedIds);
      for (const id of matchedIds) {
        if (opts.soft) {
          const node = this.nodes.get(id)!;
          this.dismissals.remember(node.fact, node.scope!, now);
          for (const old of node.evolution ?? []) this.dismissals.remember(old.previousFact, node.scope!, now);
        }
        delMem.run(id);
        delEdge.run(id, id);
        this.nodes.delete(id);
      }
      for (const [edgeId, edge] of this.edges) {
        if (dead.has(edge.sourceId) || dead.has(edge.targetId)) this.edges.delete(edgeId);
      }
      this.persistRevisionInTx();
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      this.loadFromDb();
      throw err;
    }
    this.syncEngine();
    return { removed: matchedIds.length, stats: this.stats(now) };
  }

  createEdge(
    input: AssistantMemoryEdgeInput,
    opts: { nowMs?: number; defaultOrigin?: AssistantMemoryEdgeOrigin } = {},
  ): { edge: AssistantMemoryEdge; stats: AssistantMemoryMeshStats } {
    const now = this.now(opts.nowMs);
    let edge: AssistantMemoryEdge;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      edge = this.upsertEdgeInTx(input, now, opts.defaultOrigin ?? "owner");
      this.persistRevisionInTx();
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      this.loadFromDb();
      this.syncEngine();
      throw err;
    }
    this.syncEngine();
    return { edge, stats: this.stats(now) };
  }

  deleteEdge(edgeId: string, opts: { nowMs?: number } = {}): { ok: true; removedId: string; stats: AssistantMemoryMeshStats } {
    if (!this.edges.has(edgeId)) {
      throw new ConfigError(404, "not_found", "没有找到这条关联");
    }
    const now = this.now(opts.nowMs);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM assistant_memory_edges WHERE id = ?").run(edgeId);
      this.edges.delete(edgeId);
      this.persistRevisionInTx();
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      this.loadFromDb();
      throw err;
    }
    this.syncEngine();
    return { ok: true, removedId: edgeId, stats: this.stats(now) };
  }

  /**
   * Executes Rust/fallback associative mesh retrieval.
   * When `recordRecall: true`, updates `recallCount`/`lastRecalledAt` and applies bounded Hebbian
   * `co_recalled` reinforcement — strictly NEVER modifying `confidence` or `sourceCount` (RFC A1).
   */
  search(queryRaw: string, opts: MemoryMeshSearchOptions = {}): AssistantMemorySearchResponse {
    const query = typeof queryRaw === "string" ? queryRaw.trim() : "";
    const now = this.now(opts.nowMs);
    const limit = Math.min(
      Math.max(Math.floor(opts.limit ?? ASSISTANT_MEMORY_LIMITS.defaultSearchLimit), 1),
      ASSISTANT_MEMORY_LIMITS.maxSearchLimit,
    );

    const rawHits = query
      ? this.retrievalEngine(opts.scopes).search(query, {
          limit,
          nowMs: now,
          includeDormant: opts.includeDormant,
          includeDisputed: opts.includeDisputed,
        })
      : [];

    if (opts.recordRecall && rawHits.length > 0) {
      this.recordRecallAndHebbianLinks(
        rawHits.map((h) => h.id),
        now,
        { coreExposureIds: opts.coreExposureIds },
      );
    }

    const projected = this.projectNodes(now);
    const hits: AssistantMemorySearchHit[] = [];
    const hitNodeIds = new Set<string>();
    const viaEdgeIds = new Set<string>();

    for (const raw of rawHits) {
      const node = projected.get(raw.id);
      if (!node) continue;
      hitNodeIds.add(node.id);
      for (const vid of raw.viaNodeIds) hitNodeIds.add(vid);
      for (const eid of raw.viaEdgeIds) viaEdgeIds.add(eid);
      hits.push({
        node,
        score: raw.score,
        lexicalScore: raw.lexicalScore,
        graphScore: raw.graphScore,
        recencyScore: raw.recencyScore,
        hop: raw.hop,
        viaNodeIds: raw.viaNodeIds,
        viaEdgeIds: raw.viaEdgeIds,
        matchedTerms: raw.matchedTerms,
      });
    }

    const edges = [...this.edges.values()].filter(
      (e) => viaEdgeIds.has(e.id) || (hitNodeIds.has(e.sourceId) && hitNodeIds.has(e.targetId)),
    );

    return {
      query,
      hits,
      edges,
      stats: this.buildStats(projected),
    };
  }

  /** Sharing the frozen prompt prefix does not imply a semantic association. */
  recordCoreExposure(ids: readonly string[], nowMs = this.now()): number {
    return this.recordRecallAndHebbianLinks(ids, nowMs, { coreOnly: true });
  }

  /** Record recall & bounded Hebbian reinforcement ONLY for relevance-filtered query hits. */
  recordFilteredRecall(
    ids: readonly string[],
    nowMs = this.now(),
    coreExposureIds?: ReadonlySet<string>,
  ): number {
    return this.recordRecallAndHebbianLinks(ids, nowMs, { coreExposureIds });
  }

  /** Record that write-time admission control rejected a noisy candidate. */
  recordAdmissionBlocked(count = 1): void {
    this.admissionBlockedCount += Math.max(0, Math.floor(count));
  }

  /**
   * Record real reply/tool utilization (`usefulCount`, `lastUsedAt`) for memories that genuinely
   * contributed to a turn — strictly NEVER modifying `confidence` or `sourceCount` (RFC A1).
   */
  recordUsefulHits(ids: readonly string[], nowMs = this.now(), opts: { exposedIds?: readonly string[] } = {}): number {
    const explicit = new Set(ids);
    const silent = (opts.exposedIds ?? []).filter(id => {
      const node = this.nodes.get(id);
      return node && isSilentMemoryRule(node);
    });
    const validIds = [...new Set([...ids, ...silent])].filter(id => this.nodes.has(id) && isActiveMemory(this.nodes.get(id)!));
    if (validIds.length === 0) return 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const updateMem = this.db.prepare(
        "INSERT OR REPLACE INTO assistant_memories (id, created_at, updated_at, payload) VALUES (?, ?, ?, ?)",
      );
      for (const id of validIds) {
        const prev = this.nodes.get(id)!;
        const next: StoredMemoryNode = {
          ...prev,
          ...(explicit.has(id)
            ? { usefulCount: (prev.usefulCount ?? 0) + 1, lastUsedAt: nowMs }
            : { silentExposureCount: (prev.silentExposureCount ?? 0) + 1 }),
        };
        updateMem.run(next.id, next.createdAt, next.updatedAt, this.sealJson(next));
        this.nodes.set(id, next);
      }
      this.db.exec("COMMIT");
    } catch {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      this.loadFromDb();
      return 0;
    }
    return validIds.length;
  }

  /**
   * Sleep-Time Consolidation Engine (Letta Sleep-Time Compute + Mem0 + Zep):
   * 1. Archives stale inferred agent-turn transient snapshots (> maxAgeMs) to `historical`.
   * 2. Deduplicates & merges near-identical active non-owner memories (marks loser `historical` + `supersedes` edge).
   * 3. Prunes dead/low-weight `co_recalled` noise edges whose endpoints are historical or semantically disjoint.
   * 4. Promotes multi-source corroborated (`sourceCount >= 3` & `usefulCount >= 2`) durable memories cleanly.
   */
  consolidate(opts: { nowMs?: number; maxAgeMs?: number } = {}): AssistantMemoryConsolidationResult {
    const now = this.now(opts.nowMs);
    const maxAgeMs =
      typeof opts.maxAgeMs === "number" && Number.isFinite(opts.maxAgeMs) && opts.maxAgeMs >= 0
        ? opts.maxAgeMs
        : STALE_TRANSIENT_MEMORY_AGE_MS;

    let archived = 0;
    let merged = 0;
    let prunedEdges = 0;
    let promoted = 0;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const updateMem = this.db.prepare(
        "INSERT OR REPLACE INTO assistant_memories (id, created_at, updated_at, payload) VALUES (?, ?, ?, ?)",
      );
      const delEdge = this.db.prepare("DELETE FROM assistant_memory_edges WHERE id = ?");

      // 1. Archive stale inferred agent-turn transient snapshots.
      for (const prev of this.nodes.values()) {
        if (prev.pinned || prev.authority !== "inferred" || prev.validity !== "current") continue;
        if (prev.temporalKind !== "episodic" && prev.temporalKind !== "current_state") continue;
        if (!prev.sources?.some((s) => s.kind === "agent_turn")) continue;
        if (now - prev.updatedAt < maxAgeMs) continue;
        const next: StoredMemoryNode = { ...prev, validity: "historical", memoryStatus: "superseded" };
        updateMem.run(next.id, next.createdAt, next.updatedAt, this.sealJson(next));
        this.nodes.set(next.id, next);
        archived += 1;
      }

      // 2. Semantic deduplication among remaining active nodes (stronger survivor absorbs weaker duplicate).
      const authorityRank = (a: AssistantMemoryAuthority): number => (a === "owner" ? 3 : a === "assistant" ? 2 : 1);
      const active = [...this.nodes.values()]
        .filter(n => isActiveMemory(n))
        .sort(
          (a, b) =>
            Number(b.pinned) - Number(a.pinned) ||
            authorityRank(b.authority) - authorityRank(a.authority) ||
            (b.usefulCount ?? 0) - (a.usefulCount ?? 0) ||
            b.sourceCount - a.sourceCount ||
            b.updatedAt - a.updatedAt,
        );
      const supersededIds = new Set<string>();
      for (let i = 0; i < active.length; i += 1) {
        const keep = active[i]!;
        if (supersededIds.has(keep.id)) continue;
        for (let j = i + 1; j < active.length; j += 1) {
          const dup = active[j]!;
          if (dup.scope !== keep.scope || supersededIds.has(dup.id)) continue;
          // RFC A3: never auto-archive pinned or owner memories during background consolidation.
          if (dup.pinned || dup.authority === "owner") continue;
          const overlap = computeSemanticOverlap(keep.fact, dup.fact);
          if (overlap.conflictingIdentifiers) continue;
          const isNearDup =
            overlap.jaccard >= RECONCILE_NOOP_JACCARD_MIN ||
            (overlap.containment >= RECONCILE_NOOP_CONTAINMENT_MIN && overlap.sharedCount >= RECONCILE_UPDATE_MIN_SHARED_TOKENS);
          if (!isNearDup) continue;

          const latestKeep = this.nodes.get(keep.id)!;
          const mergedTags = normalizeTags([...latestKeep.tags, ...dup.tags]);
          const { merged: mergedSources, addedCount } = mergeMemorySources(latestKeep.sources, dup.sources);
          const mergedTaskIds = normalizeLinkedTaskIds([...(latestKeep.linkedTaskIds ?? []), ...(dup.linkedTaskIds ?? [])]);
          const mergedRecallCount = normalizeMemoryHitCount(latestKeep.recallCount) + normalizeMemoryHitCount(dup.recallCount);
          const mergedUsefulCount = normalizeMemoryHitCount(latestKeep.usefulCount) + normalizeMemoryHitCount(dup.usefulCount);
          const mergedLastRecalledAt =
            latestKeep.lastRecalledAt !== undefined && dup.lastRecalledAt !== undefined
              ? Math.max(latestKeep.lastRecalledAt, dup.lastRecalledAt)
              : (latestKeep.lastRecalledAt ?? dup.lastRecalledAt);
          const mergedLastUsedAt =
            latestKeep.lastUsedAt !== undefined && dup.lastUsedAt !== undefined
              ? Math.max(latestKeep.lastUsedAt, dup.lastUsedAt)
              : (latestKeep.lastUsedAt ?? dup.lastUsedAt);
          const nextKeep: StoredMemoryNode = {
            ...latestKeep,
            tags: mergedTags,
            sourceCount: latestKeep.sourceCount + addedCount,
            recallCount: mergedRecallCount,
            usefulCount: mergedUsefulCount,
            ...(mergedLastRecalledAt !== undefined ? { lastRecalledAt: mergedLastRecalledAt } : {}),
            ...(mergedLastUsedAt !== undefined ? { lastUsedAt: mergedLastUsedAt } : {}),
            ...(mergedSources.length ? { sources: mergedSources } : {}),
            ...(mergedTaskIds.length ? { linkedTaskIds: mergedTaskIds } : {}),
            updatedAt: Math.max(latestKeep.updatedAt, dup.updatedAt),
          };
          const nextDup: StoredMemoryNode = { ...dup, validity: "historical", memoryStatus: "superseded", supersededBy: nextKeep.id };
          updateMem.run(nextKeep.id, nextKeep.createdAt, nextKeep.updatedAt, this.sealJson(nextKeep));
          updateMem.run(nextDup.id, nextDup.createdAt, nextDup.updatedAt, this.sealJson(nextDup));
          this.nodes.set(nextKeep.id, nextKeep);
          this.nodes.set(nextDup.id, nextDup);
          supersededIds.add(dup.id);
          if (this.edges.size < ASSISTANT_MEMORY_LIMITS.maxEdges) {
            this.upsertEdgeInTx(
              {
                sourceId: nextKeep.id,
                targetId: nextDup.id,
                relation: "supersedes",
                origin: "assistant",
                reason: "睡眠整理自动去重融合",
              },
              now,
              "assistant",
            );
          }
          merged += 1;
        }
      }

      // 3. Prune dead or semantically disjoint low-weight `co_recalled` noise edges.
      for (const edge of [...this.edges.values()]) {
        if (edge.relation !== "co_recalled" || edge.weight > DEAD_CO_RECALL_EDGE_MAX_WEIGHT) continue;
        const src = this.nodes.get(edge.sourceId);
        const dst = this.nodes.get(edge.targetId);
        const shouldPrune =
          !src ||
          !dst ||
          src.validity === "historical" ||
          dst.validity === "historical" ||
          computeSemanticOverlap(src.fact, dst.fact).sharedCount === 0;
        if (!shouldPrune) continue;
        delEdge.run(edge.id);
        this.edges.delete(edge.id);
        prunedEdges += 1;
      }

      // 4. Promote multi-source + multi-use corroborated durable memories (never passive recall alone).
      for (const prev of this.nodes.values()) {
        if (prev.validity !== "current" || prev.authority === "owner") continue;
        if (prev.sourceCount < CORROBORATION_PROMOTE_MIN_SOURCES) continue;
        if ((prev.usefulCount ?? 0) < CORROBORATION_PROMOTE_MIN_USEFUL) continue;
        if (prev.confidence >= CORROBORATION_PROMOTED_CONFIDENCE) continue;
        const next: StoredMemoryNode = { ...prev, confidence: CORROBORATION_PROMOTED_CONFIDENCE };
        updateMem.run(next.id, next.createdAt, next.updatedAt, this.sealJson(next));
        this.nodes.set(next.id, next);
        promoted += 1;
      }

      if (archived > 0 || merged > 0 || prunedEdges > 0 || promoted > 0) {
        this.persistRevisionInTx();
      }
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      this.loadFromDb();
      throw err;
    }

    if (archived > 0 || merged > 0 || prunedEdges > 0 || promoted > 0) {
      this.syncEngine();
    }
    return { archived, merged, prunedEdges, promoted, stats: this.stats(now) };
  }

  /**
   * Clean-slate memory wipe & optional curated Core Memory rebuild.
   * Atomically clears noisy nodes & edges (optionally preserving `owner`/`pinned` nodes),
   * seeds curated durable entries, bumps revision, and rebuilds the Rust WASM index.
   */
  reset(
    opts: { keepOwnerPinned?: boolean; seed?: readonly AssistantMemoryCreateInput[]; nowMs?: number } = {},
  ): AssistantMemoryResetResult {
    const now = this.now(opts.nowMs);
    const keepOwnerPinned = opts.keepOwnerPinned === true;
    let removedNodes = 0;
    let removedEdges = 0;
    let keptNodes = 0;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const keepIds = new Set<string>();
      if (keepOwnerPinned) {
        for (const n of this.nodes.values()) {
          if (n.pinned || n.authority === "owner") keepIds.add(n.id);
        }
      }
      const delMem = this.db.prepare("DELETE FROM assistant_memories WHERE id = ?");
      const delEdge = this.db.prepare("DELETE FROM assistant_memory_edges WHERE id = ?");

      for (const id of [...this.nodes.keys()]) {
        if (keepIds.has(id)) {
          keptNodes += 1;
          continue;
        }
        delMem.run(id);
        this.nodes.delete(id);
        removedNodes += 1;
      }

      for (const [edgeId, edge] of [...this.edges.entries()]) {
        if (keepIds.has(edge.sourceId) && keepIds.has(edge.targetId) && edge.relation !== "co_recalled") {
          continue;
        }
        delEdge.run(edgeId);
        this.edges.delete(edgeId);
        removedEdges += 1;
      }

      if (!keepOwnerPinned) this.dismissals.clear();
      this.admissionBlockedCount = 0;
      this.persistRevisionInTx();
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      this.loadFromDb();
      throw err;
    }

    this.syncEngine();

    let seededNodes = 0;
    if (Array.isArray(opts.seed) && opts.seed.length > 0) {
      for (const item of opts.seed) {
        if (!item || typeof item.fact !== "string" || !item.fact.trim()) continue;
        this.create(item, { nowMs: now, defaultAuthority: "owner", reconcileSemantic: true });
        seededNodes += 1;
      }
    }

    return {
      removedNodes,
      removedEdges,
      keptNodes,
      seededNodes,
      stats: this.stats(now),
    };
  }

  /**
   * Non-destructively archive stale inferred agent-turn snapshots (`validity -> "historical"`)
   * older than `maxAgeMs` (default 24h), never touching pinned, owner, or durable preference nodes.
   */
  pruneStaleTransientNodes(
    opts: { nowMs?: number; maxAgeMs?: number } = {},
  ): { archived: number; stats: AssistantMemoryMeshStats } {
    const now = this.now(opts.nowMs);
    const maxAgeMs =
      typeof opts.maxAgeMs === "number" && Number.isFinite(opts.maxAgeMs) && opts.maxAgeMs >= 0
        ? opts.maxAgeMs
        : STALE_TRANSIENT_MEMORY_AGE_MS;
    const targets: StoredMemoryNode[] = [];
    for (const n of this.nodes.values()) {
      if (n.pinned || n.authority !== "inferred" || n.validity !== "current") continue;
      if (n.temporalKind !== "episodic" && n.temporalKind !== "current_state") continue;
      if (!n.sources?.some((s) => s.kind === "agent_turn")) continue;
      if (now - n.updatedAt < maxAgeMs) continue;
      targets.push(n);
    }
    if (targets.length === 0) {
      return { archived: 0, stats: this.stats(now) };
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const updateMem = this.db.prepare(
        "INSERT OR REPLACE INTO assistant_memories (id, created_at, updated_at, payload) VALUES (?, ?, ?, ?)",
      );
      for (const prev of targets) {
        const next: StoredMemoryNode = { ...prev, validity: "historical", memoryStatus: "superseded" };
        updateMem.run(next.id, next.createdAt, next.updatedAt, this.sealJson(next));
        this.nodes.set(next.id, next);
      }
      this.persistRevisionInTx();
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      this.loadFromDb();
      throw err;
    }
    this.syncEngine();
    return { archived: targets.length, stats: this.stats(now) };
  }

  private recordRecallAndHebbianLinks(
    recalledIds: readonly string[],
    now: number,
    opts: { coreOnly?: boolean; coreExposureIds?: ReadonlySet<string> },
  ): number {
    const validIds = [...new Set(recalledIds)].filter(id => this.nodes.has(id) && isActiveMemory(this.nodes.get(id)!));
    const countIds = validIds.filter((id) => !opts.coreExposureIds?.has(id));
    const topIds = opts.coreOnly ? [] : validIds.slice(0, CO_RECALL_MAX_PAIR_NODES);
    if (!countIds.length && topIds.length < 2) return 0;
    let mutatedGraph = false;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const updateMem = this.db.prepare(
        "INSERT OR REPLACE INTO assistant_memories (id, created_at, updated_at, payload) VALUES (?, ?, ?, ?)",
      );
      for (const id of countIds) {
        const prev = this.nodes.get(id)!;
        // Epistemic invariant (RFC A1): recall ONLY updates recallCount & lastRecalledAt, NEVER confidence/sourceCount.
        const next: StoredMemoryNode = {
          ...prev,
          recallCount: prev.recallCount + 1,
          lastRecalledAt: now,
        };
        updateMem.run(next.id, next.createdAt, next.updatedAt, this.sealJson(next));
        this.nodes.set(id, next);
      }

      // Hebbian co-activation among top co-recalled nodes (skips pairs with contradict/supersedes).
      const upsertEdge = this.db.prepare(
        "INSERT OR REPLACE INTO assistant_memory_edges (id, source_id, target_id, updated_at, payload) VALUES (?, ?, ?, ?, ?)",
      );
      for (let i = 0; i < topIds.length; i += 1) {
        for (let j = i + 1; j < topIds.length; j += 1) {
          const a = topIds[i]!;
          const b = topIds[j]!;
          if (this.nodes.get(a)?.scope !== this.nodes.get(b)?.scope) continue;
          const hasConflicting =
            this.findEdgeBetween(a, b, "contradict") || this.findEdgeBetween(a, b, "supersedes");
          if (hasConflicting) continue;
          const existingCo = this.findEdgeBetween(a, b, "co_recalled");
          if (existingCo) {
            const nextWeight = clampUnit(existingCo.weight + CO_RECALL_WEIGHT_STEP, MIN_EDGE_WEIGHT, MAX_EDGE_WEIGHT);
            if (nextWeight !== existingCo.weight) {
              const updated: AssistantMemoryEdge = { ...existingCo, weight: nextWeight, updatedAt: now };
              upsertEdge.run(updated.id, updated.sourceId, updated.targetId, updated.updatedAt, this.sealJson(updated));
              this.edges.set(updated.id, updated);
              mutatedGraph = true;
            }
          } else if (!this.findEdgeBetween(a, b) && this.edges.size < ASSISTANT_MEMORY_LIMITS.maxEdges) {
            const created: AssistantMemoryEdge = {
              id: makeMemoryId("edge"),
              sourceId: a,
              targetId: b,
              relation: "co_recalled",
              weight: DEFAULT_EDGE_WEIGHT_BY_RELATION.co_recalled,
              origin: "auto",
              reason: "同轮对话共现召回",
              createdAt: now,
              updatedAt: now,
            };
            upsertEdge.run(created.id, created.sourceId, created.targetId, created.updatedAt, this.sealJson(created));
            this.edges.set(created.id, created);
            mutatedGraph = true;
          }
        }
      }
      this.db.exec("COMMIT");
    } catch {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      this.loadFromDb();
      return 0;
    }
    if (countIds.length || mutatedGraph) this.syncEngine();
    return countIds.length;
  }
}
