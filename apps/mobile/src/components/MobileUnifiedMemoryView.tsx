/**
 * Mobile Unified Dual-Tier Memory (= 备忘录) Explorer Component.
 *
 * - Connects to the Relay unified dual-tier memory service via `getMobileUnifiedMemoryClient()` with
 *   automatic offline / legacy-Relay fallback.
 * - Displays Tier-1 Core (always-in-prompt with token budget bar) + Tier-2 Recall,
 *   real-time debounced FTS5 search, category filters, and 1-tap Pin / Edit / Delete / Create.
 * - Zero emojis, 100% `usePalette()` and Pocket UI primitives, bidirectionally reversible
 *   with the associative graph explorer.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as RN from "react-native";
import { Platform, Pressable, RefreshControl, ScrollView, StyleSheet, TextInput, View } from "react-native";
const RnModal = (RN as { Modal?: typeof RN.Modal }).Modal;
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import {
  UNIFIED_MEMORY_CATEGORY_META,
  UNIFIED_MEMORY_CATEGORY_ORDER,
  UNIFIED_MEMORY_PHONE_FILTERS,
  matchesUnifiedMemoryFilter,
  type UnifiedMemoryCategory,
  type UnifiedMemoryFilterId,
  type UnifiedMemoryItem,
} from "@herdr-pocket/protocol";
import { getMobileUnifiedMemoryClient } from "../lib/mobileUnifiedMemoryRuntime";
import { useAssistantConfig } from "../lib/assistantConfig";
import { relTime } from "../lib/format";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";

const SEARCH_DEBOUNCE_MS = 220;

export interface MobileUnifiedMemoryViewProps {
  assistantId?: string;
  scopeBanner?: string | null;
  onSwitchToGraph: () => void;
  createNonce?: number;
}

export function MobileUnifiedMemoryView({
  assistantId = "main",
  scopeBanner,
  onSwitchToGraph,
  createNonce = 0,
}: MobileUnifiedMemoryViewProps) {
  const p = usePalette();
  const client = useMemo(() => getMobileUnifiedMemoryClient(), []);
  const items = client.useStore((s) => s.items);
  const coreBudget = client.useStore((s) => s.coreBudget);
  const serverBacked = client.useStore((s) => s.serverBacked);
  const fallbackMode = client.useStore((s) => s.fallbackMode);
  const searchHits = client.useStore((s) => s.searchHits);
  const searchQueryMs = client.useStore((s) => s.searchQueryMs);
  const searching = client.useStore((s) => s.searching);
  const loading = client.useStore((s) => s.loading);
  const scopeEpoch = useAssistantConfig((s) => s.scopeEpoch);
  const legacyMemories = useAssistantConfig((s) => s.memories);

  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<UnifiedMemoryFilterId>("all");
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ mode: "create" } | { mode: "edit"; item: UnifiedMemoryItem } | null>(null);
  const [draftContent, setDraftContent] = useState("");
  const [draftCategory, setDraftCategory] = useState<UnifiedMemoryCategory>("memo");
  const [draftPinned, setDraftPinned] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<UnifiedMemoryItem | null>(null);

  const trimmedQuery = query.trim();
  const isSearchActive = trimmedQuery.length > 0;
  const lastCreateNonceRef = useRef(createNonce);

  useEffect(() => {
    void client.load(assistantId);
  }, [assistantId, client, scopeEpoch]);

  useEffect(() => {
    if (!serverBacked && legacyMemories) {
      client.syncFromLegacy(assistantId);
    }
  }, [assistantId, client, legacyMemories, serverBacked]);

  useEffect(() => {
    if (createNonce > lastCreateNonceRef.current) {
      lastCreateNonceRef.current = createNonce;
      setDraftContent("");
      setDraftCategory("memo");
      setDraftPinned(false);
      setEditing({ mode: "create" });
    }
  }, [createNonce]);

  useEffect(() => {
    if (!trimmedQuery) {
      client.clearSearch();
      return;
    }
    const timer = setTimeout(() => {
      void client.search(assistantId, trimmedQuery, category);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [assistantId, category, client, trimmedQuery]);

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    void client
      .load(assistantId)
      .then(() => (trimmedQuery ? client.search(assistantId, trimmedQuery, category) : undefined))
      .finally(() => setRefreshing(false));
  }, [assistantId, category, client, trimmedQuery]);

  const openEditor = useCallback((item: UnifiedMemoryItem | null) => {
    if (item) {
      setDraftContent(item.content);
      setDraftCategory(item.category);
      setDraftPinned(item.pinned);
      setEditing({ mode: "edit", item });
    } else {
      setDraftContent("");
      setDraftCategory("memo");
      setDraftPinned(false);
      setEditing({ mode: "create" });
    }
  }, []);

  const handleSave = useCallback(async () => {
    const clean = draftContent.trim();
    if (!clean || busy || !editing) return;
    setBusy(true);
    try {
      if (editing.mode === "create") {
        await client.createItem(assistantId, {
          content: clean,
          category: draftCategory,
          pinned: draftPinned,
        });
        setToast("已保存记忆");
      } else {
        await client.updateItem(assistantId, editing.item, {
          content: clean,
          category: draftCategory,
          pinned: draftPinned,
        });
        setToast("已更新记忆");
      }
      setEditing(null);
      if (trimmedQuery) void client.search(assistantId, trimmedQuery, category);
    } catch (err) {
      setToast(err instanceof Error ? err.message : "保存失败");
    } finally {
      setBusy(false);
    }
  }, [assistantId, busy, category, client, draftCategory, draftContent, draftPinned, editing, trimmedQuery]);

  const handleTogglePin = useCallback(
    async (item: UnifiedMemoryItem) => {
      if (busy) return;
      setBusy(true);
      try {
        await client.updateItem(assistantId, item, { pinned: !item.pinned });
        Haptics.selectionAsync().catch(() => undefined);
        setToast(item.pinned ? "已取消置顶" : "已置顶至常驻核心");
      } catch (err) {
        setToast(err instanceof Error ? err.message : "操作失败");
      } finally {
        setBusy(false);
      }
    },
    [assistantId, busy, client],
  );

  const handleDelete = useCallback(async () => {
    if (!confirmDelete || busy) return;
    const target = confirmDelete;
    setConfirmDelete(null);
    setBusy(true);
    try {
      await client.deleteItem(assistantId, target);
      setToast("已删除记忆");
    } catch (err) {
      setToast(err instanceof Error ? err.message : "删除失败");
    } finally {
      setBusy(false);
    }
  }, [assistantId, busy, client, confirmDelete]);

  const displayedItems = useMemo(() => {
    const source = isSearchActive ? (searchHits ?? []) : items;
    if (category === "all") return source;
    return source.filter((it) => matchesUnifiedMemoryFilter(it, category));
  }, [category, isSearchActive, items, searchHits]);

  const coreItems = useMemo(() => displayedItems.filter((it) => it.tier === "core"), [displayedItems]);
  const recallItems = useMemo(() => displayedItems.filter((it) => it.tier !== "core"), [displayedItems]);
  const budgetRatio = Math.min(1, Math.max(0, coreBudget.budgetTokens > 0 ? coreBudget.usedTokens / coreBudget.budgetTokens : 0));

  const renderCard = (item: UnifiedMemoryItem) => {
    const meta = UNIFIED_MEMORY_CATEGORY_META[item.category];
    return (
      <View
        key={item.id}
        testID={`unified-memory-row-${item.id}`}
        style={{
          backgroundColor: p.surface,
          borderRadius: radius.md,
          borderWidth: 1,
          borderColor: item.pinned ? p.primary : p.divider,
          padding: space.md,
          gap: 6,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <View
            style={{
              paddingHorizontal: 7,
              paddingVertical: 2,
              borderRadius: radius.pill,
              backgroundColor: item.tier === "core" ? p.accentContainer : p.surface2,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: item.tier === "core" ? p.accentBorder : p.divider,
            }}
          >
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 10.5, color: item.tier === "core" ? p.accentText : p.muted }}>
              {item.tier === "core" ? "常驻核心" : "按需检索"}
            </Text>
          </View>
          <View
            style={{
              paddingHorizontal: 7,
              paddingVertical: 2,
              borderRadius: radius.pill,
              backgroundColor: p.surface2,
            }}
          >
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 10.5, color: p.muted }}>{meta.label}</Text>
          </View>
          <View style={{ flex: 1 }} />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={item.pinned ? "取消置顶" : "置顶"}
            disabled={busy}
            onPress={() => void handleTogglePin(item)}
            hitSlop={6}
            style={{ padding: 4 }}
          >
            <MaterialCommunityIcons name={item.pinned ? "pin" : "pin-outline"} size={15} color={item.pinned ? p.primary : p.faint} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="编辑记忆"
            disabled={busy}
            onPress={() => openEditor(item)}
            hitSlop={6}
            style={{ padding: 4 }}
          >
            <MaterialCommunityIcons name="pencil-outline" size={15} color={p.muted} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="删除记忆"
            disabled={busy}
            onPress={() => setConfirmDelete(item)}
            hitSlop={6}
            style={{ padding: 4 }}
          >
            <MaterialCommunityIcons name="trash-can-outline" size={15} color={p.faint} />
          </Pressable>
        </View>

        <Text numberOfLines={2} style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>
          {item.title}
        </Text>
        {item.excerpt && item.excerpt !== item.title ? (
          <Text numberOfLines={3} style={{ fontFamily: fonts.body, fontSize: 12.5, lineHeight: 18, color: p.muted }}>
            {item.excerpt}
          </Text>
        ) : null}
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <Text numberOfLines={1} style={{ fontFamily: fonts.mono, fontSize: 11, color: p.faint }}>
            ~{item.tokenEstimate} tok · {relTime(item.updatedAt)}
          </Text>
          {item.matchedTerms && item.matchedTerms.length > 0 ? (
            <Text numberOfLines={1} style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: p.accentText }}>
              命中：{item.matchedTerms.slice(0, 3).join("、")}
            </Text>
          ) : null}
        </View>
      </View>
    );
  };

  return (
    <View style={{ flex: 1 }}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
        keyboardShouldPersistTaps="handled"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={p.primary} />}
        contentContainerStyle={{ paddingHorizontal: space.lg, paddingTop: space.md, paddingBottom: space.xxxl + 24, gap: space.md }}
      >
        {scopeBanner ? <Text style={{ fontSize: 12, color: p.muted }}>{scopeBanner}</Text> : null}

        {/* Dual-tier summary + reversible toggle to associative graph */}
        <View style={{ backgroundColor: p.surface, borderRadius: radius.card, borderWidth: 1, borderColor: p.divider, padding: space.md, gap: space.sm }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>
                双层统一记忆（常驻 {coreBudget.coreCount} · 全部 {items.length}）
              </Text>
              <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.muted }}>
                核心预算 {coreBudget.usedTokens}/{coreBudget.budgetTokens} tok ({coreBudget.usagePct}%)
                {serverBacked ? " · FTS5 实时检索" : fallbackMode === "legacy" ? " · 兼容旧服模式" : ""}
              </Text>
            </View>
            <Pressable
              testID="mobile-memory-switch-graph-btn"
              accessibilityRole="button"
              accessibilityLabel="切换到关联图谱视图"
              onPress={onSwitchToGraph}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingHorizontal: 10,
                paddingVertical: 5,
                borderRadius: radius.pill,
                backgroundColor: pressed ? p.surface3 : p.surface2,
                borderWidth: 1,
                borderColor: p.divider,
              })}
            >
              <MaterialCommunityIcons name="graph-outline" size={13.5} color={p.muted} />
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: p.ink }}>关联视图</Text>
            </Pressable>
          </View>
          <View style={{ height: 5, borderRadius: 3, backgroundColor: p.surface3, overflow: "hidden" }}>
            <View style={{ height: 5, width: `${Math.round(budgetRatio * 100)}%`, borderRadius: 3, backgroundColor: p.primary }} />
          </View>
        </View>

        {/* Real-time FTS5 search */}
        <View style={{ gap: 6 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 8, borderRadius: radius.md, backgroundColor: p.surface2, borderWidth: 1, borderColor: p.divider }}>
            <MaterialCommunityIcons name="magnify" size={18} color={p.faint} />
            <TextInput value={query} onChangeText={setQuery} placeholder="实时搜索常驻记忆与按需备忘…" placeholderTextColor={p.faint} style={{ flex: 1, minWidth: 0, color: p.ink, fontFamily: fonts.body, fontSize: 14, paddingVertical: 0 }} />
            {query ? (
              <Pressable accessibilityRole="button" accessibilityLabel="清空搜索" onPress={() => setQuery("")} hitSlop={6}>
                <MaterialCommunityIcons name="close-circle" size={16} color={p.faint} />
              </Pressable>
            ) : null}
          </View>
          {isSearchActive ? (
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 2 }}>
              <Text style={{ fontSize: 11.5, color: p.muted }}>
                {searching ? "FTS5 检索中…" : `找到 ${displayedItems.length} 条匹配记忆`}
              </Text>
              {searchQueryMs !== null && !searching ? (
                <Text style={{ fontFamily: fonts.mono, fontSize: 11, color: p.faint }}>
                  {searchQueryMs.toFixed(1)} ms
                </Text>
              ) : null}
            </View>
          ) : null}
        </View>

        {/* Category Filter Pills */}
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
          {UNIFIED_MEMORY_PHONE_FILTERS.map(([fid, label]) => {
            const active = category === fid;
            return (
              <Pressable
                key={fid}
                testID={`unified-memory-filter-${fid}`}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() => {
                  Haptics.selectionAsync().catch(() => undefined);
                  setCategory(fid);
                }}
                style={({ pressed }) => ({
                  paddingHorizontal: 11,
                  paddingVertical: 6,
                  borderRadius: radius.pill,
                  backgroundColor: active ? p.primary : pressed ? p.surface3 : p.surface2,
                  borderWidth: 1,
                  borderColor: active ? p.primary : p.divider,
                })}
              >
                <Text style={{ fontFamily: active ? fonts.bodyBold : fonts.bodySemi, fontSize: 12, color: active ? p.onPrimary : p.ink }}>
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>

        {loading && items.length === 0 ? (
          <View style={{ alignItems: "center", paddingVertical: space.xl, gap: space.sm }}>
            <MaterialCommunityIcons name="loading" size={22} color={p.primary} />
            <Text style={{ fontSize: 12.5, color: p.muted }}>正在同步双层记忆…</Text>
          </View>
        ) : displayedItems.length === 0 ? (
          <View style={{ backgroundColor: p.surface, borderRadius: radius.card, borderWidth: 1, borderColor: p.divider, padding: space.lg, alignItems: "center", gap: 6 }}>
            <MaterialCommunityIcons name="note-text-outline" size={24} color={p.faint} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>
              {isSearchActive ? "没有匹配的记忆" : "暂无记忆条目"}
            </Text>
            <Text style={{ fontSize: 12.5, color: p.muted, textAlign: "center" }}>
              {isSearchActive ? "换个关键词或切换分类试试。" : "点右上角「新建」添加常驻偏好或备忘，多端自动同步。"}
            </Text>
          </View>
        ) : (
          <View style={{ gap: space.md }}>
            {coreItems.length > 0 ? (
              <View style={{ gap: space.sm }}>
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.accentText }}>
                  常驻核心（{coreItems.length}）· 每轮对话自动携带
                </Text>
                {coreItems.map(renderCard)}
              </View>
            ) : null}
            {recallItems.length > 0 ? (
              <View style={{ gap: space.sm }}>
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.muted }}>
                  按需检索（{recallItems.length}）· 相关话题自动召回
                </Text>
                {recallItems.map(renderCard)}
              </View>
            ) : null}
          </View>
        )}
      </ScrollView>

      {/* Create / Edit Unified Memory Modal Sheet */}
      {editing !== null && RnModal ? (
      <RnModal visible transparent animationType="slide" onRequestClose={() => setEditing(null)}>
        <View style={{ flex: 1, justifyContent: "flex-end", backgroundColor: "rgba(0,0,0,0.45)" }}>
          <View style={{ backgroundColor: p.surface, borderTopLeftRadius: radius.xl, borderTopRightRadius: radius.xl, padding: space.lg, gap: space.md, maxHeight: "86%" }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 16, color: p.ink }}>{editing?.mode === "edit" ? "编辑记忆" : "新建记忆"}</Text>
              <Pressable accessibilityRole="button" accessibilityLabel="关闭" onPress={() => setEditing(null)} hitSlop={8}>
                <MaterialCommunityIcons name="close" size={20} color={p.muted} />
              </Pressable>
            </View>
            <View style={{ gap: 6 }}>
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: p.muted }}>内容</Text>
              <TextInput
                value={draftContent}
                onChangeText={setDraftContent}
                multiline
                placeholder="输入需要助理长期记住的规则、偏好、项目事实或备忘…"
                placeholderTextColor={p.faint}
                style={{ minHeight: 110, padding: space.md, borderRadius: radius.md, backgroundColor: p.surface2, borderWidth: 1, borderColor: p.divider, color: p.ink, fontFamily: fonts.body, fontSize: 14, textAlignVertical: "top" }}
              />
            </View>
            <View style={{ gap: 6 }}>
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: p.muted }}>分类</Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {UNIFIED_MEMORY_CATEGORY_ORDER.map((cid) => {
                  const selected = draftCategory === cid;
                  return (
                    <Pressable key={cid} accessibilityRole="button" accessibilityState={{ selected }} onPress={() => setDraftCategory(cid)} style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: radius.pill, backgroundColor: selected ? p.primary : p.surface2, borderWidth: 1, borderColor: selected ? p.primary : p.divider }}>
                      <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: selected ? p.onPrimary : p.ink }}>{UNIFIED_MEMORY_CATEGORY_META[cid].label}</Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
            <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: draftPinned }} onPress={() => setDraftPinned((v) => !v)} style={{ flexDirection: "row", alignItems: "center", gap: 8, padding: space.md, borderRadius: radius.md, backgroundColor: p.surface2, borderWidth: 1, borderColor: draftPinned ? p.primary : p.divider }}>
              <MaterialCommunityIcons name={draftPinned ? "checkbox-marked" : "checkbox-blank-outline"} size={18} color={draftPinned ? p.primary : p.muted} />
              <Text style={{ flex: 1, fontFamily: fonts.bodySemi, fontSize: 13, color: p.ink }}>置顶至常驻核心（优先在预算内每轮注入）</Text>
            </Pressable>
            <Pressable accessibilityRole="button" accessibilityLabel="保存记忆" disabled={!draftContent.trim() || busy} onPress={() => void handleSave()} style={({ pressed }) => ({ alignItems: "center", justifyContent: "center", paddingVertical: 12, borderRadius: radius.pill, backgroundColor: pressed ? p.primaryPressed : p.primary, opacity: !draftContent.trim() || busy ? 0.5 : 1 })}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.onPrimary }}>{busy ? "保存中…" : "保存"}</Text>
            </Pressable>
          </View>
        </View>
      </RnModal>
      ) : null}

      {confirmDelete !== null && RnModal ? (
      <RnModal visible transparent animationType="fade" onRequestClose={() => setConfirmDelete(null)}>
        <View style={{ flex: 1, justifyContent: "center", padding: space.xl, backgroundColor: "rgba(0,0,0,0.45)" }}>
          <View style={{ backgroundColor: p.surface, borderRadius: radius.card, borderWidth: 1, borderColor: p.divider, padding: space.lg, gap: space.md }}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 16, color: p.ink }}>确认删除这条记忆？</Text>
            <Text style={{ fontFamily: fonts.body, fontSize: 13.5, color: p.muted }}>{confirmDelete ? `将从双层记忆库移除「${confirmDelete.title}」。` : ""}</Text>
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
              <Pressable accessibilityRole="button" accessibilityLabel="取消" onPress={() => setConfirmDelete(null)} style={{ paddingHorizontal: 14, paddingVertical: 8, borderRadius: radius.pill, backgroundColor: p.surface2 }}>
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.ink }}>取消</Text>
              </Pressable>
              <Pressable accessibilityRole="button" accessibilityLabel="确认删除" onPress={() => void handleDelete()} style={{ paddingHorizontal: 14, paddingVertical: 8, borderRadius: radius.pill, backgroundColor: p.error }}>
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.onPrimary }}>删除</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </RnModal>
      ) : null}
      {toast ? (
        <View style={{ position: "absolute", left: space.lg, right: space.lg, bottom: space.lg, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingHorizontal: space.md, paddingVertical: 10, borderRadius: radius.md, backgroundColor: p.ink }}>
          <Text style={{ flex: 1, fontFamily: fonts.bodySemi, fontSize: 12.5, color: p.surface }}>{toast}</Text>
          <Pressable accessibilityRole="button" accessibilityLabel="关闭提示" onPress={() => setToast(null)} hitSlop={8}>
            <MaterialCommunityIcons name="close" size={16} color={p.surface} />
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}
