/**
 * Unified Dual-Tier Memory (= Memo) Protocol Contract.
 *
 * Unifies user notes/memos and assistant long-term memories into one transparent,
 * two-tier architecture shared across relay, desktop, and mobile clients:
 * - Tier 1 (Core): always-injected high-priority rules/preferences protected by a
 *   deterministic token budget (`UNIFIED_MEMORY_CORE_TOKEN_BUDGET`).
 * - Tier 2 (Recall): structured memories retrieved on demand via hybrid full-text
 *   BM25 + exponential recency decay + category/tag weighting.
 */
import type { AssistantMemoRecord } from "./assistantMemo.ts";
import type { AssistantMemoryAuthority, AssistantMemoryKind, AssistantMemoryTemporalKind } from "./memoryLifecycle.ts";
import type { AssistantMemoryMeshStats, AssistantMemoryNode, AssistantMemorySource } from "./memoryMesh.ts";
import { deriveMemoTitleAndExcerpt } from "./assistantMemo.ts";

/** Structured taxonomy shared by manual notes and assistant-captured memories. */
export type UnifiedMemoryCategory = "core" | "preference" | "project" | "fact" | "memo";

/** Where a unified memory entry originated. */
export type UnifiedMemoryOrigin = "manual" | "assistant";

/** Effective serving tier of an active unified memory entry. */
export type UnifiedMemoryTier = "core" | "recall";

/** Write-time reconciliation outcome. */
export type UnifiedMemoryWriteAction = "ADD" | "UPDATE" | "MERGE" | "NOOP";

/** Filter tabs rendered in the companion phone Memory view. */
export type UnifiedMemoryFilterId = "all" | "core" | "preference" | "project" | "memo";

/**
 * Token budget protecting Tier-1 always-injected Core Memory inside the stable system
 * prompt prefix (~1.5K tokens leaves ample headroom alongside core instructions and turns).
 */
export const UNIFIED_MEMORY_CORE_TOKEN_BUDGET = 1_500;

/** Approximate ASCII character-to-token divisor used for deterministic offline estimation. */
const ASCII_CHARS_PER_TOKEN = 4;
/** Approximate CJK code-unit weight per token for deterministic offline estimation. */
const CJK_TOKENS_PER_CHAR = 1.0;

export interface UnifiedMemoryCategoryMeta {
  readonly id: UnifiedMemoryCategory;
  readonly label: string;
  readonly shortLabel: string;
  readonly rawCategory: string;
  readonly defaultTemporalKind: AssistantMemoryTemporalKind;
  readonly halfLifeDays: number;
}

export const UNIFIED_MEMORY_CATEGORY_META: Readonly<Record<UnifiedMemoryCategory, UnifiedMemoryCategoryMeta>> = {
  core: {
    id: "core",
    label: "常驻核心",
    shortLabel: "常驻核心",
    rawCategory: "核心",
    defaultTemporalKind: "commitment",
    halfLifeDays: 45,
  },
  preference: {
    id: "preference",
    label: "偏好习惯",
    shortLabel: "偏好",
    rawCategory: "偏好",
    defaultTemporalKind: "stable_preference",
    halfLifeDays: 30,
  },
  project: {
    id: "project",
    label: "项目决策",
    shortLabel: "项目",
    rawCategory: "项目",
    defaultTemporalKind: "understanding",
    halfLifeDays: 21,
  },
  fact: {
    id: "fact",
    label: "事实人脉",
    shortLabel: "事实",
    rawCategory: "事实",
    defaultTemporalKind: "understanding",
    halfLifeDays: 21,
  },
  memo: {
    id: "memo",
    label: "随手备忘",
    shortLabel: "备忘",
    rawCategory: "备忘",
    defaultTemporalKind: "episodic",
    halfLifeDays: 14,
  },
};

export const UNIFIED_MEMORY_CATEGORY_ORDER: readonly UnifiedMemoryCategory[] = [
  "core",
  "preference",
  "project",
  "fact",
  "memo",
];

