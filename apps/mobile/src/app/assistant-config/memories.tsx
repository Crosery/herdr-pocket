/**
 * 记忆网: Minimal, calm Mobile Personal Assistant Cloud Associative Memory Explorer.
 *
 * - Calm top summary (`N 条记忆 · M 条关联`) without noisy engine debug metrics.
 * - Clean list cards: 1-line title + pin icon + 1-line muted preview + 1 quiet meta line
 *   (`分类 · N 关联`, or `直连` / `联想` when searching).
 * - Calm swipe-down Memory Detail Sheet: title + body + 1 quiet meta line + clickable
 *   associative neighbor chips + collapsed-by-default `更多信息` disclosure holding
 *   salience/confidence meters, evolution trail, and provenance metadata.
 * - Zero emojis, zero bright green indicators, 100% Pocket UI primitives.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, RefreshControl, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { Text } from "react-native-paper";
import * as expoRouter from "expo-router";
import { confirmMobileMemoGraphExplicitReturn } from "../../lib/mobileMemoGraphReturn";
import { mobileRouter as router } from "../../lib/routerReadiness";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import {
  ASSISTANT_MEMORY_LIMITS,
  type AssistantMemoryEdge,
  type AssistantMemoryEdgeRelation,
  type AssistantMemoryNode,
  type AssistantMemorySearchHit,
  type AssistantMemoryTemporalKind,
} from "@herdr-pocket/protocol";
import { Card, PageBackground, PocketToast } from "../../components/ui";
import { MobileUnifiedMemoryView } from "../../components/MobileUnifiedMemoryView";
import { getMobileUnifiedMemoryClient } from "../../lib/mobileUnifiedMemories";
import { ConfigSnackbar, Field, Input, LoadState } from "../../components/configParts";
import {
  PocketButton,
  PocketCheck,
  PocketChip,
  PocketChips,
  PocketDialog,
  PocketProgress,
  PocketSearch,
  PocketSheet,
  PocketSpinner,
} from "../../components/pocket";
import {
  createMemory,
  createMemoryEdge,
  deleteMemory,
  deleteMemoryEdge,
  loadMemories,
  searchMemories,
  updateMemory,
  useAssistantConfig,
  useConfigWatch,
} from "../../lib/assistantConfig";
import {
  MEMORY_AUTHORITY_LABELS,
  MEMORY_EDGE_RELATION_LABELS,
  MEMORY_FILTER_CHIPS,
  MEMORY_MANUAL_EDGE_RELATIONS,
  MEMORY_SEARCH_DEBOUNCE_MS,
  MEMORY_SORT_CHIPS,
  MEMORY_TEMPORAL_KINDS,
  MEMORY_TEMPORAL_KIND_LABELS,
  MEMORY_TIER_LABELS,
  MEMORY_VALIDITY_LABELS,
  buildNeighborCountMap,
  classifyMemoryHitBucket,
  countReviewMemories,
  filterMemoryNodes,
  formatMemoryHitRateBadge,
  formatMemoryHopLabel,
  formatMemoryLandingScopeBanner,
  formatMemoryNodeSourceBrief,
  formatMemoryScorePercent,
  formatMemorySourceLabel,
  formatMemoryStatsBanner,
  formatMemoryUsagePair,
  normalizeMemoryHitCount,
  parseTagInput,
  resolveMemoryNeighbors,
  resolveMobileMemoryHitSummary,
  type MemoryFilterKey,
  type MemoryNeighborLink,
  type MemorySortKey,
} from "../../lib/memoryMeshHelpers";
import { relTime } from "../../lib/format";
import { usePalette } from "../../theme/theme";
import { fonts, radius, space } from "../../theme/tokens";

const DETAIL_NEIGHBOR_LIMIT = 40;

export default function AssistantMemoriesScreen() {
  const p = usePalette();
  const routeParams = typeof expoRouter.useLocalSearchParams === "function"
    ? expoRouter.useLocalSearchParams<{ fromMemo?: string; assistantId?: string; assistantName?: string }>()
    : {};
  const navigation = typeof expoRouter.useNavigation === "function" ? expoRouter.useNavigation() : null;
  const fromMemo = routeParams.fromMemo === "1";
  const scopeLanding = useMemo(() => formatMemoryLandingScopeBanner(routeParams), [routeParams.fromMemo, routeParams.assistantId, routeParams.assistantName]);
  useConfigWatch("memories");

  useEffect(() => {
    const nav = navigation as unknown as { addListener?: (ev: string, cb: (e: { data?: { action?: { type?: string } } }) => void) => () => void } | null;
    if (!fromMemo || !nav || typeof nav.addListener !== "function") return;
    return nav.addListener("beforeRemove", (e) => {
      const actionType = e?.data?.action?.type;
      if (actionType === "GO_BACK" || actionType === "POP") confirmMobileMemoGraphExplicitReturn();
    });
  }, [fromMemo, navigation]);

  const memories = useAssistantConfig((s) => s.memories);
  const memoryEdges = useAssistantConfig((s) => s.memoryEdges);
  const memoryStats = useAssistantConfig((s) => s.memoryStats);
  const memoriesError = useAssistantConfig((s) => s.memoriesError);
  const scopeEpoch = useAssistantConfig((s) => s.scopeEpoch);

  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<MemoryFilterKey>("all");
  const [sortBy, setSortBy] = useState<MemorySortKey>("default");
  const [searching, setSearching] = useState(false);
  const [searchHits, setSearchHits] = useState<AssistantMemorySearchHit[] | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [historyStack, setHistoryStack] = useState<string[]>([]);
  const [editorMode, setEditorMode] = useState<{ mode: "create" } | { mode: "edit"; node: AssistantMemoryNode } | null>(null);
  const [linkSheetSource, setLinkSheetSource] = useState<AssistantMemoryNode | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<AssistantMemoryNode | null>(null);
  const [busyAction, setBusyAction] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const unifiedClient = useMemo(() => getMobileUnifiedMemoryClient(), []);
  const unifiedServerBacked = unifiedClient.useStore((s) => s.serverBacked);
  const [viewOverride, setViewOverride] = useState<"unified" | "graph" | null>(null);
  const [unifiedCreateNonce, setUnifiedCreateNonce] = useState(0);
  const activeView: "unified" | "graph" = viewOverride ?? (unifiedServerBacked ? "unified" : "graph");
  const targetAssistantId = routeParams.assistantId?.trim() || "main";
  useEffect(() => { void unifiedClient.load(targetAssistantId); }, [scopeEpoch, targetAssistantId, unifiedClient]);

  const searchSeqRef = useRef(0);
  const scopeEpochRef = useRef(scopeEpoch);
  scopeEpochRef.current = scopeEpoch;
  const trimmedQuery = query.trim();
  const trimmedQueryRef = useRef(trimmedQuery);
  trimmedQueryRef.current = trimmedQuery;
  const isSearchActive = trimmedQuery.length > 0;

  // Reset all scoped search/selection/toast state whenever server or device switches (even without remount).
  useEffect(() => {
    searchSeqRef.current += 1;
    setQuery(""); setSearchHits(null); setSearchError(null); setSearching(false); setSelectedId(null); setHistoryStack([]); setEditorMode(null); setLinkSheetSource(null); setConfirmDelete(null); setToast(null);
  }, [scopeEpoch]);

  const runFencedSearch = useCallback((opScope: number, opQuery: string) => {
    if (!opQuery || scopeEpochRef.current !== opScope || trimmedQueryRef.current !== opQuery) return Promise.resolve();
    const seq = ++searchSeqRef.current; setSearching(true); setSearchError(null);
    return searchMemories(opQuery).then((res) => { if (searchSeqRef.current === seq && scopeEpochRef.current === opScope && trimmedQueryRef.current === opQuery) { setSearchHits(res.hits); setSearchError(null); } })
      .catch((err) => { if (searchSeqRef.current === seq && scopeEpochRef.current === opScope && trimmedQueryRef.current === opQuery) setSearchError((err as Error).message); })
      .finally(() => { if (searchSeqRef.current === seq) setSearching(false); });
  }, []);

  useEffect(() => {
    const seq = ++searchSeqRef.current; const opScope = scopeEpochRef.current;
    if (!trimmedQuery) return;
    const timer = setTimeout(() => { if (searchSeqRef.current === seq && scopeEpochRef.current === opScope) void runFencedSearch(opScope, trimmedQuery); }, MEMORY_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [trimmedQuery, scopeEpoch, runFencedSearch]);

  const handleQueryChange = useCallback((next: string) => {
    setQuery(next);
    if (!next.trim()) {
      searchSeqRef.current += 1;
      setSearching(false);
      setSearchHits(null);
      setSearchError(null);
    }
  }, []);

  const liveSearchHits = useMemo(() => {
    if (!searchHits || !memories) return searchHits;
    const byId = new Map(memories.map((n) => [n.id, n]));
    return searchHits.flatMap((hit) => { const fresh = byId.get(hit.node.id); return fresh ? [{ ...hit, node: fresh }] : []; });
  }, [searchHits, memories]);

  const nodeById = useMemo(() => {
    const map = new Map<string, AssistantMemoryNode>();
    for (const n of memories ?? []) map.set(n.id, n);
    for (const hit of liveSearchHits ?? []) {
      if (!map.has(hit.node.id)) map.set(hit.node.id, hit.node);
    }
    return map;
  }, [memories, liveSearchHits]);

  const neighborCounts = useMemo(() => buildNeighborCountMap(memoryEdges), [memoryEdges]);
  const hitSummary = useMemo(
    () => resolveMobileMemoryHitSummary(memoryStats, memories ?? []),
    [memories, memoryStats],
  );
  const visibleNodes = useMemo(
    () => (memories ? filterMemoryNodes(memories, filter, sortBy) : []),
    [filter, memories, sortBy],
  );
  const reviewCount = useMemo(
    () => countReviewMemories(memoryStats, memories ?? []),
    [memories, memoryStats],
  );

  const selectedNode = selectedId ? nodeById.get(selectedId) ?? null : null;
  const selectedNeighbors = useMemo(
    () => (selectedNode ? resolveMemoryNeighbors(selectedNode.id, [...nodeById.values()], memoryEdges) : []),
    [memoryEdges, nodeById, selectedNode],
  );

  const onRefresh = useCallback(() => {
    const opScope = scopeEpochRef.current;
    const opQuery = trimmedQueryRef.current;
    setRefreshing(true);
    void loadMemories()
      .then(() => runFencedSearch(opScope, opQuery))
      .catch(() => undefined)
      .finally(() => { if (scopeEpochRef.current === opScope) setRefreshing(false); });
  }, [runFencedSearch]);

  const openInspector = useCallback((id: string) => {
    setHistoryStack([]);
    setSelectedId(id);
  }, []);

  const jumpToNeighbor = useCallback(
    (targetId: string) => {
      Haptics.selectionAsync().catch(() => undefined);
      setHistoryStack((prev) => (selectedId ? [...prev.slice(-11), selectedId] : prev));
      setSelectedId(targetId);
    },
    [selectedId],
  );

  const jumpBack = useCallback(() => {
    setHistoryStack((prev) => {
      if (prev.length === 0) return prev;
      const previousId = prev[prev.length - 1]!;
      setSelectedId(previousId);
      return prev.slice(0, -1);
    });
  }, []);

  const handleTogglePin = useCallback(async (node: AssistantMemoryNode) => {
    const opScope = scopeEpochRef.current; const opQuery = trimmedQueryRef.current;
    setBusyAction(true);
    try {
      const nextPinned = !node.pinned;
      await updateMemory(node.id, { pinned: nextPinned });
      if (scopeEpochRef.current !== opScope) return;
      Haptics.selectionAsync().catch(() => undefined);
      setToast(nextPinned ? "已钉选" : "已取消钉选");
      void runFencedSearch(opScope, opQuery);
    } catch (e) {
      if (scopeEpochRef.current === opScope) setToast((e as Error).message);
    } finally {
      if (scopeEpochRef.current === opScope) setBusyAction(false);
    }
  }, [runFencedSearch]);

  const handleMarkReviewed = useCallback(async (node: AssistantMemoryNode) => {
    setBusyAction(true);
    try {
      await updateMemory(node.id, { validity: "current" });
      Haptics.selectionAsync().catch(() => undefined);
      setToast("已确认有效");
    } catch (e) {
      setToast((e as Error).message);
    } finally {
      setBusyAction(false);
    }
  }, []);

  const handleConfirmDelete = useCallback(async () => {
    if (!confirmDelete) return;
    const target = confirmDelete; const opScope = scopeEpochRef.current; const opQuery = trimmedQueryRef.current;
    setConfirmDelete(null); setBusyAction(true);
    try {
      await deleteMemory(target.id);
      if (scopeEpochRef.current !== opScope) return;
      setSearchHits((prev) => (prev ? prev.filter((h) => h.node.id !== target.id) : prev));
      if (selectedId === target.id) { setSelectedId(null); setHistoryStack([]); }
      setToast("已删除");
      void runFencedSearch(opScope, opQuery);
    } catch (e) {
      if (scopeEpochRef.current === opScope) setToast((e as Error).message);
    } finally {
      if (scopeEpochRef.current === opScope) setBusyAction(false);
    }
  }, [confirmDelete, selectedId, runFencedSearch]);

  const handleUnlinkEdge = useCallback(async (edge: AssistantMemoryEdge) => {
    setBusyAction(true);
    try {
      await deleteMemoryEdge(edge.id);
      Haptics.selectionAsync().catch(() => undefined);
      setToast("已移除关联");
    } catch (e) {
      setToast((e as Error).message);
    } finally {
      setBusyAction(false);
    }
  }, []);

  const handleExplicitBackToMemo = useCallback(() => {
    Haptics.selectionAsync().catch(() => undefined);
    confirmMobileMemoGraphExplicitReturn();
    router.back();
  }, []);

  const header = (
    <expoRouter.Stack.Screen
      options={{
        title: scopeLanding.title,
        ...(fromMemo ? {
          headerLeft: () => (
            <Pressable testID="mobile-memory-back-to-memo" accessibilityRole="button" accessibilityLabel="返回备忘录" onPress={handleExplicitBackToMemo} hitSlop={8}
              style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 2, paddingHorizontal: 8, paddingVertical: 5, borderRadius: radius.pill, backgroundColor: pressed ? p.surface3 : "transparent" })}>
              <MaterialCommunityIcons name="chevron-left" size={20} color={p.ink} />
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13.5, color: p.ink }}>返回</Text>
            </Pressable>
          ),
        } : {}),
        headerRight: () => (
          <Pressable accessibilityRole="button" accessibilityLabel="新建记忆" onPress={() => { Haptics.selectionAsync().catch(() => undefined); if (activeView === "unified") setUnifiedCreateNonce((n) => n + 1); else setEditorMode({ mode: "create" }); }} hitSlop={8}
            style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 10, paddingVertical: 6, borderRadius: radius.pill, backgroundColor: pressed ? p.surface3 : p.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider })}>
            <MaterialCommunityIcons name="plus" size={16} color={p.ink} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.ink }}>新建</Text>
          </Pressable>
        ),
      }}
    />
  );

  if (activeView === "unified") {
    return (
      <PageBackground>
        {header}
        <MobileUnifiedMemoryView assistantId={targetAssistantId} scopeBanner={scopeLanding.banner} createNonce={unifiedCreateNonce} onSwitchToGraph={() => setViewOverride("graph")} />
      </PageBackground>
    );
  }

  if (!memories) {
    return (
      <PageBackground>
        {header}
        <LoadState error={memoriesError} onRetry={() => void loadMemories()} />
      </PageBackground>
    );
  }

  const totalNodes = memoryStats?.totalNodes ?? memories.length;
  const totalEdges = memoryStats?.totalEdges ?? memoryEdges.length;

  return (
    <PageBackground>
      {header}
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
        keyboardShouldPersistTaps="handled"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={p.primary} />}
        contentContainerStyle={{
          paddingHorizontal: space.lg,
          paddingTop: space.md,
          paddingBottom: space.xxxl + 24,
          gap: space.md,
        }}
      >
        {/* Calm Minimal Summary Header */}
        {scopeLanding.banner ? <Text testID="mobile-memory-scope-banner" style={{ fontSize: 12, color: p.muted, paddingHorizontal: 2 }}>{scopeLanding.banner}</Text> : null}
        <View
          accessibilityHint={memoryStats ? formatMemoryStatsBanner(memoryStats) : undefined}
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: 2,
          }}
        >
          <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13.5, color: p.muted }}>
            {totalNodes} 条记忆 · {totalEdges} 条关联
          </Text>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            {reviewCount > 0 ? (
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: p.warn }}>
                {reviewCount} 条待复核
              </Text>
            ) : null}
            <Pressable
              testID="mobile-memory-switch-unified-btn"
              accessibilityRole="button"
              accessibilityLabel="切换到双层统一记忆"
              onPress={() => setViewOverride("unified")}
              style={({ pressed }) => ({ paddingHorizontal: 9, paddingVertical: 4, borderRadius: radius.pill, backgroundColor: pressed ? p.surface3 : p.accentContainer, borderWidth: StyleSheet.hairlineWidth, borderColor: p.accentBorder })}
            >
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: p.accentText }}>双层记忆</Text>
            </Pressable>
          </View>
        </View>

        {/* First-Screen Hit-Rate & Utilization Overview Card */}
        {totalNodes > 0 ? (
          <Card
            style={{
              paddingHorizontal: space.md,
              paddingVertical: space.md,
            }}
          >
            <View testID="mobile-memory-hitrate-card" style={{ gap: space.sm }}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "baseline",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: 6,
              }}
            >
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.ink, flexShrink: 1, minWidth: 0 }}>
                整体命中率 {hitSummary.utilizationRatePct}%
              </Text>
              <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.muted, flexShrink: 1, minWidth: 0 }}>
                采用 {hitSummary.totalUseful} 次 · 召回 {hitSummary.totalRecalls} 次
              </Text>
            </View>
            <Text style={{ fontSize: 12, color: p.muted }}>
              实际命中 {hitSummary.effectiveUtilizationPct}%（采用 {hitSummary.usefulNodes}/{hitSummary.activeNodes}） · 曾被召回 {hitSummary.recalledRatePct}%（{hitSummary.recalledNodes}/{hitSummary.activeNodes}）
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              <Pressable
                accessibilityRole="button"
                testID="mobile-memory-quick-high-hit"
                onPress={() => {
                  Haptics.selectionAsync().catch(() => undefined);
                  handleQueryChange("");
                  setFilter("high_hit");
                  setSortBy("useful_desc");
                }}
                style={({ pressed }) => ({
                  paddingHorizontal: 9,
                  paddingVertical: 4,
                  borderRadius: radius.pill,
                  backgroundColor: filter === "high_hit" ? p.primary : pressed ? p.surface3 : p.surface2,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: filter === "high_hit" ? p.primary : p.divider,
                })}
              >
                <Text
                  style={{
                    fontFamily: fonts.bodySemi,
                    fontSize: 11.5,
                    color: filter === "high_hit" ? p.onPrimary : p.ink,
                  }}
                >
                  高命中 {hitSummary.highHitNodes}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                testID="mobile-memory-quick-needs-verification"
                onPress={() => {
                  Haptics.selectionAsync().catch(() => undefined);
                  handleQueryChange("");
                  setFilter("needs_verification");
                  setSortBy("recall_desc");
                }}
                style={({ pressed }) => ({
                  paddingHorizontal: 9,
                  paddingVertical: 4,
                  borderRadius: radius.pill,
                  backgroundColor: filter === "needs_verification" ? p.primary : pressed ? p.surface3 : p.surface2,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: filter === "needs_verification" ? p.primary : p.divider,
                })}
              >
                <Text
                  style={{
                    fontFamily: fonts.bodySemi,
                    fontSize: 11.5,
                    color: filter === "needs_verification" ? p.onPrimary : p.warn,
                  }}
                >
                  待验证 {hitSummary.needsVerificationNodes}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                testID="mobile-memory-quick-never-recalled"
                onPress={() => {
                  Haptics.selectionAsync().catch(() => undefined);
                  handleQueryChange("");
                  setFilter("never_recalled");
                  setSortBy("default");
                }}
                style={({ pressed }) => ({
                  paddingHorizontal: 9,
                  paddingVertical: 4,
                  borderRadius: radius.pill,
                  backgroundColor: filter === "never_recalled" ? p.primary : pressed ? p.surface3 : p.surface2,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: filter === "never_recalled" ? p.primary : p.divider,
                })}
              >
                <Text
                  style={{
                    fontFamily: fonts.bodySemi,
                    fontSize: 11.5,
                    color: filter === "never_recalled" ? p.onPrimary : p.muted,
                  }}
                >
                  尚未召回 {hitSummary.neverRecalledNodes}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                testID="mobile-memory-quick-unhit"
                onPress={() => {
                  Haptics.selectionAsync().catch(() => undefined);
                  handleQueryChange("");
                  setFilter("unhit");
                  setSortBy("recall_desc");
                }}
                style={({ pressed }) => ({ paddingHorizontal: 9, paddingVertical: 4, borderRadius: radius.pill, backgroundColor: filter === "unhit" ? p.primary : pressed ? p.surface3 : p.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: filter === "unhit" ? p.primary : p.divider })}
              >
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: filter === "unhit" ? p.onPrimary : p.muted }}>
                  未命中 {hitSummary.unhitNodes}
                </Text>
              </Pressable>
            </View>
            </View>
          </Card>
        ) : null}

        {/* Clean Associative Search Bar */}
        <PocketSearch value={query} onChangeText={handleQueryChange} placeholder="搜索记忆" accessibilityLabel="搜索记忆" />

        {/* Filter Pills + Hit-Efficiency Sort (browse mode) OR Quiet Search Status */}
        {isSearchActive ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 2 }}>
            {searching ? <PocketSpinner size={13} color={p.muted} /> : null}
            <Text style={{ fontSize: 12.5, fontFamily: fonts.bodySemi, color: p.muted }}>
              {searching ? "正在检索…" : searchError ? searchError : `找到 ${liveSearchHits?.length ?? 0} 条相关记忆`}
            </Text>
          </View>
        ) : (
          <View style={{ gap: space.xs }}>
            <PocketChips>
              {MEMORY_FILTER_CHIPS.map((chip) => {
                const count = chip.key === "review" ? reviewCount : chip.key === "high_hit" ? hitSummary.highHitNodes : chip.key === "needs_verification" ? hitSummary.needsVerificationNodes : chip.key === "never_recalled" ? hitSummary.neverRecalledNodes : chip.key === "unhit" ? hitSummary.unhitNodes : 0;
                const suffix = count > 0 && chip.key !== "all" ? ` ${count}` : "";
                return <PocketChip key={chip.key} on={filter === chip.key} label={`${chip.label}${suffix}`} onPress={() => { Haptics.selectionAsync().catch(() => undefined); setFilter(chip.key); }} />;
              })}
            </PocketChips>
            <View style={{ gap: 4 }}>
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.faint }}>排序</Text>
              <PocketChips>
                {MEMORY_SORT_CHIPS.map((opt) => (
                  <PocketChip key={opt.key} on={sortBy === opt.key} label={opt.label} onPress={() => { Haptics.selectionAsync().catch(() => undefined); setSortBy(opt.key); }} />
                ))}
              </PocketChips>
            </View>
          </View>
        )}

        {/* Calm Minimal Memory List */}
        {isSearchActive ? (
          liveSearchHits && liveSearchHits.length > 0 ? (
            <Card style={{ overflow: "hidden" }}>
              {liveSearchHits.map((hit, idx) => (
                <MemoryRowCard
                  key={hit.node.id}
                  node={hit.node}
                  neighborCount={neighborCounts.get(hit.node.id) ?? 0}
                  hit={hit}
                  nodeById={nodeById}
                  showDivider={idx > 0}
                  onPress={() => openInspector(hit.node.id)}
                />
              ))}
            </Card>
          ) : !searching ? (
            <EmptyMemoryState
              title="没有找到相关记忆"
              body="换个关键词试试，或直接新建一条。"
              actionLabel="新建记忆"
              onAction={() => setEditorMode({ mode: "create" })}
            />
          ) : null
        ) : visibleNodes.length > 0 ? (
          <Card style={{ overflow: "hidden" }}>
            {visibleNodes.map((node, idx) => (
              <MemoryRowCard
                key={node.id}
                node={node}
                neighborCount={neighborCounts.get(node.id) ?? 0}
                nodeById={nodeById}
                showDivider={idx > 0}
                onPress={() => openInspector(node.id)}
              />
            ))}
          </Card>
        ) : (
          <EmptyMemoryState
            title={filter === "all" ? "还没有云端记忆" : "当前筛选下没有记忆"}
            body={filter === "all" ? "聊天时小羊会记住你的偏好与约定，也可以手动新建。" : "切换到「全部」查看全部记忆。"}
            actionLabel={filter === "all" ? "新建第一条记忆" : "查看全部"}
            onAction={() => {
              if (filter === "all") setEditorMode({ mode: "create" });
              else setFilter("all");
            }}
          />
        )}
      </ScrollView>

      {/* Calm Minimal Swipe-Down Memory Detail Sheet (auto-yields native modal slot whenever editor/link/delete opens) */}
      <MemoryDetailSheet
        key={selectedNode?.id ?? "closed"}
        node={!editorMode && !linkSheetSource && !confirmDelete ? selectedNode : null}
        neighbors={selectedNeighbors}
        canGoBack={historyStack.length > 0}
        busy={busyAction}
        onBack={jumpBack}
        onDismiss={() => {
          setSelectedId(null);
          setHistoryStack([]);
        }}
        onJumpNeighbor={jumpToNeighbor}
        onUnlinkEdge={(edge) => void handleUnlinkEdge(edge)}
        onOpenAddLink={(node) => setLinkSheetSource(node)}
        onTogglePin={(node) => void handleTogglePin(node)}
        onMarkReviewed={(node) => void handleMarkReviewed(node)}
        onEdit={(node) => setEditorMode({ mode: "edit", node })}
        onRequestDelete={(node) => setConfirmDelete(node)}
      />

      {/* Create / Edit Memory Sheet */}
      {editorMode ? (
        <MemoryEditorSheet
          mode={editorMode}
          onDismiss={() => setEditorMode(null)}
          onSaved={(savedNode, msg) => {
            const opScope = scopeEpochRef.current; const opQuery = trimmedQueryRef.current;
            if (memories && !memories.some((n) => n.id === savedNode.id)) return;
            setEditorMode(null); setSelectedId(savedNode.id); setToast(msg);
            setSearchHits((prev) => (prev ? prev.map((h) => (h.node.id === savedNode.id ? { ...h, node: savedNode } : h)) : prev));
            void runFencedSearch(opScope, opQuery);
          }}
          onError={setToast}
        />
      ) : null}

      {/* Add Associative Edge Sheet */}
      {linkSheetSource ? (
        <AddMemoryEdgeSheet
          source={linkSheetSource}
          allNodes={memories}
          existingEdges={memoryEdges}
          onDismiss={() => setLinkSheetSource(null)}
          onLinked={(msg) => {
            setLinkSheetSource(null);
            setToast(msg);
          }}
          onError={setToast}
        />
      ) : null}

      {/* Delete Confirmation Dialog */}
      <PocketDialog
        visible={Boolean(confirmDelete)}
        onDismiss={() => setConfirmDelete(null)}
        title="删除这条记忆？"
        body={confirmDelete ? `删除后「${confirmDelete.fact.slice(0, 48)}${confirmDelete.fact.length > 48 ? "…" : ""}」及其关联都会移除。` : ""}
        actions={[
          { label: "取消", tone: "ghost", onPress: () => setConfirmDelete(null) },
          { label: "删除", tone: "danger", onPress: () => void handleConfirmDelete() },
        ]}
      />

      <ConfigSnackbar message={null} onDismiss={() => undefined} />
      <PocketToast visible={Boolean(toast)} message={toast} bottom={36} onDismiss={() => setToast(null)} />
    </PageBackground>
  );
}

