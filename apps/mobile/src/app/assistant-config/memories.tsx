/**
 * 记忆网: Mobile Personal Assistant Cloud Associative Memory Mesh Explorer.
 *
 * - Displays Cloud SQLite memory mesh stats + Rust WASM HippoRAG engine latency.
 * - Supports live debounced associative search with `直连` / `1跳联想` / `2跳联想` hop badges
 *   and path attribution, plus `全部 / 活跃 / 已钉选 / 待复核` filter pills.
 * - Swipe-down Memory Detail Inspector shows full fact, tags, temporal kind, separated
 *   Salience vs Confidence bars, evolution trail (`曾觉得 → 现在觉得`), clickable
 *   associative neighbor chips for jumping across the mesh, `+ 添加关联`, Pin / Edit / Delete.
 * - Zero emojis, zero bright green indicators, 100% Pocket UI primitives.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from "react-native";
import { Text } from "react-native-paper";
import { Stack } from "expo-router";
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
import { ConfigSnackbar, Field, Input, LoadState, Pill } from "../../components/configParts";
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
  MEMORY_TEMPORAL_KINDS,
  MEMORY_TEMPORAL_KIND_LABELS,
  MEMORY_TIER_LABELS,
  MEMORY_VALIDITY_LABELS,
  buildNeighborCountMap,
  countReviewMemories,
  filterMemoryNodes,
  formatMemoryHopLabel,
  formatMemoryScorePercent,
  formatMemoryStatsBanner,
  parseTagInput,
  resolveMemoryNeighbors,
  type MemoryFilterKey,
  type MemoryNeighborLink,
} from "../../lib/memoryMeshHelpers";
import { relTime } from "../../lib/format";
import { usePalette } from "../../theme/theme";
import { fonts, radius, space } from "../../theme/tokens";

const SEARCH_RESULT_EDGE_LIMIT = 40;

export default function AssistantMemoriesScreen() {
  const p = usePalette();
  useConfigWatch("memories");

  const memories = useAssistantConfig((s) => s.memories);
  const memoryEdges = useAssistantConfig((s) => s.memoryEdges);
  const memoryStats = useAssistantConfig((s) => s.memoryStats);
  const memoriesError = useAssistantConfig((s) => s.memoriesError);

  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<MemoryFilterKey>("all");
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

  const searchSeqRef = useRef(0);
  const trimmedQuery = query.trim();
  const isSearchActive = trimmedQuery.length > 0;

  // Debounced live associative search against `POST /v1/assistant/memories/search` (generation-fenced).
  useEffect(() => {
    const seq = ++searchSeqRef.current;
    if (!trimmedQuery) {
      return;
    }
    const timer = setTimeout(() => {
      setSearching(true);
      setSearchError(null);
      void searchMemories(trimmedQuery)
        .then((res) => {
          if (searchSeqRef.current !== seq) return;
          setSearchHits(res.hits);
        })
        .catch((err) => {
          if (searchSeqRef.current !== seq) return;
          setSearchError((err as Error).message);
        })
        .finally(() => {
          if (searchSeqRef.current === seq) setSearching(false);
        });
    }, MEMORY_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [trimmedQuery]);

  const handleQueryChange = useCallback((next: string) => {
    setQuery(next);
    if (!next.trim()) {
      searchSeqRef.current += 1;
      setSearching(false);
      setSearchHits(null);
      setSearchError(null);
    }
  }, []);

  const nodeById = useMemo(() => {
    const map = new Map<string, AssistantMemoryNode>();
    for (const n of memories ?? []) map.set(n.id, n);
    for (const hit of searchHits ?? []) {
      if (!map.has(hit.node.id)) map.set(hit.node.id, hit.node);
    }
    return map;
  }, [memories, searchHits]);

  const neighborCounts = useMemo(() => buildNeighborCountMap(memoryEdges), [memoryEdges]);
  const visibleNodes = useMemo(
    () => (memories ? filterMemoryNodes(memories, filter) : []),
    [filter, memories],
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
    setRefreshing(true);
    void loadMemories()
      .then(() => {
        if (trimmedQuery) return searchMemories(trimmedQuery).then((res) => setSearchHits(res.hits));
      })
      .catch(() => undefined)
      .finally(() => setRefreshing(false));
  }, [trimmedQuery]);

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
    setBusyAction(true);
    try {
      const nextPinned = !node.pinned;
      await updateMemory(node.id, { pinned: nextPinned });
      Haptics.selectionAsync().catch(() => undefined);
      setToast(nextPinned ? "已钉选为核心记忆" : "已取消钉选");
      if (trimmedQuery) {
        void searchMemories(trimmedQuery).then((res) => setSearchHits(res.hits)).catch(() => undefined);
      }
    } catch (e) {
      setToast((e as Error).message);
    } finally {
      setBusyAction(false);
    }
  }, [trimmedQuery]);

  const handleMarkReviewed = useCallback(async (node: AssistantMemoryNode) => {
    setBusyAction(true);
    try {
      await updateMemory(node.id, { validity: "current" });
      Haptics.selectionAsync().catch(() => undefined);
      setToast("已确认当前记忆有效");
    } catch (e) {
      setToast((e as Error).message);
    } finally {
      setBusyAction(false);
    }
  }, []);

  const handleConfirmDelete = useCallback(async () => {
    if (!confirmDelete) return;
    const target = confirmDelete;
    setConfirmDelete(null);
    setBusyAction(true);
    try {
      await deleteMemory(target.id);
      if (selectedId === target.id) {
        setSelectedId(null);
        setHistoryStack([]);
      }
      setToast("已删除这条记忆");
      if (trimmedQuery) {
        void searchMemories(trimmedQuery).then((res) => setSearchHits(res.hits)).catch(() => undefined);
      }
    } catch (e) {
      setToast((e as Error).message);
    } finally {
      setBusyAction(false);
    }
  }, [confirmDelete, selectedId, trimmedQuery]);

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

  const header = (
    <Stack.Screen
      options={{
        title: "记忆网",
        headerRight: () => (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="新建记忆"
            onPress={() => {
              Haptics.selectionAsync().catch(() => undefined);
              setEditorMode({ mode: "create" });
            }}
            hitSlop={8}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: radius.pill,
              backgroundColor: pressed ? p.surface3 : p.surface2,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.divider,
            })}
          >
            <MaterialCommunityIcons name="plus" size={16} color={p.ink} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.ink }}>新建</Text>
          </Pressable>
        ),
      }}
    />
  );

  if (!memories) {
    return (
      <PageBackground>
        {header}
        <LoadState error={memoriesError} onRetry={() => void loadMemories()} />
      </PageBackground>
    );
  }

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
        {/* Cloud DB + Rust Engine Telemetry Banner */}
        <Card style={{ padding: space.md, gap: space.sm, backgroundColor: p.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flex: 1, minWidth: 0 }}>
              <MaterialCommunityIcons name="graph-outline" size={17} color={p.ink} />
              <Text numberOfLines={1} style={{ flex: 1, fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>
                {memoryStats ? formatMemoryStatsBanner(memoryStats) : `${memories.length} 条记忆 · ${memoryEdges.length} 条关联`}
              </Text>
            </View>
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            <StatTag label={`活跃 ${memoryStats?.byTier.hot ?? memories.filter((n) => n.tier === "hot").length}`} tone="default" />
            <StatTag label={`已钉选 ${memoryStats?.pinnedCount ?? memories.filter((n) => n.pinned).length}`} tone="default" />
            <StatTag label={`待复核 ${reviewCount}`} tone={reviewCount > 0 ? "warn" : "default"} />
          </View>
        </Card>

        {/* Live Associative Search Bar */}
        <PocketSearch
          value={query}
          onChangeText={handleQueryChange}
          placeholder="联想搜索记忆（支持直连、1跳与2跳关联）"
          accessibilityLabel="联想搜索记忆"
        />

        {/* Filter Pills (browse mode) OR Live Search Status */}
        {isSearchActive ? (
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 2 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              {searching ? <PocketSpinner size={13} color={p.muted} /> : <MaterialCommunityIcons name="magnify" size={14} color={p.muted} />}
              <Text style={{ fontSize: 12.5, fontFamily: fonts.bodySemi, color: p.muted }}>
                {searching
                  ? "正在沿关联图谱检索…"
                  : searchError
                    ? searchError
                    : `找到 ${searchHits?.length ?? 0} 条联想结果`}
              </Text>
            </View>
            {memoryStats ? (
              <Text style={{ fontSize: 11.5, fontFamily: fonts.mono, color: p.faint }}>
                {memoryStats.lastQueryMs.toFixed(2)} ms
              </Text>
            ) : null}
          </View>
        ) : (
          <PocketChips>
            {MEMORY_FILTER_CHIPS.map((chip) => {
              const suffix =
                chip.key === "review" && reviewCount > 0 ? ` ${reviewCount}` : "";
              return (
                <PocketChip
                  key={chip.key}
                  on={filter === chip.key}
                  label={`${chip.label}${suffix}`}
                  onPress={() => {
                    Haptics.selectionAsync().catch(() => undefined);
                    setFilter(chip.key);
                  }}
                />
              );
            })}
          </PocketChips>
        )}

        {/* Memory List (Search Hits with Hop Badges vs Filtered Mesh Nodes) */}
        {isSearchActive ? (
          searchHits && searchHits.length > 0 ? (
            <View style={{ gap: space.sm }}>
              {searchHits.map((hit) => (
                <MemoryRowCard
                  key={hit.node.id}
                  node={hit.node}
                  neighborCount={neighborCounts.get(hit.node.id) ?? 0}
                  hit={hit}
                  nodeById={nodeById}
                  onPress={() => openInspector(hit.node.id)}
                />
              ))}
            </View>
          ) : !searching ? (
            <EmptyMemoryState
              title="没有找到相关记忆"
              body="换个关键词试试，或直接新建一条让小羊记住。"
              actionLabel="新建记忆"
              onAction={() => setEditorMode({ mode: "create" })}
            />
          ) : null
        ) : visibleNodes.length > 0 ? (
          <View style={{ gap: space.sm }}>
            {visibleNodes.map((node) => (
              <MemoryRowCard
                key={node.id}
                node={node}
                neighborCount={neighborCounts.get(node.id) ?? 0}
                nodeById={nodeById}
                onPress={() => openInspector(node.id)}
              />
            ))}
          </View>
        ) : (
          <EmptyMemoryState
            title={filter === "all" ? "云端记忆网还是空的" : "当前筛选下没有记忆"}
            body={filter === "all" ? "平时聊天时小羊会自动整理你的偏好与约定，也可以手动新建核心记忆。" : "切换到「全部」查看完整网状记忆。"}
            actionLabel={filter === "all" ? "新建第一条记忆" : "查看全部"}
            onAction={() => {
              if (filter === "all") setEditorMode({ mode: "create" });
              else setFilter("all");
            }}
          />
        )}
      </ScrollView>

      {/* Rich Swipe-Down Memory Detail Inspector */}
      <MemoryDetailSheet
        node={selectedNode}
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
            setEditorMode(null);
            setSelectedId(savedNode.id);
            setToast(msg);
            if (trimmedQuery) {
              void searchMemories(trimmedQuery).then((res) => setSearchHits(res.hits)).catch(() => undefined);
            }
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
        body={confirmDelete ? `删除后「${confirmDelete.fact.slice(0, 48)}${confirmDelete.fact.length > 48 ? "…" : ""}」及其网状关联都会一并移除。` : ""}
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

function StatTag({ label, tone }: { label: string; tone: "default" | "warn" }) {
  const p = usePalette();
  return (
    <View
      style={{
        paddingHorizontal: 9,
        paddingVertical: 3,
        borderRadius: radius.pill,
        backgroundColor: tone === "warn" ? p.warnContainer : p.surface,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: p.divider,
      }}
    >
      <Text style={{ fontSize: 11.5, fontFamily: fonts.bodySemi, color: tone === "warn" ? p.warn : p.muted }}>{label}</Text>
    </View>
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
      <MaterialCommunityIcons name="graph-outline" size={28} color={p.faint} />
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
  onPress,
}: {
  node: AssistantMemoryNode;
  neighborCount: number;
  hit?: AssistantMemorySearchHit;
  nodeById: ReadonlyMap<string, AssistantMemoryNode>;
  onPress: () => void;
}) {
  const p = usePalette();
  const isReview = node.validity === "disputed" || node.validity === "needs_review";
  const viaTitle =
    hit && hit.hop > 0 && hit.viaNodeIds.length > 0
      ? nodeById.get(hit.viaNodeIds[0]!)?.summary || nodeById.get(hit.viaNodeIds[0]!)?.fact
      : null;

  return (
    <Card style={{ overflow: "hidden" }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${node.fact}，${MEMORY_TEMPORAL_KIND_LABELS[node.temporalKind]}，${neighborCount} 条关联`}
        onPress={onPress}
        android_ripple={{ color: p.surface3 }}
        style={({ pressed }) => ({
          padding: space.md,
          gap: 7,
          backgroundColor: pressed && Platform.OS === "ios" ? p.surface2 : "transparent",
        })}
      >
        {/* Top Metadata Row: Hop Badge (search) + Kind + Pin + Review */}
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6, flex: 1 }}>
            {hit ? (
              <View
                style={{
                  paddingHorizontal: 8,
                  paddingVertical: 2,
                  borderRadius: radius.pill,
                  backgroundColor: hit.hop === 0 ? p.primary : p.accentContainer,
                }}
              >
                <Text
                  style={{
                    fontSize: 11,
                    fontFamily: fonts.bodyBold,
                    color: hit.hop === 0 ? p.onPrimary : p.accentText,
                  }}
                >
                  {formatMemoryHopLabel(hit.hop)} · {formatMemoryScorePercent(hit.score)}%
                </Text>
              </View>
            ) : null}
            <Pill text={MEMORY_TEMPORAL_KIND_LABELS[node.temporalKind]} tone="plain" />
            {node.category ? <Pill text={node.category} tone="plain" /> : null}
            {node.pinned ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
                <MaterialCommunityIcons name="pin" size={12} color={p.ink} />
                <Text style={{ fontSize: 11, fontFamily: fonts.bodySemi, color: p.ink }}>已钉选</Text>
              </View>
            ) : null}
            {isReview ? (
              <View
                style={{
                  paddingHorizontal: 7,
                  paddingVertical: 2,
                  borderRadius: radius.pill,
                  backgroundColor: p.warnContainer,
                }}
              >
                <Text style={{ fontSize: 11, fontFamily: fonts.bodyBold, color: p.warn }}>
                  {MEMORY_VALIDITY_LABELS[node.validity]}
                </Text>
              </View>
            ) : null}
          </View>
          <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint} />
        </View>

        {/* Fact Preview */}
        <Text numberOfLines={3} style={{ fontFamily: fonts.bodySemi, fontSize: 14.5, lineHeight: 21, color: p.ink }}>
          {node.fact}
        </Text>

        {/* Associative Via Path Attribution for 1-hop / 2-hop Hits */}
        {viaTitle ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
            <MaterialCommunityIcons name="transit-connection-variant" size={13} color={p.muted} />
            <Text numberOfLines={1} style={{ flex: 1, fontSize: 12, color: p.muted }}>
              经由「{viaTitle}」联想到
            </Text>
          </View>
        ) : null}

        {/* Tags & Telemetry Footer */}
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingTop: 2 }}>
          <Text numberOfLines={1} style={{ flex: 1, fontSize: 11.5, fontFamily: fonts.mono, color: p.faint }}>
            活跃 {formatMemoryScorePercent(node.attention)}% · 可信 {formatMemoryScorePercent(node.confidence)}% · {neighborCount} 关联
          </Text>
          <Text style={{ fontSize: 11.5, fontFamily: fonts.mono, color: p.faint }}>
            {relTime(node.updatedAt)}
          </Text>
        </View>
      </Pressable>
    </Card>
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
  if (!node) return null;

  const attentionPct = formatMemoryScorePercent(node.attention);
  const confidencePct = formatMemoryScorePercent(node.confidence);
  const isReview = node.validity === "disputed" || node.validity === "needs_review";
  const visibleNeighbors = neighbors.slice(0, SEARCH_RESULT_EDGE_LIMIT);

  return (
    <PocketSheet visible onDismiss={onDismiss} title="记忆详情" maxHeight="88%">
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

        {/* Badges Row */}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          <Pill text={MEMORY_TEMPORAL_KIND_LABELS[node.temporalKind]} tone="soft" />
          <Pill text={MEMORY_AUTHORITY_LABELS[node.authority]} tone="plain" />
          <Pill text={MEMORY_TIER_LABELS[node.tier]} tone="plain" />
          {node.pinned ? <Pill text="已钉选" tone="primary" /> : null}
          {isReview ? (
            <View style={{ paddingHorizontal: 9, paddingVertical: 2, borderRadius: radius.pill, backgroundColor: p.warnContainer }}>
              <Text style={{ color: p.warn, fontFamily: fonts.bodyBold, fontSize: 11.5 }}>
                {MEMORY_VALIDITY_LABELS[node.validity]}
              </Text>
            </View>
          ) : (
            <Pill text={MEMORY_VALIDITY_LABELS[node.validity]} tone="plain" />
          )}
        </View>

        {/* Full Selectable Fact + Summary */}
        <View style={{ gap: 6, padding: space.md, borderRadius: radius.md, backgroundColor: p.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider }}>
          <Text selectable style={{ fontFamily: fonts.bodyBold, fontSize: 15.5, lineHeight: 23, color: p.ink }}>
            {node.fact}
          </Text>
          {node.summary ? (
            <Text style={{ fontSize: 13, lineHeight: 19, color: p.muted }}>{node.summary}</Text>
          ) : null}
          {node.tags.length > 0 ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, paddingTop: 4 }}>
              {node.tags.map((tag) => (
                <View
                  key={tag}
                  style={{
                    paddingHorizontal: 8,
                    paddingVertical: 2,
                    borderRadius: radius.pill,
                    backgroundColor: p.surface,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: p.divider,
                  }}
                >
                  <Text style={{ fontSize: 11.5, color: p.muted }}>#{tag}</Text>
                </View>
              ))}
            </View>
          ) : null}
        </View>

        {/* Separated Salience (Attention) vs Epistemic Confidence Meters */}
        <View style={{ gap: 10, padding: space.md, borderRadius: radius.md, backgroundColor: p.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider }}>
          <View style={{ gap: 4 }}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: p.ink }}>显著度 / 活跃度</Text>
              <Text style={{ fontFamily: fonts.mono, fontSize: 12, color: p.muted }}>
                {attentionPct}% · 召回 {node.recallCount} 次
              </Text>
            </View>
            <PocketProgress progress={node.attention} color={p.primary} height={6} />
          </View>
          <View style={{ gap: 4 }}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: p.ink }}>可信度</Text>
              <Text style={{ fontFamily: fonts.mono, fontSize: 12, color: p.muted }}>
                {confidencePct}% · 独立证据 {node.sourceCount} 条
              </Text>
            </View>
            <PocketProgress progress={node.confidence} color={p.ink} height={6} />
          </View>
          <Text style={{ fontSize: 11.5, lineHeight: 16, color: p.faint }}>
            召回次数只影响活跃度，不会抬高可信度；当前明确说的话始终优先于旧推断。
          </Text>
          <Text style={{ fontSize: 11.5, fontFamily: fonts.mono, color: p.faint }}>
            更新于 {relTime(node.updatedAt)}
            {node.lastRecalledAt ? ` · 上次召回 ${relTime(node.lastRecalledAt)}` : ""}
            {` · v${node.version}`}
          </Text>
        </View>

        {/* Source Quote / Scope / Falsification Notes */}
        {node.sourceQuote || node.appliesTo || node.falsifiedBy ? (
          <View style={{ gap: 6, padding: space.md, borderRadius: radius.md, backgroundColor: p.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider }}>
            {node.sourceQuote ? (
              <Text style={{ fontSize: 12.5, lineHeight: 18, color: p.muted }}>原话依据：「{node.sourceQuote}」</Text>
            ) : null}
            {node.appliesTo ? (
              <Text style={{ fontSize: 12.5, lineHeight: 18, color: p.muted }}>适用范围：{node.appliesTo}</Text>
            ) : null}
            {node.falsifiedBy ? (
              <Text style={{ fontSize: 12.5, lineHeight: 18, color: p.warn }}>冲突线索：{node.falsifiedBy}</Text>
            ) : null}
          </View>
        ) : null}

        {/* Evolution Trail (`曾觉得 → 现在觉得`) */}
        {node.evolution && node.evolution.length > 0 ? (
          <View style={{ gap: 8 }}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>记忆演化</Text>
            {node.evolution.map((ev) => (
              <View
                key={`${ev.version}:${ev.at}`}
                style={{
                  padding: space.md,
                  borderRadius: radius.md,
                  backgroundColor: p.surface2,
                  borderLeftWidth: 2.5,
                  borderLeftColor: p.primary,
                  gap: 4,
                }}
              >
                <Text style={{ fontSize: 12.5, lineHeight: 18, color: p.muted }}>
                  曾觉得「{ev.previousFact}」→ 现在觉得「{node.fact}」
                </Text>
                {ev.reason ? <Text style={{ fontSize: 12, color: p.faint }}>原因：{ev.reason}</Text> : null}
                <Text style={{ fontSize: 11, fontFamily: fonts.mono, color: p.faint }}>
                  v{ev.version} · {relTime(ev.at)}
                </Text>
              </View>
            ))}
          </View>
        ) : null}

        {/* Clickable Associative Neighbor Chips */}
        <View style={{ gap: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>
              关联记忆（{neighbors.length}）
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="添加关联"
              disabled={busy}
              onPress={() => onOpenAddLink(node)}
              style={({ pressed }) => ({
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
              <MaterialCommunityIcons name="link-variant-plus" size={14} color={p.ink} />
              <Text style={{ fontSize: 12, fontFamily: fonts.bodySemi, color: p.ink }}>添加关联</Text>
            </Pressable>
          </View>

          {visibleNeighbors.length === 0 ? (
            <Text style={{ fontSize: 12.5, color: p.faint }}>还没有建立网状关联，点右上角可手动关联其他记忆。</Text>
          ) : (
            <View style={{ gap: 8 }}>
              {visibleNeighbors.map(({ edge, neighbor, relationLabel }) => {
                const isConflict = edge.relation === "contradict";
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
                      accessibilityLabel={`跳转到${relationLabel}记忆：${neighbor.fact}`}
                      onPress={() => onJumpNeighbor(neighbor.id)}
                      style={{ flex: 1, minWidth: 0, gap: 2 }}
                    >
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <Text
                          style={{
                            fontSize: 11.5,
                            fontFamily: fonts.bodyBold,
                            color: isConflict ? p.warn : p.accentText,
                          }}
                        >
                          [{relationLabel}]
                        </Text>
                        <Text style={{ fontSize: 11, fontFamily: fonts.mono, color: p.faint }}>
                          强度 {formatMemoryScorePercent(edge.weight)}%
                        </Text>
                      </View>
                      <Text numberOfLines={2} style={{ fontSize: 13, lineHeight: 18, color: p.ink }}>
                        {neighbor.fact}
                      </Text>
                      {edge.reason ? (
                        <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.faint }}>
                          {edge.reason}
                        </Text>
                      ) : null}
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="移除这条关联"
                      hitSlop={8}
                      disabled={busy}
                      onPress={() => onUnlinkEdge(edge)}
                      style={({ pressed }) => ({
                        width: 28,
                        height: 28,
                        borderRadius: 14,
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: pressed ? p.surface3 : "transparent",
                      })}
                    >
                      <MaterialCommunityIcons name="close" size={16} color={p.faint} />
                    </Pressable>
                  </View>
                );
              })}
            </View>
          )}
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
        onSaved(res.node, res.edges.length > 0 ? `已保存并自动建立 ${res.edges.length} 条关联` : "已保存到云端记忆网");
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
        onSaved(res.node, "记忆已更新");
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

        <Field title="简短摘要（选填）">
          <Input
            value={summary}
            onChangeText={setSummary}
            maxLength={ASSISTANT_MEMORY_LIMITS.maxSummaryChars}
            placeholder="一句话概览"
          />
        </Field>

        <Field title="分类与标签（选填）" hint="多个标签用空格或逗号分隔">
          <View style={{ gap: space.sm }}>
            <Input
              value={category}
              onChangeText={setCategory}
              maxLength={ASSISTANT_MEMORY_LIMITS.maxCategoryChars}
              placeholder="分类，如：发布习惯、沟通风格"
            />
            <Input value={tagsText} onChangeText={setTagsText} placeholder="标签，如：发版 Beta 极简" />
          </View>
        </Field>

        <Field title="记忆类型">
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
          <Field title="演化说明（选填）" hint="会记录在「记忆演化」时间线里">
            <Input value={evolutionReason} onChangeText={setEvolutionReason} placeholder="为什么改了这条记忆？" />
          </Field>
        ) : null}

        <PocketCheck checked={pinned} onChange={setPinned} label="钉选为核心记忆（每次对话优先参考）" />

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
    <PocketSheet visible onDismiss={onDismiss} title="添加网状关联" maxHeight="84%">
      <View style={{ gap: space.md, paddingBottom: space.md }}>
        <Field title="关联关系">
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

        <Field title="关联说明（选填）">
          <Input value={reason} onChangeText={setReason} placeholder="例如：共同支撑发版质量门禁" />
        </Field>

        <PocketSearch value={filterText} onChangeText={setFilterText} placeholder="筛选目标记忆" />

        <View style={{ gap: 8 }}>
          {candidates.length === 0 ? (
            <Text style={{ fontSize: 12.5, color: p.faint }}>没有可添加关联的目标记忆。</Text>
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
                    <Text numberOfLines={2} style={{ fontSize: 13.5, lineHeight: 19, color: p.ink }}>
                      {target.fact}
                    </Text>
                    <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.faint }}>
                      {MEMORY_TEMPORAL_KIND_LABELS[target.temporalKind]}
                      {target.category ? ` · ${target.category}` : ""}
                    </Text>
                  </View>
                  {busy ? (
                    <PocketSpinner size={16} color={p.primary} />
                  ) : (
                    <MaterialCommunityIcons name="plus-circle-outline" size={20} color={p.ink} />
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
