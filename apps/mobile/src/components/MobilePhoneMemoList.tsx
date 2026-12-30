/**
 * Native Mobile (Android & iOS) Companion Phone Memo List & Trash surface.
 *
 * Mirrors desktop `AssistantPhoneMemoList.tsx` safety invariants:
 * - Honest cold/warm load errors with in-place Retry (never fakes an empty list when initial load failed).
 * - Unsynced unique local drafts require explicit scope-fenced inline 2-step confirmation before deletion.
 * - Recently Deleted cards expand read-only full text so same-title notes differing only at the tail are distinguishable.
 * - Permanent delete explicitly warns「永久删除这条及历史」with scope + memoId + expectedVersion fenced inline 2-step confirmation.
 */
import { memo, useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { AssistantMemoRecord, AssistantMemoSearchHit } from "@herdr-pocket/protocol";
import type { MobilePhoneSkinPalette } from "../lib/mobilePhoneSkins";
import type { MobileUnsyncedMemoDraft } from "../lib/mobilePhoneMemoStore";
import { fonts } from "../theme/tokens";

export interface ScopedMobileMemoNotice {
  scopeKey: string;
  assistantId: string;
  text: string;
  isError: boolean;
}

export interface MobilePhoneMemoListProps {
  assistantId: string;
  assistantName: string;
  scopeKey: string;
  generationUid?: string | null;
  fetchImpl?: typeof fetch;
  skin: MobilePhoneSkinPalette;
  inTrash: boolean;
  query: string;
  loaded: boolean;
  loading: boolean;
  error: string | null;
  actionNotice: ScopedMobileMemoNotice | null;
  unsyncedList: readonly MobileUnsyncedMemoDraft[];
  deletedCount: number;
  hits: readonly AssistantMemoSearchHit[];
  onBackToPhone: () => void;
  onQueryChange: (next: string) => void;
  onToggleTrash: (next: boolean) => void;
  onOpenAdvancedMemories?: (ctx?: { assistantId?: string; assistantName?: string; memoId?: string }) => void;
  onOpenEditor: (memoId: string, opts?: { createNew?: boolean }) => void;
  onRetryLoad: () => void;
  onDismissNotice: () => void;
  onDiscardDraft: (draft: MobileUnsyncedMemoDraft) => Promise<void>;
  onRestoreDeleted: (memo: AssistantMemoRecord) => Promise<void>;
  onPurgeDeleted: (memo: AssistantMemoRecord, expectedVersion: number) => Promise<void>;
  onLoadArchived?: () => Promise<{ ok: true; memos: AssistantMemoRecord[] } | { ok: false; error: string }>;
  onCopyArchived?: (memo: AssistantMemoRecord) => Promise<{ ok: true; memo: AssistantMemoRecord } | { ok: false; error: string }>;
}

type PendingConfirm =
  | { kind: "draft"; scopeKey: string; assistantId: string; targetId: string }
  | { kind: "purge"; scopeKey: string; assistantId: string; memoId: string; expectedVersion: number };

export const MobilePhoneMemoList = memo(function MobilePhoneMemoList({
  assistantId,
  assistantName,
  scopeKey,
  generationUid,
  fetchImpl,
  skin,
  inTrash,
  query,
  loaded,
  loading,
  error,
  actionNotice,
  unsyncedList,
  deletedCount,
  hits,
  onBackToPhone,
  onQueryChange,
  onToggleTrash,
  onOpenAdvancedMemories,
  onOpenEditor,
  onRetryLoad,
  onDismissNotice,
  onDiscardDraft,
  onRestoreDeleted,
  onPurgeDeleted,
  onLoadArchived,
  onCopyArchived,
}: MobilePhoneMemoListProps) {
  const [expandedTrashId, setExpandedTrashId] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archiveLoading, setArchiveLoading] = useState(false);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const [archivedMemos, setArchivedMemos] = useState<AssistantMemoRecord[]>([]);
  const [archiveNotice, setArchiveNotice] = useState<string | null>(null);
  const [copyingArchiveIds, setCopyingArchiveIds] = useState<Record<string, boolean>>({});
  const busyPurgeRef = useRef<string | null>(null);
  const archiveReqSeqRef = useRef(0);
  const copyScopeSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; archiveReqSeqRef.current += 1; copyScopeSeqRef.current += 1; };
  }, []);

  useEffect(() => {
    archiveReqSeqRef.current += 1;
    copyScopeSeqRef.current += 1;
    setPendingConfirm(null);
    setExpandedTrashId(null);
    setArchiveOpen(false);
    setArchiveLoading(false);
    setArchiveError(null);
    setArchiveNotice(null);
    setArchivedMemos([]);
    setCopyingArchiveIds({});
  }, [assistantId, scopeKey, inTrash]);

  const closeArchive = () => {
    archiveReqSeqRef.current += 1;
    setArchiveOpen(false);
    setArchiveLoading(false);
    setArchivedMemos([]);
  };

  const handleToggleArchive = () => {
    if (archiveOpen) { closeArchive(); return; }
    if (!onLoadArchived) return;
    const reqSeq = ++archiveReqSeqRef.current;
    setArchiveOpen(true); setArchiveLoading(true); setArchiveError(null); setArchiveNotice(null); setArchivedMemos([]);
    void onLoadArchived().then((res) => {
      if (!mountedRef.current || archiveReqSeqRef.current !== reqSeq) return;
      setArchiveLoading(false);
      if (res.ok) setArchivedMemos(res.memos);
      else setArchiveError(res.error);
    });
  };

  const handleCopyArchived = async (memo: AssistantMemoRecord) => {
    if (copyingArchiveIds[memo.id] || !onCopyArchived) return;
    const opScopeSeq = copyScopeSeqRef.current;
    const opArchiveSeq = archiveReqSeqRef.current;
    setCopyingArchiveIds((prev) => ({ ...prev, [memo.id]: true }));
    setArchiveNotice(null);
    try {
      const res = await onCopyArchived(memo);
      if (!mountedRef.current || copyScopeSeqRef.current !== opScopeSeq || archiveReqSeqRef.current !== opArchiveSeq) return;
      setArchiveNotice(res.ok ? "已复制到当前备忘录，复制后助理也不会自动使用这条（已关闭 AI 参考）" : res.error);
    } finally {
      if (mountedRef.current && copyScopeSeqRef.current === opScopeSeq) {
        setCopyingArchiveIds((prev) => {
          if (!prev[memo.id]) return prev;
          const next = { ...prev };
          delete next[memo.id];
          return next;
        });
      }
    }
  };

  useEffect(() => {
    if (!pendingConfirm || pendingConfirm.kind !== "purge") return;
    const match = hits.find((h) => h.memo.id === pendingConfirm.memoId)?.memo;
    if (!match || match.version !== pendingConfirm.expectedVersion) {
      setPendingConfirm(null);
    }
  }, [hits, pendingConfirm]);

  const scopedNotice =
    actionNotice && actionNotice.scopeKey === scopeKey && actionNotice.assistantId === assistantId
      ? actionNotice
      : null;

  const coldLoadFailed = !loaded && Boolean(error);
  const suppressFakeEmpty = !inTrash && Boolean(error) && (!loaded || unsyncedList.length > 0);

  return (
    <View testID="mobile-phone-memo-tab" style={[styles.root, { backgroundColor: skin.screen }]}>
      <View style={[styles.topBar, { borderBottomColor: skin.line, backgroundColor: skin.surfaceSoft }]}>
        <Pressable testID="mobile-phone-memo-exit" accessibilityRole="button" onPress={() => { onQueryChange(""); onBackToPhone(); }} style={styles.backBtn}>
          <MaterialCommunityIcons name="arrow-left" size={16} color={skin.ink} />
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: skin.ink }}>返回</Text>
        </Pressable>
        <Text numberOfLines={1} style={{ flex: 1, fontFamily: fonts.bodyBold, fontSize: 13, color: skin.ink }}>
          {inTrash ? "最近删除" : `${assistantName} · 备忘录`}
        </Text>
        {inTrash ? (
          <Pressable onPress={() => onToggleTrash(false)} style={[styles.miniBtn, { borderColor: skin.line }]}>
            <Text style={{ fontSize: 11, color: skin.ink }}>全部</Text>
          </Pressable>
        ) : deletedCount > 0 ? (
          <Pressable testID="mobile-phone-memo-trash-btn" onPress={() => onToggleTrash(true)} style={[styles.miniBtn, { borderColor: skin.line }]}>
            <Text style={{ fontSize: 11, color: skin.muted }}>最近删除 ({deletedCount})</Text>
          </Pressable>
        ) : null}
        {!inTrash && assistantId !== "main" ? (
          <Pressable testID="mobile-phone-memo-archive-toggle" accessibilityRole="button" onPress={handleToggleArchive} style={[styles.miniBtn, { borderColor: skin.line }]}>
            <Text style={{ fontSize: 11, color: archiveOpen ? skin.ink : skin.muted }}>以前的备忘录</Text>
          </Pressable>
        ) : null}
        {!inTrash && onOpenAdvancedMemories ? (
          <Pressable testID="mobile-phone-memo-open-mesh-list" accessibilityRole="button" accessibilityLabel="查看助理记忆" onPress={() => onOpenAdvancedMemories({ assistantId, assistantName })} style={[styles.miniBtn, { borderColor: skin.line, flexDirection: "row", alignItems: "center", gap: 3 }]}>
            <MaterialCommunityIcons name="brain" size={13} color={skin.muted} />
            <Text style={{ fontSize: 11, color: skin.muted }}>助理记忆</Text>
          </Pressable>
        ) : null}
      </View>

      <View style={[styles.searchRow, { borderBottomColor: skin.line }]}>
        <MaterialCommunityIcons name="magnify" size={16} color={skin.muted} />
        <TextInput
          testID="mobile-phone-memo-search"
          value={query}
          onChangeText={onQueryChange}
          placeholder="搜索备忘录原文…"
          placeholderTextColor={skin.muted}
          style={{ flex: 1, fontSize: 13, color: skin.ink, paddingVertical: 4 }}
        />
      </View>

      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 10, gap: 8, paddingBottom: 24 }}>
        {!inTrash && archiveOpen && assistantId !== "main" ? (
          <View testID="mobile-phone-memo-archive-panel" style={[styles.card, { borderColor: skin.line, backgroundColor: skin.surfaceSoft }]}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: skin.ink }}>以前的备忘录（只读）</Text>
              <Pressable onPress={closeArchive} style={[styles.miniBtn, { borderColor: skin.line }]}>
                <Text style={{ fontSize: 11, color: skin.muted }}>收起</Text>
              </Pressable>
            </View>
            <Text style={{ fontSize: 11, color: skin.muted }}>以前的备忘录仅可查看；复制后，助理也不会自动使用这条。</Text>
            {archiveNotice ? <Text testID="mobile-phone-memo-archive-notice" style={{ fontSize: 11, color: skin.ink }}>{archiveNotice}</Text> : null}
            {archiveLoading ? (
              <Text style={{ fontSize: 11, color: skin.muted }}>加载中…</Text>
            ) : archiveError ? (
              <Text style={{ fontSize: 11, color: skin.ink }}>{archiveError}</Text>
            ) : archivedMemos.length === 0 ? (
              <Text testID="mobile-phone-memo-archive-empty" style={{ fontSize: 11, color: skin.muted }}>暂无以前的备忘录</Text>
            ) : archivedMemos.map((item) => (
              <View key={item.id} testID={`mobile-phone-memo-archive-item-${item.id}`} style={[styles.card, { borderColor: skin.line, backgroundColor: skin.screen }]}>
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <Text numberOfLines={1} style={{ flex: 1, fontFamily: fonts.bodyBold, fontSize: 12, color: skin.ink }}>{item.title || "历史备忘录"}</Text>
                  <Pressable testID={`mobile-phone-memo-copy-archived-${item.id}`} disabled={Boolean(copyingArchiveIds[item.id])} onPress={() => void handleCopyArchived(item)} style={[styles.miniBtn, { borderColor: skin.line }]}>
                    <Text style={{ fontSize: 11, color: skin.ink }}>{copyingArchiveIds[item.id] ? "复制中…" : "复制到当前"}</Text>
                  </Pressable>
                </View>
                <Text style={{ fontSize: 11.5, color: skin.muted }}>{item.content}</Text>
              </View>
            ))}
          </View>
        ) : null}
        {error ? (
          <View testID="mobile-phone-memo-load-error" style={[styles.bannerCard, { borderColor: skin.approval, backgroundColor: skin.approvalSoft }]}>
            <Text style={{ flex: 1, fontSize: 11.5, color: skin.ink }}>{error}</Text>
            <Pressable testID="mobile-phone-memo-retry-load" accessibilityRole="button" onPress={onRetryLoad} style={[styles.miniBtn, { borderColor: skin.line }]}>
              <Text style={{ fontSize: 11, fontFamily: fonts.bodyBold, color: skin.ink }}>重试</Text>
            </Pressable>
          </View>
        ) : null}

        {scopedNotice ? (
          <View testID="mobile-phone-memo-action-notice" style={[styles.bannerCard, { borderColor: skin.line, backgroundColor: skin.surfaceSoft }]}>
            <Text style={{ flex: 1, fontSize: 11.5, color: skin.ink }}>{scopedNotice.text}</Text>
            <Pressable accessibilityLabel="关闭提示" onPress={onDismissNotice} style={[styles.miniBtn, { borderColor: skin.line }]}>
              <Text style={{ fontSize: 11, color: skin.muted }}>关闭</Text>
            </Pressable>
          </View>
        ) : null}

        {!inTrash && unsyncedList.map((draft) => {
          const isArmed =
            pendingConfirm?.kind === "draft" &&
            pendingConfirm.scopeKey === scopeKey &&
            pendingConfirm.assistantId === assistantId &&
            pendingConfirm.targetId === draft.targetId;
          const draftSub =
            draft.persistedLocally === false
              ? "存储已满 · 刷新将丢失"
              : draft.stageOnly || !draft.error
                ? "本地暂存 · 点击继续编辑"
                : draft.error;
          return (
            <View key={draft.targetId} testID={`mobile-phone-memo-draft-${draft.targetId}`} style={[styles.card, { borderColor: skin.approval, backgroundColor: skin.approvalSoft }]}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Pressable style={{ flex: 1, gap: 2 }} onPress={() => onOpenEditor(draft.targetId)}>
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: skin.ink }} numberOfLines={1}>
                    {draft.persistedLocally === false ? "未同步草稿（存储已满·刷新将丢失）" : "未同步草稿"} · {draft.content.split(/\r?\n/)[0]?.slice(0, 32) || "继续编辑"}
                  </Text>
                  <Text style={{ fontSize: 11, color: skin.muted }} numberOfLines={1}>{draftSub}</Text>
                </Pressable>
                <Pressable
                  testID={`mobile-phone-memo-discard-${draft.targetId}`}
                  accessibilityLabel="删除本地草稿"
                  onPress={() => setPendingConfirm(isArmed ? null : { kind: "draft", scopeKey, assistantId, targetId: draft.targetId })}
                  style={[styles.miniBtn, { borderColor: skin.line }]}
                >
                  <Text style={{ fontSize: 11, color: skin.muted }}>删除</Text>
                </Pressable>
              </View>
              {isArmed ? (
                <View testID={`mobile-phone-memo-discard-confirm-bar-${draft.targetId}`} style={[styles.confirmRow, { borderTopColor: skin.line }]}>
                  <Text style={{ flex: 1, fontSize: 11, color: skin.ink }}>删除这条本地未同步草稿后无法恢复</Text>
                  <Pressable testID={`mobile-phone-memo-discard-cancel-${draft.targetId}`} onPress={() => setPendingConfirm(null)} style={[styles.miniBtn, { borderColor: skin.line }]}>
                    <Text style={{ fontSize: 11, color: skin.muted }}>取消</Text>
                  </Pressable>
                  <Pressable
                    testID={`mobile-phone-memo-discard-confirm-${draft.targetId}`}
                    onPress={() => {
                      if (pendingConfirm.kind !== "draft" || pendingConfirm.scopeKey !== scopeKey || pendingConfirm.assistantId !== assistantId || pendingConfirm.targetId !== draft.targetId) return;
                      setPendingConfirm(null);
                      void onDiscardDraft(draft);
                    }}
                    style={[styles.miniBtn, { borderColor: skin.line, backgroundColor: skin.screen }]}
                  >
                    <Text style={{ fontSize: 11, fontFamily: fonts.bodyBold, color: skin.ink }}>确认删除</Text>
                  </Pressable>
                </View>
              ) : null}
            </View>
          );
        })}

        {loading && hits.length === 0 ? (
          <Text style={{ fontSize: 12, color: skin.muted, textAlign: "center", padding: 16 }}>正在同步备忘录…</Text>
        ) : hits.length === 0 ? (
          coldLoadFailed || suppressFakeEmpty ? null : (
            <Text style={{ fontSize: 12, color: skin.muted, textAlign: "center", padding: 20 }}>
              {inTrash ? "最近删除为空" : query.trim() ? "没有找到相关备忘录" : "还没有备忘录，点下方按钮随手记一条"}
            </Text>
          )
        ) : (
          hits.map(({ memo: item, title, excerpt }) => {
            const isExpanded = inTrash && expandedTrashId === item.id;
            const isPurgeArmed =
              inTrash &&
              pendingConfirm?.kind === "purge" &&
              pendingConfirm.scopeKey === scopeKey &&
              pendingConfirm.assistantId === assistantId &&
              pendingConfirm.memoId === item.id &&
              pendingConfirm.expectedVersion === item.version;
            return (
              <View key={item.id} testID={`mobile-phone-memo-row-${item.id}`} style={[styles.card, { borderColor: skin.line, backgroundColor: skin.surfaceSoft }]}>
                <Pressable
                  testID={inTrash ? `mobile-phone-memo-trash-toggle-body-${item.id}` : `mobile-phone-memo-open-${item.id}`}
                  accessibilityRole="button"
                  accessibilityState={inTrash ? { expanded: isExpanded } : undefined}
                  onPress={() => {
                    if (inTrash) setExpandedTrashId((prev) => (prev === item.id ? null : item.id));
                    else onOpenEditor(item.id);
                  }}
                  style={{ gap: 4 }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                    <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 4 }}>
                      {item.pinned ? <MaterialCommunityIcons name="pin" size={12} color={skin.online} /> : null}
                      <Text numberOfLines={1} style={{ flex: 1, fontFamily: fonts.bodyBold, fontSize: 13, color: skin.ink }}>{title}</Text>
                    </View>
                    {item.aiReferenceEnabled ? <Text style={{ fontSize: 10, color: skin.online, fontFamily: fonts.bodyBold }}>助理可参考</Text> : null}
                  </View>
                  {inTrash && isExpanded ? (
                    <View testID={`mobile-phone-memo-trash-body-${item.id}`} style={{ paddingTop: 4, borderTopWidth: 1, borderTopColor: skin.line, gap: 4 }}>
                      <Text style={{ fontSize: 12.5, lineHeight: 19, color: skin.ink }}>{item.content}</Text>
                      <Text style={{ fontSize: 10.5, color: skin.muted }}>
                        只读预览 · v{item.version}{item.previousVersions.length > 0 ? ` · 含 ${item.previousVersions.length} 条历史版本` : ""}
                      </Text>
                    </View>
                  ) : excerpt && excerpt !== title ? (
                    <Text numberOfLines={2} style={{ fontSize: 12, color: skin.muted }}>{excerpt}</Text>
                  ) : null}
                </Pressable>
                {inTrash ? (
                  <View style={{ gap: 6, marginTop: 4 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                      <Pressable onPress={() => setExpandedTrashId((prev) => (prev === item.id ? null : item.id))} style={[styles.miniBtn, { borderColor: skin.line }]}>
                        <Text style={{ fontSize: 11, color: skin.muted }}>{isExpanded ? "收起全文" : "查看全文"}</Text>
                      </Pressable>
                      <View style={{ flexDirection: "row", gap: 8 }}>
                        <Pressable testID={`mobile-phone-memo-restore-${item.id}`} onPress={() => void onRestoreDeleted(item)} style={[styles.miniBtn, { borderColor: skin.line }]}>
                          <Text style={{ fontSize: 11, color: skin.ink }}>恢复</Text>
                        </Pressable>
                        <Pressable
                          testID={`mobile-phone-memo-purge-${item.id}`}
                          onPress={() => {
                            if (isPurgeArmed) {
                              setPendingConfirm(null);
                            } else {
                              setExpandedTrashId(item.id);
                              setPendingConfirm({ kind: "purge", scopeKey, assistantId, memoId: item.id, expectedVersion: item.version });
                            }
                          }}
                          style={[styles.miniBtn, { borderColor: skin.line }]}
                        >
                          <Text style={{ fontSize: 11, color: skin.muted }}>彻底删除</Text>
                        </Pressable>
                      </View>
                    </View>
                    {isPurgeArmed ? (
                      <View testID={`mobile-phone-memo-purge-confirm-bar-${item.id}`} style={[styles.confirmRow, { borderTopColor: skin.line }]}>
                        <Text style={{ flex: 1, fontSize: 11, color: skin.ink }}>将永久删除这条及历史，无法恢复</Text>
                        <Pressable testID={`mobile-phone-memo-purge-cancel-${item.id}`} onPress={() => setPendingConfirm(null)} style={[styles.miniBtn, { borderColor: skin.line }]}>
                          <Text style={{ fontSize: 11, color: skin.muted }}>取消</Text>
                        </Pressable>
                        <Pressable
                          testID={`mobile-phone-memo-purge-confirm-${item.id}`}
                          onPress={async () => {
                            if (pendingConfirm.kind !== "purge" || pendingConfirm.scopeKey !== scopeKey || pendingConfirm.assistantId !== assistantId || pendingConfirm.memoId !== item.id || pendingConfirm.expectedVersion !== item.version) return;
                            const flight = `${scopeKey}\0${item.id}\0${pendingConfirm.expectedVersion}`;
                            if (busyPurgeRef.current === flight) return;
                            busyPurgeRef.current = flight;
                            const confirmedVersion = pendingConfirm.expectedVersion;
                            setPendingConfirm(null);
                            try {
                              await onPurgeDeleted(item, confirmedVersion);
                            } finally {
                              if (busyPurgeRef.current === flight) busyPurgeRef.current = null;
                            }
                          }}
                          style={[styles.miniBtn, { borderColor: skin.line, backgroundColor: skin.screen }]}
                        >
                          <Text style={{ fontSize: 11, fontFamily: fonts.bodyBold, color: skin.ink }}>确认永久删除</Text>
                        </Pressable>
                      </View>
                    ) : null}
                  </View>
                ) : null}
              </View>
            );
          })
        )}
      </ScrollView>

      {!inTrash ? (
        <View style={[styles.bottomBar, { borderTopColor: skin.line, backgroundColor: skin.surfaceSoft }]}>
          <Pressable testID="mobile-phone-memo-create" accessibilityRole="button" onPress={() => onOpenEditor("new", { createNew: true })} style={[styles.createBtn, { backgroundColor: skin.online }]}>
            <MaterialCommunityIcons name="plus" size={16} color={skin.bubbleAsstInk} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: skin.bubbleAsstInk }}>新建备忘录</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  root: { flex: 1 },
  topBar: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, paddingVertical: 8, borderBottomWidth: 1 },
  backBtn: { flexDirection: "row", alignItems: "center", gap: 3, paddingVertical: 4, paddingHorizontal: 6 },
  searchRow: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 12, paddingVertical: 6, borderBottomWidth: 1 },
  bannerCard: { flexDirection: "row", alignItems: "center", gap: 8, padding: 9, borderRadius: 10, borderWidth: 1 },
  card: { padding: 10, borderRadius: 11, borderWidth: 1, gap: 4 },
  confirmRow: { flexDirection: "row", alignItems: "center", gap: 6, paddingTop: 6, borderTopWidth: 1 },
  miniBtn: { paddingHorizontal: 8, paddingVertical: 4, borderRadius: 7, borderWidth: 1 },
  bottomBar: { padding: 10, borderTopWidth: 1 },
  createBtn: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, paddingVertical: 10, borderRadius: 11 },
});