function EmptyMemoryState({
  title,
  body,
  actionLabel,
  onAction,
}: {
  title: string;
  body: string;
  actionLabel: string;
  onAction: () => void;
}) {
  const p = usePalette();
  return (
    <Card style={{ padding: space.xl, alignItems: "center", gap: space.sm }}>
      <MaterialCommunityIcons name="graph-outline" size={26} color={p.faint} />
      <Text style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: p.ink, textAlign: "center" }}>{title}</Text>
      <Text style={{ fontSize: 13, lineHeight: 19, color: p.muted, textAlign: "center" }}>{body}</Text>
      <View style={{ paddingTop: space.xs }}>
        <PocketButton size="sm" onPress={onAction}>
          {actionLabel}
        </PocketButton>
      </View>
    </Card>
  );
}

function MemoryRowCard({
  node,
  neighborCount,
  hit,
  nodeById,
  showDivider,
  onPress,
}: {
  node: AssistantMemoryNode;
  neighborCount: number;
  hit?: AssistantMemorySearchHit;
  nodeById: ReadonlyMap<string, AssistantMemoryNode>;
  showDivider: boolean;
  onPress: () => void;
}) {
  const p = usePalette();
  const isReview = node.validity === "disputed" || node.validity === "needs_review";
  const titleText = node.summary?.trim() ? node.summary.trim() : node.fact;
  const viaTitle =
    hit && hit.hop > 0 && hit.viaNodeIds.length > 0
      ? nodeById.get(hit.viaNodeIds[0]!)?.summary || nodeById.get(hit.viaNodeIds[0]!)?.fact
      : null;
  const previewText = viaTitle
    ? `经由「${viaTitle}」联想到`
    : node.summary?.trim()
      ? node.fact
      : null;

  const metaParts: string[] = [];
  if (hit) {
    metaParts.push(hit.hop === 0 ? "直连" : "联想");
  }
  metaParts.push(node.category?.trim() || MEMORY_TEMPORAL_KIND_LABELS[node.temporalKind]);
  const srcBrief = formatMemoryNodeSourceBrief(node);
  if (srcBrief) metaParts.push(srcBrief);
  if (neighborCount > 0) metaParts.push(`${neighborCount} 关联`);
  if (isReview) metaParts.push(MEMORY_VALIDITY_LABELS[node.validity]);
  const metaLine = metaParts.join(" · ");
  const hitBucket = classifyMemoryHitBucket(node);
  const usageLine = formatMemoryUsagePair(node);
  const hitRateBadge = formatMemoryHitRateBadge(node);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${titleText}，${usageLine}，${hitRateBadge}，${hit ? formatMemoryHopLabel(hit.hop) : metaLine}`}
      onPress={onPress}
      android_ripple={{ color: p.surface3 }}
      style={({ pressed }) => ({
        paddingHorizontal: space.md,
        paddingVertical: 13,
        gap: 4,
        borderTopWidth: showDivider ? StyleSheet.hairlineWidth : 0,
        borderTopColor: p.divider,
        backgroundColor: pressed && Platform.OS === "ios" ? p.surface2 : "transparent",
      })}
    >
      {/* Row 1: 1-line title + subtle pin icon + chevron */}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontFamily: fonts.bodyBold, fontSize: 15, color: p.ink }}>
          {titleText}
        </Text>
        {node.pinned ? <MaterialCommunityIcons name="pin" size={13.5} color={p.muted} /> : null}
        <MaterialCommunityIcons name="chevron-right" size={17} color={p.faint} />
      </View>

      {/* Row 2: 1-line muted preview */}
      {previewText ? (
        <Text numberOfLines={1} style={{ fontSize: 13, lineHeight: 18, color: p.muted }}>
          {previewText}
        </Text>
      ) : null}

      {/* Row 3: per-item adoption & recall hit-rate readout */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 4,
        }}
      >
        <Text
          numberOfLines={1}
          style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.muted, flexShrink: 1, minWidth: 0 }}
        >
          {usageLine}
        </Text>
        <Text
          numberOfLines={1}
          style={{
            fontFamily: fonts.mono,
            fontSize: 11,
            flexShrink: 0,
            color:
              hitBucket === "high_hit"
                ? p.ink
                : hitBucket === "needs_verification"
                  ? p.warn
                  : p.faint,
          }}
        >
          {hitRateBadge}
        </Text>
      </View>

      {/* Row 4: 1 minimal meta line */}
      <Text numberOfLines={1} style={{ fontSize: 12, color: isReview ? p.warn : p.faint }}>
        {metaLine}
      </Text>
    </Pressable>
  );
}

function MemoryDetailSheet({
  node,
  neighbors,
  canGoBack,
  busy,
  onBack,
  onDismiss,
  onJumpNeighbor,
  onUnlinkEdge,
  onOpenAddLink,
  onTogglePin,
  onMarkReviewed,
  onEdit,
  onRequestDelete,
}: {
  node: AssistantMemoryNode | null;
  neighbors: readonly MemoryNeighborLink[];
  canGoBack: boolean;
  busy: boolean;
  onBack: () => void;
  onDismiss: () => void;
  onJumpNeighbor: (targetId: string) => void;
  onUnlinkEdge: (edge: AssistantMemoryEdge) => void;
  onOpenAddLink: (node: AssistantMemoryNode) => void;
  onTogglePin: (node: AssistantMemoryNode) => void;
  onMarkReviewed: (node: AssistantMemoryNode) => void;
  onEdit: (node: AssistantMemoryNode) => void;
  onRequestDelete: (node: AssistantMemoryNode) => void;
}) {
  const p = usePalette();
  const [detailsOpen, setDetailsOpen] = useState(false);

  if (!node) return null;

  const attentionPct = formatMemoryScorePercent(node.attention);
  const confidencePct = formatMemoryScorePercent(node.confidence);
  const isReview = node.validity === "disputed" || node.validity === "needs_review";
  const visibleNeighbors = neighbors.slice(0, DETAIL_NEIGHBOR_LIMIT);

  const quietMeta = [
    node.category?.trim() || null,
    MEMORY_TEMPORAL_KIND_LABELS[node.temporalKind],
    node.pinned ? "已钉选" : null,
    isReview ? MEMORY_VALIDITY_LABELS[node.validity] : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <PocketSheet visible onDismiss={onDismiss} title="记忆详情" maxHeight="86%">
      <View style={{ gap: space.md, paddingBottom: space.md }}>
        {/* Back Breadcrumb When Surfing Across Associative Mesh */}
        {canGoBack ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="返回上一条记忆"
            onPress={onBack}
            style={({ pressed }) => ({
              alignSelf: "flex-start",
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              paddingHorizontal: 10,
              paddingVertical: 5,
              borderRadius: radius.pill,
              backgroundColor: pressed ? p.surface3 : p.surface2,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.divider,
            })}
          >
            <MaterialCommunityIcons name="arrow-left" size={14} color={p.ink} />
            <Text style={{ fontSize: 12, fontFamily: fonts.bodySemi, color: p.ink }}>返回上一条</Text>
          </Pressable>
        ) : null}

        {/* Clean Title + Body + 1 Quiet Meta Line */}
        <View style={{ gap: 6 }}>
          {node.summary?.trim() ? (
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 16.5, lineHeight: 23, color: p.ink }}>
              {node.summary.trim()}
            </Text>
          ) : null}
          <Text selectable style={{ fontFamily: fonts.body, fontSize: 15, lineHeight: 23, color: p.ink }}>
            {node.fact}
          </Text>
          <Text style={{ fontSize: 12.5, color: isReview ? p.warn : p.muted, paddingTop: 2 }}>
            {quietMeta}
          </Text>
          <View
            style={{
              marginTop: 4,
              paddingHorizontal: 10,
              paddingVertical: 8,
              borderRadius: radius.sm,
              backgroundColor: p.surface2,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.divider,
              gap: 3,
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: 6,
              }}
            >
              <Text style={{ fontFamily: fonts.mono, fontSize: 12, color: p.ink, flexShrink: 1, minWidth: 0 }}>
                {formatMemoryUsagePair(node)}
              </Text>
              <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.muted, flexShrink: 0 }}>
                {formatMemoryHitRateBadge(node)}
              </Text>
            </View>
            <Text style={{ fontSize: 11.5, color: p.faint }}>
              {node.lastUsedAt ? `最近采用 ${relTime(node.lastUsedAt)}` : "尚未采用"}
              {" · "}
              {node.lastRecalledAt ? `最近召回 ${relTime(node.lastRecalledAt)}` : "尚未召回"}
            </Text>
          </View>
        </View>

        {/* Provenance sources & bound calendar tasks with one-click jump */}
        {(node.sources?.length || node.linkedTaskIds?.length) ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {(node.sources ?? []).slice(0, 4).map((src, idx) => {
              const label = formatMemorySourceLabel(src);
              const canJumpAgent = Boolean(src.agentKey);
              const canJumpTask = !canJumpAgent && Boolean(src.taskId);
              if (canJumpAgent || canJumpTask) {
                return (
                  <Pressable
                    key={`${src.kind}-${src.agentKey ?? src.taskId ?? idx}`}
                    accessibilityRole="button"
                    accessibilityLabel={canJumpAgent ? `跳转到来源 Agent：${label}` : `查看关联任务：${label}`}
                    onPress={() => {
                      Haptics.selectionAsync().catch(() => undefined);
                      onDismiss();
                      if (canJumpAgent && src.agentKey) {
                        router.push(`/agent/${encodeURIComponent(src.agentKey)}`);
                      } else {
                        router.push({ pathname: "/(tabs)", params: { segment: "calendar" } });
                      }
                    }}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                      paddingHorizontal: 10,
                      paddingVertical: 5,
                      borderRadius: radius.pill,
                      backgroundColor: pressed ? p.surface3 : p.surface2,
                      borderWidth: StyleSheet.hairlineWidth,
                      borderColor: p.divider,
                    })}
                  >
                    <MaterialCommunityIcons
                      name={canJumpAgent ? "robot-outline" : "calendar-check-outline"}
                      size={13}
                      color={p.ink}
                    />
                    <Text numberOfLines={1} style={{ maxWidth: 220, fontSize: 12, fontFamily: fonts.bodySemi, color: p.ink }}>
                      {label}
                    </Text>
                    <MaterialCommunityIcons name="arrow-top-right" size={12.5} color={p.muted} />
                  </Pressable>
                );
              }
              return (
                <View
                  key={`${src.kind}-${src.at}-${idx}`}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: radius.pill,
                    backgroundColor: p.surface2,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: p.divider,
                  }}
                >
                  <MaterialCommunityIcons name="message-text-outline" size={12.5} color={p.muted} />
                  <Text numberOfLines={1} style={{ maxWidth: 220, fontSize: 12, color: p.muted }}>
                    {label}
                  </Text>
                </View>
              );
            })}
            {(node.linkedTaskIds ?? [])
              .filter((tid) => !(node.sources ?? []).some((s) => s.taskId === tid))
              .slice(0, 3)
              .map((tid) => (
                <Pressable
                  key={`task-${tid}`}
                  accessibilityRole="button"
                  accessibilityLabel="查看关联日历任务"
                  onPress={() => {
                    Haptics.selectionAsync().catch(() => undefined);
                    onDismiss();
                    router.push({ pathname: "/(tabs)", params: { segment: "calendar" } });
                  }}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: radius.pill,
                    backgroundColor: pressed ? p.surface3 : p.surface2,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: p.divider,
                  })}
                >
                  <MaterialCommunityIcons name="calendar-check-outline" size={13} color={p.ink} />
                  <Text style={{ fontSize: 12, fontFamily: fonts.bodySemi, color: p.ink }}>关联任务</Text>
                  <MaterialCommunityIcons name="arrow-top-right" size={12.5} color={p.muted} />
                </Pressable>
              ))}
          </View>
        ) : null}

        {/* Clickable Associative Neighbor Chips */}
        <View style={{ gap: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.muted }}>
              关联记忆{neighbors.length > 0 ? ` · ${neighbors.length}` : ""}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="添加关联"
              disabled={busy}
              onPress={() => onOpenAddLink(node)}
              hitSlop={6}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingHorizontal: 9,
                paddingVertical: 4,
                borderRadius: radius.pill,
                backgroundColor: pressed ? p.surface3 : p.surface2,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: p.divider,
              })}
            >
              <MaterialCommunityIcons name="plus" size={13.5} color={p.ink} />
              <Text style={{ fontSize: 12, fontFamily: fonts.bodySemi, color: p.ink }}>添加关联</Text>
            </Pressable>
          </View>

          {visibleNeighbors.length === 0 ? (
            <Text style={{ fontSize: 12.5, color: p.faint }}>暂无关联记忆</Text>
          ) : (
            <View style={{ gap: 7 }}>
              {visibleNeighbors.map(({ edge, neighbor, relationLabel }) => {
                const isConflict = edge.relation === "contradict";
                const neighborLabel = neighbor.summary?.trim() || neighbor.fact;
                return (
                  <View
                    key={edge.id}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 8,
                      paddingHorizontal: 11,
                      paddingVertical: 9,
                      borderRadius: radius.md,
                      backgroundColor: isConflict ? p.warnContainer : p.surface2,
                      borderWidth: StyleSheet.hairlineWidth,
                      borderColor: p.divider,
                    }}
                  >
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`跳转到${relationLabel}记忆：${neighborLabel}`}
                      onPress={() => onJumpNeighbor(neighbor.id)}
                      style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 }}
                    >
                      <Text
                        style={{
                          fontSize: 11.5,
                          fontFamily: fonts.bodySemi,
                          color: isConflict ? p.warn : p.muted,
                        }}
                      >
                        {relationLabel}
                      </Text>
                      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: 13.5, color: p.ink }}>
                        {neighborLabel}
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="移除这条关联"
                      hitSlop={8}
                      disabled={busy}
                      onPress={() => onUnlinkEdge(edge)}
                      style={({ pressed }) => ({
                        width: 26,
                        height: 26,
                        borderRadius: 13,
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: pressed ? p.surface3 : "transparent",
                      })}
                    >
                      <MaterialCommunityIcons name="close" size={15} color={p.faint} />
                    </Pressable>
                  </View>
                );
              })}
            </View>
          )}
        </View>

        {/* Collapsible `更多信息` Section (collapsed by default) */}
        <View
          style={{
            borderRadius: radius.md,
            backgroundColor: p.surface2,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: p.divider,
            overflow: "hidden",
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: detailsOpen }}
            accessibilityLabel="更多信息"
            onPress={() => {
              Haptics.selectionAsync().catch(() => undefined);
              setDetailsOpen((v) => !v);
            }}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingHorizontal: space.md,
              paddingVertical: 11,
              backgroundColor: pressed ? p.surface3 : "transparent",
            })}
          >
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.muted }}>更多信息</Text>
            <MaterialCommunityIcons name={detailsOpen ? "chevron-up" : "chevron-down"} size={17} color={p.faint} />
          </Pressable>

          {detailsOpen ? (
            <View
              accessibilityHint="召回次数只影响活跃度，不会抬高可信度"
              style={{
                paddingHorizontal: space.md,
                paddingBottom: space.md,
                paddingTop: space.xs,
                gap: 10,
                borderTopWidth: StyleSheet.hairlineWidth,
                borderTopColor: p.divider,
              }}
            >
              {/* Separated Salience vs Confidence Bars */}
              <View style={{ gap: 4 }}>
                <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.muted }}>显著度 / 活跃度</Text>
                  <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.faint }}>
                    {attentionPct}% · {MEMORY_TIER_LABELS[node.tier]} · 采用 {normalizeMemoryHitCount(node.usefulCount)} 次 · 召回 {node.recallCount} 次
                  </Text>
                </View>
                <PocketProgress progress={node.attention} color={p.primary} height={5} />
              </View>

              <View style={{ gap: 4 }}>
                <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.muted }}>可信度</Text>
                  <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.faint }}>
                    {confidencePct}% · {MEMORY_AUTHORITY_LABELS[node.authority]} · {node.sourceCount} 条依据
                  </Text>
                </View>
                <PocketProgress progress={node.confidence} color={p.ink} height={5} />
              </View>

              {/* Optional Tags / Provenance */}
              {node.tags.length > 0 ? (
                <Text style={{ fontSize: 12, color: p.faint }}>
                  标签：{node.tags.map((t) => `#${t}`).join("  ")}
                </Text>
              ) : null}
              {node.sourceQuote ? (
                <Text style={{ fontSize: 12, lineHeight: 17, color: p.muted }}>原话：「{node.sourceQuote}」</Text>
              ) : null}
              {node.appliesTo ? (
                <Text style={{ fontSize: 12, lineHeight: 17, color: p.muted }}>适用：{node.appliesTo}</Text>
              ) : null}
              {node.falsifiedBy ? (
                <Text style={{ fontSize: 12, lineHeight: 17, color: p.warn }}>冲突：{node.falsifiedBy}</Text>
              ) : null}

              {/* Evolution Trail */}
              {node.evolution && node.evolution.length > 0 ? (
                <View style={{ gap: 6, paddingTop: 2 }}>
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.muted }}>记忆演化</Text>
                  {node.evolution.map((ev) => (
                    <View
                      key={`${ev.version}:${ev.at}`}
                      style={{
                        paddingLeft: 9,
                        borderLeftWidth: 2,
                        borderLeftColor: p.divider,
                        gap: 2,
                      }}
                    >
                      <Text style={{ fontSize: 12, lineHeight: 17, color: p.muted }}>
                        曾觉得「{ev.previousFact}」→ 现在觉得「{node.fact}」
                      </Text>
                      {ev.reason ? <Text style={{ fontSize: 11.5, color: p.faint }}>{ev.reason}</Text> : null}
                    </View>
                  ))}
                </View>
              ) : null}

              <Text style={{ fontSize: 11.5, fontFamily: fonts.mono, color: p.faint }}>
                更新于 {relTime(node.updatedAt)}
                {node.lastUsedAt ? ` · 上次采用 ${relTime(node.lastUsedAt)}` : ""}
                {node.lastRecalledAt ? ` · 上次召回 ${relTime(node.lastRecalledAt)}` : ""}
              </Text>
            </View>
          ) : null}
        </View>

        {/* Action Buttons Row */}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm, paddingTop: space.xs }}>
          {isReview ? (
            <PocketButton size="sm" variant="soft" disabled={busy} icon="check" onPress={() => onMarkReviewed(node)}>
              确认有效
            </PocketButton>
          ) : null}
          <PocketButton size="sm" variant="soft" disabled={busy} icon="pin" onPress={() => onTogglePin(node)}>
            {node.pinned ? "取消钉选" : "钉选"}
          </PocketButton>
          <PocketButton size="sm" variant="soft" disabled={busy} icon="pencil-outline" onPress={() => onEdit(node)}>
            编辑
          </PocketButton>
          <PocketButton size="sm" variant="danger" disabled={busy} icon="trash-can-outline" onPress={() => onRequestDelete(node)}>
            删除
          </PocketButton>
        </View>
      </View>
    </PocketSheet>
  );
}

