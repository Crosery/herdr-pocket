import { memo, useState } from "react";
import { Modal, Pressable, ScrollView, Text, View } from "react-native";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import {
  formatTurnDiffBadgeText,
  TURN_DIFF_MINUS_SIGN,
  type TurnDiffSummary,
} from "@herdr-pocket/protocol";
import { computeMobileTurnDiffByAnchorRow, mobileChangeKindLabel } from "../lib/mobileTurnDiff";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";

export { computeMobileTurnDiffByAnchorRow, mobileChangeKindLabel, type TurnDiffSummary };

export interface MobileTurnDiffBadgeProps {
  summary: TurnDiffSummary;
}

/**
 * Mobile `+N −M · K 文件` capsule badge and reversible modal drawer showing
 * per-file diff snippets without extra RPC calls or emoji.
 */
export const MobileTurnDiffBadge = memo(function MobileTurnDiffBadge({
  summary,
}: MobileTurnDiffBadgeProps) {
  const p = usePalette();
  const [open, setOpen] = useState(false);

  if (!summary.hasChanges) return null;
  const badgeText = formatTurnDiffBadgeText(summary);

  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`查看本轮代码改动：${badgeText}`}
        hitSlop={6}
        onPress={() => setOpen(true)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 8,
          paddingVertical: 2,
          borderRadius: radius.pill,
          backgroundColor: pressed ? p.surface3 : p.accentContainer,
          borderWidth: 1,
          borderColor: p.accentBorder,
        })}
      >
        <MaterialCommunityIcons name="file-document-edit-outline" size={11.5} color={p.accentText} />
        <Text style={{ fontFamily: fonts.monoBold, fontSize: 10.5, color: p.mint }}>+{summary.added}</Text>
        {summary.deleted > 0 ? (
          <Text style={{ fontFamily: fonts.monoBold, fontSize: 10.5, color: p.error }}>
            {TURN_DIFF_MINUS_SIGN}
            {summary.deleted}
          </Text>
        ) : null}
        <Text style={{ fontFamily: fonts.mono, fontSize: 10.5, color: p.muted }}>· {summary.fileCount} 文件</Text>
      </Pressable>

      <Modal
        visible={open}
        transparent
        animationType="slide"
        onRequestClose={() => setOpen(false)}
      >
        <View style={{ flex: 1, justifyContent: "flex-end", backgroundColor: p.scrim }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="关闭本轮改动抽屉"
            style={{ flex: 1 }}
            onPress={() => setOpen(false)}
          />
          <View
            style={{
              maxHeight: "82%",
              backgroundColor: p.surface,
              borderTopLeftRadius: radius.xl,
              borderTopRightRadius: radius.xl,
              borderTopWidth: 1,
              borderColor: p.divider,
              paddingTop: space.sm,
              paddingBottom: space.lg,
              paddingHorizontal: space.lg,
              gap: space.md,
            }}
          >
            <View
              style={{
                alignSelf: "center",
                width: 36,
                height: 4,
                borderRadius: radius.pill,
                backgroundColor: p.sheetHandle,
              }}
            />

            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 15.5, color: p.ink }}>本轮代码改动</Text>
                <Text style={{ fontFamily: fonts.mono, fontSize: 12, color: p.muted }}>{badgeText}</Text>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="返回对话"
                onPress={() => setOpen(false)}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  paddingHorizontal: 12,
                  paddingVertical: 6,
                  borderRadius: radius.pill,
                  backgroundColor: pressed ? p.surface3 : p.surface2,
                  borderWidth: 1,
                  borderColor: p.divider,
                })}
              >
                <MaterialCommunityIcons name="close" size={14} color={p.ink} />
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: p.ink }}>关闭</Text>
              </Pressable>
            </View>

            <ScrollView style={{ flexGrow: 0 }} contentContainerStyle={{ gap: space.sm, paddingBottom: space.sm }}>
              {summary.files.map((file) => (
                <View
                  key={file.path}
                  style={{
                    borderRadius: radius.sm,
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
                      justifyContent: "space-between",
                      gap: space.sm,
                      paddingHorizontal: space.md,
                      paddingVertical: space.sm,
                      borderBottomWidth: file.hunks.length > 0 ? 1 : 0,
                      borderColor: p.divider,
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
                      <View
                        style={{
                          paddingHorizontal: 6,
                          paddingVertical: 1,
                          borderRadius: radius.pill,
                          backgroundColor:
                            file.kind === "added"
                              ? p.mintContainer
                              : file.kind === "deleted"
                                ? p.errorContainer
                                : p.accentContainer,
                        }}
                      >
                        <Text
                          style={{
                            fontFamily: fonts.bodySemi,
                            fontSize: 10.5,
                            color:
                              file.kind === "added"
                                ? p.mint
                                : file.kind === "deleted"
                                  ? p.error
                                  : p.accentText,
                          }}
                        >
                          {mobileChangeKindLabel(file.kind)}
                        </Text>
                      </View>
                      <Text numberOfLines={1} style={{ fontFamily: fonts.mono, fontSize: 12, color: p.ink, flex: 1 }}>
                        {file.path}
                      </Text>
                    </View>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                      <Text style={{ fontFamily: fonts.monoBold, fontSize: 11.5, color: p.mint }}>+{file.added}</Text>
                      {file.deleted > 0 ? (
                        <Text style={{ fontFamily: fonts.monoBold, fontSize: 11.5, color: p.error }}>
                          {TURN_DIFF_MINUS_SIGN}
                          {file.deleted}
                        </Text>
                      ) : null}
                    </View>
                  </View>

                  {file.hunks.length > 0 ? (
                    <View style={{ paddingVertical: 4, backgroundColor: p.surface }}>
                      {file.hunks.slice(0, 30).map((line, idx) => {
                        const bg =
                          line.kind === "add"
                            ? p.mintContainer
                            : line.kind === "del"
                              ? p.errorContainer
                              : line.kind === "hunk"
                                ? p.surface2
                                : "transparent";
                        const fg =
                          line.kind === "add"
                            ? p.mint
                            : line.kind === "del"
                              ? p.error
                              : line.kind === "hunk"
                                ? p.muted
                                : p.ink;
                        const prefix =
                          line.kind === "add" ? "+" : line.kind === "del" ? TURN_DIFF_MINUS_SIGN : line.kind === "hunk" ? "@" : " ";
                        return (
                          <Text
                            key={`${file.path}-${idx}`}
                            numberOfLines={2}
                            style={{
                              fontFamily: fonts.mono,
                              fontSize: 11.5,
                              lineHeight: 17,
                              paddingHorizontal: space.sm,
                              backgroundColor: bg,
                              color: fg,
                            }}
                          >
                            {prefix} {line.text}
                          </Text>
                        );
                      })}
                      {file.hunks.length > 30 || file.truncatedLines > 0 ? (
                        <Text style={{ fontFamily: fonts.body, fontSize: 11, color: p.faint, paddingHorizontal: space.sm, paddingTop: 4 }}>
                          已折叠其余 {Math.max(0, file.hunks.length - 30) + file.truncatedLines} 行预览
                        </Text>
                      ) : null}
                    </View>
                  ) : null}
                </View>
              ))}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </>
  );
});
