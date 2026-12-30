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

  if (!isMain) {
    return (
      <View testID="phone-sources-zero-onboarding" style={{ gap: 10 }}>
        <View
          testID="phone-sources-accounts-section"
          style={[styles.onbCard, { backgroundColor: skin.surfaceSoft, borderColor: skin.line, borderWidth: uiAccents.borderThin }]}
        >
          <View style={styles.onbCardHead}>
            <View style={[styles.onbIconBox, { backgroundColor: skin.onlineSoft }]}>
              <MaterialCommunityIcons name="send-circle-outline" size={18} color={skin.online} />
            </View>
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: skin.ink }}>
                为「{assistantName}」接入飞书机器人
              </Text>
              <Text style={{ fontSize: 11.5, color: skin.muted, lineHeight: 16.5 }}>
                协作伙伴可绑定独立飞书机器人身份，不与主助理的个人渠道混用。
              </Text>
            </View>
          </View>
          <Pressable
            testID="phone-sources-add-app-btn"
            accessibilityRole="button"
            onPress={() => onOpenConnect("apps", "feishu")}
            style={({ pressed }) => [
              styles.onbPrimaryBtn,
              { backgroundColor: uiAccents.actionBg, borderColor: uiAccents.actionBorder },
              det(pressed),
            ]}
          >
            <MaterialCommunityIcons name="plus" size={15} color={uiAccents.actionInk} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: uiAccents.actionInk }}>接入飞书机器人</Text>
          </Pressable>
        </View>
        <View testID="phone-sources-feeds-section" style={[styles.emptyCard, { backgroundColor: skin.surfaceSoft, borderColor: skin.line }]}>
          <MaterialCommunityIcons name="newspaper-variant-outline" size={20} color={skin.online} />
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: skin.ink }}>{assistantName}暂无专属摘要</Text>
          <Text style={{ fontSize: 11.5, color: skin.muted, textAlign: "center", lineHeight: 17 }}>
            为保护隐私，协作伙伴不会读取主助理的个人订阅与消息来源。
          </Text>
        </View>
      </View>
    );
  }

  return (
    <View testID="phone-sources-zero-onboarding" style={{ gap: 10 }}>
      <View
        testID="phone-sources-accounts-section"
        style={[styles.onbCard, { backgroundColor: skin.surfaceSoft, borderColor: skin.line, borderWidth: uiAccents.borderThin }]}
      >
        <View style={styles.onbCardHead}>
          <View style={[styles.onbIconBox, { backgroundColor: skin.onlineSoft }]}>
            <MaterialCommunityIcons name="cellphone-link" size={18} color={skin.online} />
          </View>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: skin.ink }}>接入外部应用</Text>
            <Text style={{ fontSize: 11.5, color: skin.muted, lineHeight: 16.5 }}>
              在手机内接入飞书、微信、QQ、钉钉或企业微信，消息会自动汇总。
            </Text>
          </View>
        </View>
        <View style={styles.quickChipRow}>
          {MOBILE_SOCIAL_PLATFORMS.map((spec) => (
            <Pressable
              key={spec.id}
              testID={`phone-sources-quick-platform-${spec.id}`}
              accessibilityRole="button"
              accessibilityLabel={`直接接入${spec.name}`}
              onPress={() => onOpenConnect("apps", spec.id)}
              style={({ pressed }) => [
                styles.quickChip,
                { backgroundColor: skin.screen, borderColor: skin.line, borderWidth: uiAccents.borderThin },
                det(pressed),
              ]}
            >
              <MaterialCommunityIcons name={spec.icon} size={12.5} color={skin.online} />
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: skin.ink }}>{spec.name}</Text>
            </Pressable>
          ))}
        </View>
        <Pressable
          testID="phone-sources-add-app-btn"
          accessibilityRole="button"
          onPress={() => onOpenConnect("apps", null)}
          style={({ pressed }) => [
            styles.onbPrimaryBtn,
            { backgroundColor: uiAccents.actionBg, borderColor: uiAccents.actionBorder },
            det(pressed),
          ]}
        >
          <MaterialCommunityIcons name="plus" size={15} color={uiAccents.actionInk} />
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: uiAccents.actionInk }}>接入外部应用</Text>
        </Pressable>
      </View>

      <View
        testID="phone-sources-feeds-section"
        style={[styles.onbCard, { backgroundColor: skin.surfaceSoft, borderColor: skin.line, borderWidth: uiAccents.borderThin }]}
      >
        <View style={styles.onbCardHead}>
          <View style={[styles.onbIconBox, { backgroundColor: skin.onlineSoft }]}>
            <MaterialCommunityIcons name="rss" size={18} color={skin.online} />
          </View>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: skin.ink }}>添加订阅源</Text>
            <Text style={{ fontSize: 11.5, color: skin.muted, lineHeight: 16.5 }}>
              输入 RSS / Atom 或网站地址，今日简报与更新会直接沉淀在这里。
            </Text>
          </View>
        </View>
        <Pressable
          testID="phone-sources-add-rss-btn"
          accessibilityRole="button"
          onPress={() => onOpenConnect("rss", null)}
          style={({ pressed }) => [
            styles.onbSecondaryBtn,
            { backgroundColor: skin.screen, borderColor: skin.line, borderWidth: uiAccents.borderThin },
            det(pressed),
          ]}
        >
          <MaterialCommunityIcons name="rss" size={14} color={skin.online} />
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: skin.ink }}>添加订阅源</Text>
        </Pressable>
      </View>

      {memoriesError ? (
        <View style={[styles.emptyCard, { backgroundColor: skin.surfaceSoft, borderColor: skin.line }]}>
          <Text style={{ fontSize: 11.5, color: skin.muted }}>{memoriesError}</Text>
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  onbCard: { padding: 13, borderRadius: 13, gap: 10 },
  onbCardHead: { flexDirection: "row", alignItems: "flex-start", gap: 10 },
  onbIconBox: { width: 34, height: 34, borderRadius: 10, alignItems: "center", justifyContent: "center" },
  quickChipRow: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  quickChip: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8.5, paddingVertical: 5, borderRadius: 8 },
  onbPrimaryBtn: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 5, paddingVertical: 9.5, paddingHorizontal: 12, borderRadius: 10, borderWidth: 1 },
  onbSecondaryBtn: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 5, paddingVertical: 8.5, paddingHorizontal: 12, borderRadius: 10 },
  emptyCard: { paddingVertical: 18, paddingHorizontal: 14, borderRadius: 12, borderWidth: 1.5, alignItems: "center", gap: 6 },
});
