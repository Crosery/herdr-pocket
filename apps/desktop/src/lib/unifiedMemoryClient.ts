/**
 * Unified Dual-Tier Memory (= Memo) Desktop & Companion Phone Client Store.
 *
 * - Connected to a live relay with viewer auth: speaks directly to `/v1/assistant/memories/unified*`
 *   (SQLite FTS5 BM25 hybrid search + Tier-1 Core budget + ADD/UPDATE/MERGE consolidation).
 * - Mock mode or unauthenticated local preview: transparently projects `assistantMemoryStore`
 *   + `phoneMemoStore` through the exact same protocol helpers (`selectBudgetedCoreMemories`,
 *   `classifyUnifiedMemoryCategory`, `estimateMemoryTokens`) with local hybrid ranking so
 *   every UI action works offline with zero console errors.
 */
import {
  UNIFIED_MEMORY_CATEGORY_META,
  UNIFIED_MEMORY_CORE_TOKEN_BUDGET,
  classifyUnifiedMemoryCategory,
  deriveMemoTitleAndExcerpt,
  estimateMemoryTokens,
  parseExplicitUnifiedCategory,
  projectMemoToUnifiedItem,
  projectNodeToUnifiedItem,
  selectBudgetedCoreMemories,
  toStoredCategoryLabel,
  type AssistantMemoRecord,
  type AssistantMemoryNode,
  type UnifiedCoreBudgetSummary,
  type UnifiedMemoryCategory,
  type UnifiedMemoryCreateInput,
  type UnifiedMemoryFilterId,
  type UnifiedMemoryItem,
  type UnifiedMemoryListResponse,
  type UnifiedMemoryPatchInput,
  type UnifiedMemorySearchResponse,
  type UnifiedMemoryWriteAction,
  type UnifiedMemoryWriteResult,
} from "@herdr-pocket/protocol";
import { assistantMemoryStore } from "./assistant";
import { isMockServer } from "./mock";
import { phoneMemoStore } from "./phoneMemoStore";
import { getActiveToken, restRequest } from "./relay";
import { createStore, settingsStore } from "./store";

export interface UnifiedMemoryStoreState {
  scopeKey: string;
  serverBacked: boolean;
  items: UnifiedMemoryItem[];
  coreBudget: UnifiedCoreBudgetSummary;
  searchQuery: string;
  searchHits: UnifiedMemoryItem[] | null;
  searchQueryMs: number | null;
  searching: boolean;
  loading: boolean;
  revision: number;
  error: string | null;
}

const EMPTY_BUDGET: UnifiedCoreBudgetSummary = {
  usedTokens: 0,
  budgetTokens: UNIFIED_MEMORY_CORE_TOKEN_BUDGET,
  coreCount: 0,
  overflowCount: 0,
  usagePct: 0,
};

export const unifiedMemoryStore = createStore<UnifiedMemoryStoreState>({
  scopeKey: "",
  serverBacked: false,
  items: [],
  coreBudget: EMPTY_BUDGET,
  searchQuery: "",
  searchHits: null,
  searchQueryMs: null,
  searching: false,
  loading: false,
  revision: 0,
  error: null,
});

let loadSeq = 0;
let searchSeq = 0;

function makeScopeKey(server: string | null, deviceId: string | null, assistantId: string): string {
  return `${server ?? ""}|${deviceId ?? ""}|${assistantId}`;
}

function canUseLiveUnifiedApi(): boolean {
  const { server } = settingsStore.get();
  return Boolean(server && !isMockServer(server) && getActiveToken());
}