function MemoryEditorSheet({
  mode,
  onDismiss,
  onSaved,
  onError,
}: {
  mode: { mode: "create" } | { mode: "edit"; node: AssistantMemoryNode };
  onDismiss: () => void;
  onSaved: (node: AssistantMemoryNode, message: string) => void;
  onError: (msg: string) => void;
}) {
  const p = usePalette();
  const initial = mode.mode === "edit" ? mode.node : null;
  const [fact, setFact] = useState(initial?.fact ?? "");
  const [summary, setSummary] = useState(initial?.summary ?? "");
  const [category, setCategory] = useState(initial?.category ?? "");
  const [tagsText, setTagsText] = useState(initial?.tags.join(" ") ?? "");
  const [temporalKind, setTemporalKind] = useState<AssistantMemoryTemporalKind>(initial?.temporalKind ?? "stable_preference");
  const [pinned, setPinned] = useState(initial?.pinned ?? false);
  const [evolutionReason, setEvolutionReason] = useState("");
  const [saving, setSaving] = useState(false);

  const handleSubmit = async () => {
    const cleanFact = fact.trim();
    if (!cleanFact) {
      onError("请填写要记住的内容");
      return;
    }
    setSaving(true);
    try {
      const tags = parseTagInput(tagsText);
      if (mode.mode === "create") {
        const res = await createMemory({
          fact: cleanFact,
          summary: summary.trim() || undefined,
          category: category.trim() || undefined,
          tags,
          temporalKind,
          authority: "owner",
          pinned,
        });
        onSaved(res.node, res.edges.length > 0 ? `已保存并关联 ${res.edges.length} 条记忆` : "已保存");
      } else {
        const res = await updateMemory(mode.node.id, {
          fact: cleanFact,
          summary: summary.trim(),
          category: category.trim() || null,
          tags,
          temporalKind,
          pinned,
          ...(cleanFact !== mode.node.fact && evolutionReason.trim() ? { evolutionReason: evolutionReason.trim() } : {}),
        });
        onSaved(res.node, "已更新");
      }
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <PocketSheet visible onDismiss={onDismiss} title={mode.mode === "create" ? "新建记忆" : "编辑记忆"} maxHeight="86%">
      <View style={{ gap: space.md, paddingBottom: space.md }}>
        <Field title="记住的内容" hint={`最多 ${ASSISTANT_MEMORY_LIMITS.maxFactChars} 字`}>
          <TextInput
            multiline
            value={fact}
            onChangeText={setFact}
            maxLength={ASSISTANT_MEMORY_LIMITS.maxFactChars}
            placeholder="例如：默认先发测试 Beta 版，只有我明确要求时才发正式版。"
            placeholderTextColor={p.faint}
            style={{
              backgroundColor: p.surface2,
              borderRadius: radius.md,
              borderWidth: 1,
              borderColor: p.divider,
              padding: space.md,
              minHeight: 88,
              color: p.ink,
              fontFamily: fonts.body,
              fontSize: 14.5,
              textAlignVertical: "top",
            }}
          />
        </Field>

        <Field title="标题（选填）">
          <Input
            value={summary}
            onChangeText={setSummary}
            maxLength={ASSISTANT_MEMORY_LIMITS.maxSummaryChars}
            placeholder="简短概括"
          />
        </Field>

        <Field title="分类与标签（选填）">
          <View style={{ gap: space.sm }}>
            <Input
              value={category}
              onChangeText={setCategory}
              maxLength={ASSISTANT_MEMORY_LIMITS.maxCategoryChars}
              placeholder="分类，如：发布习惯、沟通风格"
            />
            <Input value={tagsText} onChangeText={setTagsText} placeholder="标签，空格分隔" />
          </View>
        </Field>

        <Field title="类型">
          <PocketChips>
            {MEMORY_TEMPORAL_KINDS.map((kind) => (
              <PocketChip
                key={kind}
                on={temporalKind === kind}
                label={MEMORY_TEMPORAL_KIND_LABELS[kind]}
                onPress={() => setTemporalKind(kind)}
              />
            ))}
          </PocketChips>
        </Field>

        {mode.mode === "edit" && fact.trim() !== mode.node.fact ? (
          <Field title="修改说明（选填）">
            <Input value={evolutionReason} onChangeText={setEvolutionReason} placeholder="为什么改了这条记忆？" />
          </Field>
        ) : null}

        <PocketCheck checked={pinned} onChange={setPinned} label="钉选为核心记忆" />

        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm, paddingTop: space.xs }}>
          <PocketButton variant="ghost" onPress={onDismiss} disabled={saving}>
            取消
          </PocketButton>
          <PocketButton loading={saving} disabled={saving || !fact.trim()} onPress={() => void handleSubmit()}>
            保存
          </PocketButton>
        </View>
      </View>
    </PocketSheet>
  );
}

