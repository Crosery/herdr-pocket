import { memo } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { MobilePhoneSkinPalette } from "../lib/mobilePhoneSkins";
import type { MobilePhoneDynamicUpdate } from "../lib/mobilePhoneSources";
import { resolveTactilePressScale, triggerCommitHaptic } from "../theme/pocketMotion";
import { fonts } from "../theme/tokens";

export interface MobilePhoneUpdateDetailPaneProps {
  update: MobilePhoneDynamicUpdate;
  skin: MobilePhoneSkinPalette;
  reducedMotion: boolean;
  onBack: () => void;
}

export const MobilePhoneUpdateDetailPane = memo(function MobilePhoneUpdateDetailPane({
  update,
  skin,
  reducedMotion,
  onBack,
}: MobilePhoneUpdateDetailPaneProps) {
  return (
    <View testID="phone-update-detail" style={{ flex: 1 }}>
      <View style={[styles.subTopBar, { backgroundColor: skin.surfaceSoft, borderBottomColor: skin.frameBorder }]}>
        <Pressable
          testID="phone-update-back-btn"
          accessibilityRole="button"
          accessibilityLabel="返回消息列表"
          onPress={() => {
            triggerCommitHaptic(reducedMotion);
            onBack();
          }}
          style={({ pressed }) => [
            styles.backPill,
            {
              backgroundColor: skin.screen,
              borderColor: skin.frameBorder,
              transform: [{ scale: resolveTactilePressScale(pressed, reducedMotion, 0.96) }],
            },
          ]}
        >
          <MaterialCommunityIcons name="arrow-left" size={14} color={skin.ink} />
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11.5, color: skin.ink }}>返回消息</Text>
        </Pressable>
        <Text style={{ fontFamily: fonts.monoBold, fontSize: 10, color: skin.muted }}>
          {update.dateLabel} · {update.timeLabel}
        </Text>
      </View>

      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 12, gap: 10 }}>
        <View style={[styles.detailCard, { backgroundColor: skin.surfaceSoft, borderColor: skin.line }]}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <View style={[styles.sourceTag, { backgroundColor: skin.onlineSoft, borderColor: skin.line }]}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 10, color: skin.online }}>{update.sourceLabel}</Text>
            </View>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: skin.ink, flex: 1 }}>{update.title}</Text>
          </View>
          <Text style={{ fontSize: 13, lineHeight: 20, color: skin.ink }}>{update.body}</Text>
          {update.why ? (
            <View style={[styles.noteInset, { backgroundColor: skin.screen, borderColor: skin.line, borderLeftColor: skin.online }]}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 10.5, color: skin.online }}>来源说明</Text>
              <Text style={{ fontSize: 12, lineHeight: 18, color: skin.ink }}>{update.why}</Text>
            </View>
          ) : null}
          {update.sourceQuote ? (
            <View style={[styles.noteInset, { backgroundColor: skin.screen, borderColor: skin.line, borderLeftColor: skin.unread }]}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 10.5, color: skin.unread }}>原话摘录</Text>
              <Text style={{ fontSize: 12, lineHeight: 18, color: skin.ink }}>「{update.sourceQuote}」</Text>
            </View>
          ) : null}
        </View>
      </ScrollView>
    </View>
  );
});

const styles = StyleSheet.create({
  subTopBar: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingHorizontal: 10, paddingVertical: 8, borderBottomWidth: 1 },
  backPill: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 9, paddingVertical: 5, borderRadius: 9, borderWidth: 1 },
  detailCard: { padding: 12, borderRadius: 12, borderWidth: 1, gap: 9 },
  sourceTag: { paddingHorizontal: 6, paddingVertical: 1.5, borderRadius: 6, borderWidth: 1 },
  noteInset: { padding: 8, borderRadius: 8, borderWidth: 1, borderLeftWidth: 3, gap: 3 },
});
