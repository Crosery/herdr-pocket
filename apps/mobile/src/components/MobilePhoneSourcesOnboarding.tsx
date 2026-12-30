/**
 * Zero-Item Clean Onboarding View for Mobile Phone OS 「来源」 Tab.
 * Rendered when external apps, subscription sources, and updates are all empty so the
 * screen stays free of `(0)` filter pill noise and search box clutter, focusing directly
 * on 1-tap in-phone external-app & subscription setup actions.
 */
import { memo } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { SocialQrPlatform } from "@herdr-pocket/protocol";
import type { MobilePhoneUiAccents } from "../lib/mobilePhoneDefaultTheme";
import type { MobilePhoneSkinPalette } from "../lib/mobilePhoneSkins";
import type { MobilePhoneConnectMode } from "../lib/mobilePhoneSourceConnectHelpers";
import { MOBILE_SOCIAL_PLATFORMS } from "../lib/mobileSocialPlatforms";
import { resolveTactilePressScale } from "../theme/pocketMotion";
import { fonts } from "../theme/tokens";

export interface MobilePhoneSourcesOnboardingProps {
  isMain: boolean;
  assistantName: string;
  skin: MobilePhoneSkinPalette;
  uiAccents: MobilePhoneUiAccents;
  reducedMotion: boolean;
  memoriesError: string | null;
  onOpenConnect: (mode: MobilePhoneConnectMode, platform?: SocialQrPlatform | null) => void;
}

export const MobilePhoneSourcesOnboarding = memo(function MobilePhoneSourcesOnboarding({
  isMain,
  assistantName,
  skin,
  uiAccents,
  reducedMotion,
  memoriesError,
  onOpenConnect,
}: MobilePhoneSourcesOnboardingProps) {
  const det = (pressed: boolean, scale = 0.97) => ({
    transform: [{ scale: resolveTactilePressScale(pressed, reducedMotion, scale) }],
  });

  const title = { fontFamily: fonts.bodyBold, fontSize: 13, color: skin.ink };
  const note = { fontSize: 11.5, lineHeight: 17, color: skin.muted };
  return (
    <View testID="phone-sources-zero-onboarding" style={{ gap: 16, paddingHorizontal: 2 }}>
      <View testID="phone-sources-accounts-section" style={styles.section}>
        <Text style={title}>{isMain ? "连接" : assistantName + "的飞书账号"}</Text>
        <Text style={note}>
          {isMain
            ? "下方应用可扫码接入。其他服务可在接入时选择。"
            : "单独绑定飞书机器人，消息只进入这部手机。"}
        </Text>
        {isMain && (
          <View style={styles.quickChipRow}>
            {MOBILE_SOCIAL_PLATFORMS.map(spec => (
              <Pressable key={spec.id} testID={`phone-sources-quick-platform-${spec.id}`}
                accessibilityRole="button" accessibilityLabel={`直接接入${spec.name}`}
                onPress={() => onOpenConnect("apps", spec.id)}
                style={({ pressed }) => [
                  styles.quickChip,
                  { backgroundColor: pressed ? skin.onlineSoft : skin.surfaceSoft },
                  det(pressed),
                ]}>
                <MaterialCommunityIcons name={spec.icon} size={15} color={skin.online} />
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: skin.ink }}>{spec.name}</Text>
              </Pressable>
            ))}
          </View>
        )}
        <Pressable testID="phone-sources-add-app-btn" accessibilityRole="button"
          onPress={() => onOpenConnect("apps", isMain ? null : "feishu")}
          style={({ pressed }) => [
            styles.action, { backgroundColor: uiAccents.actionBg }, det(pressed),
          ]}>
          <MaterialCommunityIcons name="plus" size={16} color={uiAccents.actionInk} />
          <Text style={{ ...title, color: uiAccents.actionInk }}>
            {isMain ? "接入外部应用" : "接入飞书机器人"}
          </Text>
        </Pressable>
      </View>

      <View testID="phone-sources-feeds-section"
        style={[styles.section, { paddingTop: 14, borderTopWidth: uiAccents.borderThin, borderTopColor: skin.line }]}>
        <Text style={title}>{isMain ? "消息订阅" : "专属摘要"}</Text>
        <Text style={note}>
          {isMain ? "填写 RSS、Atom 或网站地址，在这里查看更新。" : "这里仅显示当前助理的摘要，不读取主助理的订阅。"}
        </Text>
        {isMain && (
          <Pressable testID="phone-sources-add-rss-btn" accessibilityRole="button"
            onPress={() => onOpenConnect("rss", null)}
            style={({ pressed }) => [
              styles.action, { backgroundColor: skin.onlineSoft }, det(pressed),
            ]}>
            <MaterialCommunityIcons name="rss" size={16} color={skin.online} />
            <Text style={{ ...title, color: skin.online }}>添加订阅源</Text>
          </Pressable>
        )}
        {isMain && memoriesError && <Text style={note}>{memoriesError}</Text>}
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  section: { gap: 8 },
  quickChipRow: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  quickChip: { minHeight: 40, flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 9, borderRadius: 9 },
  action: { minHeight: 44, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 5, borderRadius: 10 },
});
