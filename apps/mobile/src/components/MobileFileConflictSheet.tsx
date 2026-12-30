/**
 * Safe `409` File Conflict Resolution Sheet for MobileFileViewer:
 * - Default primary action is ALWAYS safe 「返回继续编辑」 (0 reads, 0 writes, draft & expectedMtime intact).
 * - Read-only 「查看磁盘最新并对照」 fetches remote disk content strictly for side-by-side comparison
 *   without touching draft or mutating `expectedMtime`, plus 1-tap 「复制我的草稿」 backup.
 * - Both destructive paths (「放弃草稿并重新加载最新内容」 and 「强制覆盖保存」) require an explicit
 *   second-step risk confirmation and execute strictly once under single-flight locking.
 */
import { memo } from "react";
import { Modal, Pressable, ScrollView, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import {
  summarizeConflictDiff,
  type MobileFileConflictCompareTab,
  type MobileFileConflictState,
} from "../lib/mobileFileEditorState";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";

export interface MobileFileConflictSheetProps {
  title: string;
  fileName: string;
  state: MobileFileConflictState;
  draftText: string;
  onCancel: () => void;
  onSelectTab: (tab: MobileFileConflictCompareTab) => void;
  onPeekRemote: () => void;
  onCopyDraft: () => void;
  onRequestDiscardReload: () => void;
  onRequestForceOverwrite: () => void;
  onBackToOverview: () => void;
  onConfirmDiscardReload: () => void;
  onConfirmForceOverwrite: () => void;
}

export const MobileFileConflictSheet = memo(function MobileFileConflictSheet({
  title,
  fileName,
  state,
  draftText,
  onCancel,
  onSelectTab,
  onPeekRemote,
  onCopyDraft,
  onRequestDiscardReload,
  onRequestForceOverwrite,
  onBackToOverview,
  onConfirmDiscardReload,
  onConfirmForceOverwrite,
}: MobileFileConflictSheetProps) {
  const p = usePalette();
  if (!state.open) return null;

  const busy = state.committing !== null;
  const draftLineCount = draftText.split(/\r?\n/).length;
  const diff = summarizeConflictDiff(draftText, state.remoteText);
  const remoteLoaded = state.remoteText !== null;

  return (
    <Modal visible transparent animationType="fade" onRequestClose={() => { if (!busy) onCancel(); }}>
      <View
        testID="mobile-file-conflict-sheet"
        style={{
          flex: 1,
          backgroundColor: "rgba(0,0,0,0.52)",
          justifyContent: "center",
          paddingHorizontal: space.md,
          paddingVertical: space.lg,
        }}
      >
        <View
          style={{
            width: "100%",
            maxWidth: 420,
            maxHeight: "88%",
            alignSelf: "center",
            borderRadius: radius.card,
            backgroundColor: p.surface,
            borderWidth: 1,
            borderColor: p.divider,
            overflow: "hidden",
          }}
        >
          {/* Header */}
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 10,
              paddingHorizontal: space.md,
              paddingVertical: space.md,
              borderBottomWidth: 1,
              borderBottomColor: p.divider,
              backgroundColor: p.surface2,
            }}
          >
            <View
              style={{
                width: 34,
                height: 34,
                borderRadius: 10,
                backgroundColor: p.warnContainer,
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
              }}
            >
              <MaterialCommunityIcons name="file-alert-outline" size={18} color={p.warn} />
            </View>
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text style={{ color: p.ink, fontFamily: fonts.bodyBold, fontSize: 15 }}>{title}</Text>
              <Text numberOfLines={1} ellipsizeMode="middle" style={{ color: p.muted, fontFamily: fonts.mono, fontSize: 11.5 }}>
                {fileName}
              </Text>
            </View>
          </View>

          <ScrollView contentContainerStyle={{ padding: space.md, gap: space.sm }}>
            <Text style={{ color: p.muted, fontFamily: fonts.body, fontSize: 12.5, lineHeight: 18 }}>
              在你编辑期间，磁盘上的文件已被其他程序或 Agent 修改。当前草稿已完整保留，未做任何改写。
            </Text>

            {/* Draft vs Disk Latest Read-Only Comparison Box */}
            <View
              testID="mobile-conflict-compare-box"
              style={{
                borderRadius: radius.md,
                borderWidth: 1,
                borderColor: p.divider,
                backgroundColor: p.surface2,
                overflow: "hidden",
              }}
            >
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  padding: 4,
                  gap: 4,
                  borderBottomWidth: 1,
                  borderBottomColor: p.divider,
                }}
              >
                {(
                  [
                    { id: "draft" as const, label: `我的草稿 (${draftLineCount} 行)` },
                    {
                      id: "remote" as const,
                      label: remoteLoaded && diff ? `磁盘最新 (${diff.remoteLines} 行)` : "磁盘最新（只读对照）",
                    },
                  ] as const
                ).map((tab) => {
                  const active = state.activeTab === tab.id;
                  return (
                    <Pressable
                      key={tab.id}
                      testID={`mobile-conflict-tab-${tab.id}`}
                      accessibilityRole="tab"
                      accessibilityState={{ selected: active }}
                      onPress={() => {
                        onSelectTab(tab.id);
                        if (tab.id === "remote" && !remoteLoaded && !state.remoteLoading) {
                          onPeekRemote();
                        }
                      }}
                      style={{
                        flex: 1,
                        paddingVertical: 7,
                        paddingHorizontal: 8,
                        borderRadius: radius.sm,
                        backgroundColor: active ? p.surface : "transparent",
                        borderWidth: active ? 1 : 0,
                        borderColor: active ? p.divider : "transparent",
                        alignItems: "center",
                      }}
                    >
                      <Text
                        numberOfLines={1}
                        style={{
                          color: active ? p.ink : p.muted,
                          fontFamily: active ? fonts.bodyBold : fonts.bodySemi,
                          fontSize: 11.5,
                        }}
                      >
                        {tab.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              {state.activeTab === "draft" ? (
                <View style={{ padding: space.sm, gap: 8 }}>
                  <ScrollView style={{ maxHeight: 132 }} nestedScrollEnabled>
                    <Text
                      testID="mobile-conflict-draft-preview"
                      selectable
                      style={{ color: p.ink, fontFamily: fonts.mono, fontSize: 11.5, lineHeight: 17 }}
                    >
                      {draftText}
                    </Text>
                  </ScrollView>
                  <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
                    <Pressable
                      testID="mobile-conflict-copy-draft-btn"
                      accessibilityRole="button"
                      accessibilityLabel="复制当前草稿"
                      onPress={onCopyDraft}
                      style={({ pressed }) => ({
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 5,
                        paddingHorizontal: 10,
                        paddingVertical: 6,
                        borderRadius: radius.pill,
                        backgroundColor: pressed ? p.surface3 : p.surface,
                        borderWidth: 1,
                        borderColor: p.divider,
                      })}
                    >
                      <MaterialCommunityIcons
                        name={state.copiedDraft ? "check" : "content-copy"}
                        size={13}
                        color={state.copiedDraft ? p.mint : p.ink}
                      />
                      <Text style={{ color: state.copiedDraft ? p.mint : p.ink, fontFamily: fonts.bodySemi, fontSize: 11.5 }}>
                        {state.copiedDraft ? "已复制草稿" : "复制当前草稿"}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              ) : (
                <View style={{ padding: space.sm, gap: 8 }}>
                  {state.remoteLoading ? (
                    <Text testID="mobile-conflict-remote-loading" style={{ color: p.muted, fontFamily: fonts.bodySemi, fontSize: 12, paddingVertical: 12, textAlign: "center" }}>
                      正在只读读取磁盘最新内容（不会改动你的草稿）…
                    </Text>
                  ) : state.remoteError ? (
                    <View style={{ gap: 8, alignItems: "center", paddingVertical: 8 }}>
                      <Text testID="mobile-conflict-remote-error" style={{ color: p.error, fontFamily: fonts.bodySemi, fontSize: 12, textAlign: "center" }}>
                        {state.remoteError}
                      </Text>
                      <Pressable
                        testID="mobile-conflict-load-remote-btn"
                        accessibilityRole="button"
                        onPress={onPeekRemote}
                        style={{ paddingHorizontal: 12, paddingVertical: 7, borderRadius: radius.pill, backgroundColor: p.surface, borderWidth: 1, borderColor: p.divider }}
                      >
                        <Text style={{ color: p.ink, fontFamily: fonts.bodyBold, fontSize: 12 }}>重试只读读取</Text>
                      </Pressable>
                    </View>
                  ) : remoteLoaded ? (
                    <>
                      {diff ? (
                        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                          <Text testID="mobile-conflict-diff-summary" style={{ color: p.accentText, fontFamily: fonts.bodySemi, fontSize: 11 }}>
                            {diff.identical
                              ? "磁盘最新内容与你的草稿完全一致"
                              : diff.firstDiffLine
                                ? `草稿 ${diff.draftLines} 行 · 磁盘 ${diff.remoteLines} 行 · 首个差异第 ${diff.firstDiffLine} 行`
                                : `草稿 ${diff.draftLines} 行 · 磁盘 ${diff.remoteLines} 行`}
                          </Text>
                        </View>
                      ) : null}
                      <ScrollView style={{ maxHeight: 132 }} nestedScrollEnabled>
                        <Text
                          testID="mobile-conflict-remote-preview"
                          selectable
                          style={{ color: p.ink, fontFamily: fonts.mono, fontSize: 11.5, lineHeight: 17 }}
                        >
                          {state.remoteText}
                        </Text>
                      </ScrollView>
                    </>
                  ) : (
                    <View style={{ alignItems: "center", paddingVertical: 10, gap: 8 }}>
                      <Text style={{ color: p.muted, fontFamily: fonts.body, fontSize: 12, textAlign: "center" }}>
                        可只读读取磁盘最新内容对照差异，不会清空或覆盖你的草稿。
                      </Text>
                      <Pressable
                        testID="mobile-conflict-load-remote-btn"
                        accessibilityRole="button"
                        onPress={onPeekRemote}
                        style={{ paddingHorizontal: 12, paddingVertical: 7, borderRadius: radius.pill, backgroundColor: p.surface, borderWidth: 1, borderColor: p.divider }}
                      >
                        <Text style={{ color: p.ink, fontFamily: fonts.bodyBold, fontSize: 12 }}>只读加载磁盘最新内容</Text>
                      </Pressable>
                    </View>
                  )}
                </View>
              )}
            </View>

            {/* Step-2 Explicit Risk Confirmation Box OR Safe-First Overview Actions */}
            {state.phase === "confirm_discard_reload" ? (
              <View
                testID="mobile-conflict-confirm-box"
                style={{
                  padding: space.sm,
                  borderRadius: radius.md,
                  backgroundColor: p.warnContainer,
                  borderWidth: 1,
                  borderColor: p.warn,
                  gap: 8,
                }}
              >
                <Text style={{ color: p.warn, fontFamily: fonts.bodyBold, fontSize: 13 }}>
                  确认放弃当前草稿并加载最新内容？
                </Text>
                <Text style={{ color: p.warn, fontFamily: fonts.body, fontSize: 12, lineHeight: 17 }}>
                  此操作将丢弃当前所有未保存修改，并替换为磁盘上的最新文件版本。建议先复制草稿备份。
                </Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                  <Pressable
                    testID="mobile-conflict-confirm-copy-btn"
                    accessibilityRole="button"
                    disabled={busy}
                    onPress={onCopyDraft}
                    style={{ flex: 1, minWidth: 100, paddingVertical: 9, paddingHorizontal: 10, borderRadius: radius.pill, backgroundColor: p.surface, borderWidth: 1, borderColor: p.divider, alignItems: "center" }}
                  >
                    <Text style={{ color: p.ink, fontFamily: fonts.bodySemi, fontSize: 12 }}>
                      {state.copiedDraft ? "已复制草稿" : "先复制草稿"}
                    </Text>
                  </Pressable>
                  <Pressable
                    testID="mobile-conflict-confirm-back-btn"
                    accessibilityRole="button"
                    disabled={busy}
                    onPress={onBackToOverview}
                    style={{ flex: 1, minWidth: 88, paddingVertical: 9, paddingHorizontal: 10, borderRadius: radius.pill, backgroundColor: p.surface, borderWidth: 1, borderColor: p.divider, alignItems: "center" }}
                  >
                    <Text style={{ color: p.ink, fontFamily: fonts.bodySemi, fontSize: 12 }}>返回</Text>
                  </Pressable>
                </View>
                <Pressable
                  testID="mobile-conflict-confirm-reload-btn"
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={onConfirmDiscardReload}
                  style={{
                    paddingVertical: 11,
                    paddingHorizontal: 14,
                    borderRadius: radius.pill,
                    backgroundColor: p.error,
                    opacity: busy ? 0.55 : 1,
                    alignItems: "center",
                  }}
                >
                  <Text style={{ color: "#FFFFFF", fontFamily: fonts.bodyBold, fontSize: 13 }}>
                    {state.committing === "reload" ? "正在加载最新内容…" : "确认放弃草稿并加载最新"}
                  </Text>
                </Pressable>
              </View>
            ) : state.phase === "confirm_force_overwrite" ? (
              <View
                testID="mobile-conflict-confirm-box"
                style={{
                  padding: space.sm,
                  borderRadius: radius.md,
                  backgroundColor: p.errorContainer,
                  borderWidth: 1,
                  borderColor: p.error,
                  gap: 8,
                }}
              >
                <Text style={{ color: p.error, fontFamily: fonts.bodyBold, fontSize: 13 }}>
                  确认强制覆盖磁盘上的外部修改？
                </Text>
                <Text style={{ color: p.error, fontFamily: fonts.body, fontSize: 12, lineHeight: 17 }}>
                  此操作将直接用你当前的草稿覆盖磁盘上的最新版本，其他程序或 Agent 刚写入的内容将被永久覆盖且无法恢复。
                </Text>
                <View style={{ flexDirection: "row", gap: 8 }}>
                  <Pressable
                    testID="mobile-conflict-confirm-back-btn"
                    accessibilityRole="button"
                    disabled={busy}
                    onPress={onBackToOverview}
                    style={{ flex: 1, paddingVertical: 10, paddingHorizontal: 12, borderRadius: radius.pill, backgroundColor: p.surface, borderWidth: 1, borderColor: p.divider, alignItems: "center" }}
                  >
                    <Text style={{ color: p.ink, fontFamily: fonts.bodySemi, fontSize: 12.5 }}>返回</Text>
                  </Pressable>
                  <Pressable
                    testID="mobile-conflict-confirm-overwrite-btn"
                    accessibilityRole="button"
                    disabled={busy}
                    onPress={onConfirmForceOverwrite}
                    style={{
                      flex: 1.5,
                      paddingVertical: 10,
                      paddingHorizontal: 12,
                      borderRadius: radius.pill,
                      backgroundColor: p.error,
                      opacity: busy ? 0.55 : 1,
                      alignItems: "center",
                    }}
                  >
                    <Text style={{ color: "#FFFFFF", fontFamily: fonts.bodyBold, fontSize: 12.5 }}>
                      {state.committing === "overwrite" ? "正在覆盖保存…" : "确认强制覆盖保存"}
                    </Text>
                  </Pressable>
                </View>
              </View>
            ) : (
              <View testID="mobile-conflict-overview-actions" style={{ gap: 8 }}>
                {/* 1st (Safe Primary Default): Return to editor with draft & expectedMtime intact */}
                <Pressable
                  testID="mobile-conflict-cancel-btn"
                  accessibilityRole="button"
                  accessibilityLabel="返回继续编辑"
                  disabled={busy}
                  onPress={onCancel}
                  style={({ pressed }) => ({
                    paddingVertical: 11,
                    paddingHorizontal: 14,
                    borderRadius: radius.pill,
                    backgroundColor: pressed ? p.primaryPressed : p.primary,
                    alignItems: "center",
                  })}
                >
                  <Text style={{ color: p.onPrimary, fontFamily: fonts.bodyBold, fontSize: 13 }}>
                    返回继续编辑（保留草稿）
                  </Text>
                </Pressable>

                {/* 2nd (Safe Read-Only): Peek remote latest or copy draft */}
                <Pressable
                  testID="mobile-conflict-compare-btn"
                  accessibilityRole="button"
                  disabled={state.remoteLoading || busy}
                  onPress={remoteLoaded ? onCopyDraft : onPeekRemote}
                  style={({ pressed }) => ({
                    paddingVertical: 10,
                    paddingHorizontal: 14,
                    borderRadius: radius.pill,
                    backgroundColor: pressed ? p.surface3 : p.surface2,
                    borderWidth: 1,
                    borderColor: p.divider,
                    alignItems: "center",
                    opacity: state.remoteLoading ? 0.6 : 1,
                  })}
                >
                  <Text style={{ color: p.ink, fontFamily: fonts.bodySemi, fontSize: 12.5 }}>
                    {remoteLoaded
                      ? state.copiedDraft
                        ? "已复制当前草稿"
                        : "复制当前草稿"
                      : state.remoteLoading
                        ? "正在读取磁盘最新…"
                        : "只读查看磁盘最新并对照"}
                  </Text>
                </Pressable>

                {/* 3rd (Explicit step-2 confirm required): Discard draft & reload latest */}
                <Pressable
                  testID="mobile-conflict-request-reload-btn"
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={onRequestDiscardReload}
                  style={({ pressed }) => ({
                    paddingVertical: 10,
                    paddingHorizontal: 14,
                    borderRadius: radius.pill,
                    backgroundColor: pressed ? p.surface3 : p.surface,
                    borderWidth: 1,
                    borderColor: p.warn,
                    alignItems: "center",
                  })}
                >
                  <Text style={{ color: p.warn, fontFamily: fonts.bodySemi, fontSize: 12.5 }}>
                    放弃当前草稿并重新加载最新内容
                  </Text>
                </Pressable>

                {/* 4th (Bottom-most danger, explicit step-2 confirm required): Force overwrite */}
                <Pressable
                  testID="mobile-conflict-request-overwrite-btn"
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={onRequestForceOverwrite}
                  style={({ pressed }) => ({
                    paddingVertical: 10,
                    paddingHorizontal: 14,
                    borderRadius: radius.pill,
                    backgroundColor: pressed ? p.errorContainer : p.surface,
                    borderWidth: 1,
                    borderColor: p.error,
                    alignItems: "center",
                  })}
                >
                  <Text style={{ color: p.error, fontFamily: fonts.bodySemi, fontSize: 12.5 }}>
                    强制覆盖保存（覆盖外部修改）
                  </Text>
                </Pressable>
              </View>
            )}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
});