async function unifiedApiRequest<T>(
  path: string,
  opts?: { method?: string; body?: unknown },
): Promise<T> {
  const server = settingsStore.get().server;
  const token = getActiveToken();
  if (!server || !token) throw new Error("not_connected");
  return restRequest<T>(server, path, {
    token,
    ...(opts?.method ? { method: opts.method } : {}),
    ...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
}

/** Local hybrid scorer mirroring backend BM25 + CJK bigram + recency + pin + category weighting. */
function scoreLocalUnifiedItem(item: UnifiedMemoryItem, rawQuery: string, nowMs: number): { score: number; matchedTerms: string[] } {
  const clean = rawQuery.trim().toLowerCase();
  if (!clean) return { score: 0, matchedTerms: [] };
  const hay = `${item.title}\n${item.content}\n${item.tags.join(" ")}\n${UNIFIED_MEMORY_CATEGORY_META[item.category].label}`.toLowerCase();
  const terms = clean.split(/[\s,，。、;；/|]+/).filter(Boolean);
  const matched = new Set<string>();
  let lexical = 0;

  if (hay.includes(clean)) {
    lexical += 0.72;
    matched.add(clean);
  }
  if (terms.length > 1) {
    let hitCount = 0;
    for (const term of terms) {
      if (hay.includes(term)) {
        hitCount += 1;
        matched.add(term);
      }
    }
    if (hitCount > 0) lexical += (hitCount / terms.length) * 0.45;
  }
  // CJK bigram overlap for natural multi-character Chinese queries.
  const cjkRuns = clean.match(/[\u3400-\u9fff]{2,}/g) ?? [];
  let bigramTotal = 0;
  let bigramHits = 0;
  for (const run of cjkRuns) {
    const chars = [...run];
    for (let i = 0; i < chars.length - 1; i += 1) {
      const bg = `${chars[i]}${chars[i + 1]}`;
      bigramTotal += 1;
      if (hay.includes(bg)) {
        bigramHits += 1;
        matched.add(bg);
      }
    }
  }
  if (bigramTotal > 0 && bigramHits > 0) {
    lexical += (bigramHits / bigramTotal) * 0.42;
  }
  if (lexical <= 0) return { score: 0, matchedTerms: [] };

  const halfLifeDays = UNIFIED_MEMORY_CATEGORY_META[item.category].halfLifeDays;
  const ageDays = Math.max(0, (nowMs - item.updatedAt) / 86_400_000);
  const recency = Math.exp((-Math.LN2 * ageDays) / halfLifeDays);
  const pinBoost = item.pinned ? 0.14 : 0;
  const score = Number((Math.min(1, lexical) * 0.62 + recency * 0.18 + pinBoost).toFixed(4));
  return { score, matchedTerms: [...matched] };
}

/** Projects local `assistantMemoryStore` + `phoneMemoStore` into one unified budgeted list. */
export function projectLocalUnifiedMemories(
  nodes: readonly AssistantMemoryNode[],
  memos: readonly AssistantMemoRecord[],
  assistantId: string,
  query = "",
  nowMs = Date.now(),
): {
  items: UnifiedMemoryItem[];
  coreItems: UnifiedMemoryItem[];
  recallItems: UnifiedMemoryItem[];
  coreBudget: UnifiedCoreBudgetSummary;
} {
  const activeMemos = memos.filter((m) => m.assistantId === assistantId && m.deletedAt == null);
  const linkedByNodeId = new Map<string, AssistantMemoRecord>();
  const unlinkedMemos: AssistantMemoRecord[] = [];
  for (const memo of activeMemos) {
    if (memo.linkedMemoryNodeId) linkedByNodeId.set(memo.linkedMemoryNodeId, memo);
    else unlinkedMemos.push(memo);
  }

  const rawItems: UnifiedMemoryItem[] = [];
  if (assistantId === "main") {
    for (const node of nodes) {
      if (node.validity === "historical") continue;
      rawItems.push(projectNodeToUnifiedItem(node, { linkedMemo: linkedByNodeId.get(node.id) ?? null, assistantId: "main" }));
    }
  }
  for (const memo of unlinkedMemos) {
    rawItems.push(projectMemoToUnifiedItem(memo));
  }

  const budgeted = selectBudgetedCoreMemories(rawItems, UNIFIED_MEMORY_CORE_TOKEN_BUDGET);
  const cleanQ = query.trim();
  if (!cleanQ) {
    return {
      items: budgeted.allItems,
      coreItems: budgeted.coreItems,
      recallItems: budgeted.recallItems,
      coreBudget: budgeted.coreBudget,
    };
  }

  const scored: UnifiedMemoryItem[] = [];
  for (const item of budgeted.allItems) {
    const res = scoreLocalUnifiedItem(item, cleanQ, nowMs);
    if (res.score <= 0) continue;
    scored.push({ ...item, matchScore: res.score, matchedTerms: res.matchedTerms });
  }
  scored.sort((a, b) => (b.matchScore ?? 0) - (a.matchScore ?? 0) || Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
  return {
    items: scored,
    coreItems: scored.filter((it) => it.tier === "core"),
    recallItems: scored.filter((it) => it.tier === "recall"),
    coreBudget: budgeted.coreBudget,
  };
}

export async function loadUnifiedMemories(assistantId: string): Promise<UnifiedMemoryListResponse | null> {
  const { server, deviceId } = settingsStore.get();
  const scopeKey = makeScopeKey(server, deviceId, assistantId);
  if (!canUseLiveUnifiedApi()) {
    unifiedMemoryStore.set((prev) => ({
      ...prev,
      scopeKey,
      serverBacked: false,
      loading: false,
      error: null,
    }));
    return null;
  }

  const seq = ++loadSeq;
  unifiedMemoryStore.set((prev) => ({ ...prev, scopeKey, loading: true, error: null }));
  try {
    const qs = new URLSearchParams({ assistantId });
    const res = await unifiedApiRequest<UnifiedMemoryListResponse>(`/v1/assistant/memories/unified?${qs.toString()}`);
    if (seq !== loadSeq) return null;
    unifiedMemoryStore.set((prev) => ({
      ...prev,
      scopeKey,
      serverBacked: true,
      items: Array.isArray(res.items) ? res.items : [],
      coreBudget: res.coreBudget ?? EMPTY_BUDGET,
      revision: res.revision ?? prev.revision,
      loading: false,
      error: null,
    }));
    return res;
  } catch {
    if (seq !== loadSeq) return null;
    unifiedMemoryStore.set((prev) => ({ ...prev, scopeKey, serverBacked: false, loading: false }));
    return null;
  }
}

export async function searchUnifiedMemories(
  assistantId: string,
  query: string,
  category?: UnifiedMemoryFilterId,
): Promise<UnifiedMemorySearchResponse | null> {
  const clean = query.trim();
  if (!clean) {
    searchSeq += 1;
    unifiedMemoryStore.set({ searchQuery: "", searchHits: null, searchQueryMs: null, searching: false });
    return null;
  }
  if (!canUseLiveUnifiedApi()) {
    unifiedMemoryStore.set({ searchQuery: clean, searchHits: null, searchQueryMs: 0.1, searching: false });
    return null;
  }

  const seq = ++searchSeq;
  unifiedMemoryStore.set({ searchQuery: clean, searching: true });
  try {
    const res = await unifiedApiRequest<UnifiedMemorySearchResponse>("/v1/assistant/memories/unified/search", {
      method: "POST",
      body: {
        query: clean,
        assistantId,
        ...(category && category !== "all" ? { category } : {}),
      },
    });
    if (seq !== searchSeq) return null;
    unifiedMemoryStore.set((prev) => ({
      ...prev,
      searchQuery: clean,
      searchHits: Array.isArray(res.hits) ? res.hits : [],
      searchQueryMs: typeof res.queryMs === "number" ? res.queryMs : null,
      coreBudget: res.coreBudget ?? prev.coreBudget,
      searching: false,
    }));
    return res;
  } catch {
    if (seq !== searchSeq) return null;
    unifiedMemoryStore.set({ searchQuery: clean, searchHits: null, searchQueryMs: null, searching: false });
    return null;
  }
}

function applyLocalWrite(assistantId: string, input: UnifiedMemoryCreateInput): UnifiedMemoryWriteResult {
  const now = Date.now();
  const content = input.content.trim();
  const pinned = input.pinned === true;
  const category: UnifiedMemoryCategory =
    parseExplicitUnifiedCategory(input.category) ??
    classifyUnifiedMemoryCategory({
      category: typeof input.category === "string" ? input.category : undefined,
      pinned,
      content,
    });
  const storedCategory = toStoredCategoryLabel(category);
  const { title } = deriveMemoTitleAndExcerpt(content);

  if (assistantId !== "main" || /^\s*[-*]\s+\[[ xX]\]\s+/m.test(content)) {
    const memoId = `memo_local_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const memo: AssistantMemoRecord = {
      id: memoId,
      assistantId,
      content,
      title,
      pinned,
      aiReferenceEnabled: input.aiReferenceEnabled !== false,
      aiScope: "assistant",
      expiresAt: null,
      linkedMemoryNodeId: null,
      version: 1,
      previousVersions: [],
      createdAt: now,
      updatedAt: now,
      contentUpdatedAt: now,
      deletedAt: null,
    };
    phoneMemoStore.set((prev) => ({ ...prev, loaded: true, memos: [memo, ...prev.memos] }));
    const projected = projectLocalUnifiedMemories(assistantMemoryStore.get().nodes, phoneMemoStore.get().memos, assistantId);
    const item = projected.items.find((it) => it.linkedMemoId === memoId) ?? projectMemoToUnifiedItem(memo);
    return { action: "ADD", item, coreBudget: projected.coreBudget, revision: now };
  }

  // Local deduplication / update when identical normalized fact or topicKey already exists.
  const curNodes = assistantMemoryStore.get().nodes;
  const norm = content.toLowerCase();
  const existing = curNodes.find(
    (n) =>
      n.validity !== "historical" &&
      (n.fact.trim().toLowerCase() === norm || (Boolean(input.topicKey) && n.topicKey === input.topicKey)),
  );
  let action: UnifiedMemoryWriteAction = "ADD";
  let targetId: string;

  if (existing) {
    action = existing.fact.trim().toLowerCase() === norm ? "NOOP" : "UPDATE";
    targetId = existing.id;
    const updatedNode: AssistantMemoryNode = {
      ...existing,
      fact: content,
      summary: input.summary?.trim() || title,
      category: storedCategory,
      tags: [...new Set([storedCategory, ...existing.tags, ...(input.tags ?? [])])],
      pinned: input.pinned !== undefined ? pinned : existing.pinned,
      version: action === "UPDATE" ? existing.version + 1 : existing.version,
      updatedAt: now,
    };
    assistantMemoryStore.set((prev) => ({
      ...prev,
      loaded: true,
      nodes: prev.nodes.map((n) => (n.id === existing.id ? updatedNode : n)),
    }));
  } else {
    targetId = `mem_local_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const newNode: AssistantMemoryNode = {
      id: targetId,
      fact: content,
      summary: input.summary?.trim() || title,
      category: storedCategory,
      tags: [...new Set([storedCategory, ...(input.tags ?? [])])],
      temporalKind: UNIFIED_MEMORY_CATEGORY_META[category].defaultTemporalKind,
      authority: "owner",
      validity: "current",
      confidence: 0.95,
      sourceCount: 1,
      attention: pinned ? 1 : 0.85,
      tier: pinned ? "hot" : "warm",
      pinned,
      version: 1,
      recallCount: 0,
      usefulCount: 0,
      createdAt: now,
      updatedAt: now,
      ...(input.topicKey ? { topicKey: input.topicKey } : {}),
      sources: [{ kind: "manual", excerpt: title, at: now }],
    };
    assistantMemoryStore.set((prev) => ({ ...prev, loaded: true, nodes: [newNode, ...prev.nodes] }));
  }

  const projected = projectLocalUnifiedMemories(assistantMemoryStore.get().nodes, phoneMemoStore.get().memos, assistantId);
  const item = projected.items.find((it) => it.id === targetId)!;
  return {
    action,
    item,
    ...(action !== "ADD" ? { mergedIntoId: targetId } : {}),
    coreBudget: projected.coreBudget,
    revision: now,
  };
}

export async function createUnifiedMemory(
  assistantId: string,
  input: UnifiedMemoryCreateInput,
): Promise<UnifiedMemoryWriteResult> {
  const payload: UnifiedMemoryCreateInput = { ...input, assistantId, origin: input.origin ?? "manual" };
  if (canUseLiveUnifiedApi()) {
    try {
      const res = await unifiedApiRequest<UnifiedMemoryWriteResult>("/v1/assistant/memories/unified", {
        method: "POST",
        body: payload,
      });
      await loadUnifiedMemories(assistantId);
      return res;
    } catch {
      // Fall back cleanly if offline or connected to a legacy relay without unified endpoint.
    }
  }
  return applyLocalWrite(assistantId, payload);
}

export async function updateUnifiedMemory(
  assistantId: string,
  item: UnifiedMemoryItem,
  patch: UnifiedMemoryPatchInput,
): Promise<UnifiedMemoryItem | null> {
  if (canUseLiveUnifiedApi()) {
    try {
      const res = await unifiedApiRequest<{ item: UnifiedMemoryItem; coreBudget: UnifiedCoreBudgetSummary; revision: number }>(
        `/v1/assistant/memories/unified/${encodeURIComponent(item.id)}`,
        { method: "PATCH", body: patch },
      );
      unifiedMemoryStore.set((prev) => ({
        ...prev,
        items: prev.items.map((it) => (it.id === res.item.id ? res.item : it)),
        coreBudget: res.coreBudget ?? prev.coreBudget,
        revision: res.revision ?? prev.revision,
      }));
      await loadUnifiedMemories(assistantId);
      return res.item;
    } catch {
      // Fall back cleanly to local stores.
    }
  }

  const now = Date.now();
  const explicitCat = patch.category !== undefined ? parseExplicitUnifiedCategory(patch.category) : null;
  const nextRawCat = explicitCat ? toStoredCategoryLabel(explicitCat) : patch.category;
  const nextContent = patch.content !== undefined ? patch.content.trim() : undefined;
  const nextTitle = nextContent ? deriveMemoTitleAndExcerpt(nextContent).title : undefined;

  if (item.sourceType === "memo" && item.memo) {
    const memoId = item.memo.id;
    phoneMemoStore.set((prev) => ({
      ...prev,
      memos: prev.memos.map((m) =>
        m.id === memoId
          ? {
              ...m,
              ...(nextContent !== undefined ? { content: nextContent, title: nextTitle ?? m.title } : {}),
              ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
              version: m.version + 1,
              updatedAt: now,
            }
          : m,
      ),
    }));
  } else {
    assistantMemoryStore.set((prev) => ({
      ...prev,
      nodes: prev.nodes.map((n) =>
        n.id === item.id
          ? {
              ...n,
              ...(nextContent !== undefined ? { fact: nextContent, summary: patch.summary ?? nextTitle ?? n.summary } : {}),
              ...(nextRawCat !== undefined ? { category: nextRawCat } : {}),
              ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
              ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
              version: nextContent !== undefined && nextContent !== n.fact ? n.version + 1 : n.version,
              updatedAt: now,
            }
          : n,
      ),
    }));
    if (item.linkedMemoId && (nextContent !== undefined || patch.pinned !== undefined)) {
      const linkedId = item.linkedMemoId;
      phoneMemoStore.set((prev) => ({
        ...prev,
        memos: prev.memos.map((m) =>
          m.id === linkedId
            ? {
                ...m,
                ...(nextContent !== undefined ? { content: nextContent, title: nextTitle ?? m.title } : {}),
                ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
                version: m.version + 1,
                updatedAt: now,
              }
            : m,
        ),
      }));
    }
  }

  const projected = projectLocalUnifiedMemories(assistantMemoryStore.get().nodes, phoneMemoStore.get().memos, assistantId);
  return projected.items.find((it) => it.id === item.id) ?? { ...item, tokenEstimate: estimateMemoryTokens(nextContent ?? item.content) };
}

export async function deleteUnifiedMemory(assistantId: string, item: UnifiedMemoryItem): Promise<boolean> {
  if (canUseLiveUnifiedApi()) {
    try {
      const res = await unifiedApiRequest<{ ok: boolean; coreBudget: UnifiedCoreBudgetSummary; revision: number }>(
        `/v1/assistant/memories/unified/${encodeURIComponent(item.id)}`,
        { method: "DELETE" },
      );
      unifiedMemoryStore.set((prev) => ({
        ...prev,
        items: prev.items.filter((it) => it.id !== item.id),
        searchHits: prev.searchHits ? prev.searchHits.filter((it) => it.id !== item.id) : null,
        coreBudget: res.coreBudget ?? prev.coreBudget,
        revision: res.revision ?? prev.revision,
      }));
      await loadUnifiedMemories(assistantId);
      return Boolean(res.ok);
    } catch {
      // Fall back cleanly to local stores.
    }
  }

  if (item.sourceType === "memo" && item.memo) {
    const memoId = item.memo.id;
    phoneMemoStore.set((prev) => ({
      ...prev,
      memos: prev.memos.filter((m) => m.id !== memoId),
    }));
  } else {
    assistantMemoryStore.set((prev) => ({
      ...prev,
      nodes: prev.nodes.filter((n) => n.id !== item.id),
    }));
    if (item.linkedMemoId) {
      const linkedId = item.linkedMemoId;
      phoneMemoStore.set((prev) => ({
        ...prev,
        memos: prev.memos.filter((m) => m.id !== linkedId),
      }));
    }
  }
  return true;
}
