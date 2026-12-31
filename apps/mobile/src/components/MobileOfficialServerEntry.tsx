/**
 * Mobile official server primary entry with restrained value statement,
 * trust indicator, and collapsible "高级 · 使用自建服务器 / 配对码" section.
 *
 * Strictly uses Pocket palette tokens (`usePalette`), vector icons, and zero emojis.
 */
import { useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { OFFICIAL_RELAY_DISPLAY_NAME, OFFICIAL_RELAY_REGION_BADGE } from "@herdr-pocket/protocol";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";

export interface MobileOfficialServerEntryProps {
  officialRelayUrl: string;
  compact?: boolean;
  defaultAdvancedOpen?: boolean;
  officialCard: ReactNode;
  selfHostedContent: ReactNode;
}

export function MobileOfficialServerEntry({
  officialRelayUrl,
  compact = false,
  defaultAdvancedOpen = false,
  officialCard,
  selfHostedContent,
}: MobileOfficialServerEntryProps) {
  const p = usePalette();
  const [advancedOpen, setAdvancedOpen] = useState(defaultAdvancedOpen);

  return (
    <View testID="mobile-official-entry-root" style={{ gap: compact ? space.md : space.lg }}>
      <View
        testID="mobile-official-entry"
        style={[
          styles.primaryCard,
          {
            padding: compact ? space.md : space.lg,
            gap: compact ? space.sm : space.md,
            backgroundColor: p.surface,
            borderColor: p.primary,
          },
        ]}
      >
        <View style={styles.headerRow}>
          <View style={[styles.iconBadge, { backgroundColor: p.accentContainer, borderColor: p.accentBorder }]}>
            <MaterialCommunityIcons name="cloud-outline" size={18} color={p.accentText} />
          </View>
          <View style={styles.headerText}>
            <View style={styles.titleRow}>
              <Text numberOfLines={1} style={[styles.title, { color: p.ink }]}>
                {OFFICIAL_RELAY_DISPLAY_NAME}
              </Text>
              <View
                testID="mobile-official-region-badge"
                style={[styles.regionBadge, { backgroundColor: p.accentContainer, borderColor: p.accentBorder }]}
              >
                <Text style={[styles.regionBadgeText, { color: p.accentText }]}>
                  {OFFICIAL_RELAY_REGION_BADGE}
                </Text>
              </View>
            </View>
            <Text testID="mobile-official-fixed-address" numberOfLines={1} style={[styles.addressMono, { color: p.muted }]}>
              {officialRelayUrl}
            </Text>
          </View>
        </View>

        <View
          testID="mobile-official-trust-line"
          style={[styles.trustStrip, { backgroundColor: p.surface2, borderColor: p.divider }]}
        >
          <MaterialCommunityIcons name="shield-check-outline" size={15} color={p.accentText} />
          <Text style={[styles.trustText, { color: p.ink }]}>
            连接官方高速节点 · 端到端加密，密钥仅留本机
          </Text>
        </View>

        <Text style={[styles.subtitle, { color: p.muted }]}>
          使用 Google 或 GitHub 一键登录，即可随时安全遥控你的电脑工作台。
        </Text>
        {officialCard}
      </View>

      <View
        testID="mobile-self-hosted-advanced"
        style={[
          styles.advancedBox,
          {
            backgroundColor: p.surface,
            borderColor: p.divider,
          },
        ]}
      >
        <Pressable
          testID="mobile-self-hosted-advanced-toggle"
          accessibilityRole="button"
          accessibilityLabel="高级：使用自建服务器"
          accessibilityState={{ expanded: advancedOpen }}
          onPress={() => setAdvancedOpen((prev) => !prev)}
          style={({ pressed }) => [
            styles.advancedToggle,
            {
              paddingHorizontal: compact ? space.md : space.lg,
              paddingVertical: space.md,
              backgroundColor: pressed ? p.surface3 : "transparent",
            },
          ]}
        >
          <MaterialCommunityIcons
            name={advancedOpen ? "chevron-down" : "chevron-right"}
            size={18}
            color={p.accentText}
          />
          <Text style={[styles.advancedTitle, { color: p.ink }]}>高级</Text>
          <Text numberOfLines={1} style={[styles.advancedHint, { color: p.muted }]}>
            使用自建服务器 / 配对码
          </Text>
        </Pressable>
        {advancedOpen ? (
          <View
            testID="mobile-self-hosted-advanced-body"
            style={{
              paddingHorizontal: compact ? space.sm : space.md,
              paddingBottom: compact ? space.sm : space.md,
            }}
          >
            {selfHostedContent}
          </View>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  primaryCard: {
    borderRadius: radius.card,
    borderWidth: 1.5,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
  },
  iconBadge: {
    width: 34,
    height: 34,
    borderRadius: 11,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  headerText: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  title: {
    fontFamily: fonts.bodyBold,
    fontSize: 15,
    flexShrink: 1,
  },
  regionBadge: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: radius.pill,
    borderWidth: 1,
  },
  regionBadgeText: {
    fontFamily: fonts.bodySemi,
    fontSize: 10.5,
  },
  addressMono: {
    fontFamily: fonts.mono,
    fontSize: 12,
  },
  trustStrip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: radius.sm,
    borderWidth: 1,
  },
  trustText: {
    flex: 1,
    fontFamily: fonts.bodySemi,
    fontSize: 12,
    lineHeight: 17,
  },
  subtitle: {
    fontFamily: fonts.body,
    fontSize: 12.5,
    lineHeight: 18,
  },
  advancedBox: {
    borderRadius: radius.card,
    borderWidth: 1,
    overflow: "hidden",
  },
  advancedToggle: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    minHeight: 46,
  },
  advancedTitle: {
    fontFamily: fonts.bodyBold,
    fontSize: 14,
  },
  advancedHint: {
    flex: 1,
    fontFamily: fonts.body,
    fontSize: 12.5,
  },
});
