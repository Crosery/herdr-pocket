/**
 * Mobile Unified Dual-Tier Memory (= 备忘录) Client & Store.
 *
 * - Connected to a modern Relay: calls `/v1/assistant/memories/unified*`
 *   (Tier-1 Core budget + Tier-2 Recall + SQLite FTS5 real-time search + category filter + pin/edit/delete).
 * - Offline, demo mode, or legacy Relay (404/405/501): gracefully projects legacy
 *   `/v1/assistant/memories` nodes through `@herdr-pocket/protocol` (`projectNodeToUnifiedItem`,
 *   `selectBudgetedCoreMemories`) with local CJK bigram + recency + pin search and legacy write fallback.
 *
 * Zero React Native imports so Node tests can verify live unified API + legacy fallback deterministically.
 */
import { create } from "zustand";
import {
  UNIFIED_MEMORY_CATEGORY_META,
  UNIFIED_MEMORY_CORE_TOKEN_BUDGET,
  classifyUnifiedMemoryCategory,
  deriveMemoTitleAndExcerpt,
  matchesUnifiedMemoryFilter,
  parseExplicitUnifiedCategory,
  projectNodeToUnifiedItem,
  selectBudgetedCoreMemories,
  toStoredCategoryLabel,
  type AssistantMemoryCreateInput,
  type AssistantMemoryNode,
  type AssistantMemoryPatchInput,
  type UnifiedCoreBudgetSummary,
  type UnifiedMemoryCategory,
  type UnifiedMemoryCreateInput,
  type UnifiedMemoryFilterId,
  type UnifiedMemoryItem,
  type UnifiedMemoryListResponse,
  type UnifiedMemoryPatchInput,
  type UnifiedMemorySearchResponse,
  type UnifiedMemoryWriteResult,
} from "@herdr-pocket/protocol";