export const UNIFIED_MEMORY_PHONE_FILTERS: ReadonlyArray<readonly [UnifiedMemoryFilterId, string]> = [
  ["all", "全部"],
  ["core", "常驻核心"],
  ["preference", "偏好"],
  ["project", "项目"],
  ["memo", "备忘"],
];

export interface UnifiedMemoryItem {
  id: string;
  /** Underlying storage backing (`memory` node or unmigrated legacy `memo`). */
  sourceType: "memory" | "memo";
  assistantId: string;
  title: string;
  content: string;
  excerpt: string;
  category: UnifiedMemoryCategory;
  rawCategory?: string;
  tags: string[];
  /** Effective serving tier after applying Tier-1 Core token budget. */
  tier: UnifiedMemoryTier;
  pinned: boolean;
  /** True when pinned/core but demoted to Tier-2 Recall because Tier-1 token budget is full. */
  coreBudgetOverflow?: boolean;
  origin: UnifiedMemoryOrigin;
  authority: AssistantMemoryAuthority;
  recallCount: number;
  usefulCount: number;
  lastRecalledAt?: number;
  tokenEstimate: number;
  version: number;
  createdAt: number;
  updatedAt: number;
  topicKey?: string;
  aiReferenceEnabled: boolean;
  linkedMemoId?: string | null;
  linkedMemoryNodeId?: string | null;
  /** Present on search hits from the FTS5 hybrid retriever. */
  matchScore?: number;
  matchedTerms?: string[];
  /** Original memo record when backed by a verbatim memo (e.g. interactive checklists). */
  memo?: AssistantMemoRecord;
  /** Original memory node when backed by cloud memory storage. */
  node?: AssistantMemoryNode;
}

export interface UnifiedCoreBudgetSummary {
  usedTokens: number;
  budgetTokens: number;
  coreCount: number;
  overflowCount: number;
  usagePct: number;
}

export interface UnifiedMemoryListResponse {
  items: UnifiedMemoryItem[];
  coreItems: UnifiedMemoryItem[];
  recallItems: UnifiedMemoryItem[];
  coreBudget: UnifiedCoreBudgetSummary;
  stats: AssistantMemoryMeshStats;
  revision: number;
  engine: "sqlite-fts5";
  queryMs?: number;
}

export interface UnifiedMemorySearchRequest {
  query: string;
  assistantId?: string;
  category?: UnifiedMemoryCategory | UnifiedMemoryFilterId;
  origin?: UnifiedMemoryOrigin;
  limit?: number;
  recordRecall?: boolean;
}

export interface UnifiedMemorySearchResponse {
  query: string;
  hits: UnifiedMemoryItem[];
  coreBudget: UnifiedCoreBudgetSummary;
  revision: number;
  engine: "sqlite-fts5";
  queryMs: number;
}

export interface UnifiedMemoryCreateInput {
  assistantId?: string;
  content: string;
  summary?: string;
  category?: UnifiedMemoryCategory | string;
  tags?: string[];
  pinned?: boolean;
  origin?: UnifiedMemoryOrigin;
  topicKey?: string;
  /** When false, forces ADD without semantic UPDATE/MERGE consolidation. Defaults to true. */
  consolidate?: boolean;
  aiReferenceEnabled?: boolean;
  generationUid?: string | null;
}

export interface UnifiedMemoryPatchInput {
  content?: string;
  summary?: string;
  category?: UnifiedMemoryCategory | string;
  tags?: string[];
  pinned?: boolean;
  topicKey?: string | null;
  aiReferenceEnabled?: boolean;
  evolutionReason?: string;
  expectedVersion?: number;
  generationUid?: string | null;
}

export interface UnifiedMemoryWriteResult {
  action: UnifiedMemoryWriteAction;
  item: UnifiedMemoryItem;
  mergedIntoId?: string;
  reason?: string;
  coreBudget: UnifiedCoreBudgetSummary;
  revision: number;
}

export interface UnifiedMemoryMigrationReport {
  migratedCount: number;
  skippedAlreadyLinked: number;
  skippedEmpty: number;
  revision: number;
}

