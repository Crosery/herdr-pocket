/**
 * Mobile official server primary entry with collapsible "Advanced" self-hosted section.
 *
 * Shown only when `EXPO_PUBLIC_OFFICIAL_RELAY_URL` injects a valid non-placeholder URL:
 * - Official server login appears first with a fixed, read-only address.
 * - Self-hosted pairing (QR scan / invite link / pair code) lives under a collapsible "高级" section.
 * - Uses Pocket palette tokens (`usePalette`), vector icons, and zero emojis.
 */
import { useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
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
            <Text numberOfLines={1} style={[styles.title, { color: p.ink }]}>
              官方服务器登录
            </Text>
            <Text testID="mobile-official-fixed-address" numberOfLines={1} style={[styles.addressMono, { color: p.muted }]}>
              {officialRelayUrl}
            </Text>
          </View>
        </View>
        <Text style={[styles.subtitle, { color: p.muted }]}>
          使用官方账号一键登录并接入设备，端到端加密密钥仅保留在本机。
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
          accessibilityLabel="高级：使用自托管服务器"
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
            使用自托管服务器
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
    gap: 2,
  },
  title: {
    fontFamily: fonts.bodyBold,
    fontSize: 15.5,
  },
  addressMono: {
    fontFamily: fonts.mono,
    fontSize: 12,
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