export interface MobileUnifiedMemoryState {
  assistantId: string;
  serverBacked: boolean;
  fallbackMode: "none" | "legacy";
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

export const EMPTY_MOBILE_UNIFIED_BUDGET: UnifiedCoreBudgetSummary = {
  usedTokens: 0,
  budgetTokens: UNIFIED_MEMORY_CORE_TOKEN_BUDGET,
  coreCount: 0,
  overflowCount: 0,
  usagePct: 0,
};

export interface MobileUnifiedMemoryLegacyBridge {
  getLegacyNodes: () => readonly AssistantMemoryNode[];
  loadLegacy?: () => Promise<void>;
  createLegacy?: (input: AssistantMemoryCreateInput) => Promise<AssistantMemoryNode>;
  updateLegacy?: (id: string, patch: AssistantMemoryPatchInput) => Promise<AssistantMemoryNode>;
  deleteLegacy?: (id: string) => Promise<void>;
}

export interface MobileUnifiedMemoryClientDeps {
  getAuth: () => Promise<{ server: string | null; token: string | null; isMock?: boolean }>;
  fetchImpl?: typeof fetch;
  legacy: MobileUnifiedMemoryLegacyBridge;
  timeoutMs?: number;
  now?: () => number;
}

const DEFAULT_TIMEOUT_MS = 12_000;

/** Local CJK bigram + lexical + recency + pin scorer mirroring backend FTS5 hybrid search. */
export function scoreLocalUnifiedMemory(
  item: UnifiedMemoryItem,
  rawQuery: string,
  nowMs: number,
): { score: number; matchedTerms: string[] } {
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

/** Projects legacy `AssistantMemoryNode[]` into unified Core/Recall budgeted items. */
export function projectLegacyNodesToUnified(
  nodes: readonly AssistantMemoryNode[],
  assistantId = "main",
  query = "",
  category: UnifiedMemoryFilterId = "all",
  nowMs = Date.now(),
): {
  items: UnifiedMemoryItem[];
  coreItems: UnifiedMemoryItem[];
  recallItems: UnifiedMemoryItem[];
  coreBudget: UnifiedCoreBudgetSummary;
} {
  const rawItems: UnifiedMemoryItem[] = [];
  for (const node of nodes) {
    if (node.validity === "historical") continue;
    rawItems.push(projectNodeToUnifiedItem(node, { assistantId }));
  }
  const budgeted = selectBudgetedCoreMemories(rawItems, UNIFIED_MEMORY_CORE_TOKEN_BUDGET);
  const filtered =
    category && category !== "all"
      ? budgeted.allItems.filter((it) => matchesUnifiedMemoryFilter(it, category))
      : budgeted.allItems;
  const cleanQ = query.trim();
  if (!cleanQ) {
    return {
      items: filtered,
      coreItems: filtered.filter((it) => it.tier === "core"),
      recallItems: filtered.filter((it) => it.tier === "recall"),
      coreBudget: budgeted.coreBudget,
    };
  }
  const scored: UnifiedMemoryItem[] = [];
  for (const item of filtered) {
    const res = scoreLocalUnifiedMemory(item, cleanQ, nowMs);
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

export function createMobileUnifiedMemoryClient(deps: MobileUnifiedMemoryClientDeps) {
  const fetchFn = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const nowFn = deps.now ?? (() => Date.now());

  const useStore = create<MobileUnifiedMemoryState>()(() => ({
    assistantId: "main",
    serverBacked: false,
    fallbackMode: "none",
    items: [],
    coreBudget: EMPTY_MOBILE_UNIFIED_BUDGET,
    searchQuery: "",
    searchHits: null,
    searchQueryMs: null,
    searching: false,
    loading: false,
    revision: 0,
    error: null,
  }));

  let loadSeq = 0;
  let searchSeq = 0;

  async function requestJson<T>(
    path: string,
    opts?: { method?: string; body?: unknown },
  ): Promise<{ ok: true; data: T } | { ok: false; status: number; message: string }> {
    const auth = await deps.getAuth();
    if (!auth.server || auth.isMock || !auth.token) {
      return { ok: false, status: 0, message: "offline" };
    }
    const base = auth.server.replace(/\/+$/, "");
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    (timer as { unref?: () => void }).unref?.();
    try {
      const res = await fetchFn(`${base}${path}`, {
        method: opts?.method ?? (opts?.body !== undefined ? "POST" : "GET"),
        signal: abort.signal,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${auth.token}`,
        },
        ...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } } & T;
      if (!res.ok) {
        return {
          ok: false,
          status: res.status,
          message: body?.error?.message || `HTTP ${res.status}`,
        };
      }
      return { ok: true, data: body };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        message: err instanceof Error ? err.message : "network_error",
      };
    } finally {
      clearTimeout(timer);
    }
  }

  function applyLegacyProjection(assistantId: string): { items: UnifiedMemoryItem[]; coreBudget: UnifiedCoreBudgetSummary } {
    const projected = projectLegacyNodesToUnified(deps.legacy.getLegacyNodes(), assistantId, "", "all", nowFn());
    useStore.setState((prev) => ({
      ...prev,
      assistantId,
      serverBacked: false,
      fallbackMode: "legacy",
      items: projected.items,
      coreBudget: projected.coreBudget,
      loading: false,
      error: null,
    }));
    return { items: projected.items, coreBudget: projected.coreBudget };
  }

  async function load(assistantId = "main"): Promise<UnifiedMemoryListResponse | null> {
    const seq = ++loadSeq;
    useStore.setState((prev) => ({ ...prev, assistantId, loading: true, error: null }));
    const qs = new URLSearchParams({ assistantId });
    const res = await requestJson<UnifiedMemoryListResponse>(`/v1/assistant/memories/unified?${qs.toString()}`);
    if (seq !== loadSeq) return null;
    if (res.ok) {
      const items = Array.isArray(res.data.items) ? res.data.items : [];
      const coreBudget = res.data.coreBudget ?? EMPTY_MOBILE_UNIFIED_BUDGET;
      useStore.setState((prev) => ({
        ...prev,
        assistantId,
        serverBacked: true,
        fallbackMode: "none",
        items,
        coreBudget,
        revision: typeof res.data.revision === "number" ? res.data.revision : prev.revision,
        loading: false,
        error: null,
      }));
      return res.data;
    }
    // Graceful fallback for offline, demo mode, or legacy Relay without `/v1/assistant/memories/unified`.
    if (deps.legacy.getLegacyNodes().length === 0 && deps.legacy.loadLegacy) {
      await deps.legacy.loadLegacy().catch(() => undefined);
    }
    if (seq !== loadSeq) return null;
    applyLegacyProjection(assistantId);
    return null;
  }

  async function search(
    assistantId: string,
    query: string,
    category: UnifiedMemoryFilterId = "all",
  ): Promise<UnifiedMemoryItem[]> {
    const clean = query.trim();
    if (!clean) {
      searchSeq += 1;
      useStore.setState({ searchQuery: "", searchHits: null, searchQueryMs: null, searching: false });
      return [];
    }
    const seq = ++searchSeq;
    useStore.setState({ searchQuery: clean, searching: true });
    if (useStore.getState().serverBacked) {
      const res = await requestJson<UnifiedMemorySearchResponse>("/v1/assistant/memories/unified/search", {
        method: "POST",
        body: {
          query: clean,
          assistantId,
          ...(category !== "all" ? { category } : {}),
        },
      });
      if (seq !== searchSeq) return [];
      if (res.ok) {
        const hits = Array.isArray(res.data.hits) ? res.data.hits : [];
        useStore.setState((prev) => ({
          ...prev,
          searchQuery: clean,
          searchHits: hits,
          searchQueryMs: typeof res.data.queryMs === "number" ? res.data.queryMs : null,
          coreBudget: res.data.coreBudget ?? prev.coreBudget,
          searching: false,
        }));
        return hits;
      }
    }
    // Local FTS-equivalent hybrid search fallback (offline / demo / legacy Relay).
    const baseItems = useStore.getState().items.length > 0
      ? useStore.getState().items
      : projectLegacyNodesToUnified(deps.legacy.getLegacyNodes(), assistantId, "", "all", nowFn()).items;
    const filtered = category !== "all" ? baseItems.filter((it) => matchesUnifiedMemoryFilter(it, category)) : baseItems;
    const t0 = nowFn();
    const hits: UnifiedMemoryItem[] = [];
    for (const item of filtered) {
      const s = scoreLocalUnifiedMemory(item, clean, t0);
      if (s.score > 0) hits.push({ ...item, matchScore: s.score, matchedTerms: s.matchedTerms });
    }
    hits.sort((a, b) => (b.matchScore ?? 0) - (a.matchScore ?? 0) || Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
    if (seq !== searchSeq) return [];
    useStore.setState({ searchQuery: clean, searchHits: hits, searchQueryMs: 0.1, searching: false });
    return hits;
  }

  async function createItem(
    assistantId: string,
    input: UnifiedMemoryCreateInput,
  ): Promise<UnifiedMemoryWriteResult | null> {
    const payload: UnifiedMemoryCreateInput = { ...input, assistantId, origin: input.origin ?? "manual" };
    const res = await requestJson<UnifiedMemoryWriteResult>("/v1/assistant/memories/unified", {
      method: "POST",
      body: payload,
    });
    if (res.ok) {
      await load(assistantId);
      return res.data;
    }
    // Legacy Relay / offline fallback
    if (deps.legacy.createLegacy) {
      const cat: UnifiedMemoryCategory =
        parseExplicitUnifiedCategory(payload.category) ??
        classifyUnifiedMemoryCategory({ content: payload.content, pinned: payload.pinned });
      const { title } = deriveMemoTitleAndExcerpt(payload.content);
      const node = await deps.legacy.createLegacy({
        fact: payload.content.trim(),
        summary: payload.summary?.trim() || title,
        category: toStoredCategoryLabel(cat),
        tags: payload.tags ?? [toStoredCategoryLabel(cat)],
        pinned: payload.pinned === true,
      });
      const projected = applyLegacyProjection(assistantId);
      const item = projected.items.find((it) => it.id === node.id) ?? projectNodeToUnifiedItem(node, { assistantId });
      return { action: "ADD", item, coreBudget: projected.coreBudget, revision: nowFn() };
    }
    return null;
  }

  async function updateItem(
    assistantId: string,
    item: UnifiedMemoryItem,
    patch: UnifiedMemoryPatchInput,
  ): Promise<UnifiedMemoryItem | null> {
    const res = await requestJson<{ item: UnifiedMemoryItem; coreBudget: UnifiedCoreBudgetSummary; revision: number }>(
      `/v1/assistant/memories/unified/${encodeURIComponent(item.id)}`,
      { method: "PATCH", body: patch },
    );
    if (res.ok) {
      useStore.setState((prev) => ({
        ...prev,
        items: prev.items.map((it) => (it.id === res.data.item.id ? res.data.item : it)),
        searchHits: prev.searchHits ? prev.searchHits.map((it) => (it.id === res.data.item.id ? res.data.item : it)) : null,
        coreBudget: res.data.coreBudget ?? prev.coreBudget,
        revision: res.data.revision ?? prev.revision,
      }));
      await load(assistantId);
      return res.data.item;
    }
    if (deps.legacy.updateLegacy) {
      const explicitCat = patch.category !== undefined ? parseExplicitUnifiedCategory(patch.category) : null;
      const nextContent = patch.content !== undefined ? patch.content.trim() : undefined;
      const node = await deps.legacy.updateLegacy(item.id, {
        ...(nextContent !== undefined ? { fact: nextContent, summary: patch.summary ?? deriveMemoTitleAndExcerpt(nextContent).title } : {}),
        ...(explicitCat ? { category: toStoredCategoryLabel(explicitCat) } : {}),
        ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
        ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
      });
      const projected = applyLegacyProjection(assistantId);
      return projected.items.find((it) => it.id === node.id) ?? projectNodeToUnifiedItem(node, { assistantId });
    }
    return null;
  }

  async function deleteItem(assistantId: string, item: UnifiedMemoryItem): Promise<boolean> {
    const res = await requestJson<{ ok: boolean; coreBudget: UnifiedCoreBudgetSummary; revision: number }>(
      `/v1/assistant/memories/unified/${encodeURIComponent(item.id)}`,
      { method: "DELETE" },
    );
    if (res.ok) {
      useStore.setState((prev) => ({
        ...prev,
        items: prev.items.filter((it) => it.id !== item.id),
        searchHits: prev.searchHits ? prev.searchHits.filter((it) => it.id !== item.id) : null,
        coreBudget: res.data.coreBudget ?? prev.coreBudget,
        revision: res.data.revision ?? prev.revision,
      }));
      await load(assistantId);
      return Boolean(res.data.ok);
    }
    if (deps.legacy.deleteLegacy) {
      await deps.legacy.deleteLegacy(item.id);
      applyLegacyProjection(assistantId);
      return true;
    }
    return false;
  }

  function clearSearch(): void {
    searchSeq += 1;
    useStore.setState({ searchQuery: "", searchHits: null, searchQueryMs: null, searching: false });
  }

  function reset(): void {
    loadSeq += 1;
    searchSeq += 1;
    useStore.setState({
      assistantId: "main",
      serverBacked: false,
      fallbackMode: "none",
      items: [],
      coreBudget: EMPTY_MOBILE_UNIFIED_BUDGET,
      searchQuery: "",
      searchHits: null,
      searchQueryMs: null,
      searching: false,
      loading: false,
      revision: 0,
      error: null,
    });
  }

  return {
    useStore,
    load,
    search,
    createItem,
    updateItem,
    deleteItem,
    clearSearch,
    reset,
    syncFromLegacy: applyLegacyProjection,
  };
}

let defaultClient: ReturnType<typeof createMobileUnifiedMemoryClient> | null = null;

/** Lazily initialized app singleton wired to mobile auth, settings, legacy assistantConfig, and reconnect sync. */
export function getMobileUnifiedMemoryClient(): ReturnType<typeof createMobileUnifiedMemoryClient> {
  if (defaultClient) return defaultClient;
  defaultClient = createMobileUnifiedMemoryClient({
    getAuth: async () => {
      const [{ useSettings }, { loadToken }, { isMockServer }] = await Promise.all([
        import("./store"),
        import("./auth"),
        import("./mockFlag"),
      ]);
      const server = useSettings.getState().server;
      if (!server) return { server: null, token: null };
      if (isMockServer(server)) return { server, token: null, isMock: true };
      const token = await loadToken();
      return { server, token, isMock: false };
    },
    legacy: {
      getLegacyNodes: () => {
        try {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const mod = require("./assistantConfig") as typeof import("./assistantConfig");
          return mod.useAssistantConfig.getState().memories ?? [];
        } catch {
          return [];
        }
      },
      loadLegacy: async () => { await (await import("./assistantConfig")).loadMemories(); },
      createLegacy: async (input) => (await (await import("./assistantConfig")).createMemory(input)).node,
      updateLegacy: async (id, patch) => (await (await import("./assistantConfig")).updateMemory(id, patch)).node,
      deleteLegacy: async (id) => { await (await import("./assistantConfig")).deleteMemory(id); },
    },
  });
  void import("./mobileReconnectSync")
    .then(({ onMobileFullSync }) => {
      onMobileFullSync(() => {
        const st = defaultClient?.useStore.getState();
        if (st && (st.items.length > 0 || st.serverBacked)) {
          void defaultClient?.load(st.assistantId);
        }
      });
    })
    .catch(() => undefined);
  return defaultClient;
}