function AddMemoryEdgeSheet({
  source,
  allNodes,
  existingEdges,
  onDismiss,
  onLinked,
  onError,
}: {
  source: AssistantMemoryNode;
  allNodes: readonly AssistantMemoryNode[];
  existingEdges: readonly AssistantMemoryEdge[];
  onDismiss: () => void;
  onLinked: (message: string) => void;
  onError: (msg: string) => void;
}) {
  const p = usePalette();
  const [relation, setRelation] = useState<AssistantMemoryEdgeRelation>("related");
  const [reason, setReason] = useState("");
  const [filterText, setFilterText] = useState("");
  const [linkingId, setLinkingId] = useState<string | null>(null);

  const sourceId = source.id;
  const candidates = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    const alreadyLinked = new Set<string>();
    for (const e of existingEdges) {
      if (e.relation !== relation) continue;
      if (e.sourceId === sourceId) alreadyLinked.add(e.targetId);
      if (e.targetId === sourceId) alreadyLinked.add(e.sourceId);
    }
    return allNodes
      .filter((n) => n.id !== sourceId && !alreadyLinked.has(n.id))
      .filter((n) => {
        if (!q) return true;
        return [n.fact, n.summary ?? "", n.category ?? "", ...n.tags].join(" ").toLowerCase().includes(q);
      })
      .slice(0, 20);
  }, [allNodes, existingEdges, filterText, relation, sourceId]);

  const handleLink = async (target: AssistantMemoryNode) => {
    setLinkingId(target.id);
    try {
      await createMemoryEdge({
        sourceId: source.id,
        targetId: target.id,
        relation,
        origin: "owner",
        ...(reason.trim() ? { reason: reason.trim() } : {}),
      });
      Haptics.selectionAsync().catch(() => undefined);
      onLinked(`已建立「${MEMORY_EDGE_RELATION_LABELS[relation]}」关联`);
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setLinkingId(null);
    }
  };

  return (
    <PocketSheet visible onDismiss={onDismiss} title="添加关联" maxHeight="84%">
      <View style={{ gap: space.md, paddingBottom: space.md }}>
        <Field title="关系">
          <PocketChips>
            {MEMORY_MANUAL_EDGE_RELATIONS.map((rel) => (
              <PocketChip
                key={rel}
                on={relation === rel}
                label={MEMORY_EDGE_RELATION_LABELS[rel]}
                onPress={() => setRelation(rel)}
              />
            ))}
          </PocketChips>
        </Field>

        <Field title="说明（选填）">
          <Input value={reason} onChangeText={setReason} placeholder="关联原因" />
        </Field>

        <PocketSearch value={filterText} onChangeText={setFilterText} placeholder="筛选记忆" />

        <View style={{ gap: 8 }}>
          {candidates.length === 0 ? (
            <Text style={{ fontSize: 12.5, color: p.faint }}>没有可关联的记忆</Text>
          ) : (
            candidates.map((target) => {
              const busy = linkingId === target.id;
              return (
                <Pressable
                  key={target.id}
                  accessibilityRole="button"
                  disabled={linkingId !== null}
                  onPress={() => void handleLink(target)}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 10,
                    padding: space.md,
                    borderRadius: radius.md,
                    backgroundColor: pressed ? p.surface3 : p.surface2,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: p.divider,
                  })}
                >
                  <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                    <Text numberOfLines={1} style={{ fontSize: 14, fontFamily: fonts.bodySemi, color: p.ink }}>
                      {target.summary?.trim() || target.fact}
                    </Text>
                    <Text numberOfLines={1} style={{ fontSize: 12, color: p.faint }}>
                      {target.category?.trim() || MEMORY_TEMPORAL_KIND_LABELS[target.temporalKind]}
                    </Text>
                  </View>
                  {busy ? (
                    <PocketSpinner size={16} color={p.primary} />
                  ) : (
                    <MaterialCommunityIcons name="plus-circle-outline" size={19} color={p.ink} />
                  )}
                </Pressable>
              );
            })
          )}
        </View>
      </View>
    </PocketSheet>
  );
}