const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g;

/** Deterministic offline token estimate for Tier-1 Core Memory budget accounting. */
export function estimateMemoryTokens(text: string): number {
  const clean = (text ?? "").trim();
  if (!clean) return 0;
  const cjkMatches = clean.match(CJK_CHAR_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjkLen = Math.max(0, clean.length - cjkCount);
  const estimate = Math.ceil(cjkCount * CJK_TOKENS_PER_CHAR + nonCjkLen / ASCII_CHARS_PER_TOKEN);
  return Math.max(1, estimate);
}

const CATEGORY_CORE_RE = /^(?:core|核心|常驻|常驻核心|规则|常驻规则|约定|红线|原则|规范|约束|rule|rules)$/i;
const CATEGORY_PREF_RE = /^(?:preference|preferences|偏好|偏好习惯|习惯|作息|沟通|称呼|生活|健康|风格|日常偏好|profile)$/i;
const CATEGORY_PROJECT_RE = /^(?:project|projects|项目|项目决策|架构|技术|任务|工作流|协作|工具|设备|环境|决策|procedure)$/i;
const CATEGORY_FACT_RE = /^(?:fact|facts|事实|事实人脉|人脉|联系人|团队|关系|资料|背景|参考|reference)$/i;
const CATEGORY_MEMO_RE = /^(?:memo|note|notes|备忘|随手备忘|随手记|清单|待办|笔记|便签|草稿)$/i;

/** Normalizes any explicit category string (English key or Chinese label) into a canonical category. */
export function parseExplicitUnifiedCategory(raw: string | undefined | null): UnifiedMemoryCategory | null {
  const clean = (raw ?? "").trim();
  if (!clean) return null;
  if (CATEGORY_CORE_RE.test(clean)) return "core";
  if (CATEGORY_PREF_RE.test(clean)) return "preference";
  if (CATEGORY_PROJECT_RE.test(clean)) return "project";
  if (CATEGORY_FACT_RE.test(clean)) return "fact";
  if (CATEGORY_MEMO_RE.test(clean)) return "memo";
  return null;
}

/** Classifies a memory node or legacy memo into one of the five canonical structured categories. */
export function classifyUnifiedMemoryCategory(input: {
  category?: string;
  pinned?: boolean;
  temporalKind?: AssistantMemoryTemporalKind;
  memoryKind?: AssistantMemoryKind;
  tags?: readonly string[];
  sourceType?: "memory" | "memo";
  content?: string;
}): UnifiedMemoryCategory {
  const explicit = parseExplicitUnifiedCategory(input.category);
  if (explicit) return explicit;
  for (const tag of input.tags ?? []) {
    const fromTag = parseExplicitUnifiedCategory(tag);
    if (fromTag) return fromTag;
  }
  if (input.sourceType === "memo") {
    if (input.pinned && input.content && /(?:永远|必须|严禁|不要|规则|原则|偏好|习惯)/.test(input.content)) {
      return "core";
    }
    return "memo";
  }
  if (input.memoryKind === "rule" || input.temporalKind === "commitment") return "core";
  if (input.memoryKind === "preference" || input.memoryKind === "profile" || input.temporalKind === "stable_preference") {
    return "preference";
  }
  if (input.memoryKind === "procedure") return "project";
  if (input.memoryKind === "reference" || input.temporalKind === "understanding") return "project";
  if (input.memoryKind === "episode" || input.temporalKind === "episodic") return "memo";
  if (input.pinned) return "core";
  return "fact";
}

/** Infers whether a memory came from direct manual input or automatic assistant capture. */
export function inferUnifiedMemoryOrigin(input: {
  origin?: UnifiedMemoryOrigin;
  sourceType?: "memory" | "memo";
  authority?: AssistantMemoryAuthority;
  sources?: readonly AssistantMemorySource[];
}): UnifiedMemoryOrigin {
  if (input.origin === "manual" || input.origin === "assistant") return input.origin;
  if (input.sourceType === "memo") return "manual";
  const srcs = input.sources ?? [];
  if (srcs.length > 0) {
    if (srcs.some((s) => s.kind === "manual")) return "manual";
    return "assistant";
  }
  return input.authority === "owner" ? "manual" : "assistant";
}

/** Maps a canonical category to its stored Chinese category string for backward compatibility. */
export function toStoredCategoryLabel(category: UnifiedMemoryCategory): string {
  return UNIFIED_MEMORY_CATEGORY_META[category].rawCategory;
}

/** Projects a `MemoryMeshStore` node (plus optional linked verbatim memo) into a `UnifiedMemoryItem`. */
export function projectNodeToUnifiedItem(
  node: AssistantMemoryNode,
  opts?: { linkedMemo?: AssistantMemoRecord | null; assistantId?: string },
): UnifiedMemoryItem {
  const linkedMemo = opts?.linkedMemo ?? null;
  const content = linkedMemo?.content ?? node.fact;
  const derived = deriveMemoTitleAndExcerpt(content);
  const title = (node.summary?.trim() || derived.title || content.split(/\r?\n/)[0]?.trim() || "记忆").slice(0, 80);
  const excerpt = derived.excerpt || content;
  const category = classifyUnifiedMemoryCategory({
    category: node.category,
    pinned: node.pinned,
    temporalKind: node.temporalKind,
    memoryKind: node.memoryKind,
    tags: node.tags,
    sourceType: linkedMemo ? "memo" : "memory",
    content,
  });
  const origin = inferUnifiedMemoryOrigin({
    sourceType: linkedMemo ? "memo" : "memory",
    authority: node.authority,
    sources: node.sources,
  });
  const pinned = Boolean(node.pinned || linkedMemo?.pinned);
  const isCoreCandidate = pinned || category === "core";
  return {
    id: node.id,
    sourceType: "memory",
    assistantId: opts?.assistantId ?? linkedMemo?.assistantId ?? "main",
    title,
    content,
    excerpt,
    category,
    ...(node.category ? { rawCategory: node.category } : {}),
    tags: Array.isArray(node.tags) ? node.tags : [],
    tier: isCoreCandidate ? "core" : "recall",
    pinned,
    origin,
    authority: node.authority,
    recallCount: Math.max(0, Math.floor(node.recallCount ?? 0)),
    usefulCount: Math.max(0, Math.floor(node.usefulCount ?? 0)),
    ...(node.lastRecalledAt !== undefined ? { lastRecalledAt: node.lastRecalledAt } : {}),
    tokenEstimate: estimateMemoryTokens(content),
    version: node.version,
    createdAt: node.createdAt,
    updatedAt: Math.max(node.updatedAt, linkedMemo?.updatedAt ?? 0),
    ...(node.topicKey ? { topicKey: node.topicKey } : {}),
    aiReferenceEnabled: linkedMemo ? linkedMemo.aiReferenceEnabled : true,
    linkedMemoId: linkedMemo?.id ?? null,
    linkedMemoryNodeId: node.id,
    ...(linkedMemo ? { memo: linkedMemo } : {}),
    node,
  };
}

/** Projects a legacy unmigrated `AssistantMemoRecord` into a `UnifiedMemoryItem`. */
export function projectMemoToUnifiedItem(memo: AssistantMemoRecord): UnifiedMemoryItem {
  const derived = deriveMemoTitleAndExcerpt(memo.content);
  const category = classifyUnifiedMemoryCategory({
    pinned: memo.pinned,
    sourceType: "memo",
    content: memo.content,
  });
  const isCoreCandidate = Boolean(memo.pinned || category === "core");
  return {
    id: `memo:${memo.id}`,
    sourceType: "memo",
    assistantId: memo.assistantId,
    title: derived.title || "随手备忘",
    content: memo.content,
    excerpt: derived.excerpt || memo.content,
    category,
    rawCategory: UNIFIED_MEMORY_CATEGORY_META[category].rawCategory,
    tags: [UNIFIED_MEMORY_CATEGORY_META[category].rawCategory],
    tier: isCoreCandidate ? "core" : "recall",
    pinned: Boolean(memo.pinned),
    origin: "manual",
    authority: "owner",
    recallCount: 0,
    usefulCount: 0,
    tokenEstimate: estimateMemoryTokens(memo.content),
    version: memo.version,
    createdAt: memo.createdAt,
    updatedAt: memo.updatedAt,
    aiReferenceEnabled: memo.aiReferenceEnabled,
    linkedMemoId: memo.id,
    linkedMemoryNodeId: memo.linkedMemoryNodeId ?? null,
    memo,
  };
}

/**
 * Splits items into Tier-1 Core Memory (protected by `budgetTokens`) and Tier-2 Recall Memory.
 * Items that are pinned or categorized as `core` enter Tier 1 in deterministic priority order
 * until `budgetTokens` is reached; any remaining core candidates are cleanly demoted to Tier 2
 * with `coreBudgetOverflow = true` so system prompts never suffer unbounded context bloat.
 */
export function selectBudgetedCoreMemories(
  items: readonly UnifiedMemoryItem[],
  budgetTokens: number = UNIFIED_MEMORY_CORE_TOKEN_BUDGET,
): {
  coreItems: UnifiedMemoryItem[];
  recallItems: UnifiedMemoryItem[];
  allItems: UnifiedMemoryItem[];
  coreBudget: UnifiedCoreBudgetSummary;
} {
  const safeBudget = Math.max(1, Math.floor(budgetTokens));
  const candidates: UnifiedMemoryItem[] = [];
  const baseRecall: UnifiedMemoryItem[] = [];

  for (const item of items) {
    if ((item.pinned || item.category === "core") && item.aiReferenceEnabled !== false) {
      candidates.push(item);
    } else {
      baseRecall.push({ ...item, tier: "recall", coreBudgetOverflow: false });
    }
  }

  candidates.sort(
    (a, b) =>
      Number(b.pinned) - Number(a.pinned) ||
      Number(b.category === "core") - Number(a.category === "core") ||
      Number(b.origin === "manual") - Number(a.origin === "manual") ||
      b.recallCount - a.recallCount ||
      b.updatedAt - a.updatedAt ||
      a.id.localeCompare(b.id),
  );

  const coreItems: UnifiedMemoryItem[] = [];
  const overflowItems: UnifiedMemoryItem[] = [];
  let usedTokens = 0;

  for (const item of candidates) {
    const cost = Math.max(1, item.tokenEstimate || estimateMemoryTokens(item.content));
    if (usedTokens + cost <= safeBudget) {
      usedTokens += cost;
      coreItems.push({ ...item, tier: "core", coreBudgetOverflow: false, tokenEstimate: cost });
    } else {
      overflowItems.push({ ...item, tier: "recall", coreBudgetOverflow: true, tokenEstimate: cost });
    }
  }

  const recallItems = [...overflowItems, ...baseRecall].sort(
    (a, b) =>
      Number(b.coreBudgetOverflow ?? false) - Number(a.coreBudgetOverflow ?? false) ||
      (b.matchScore ?? 0) - (a.matchScore ?? 0) ||
      b.updatedAt - a.updatedAt ||
      a.id.localeCompare(b.id),
  );

  const usagePct = Math.min(100, Math.round((usedTokens / safeBudget) * 100));
  return {
    coreItems,
    recallItems,
    allItems: [...coreItems, ...recallItems],
    coreBudget: {
      usedTokens,
      budgetTokens: safeBudget,
      coreCount: coreItems.length,
      overflowCount: overflowItems.length,
      usagePct,
    },
  };
}

/** Matches a unified item against one of the Companion Phone filter chips. */
export function matchesUnifiedMemoryFilter(item: UnifiedMemoryItem, filter: UnifiedMemoryFilterId): boolean {
  if (filter === "all") return true;
  if (filter === "core") return item.tier === "core" || item.pinned || item.category === "core";
  return item.category === filter;
}
