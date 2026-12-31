/**
 * Compact mobile Settings card letting already-bound or self-hosted users switch to the
 * Atmamis Official Hong Kong server in 1 tap (or manage their official account when already connected).
 *
 * Renders nothing when no valid official relay URL is injected for this build.
 * Strictly themed via `usePalette()`, zero emojis, zero retired copy.
 */
import { memo, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { OFFICIAL_RELAY_DISPLAY_NAME, OFFICIAL_RELAY_REGION_BADGE } from "@herdr-pocket/protocol";
import { getMobileOfficialRelayUrl, isUsingMobileOfficialRelay } from "../lib/mobileOfficialRelay";
import type { MobileOfficialAuthStorage } from "../lib/mobileOfficialAuth";
import { useSettings } from "../lib/store";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";
import { MobileOfficialServerCard } from "./MobileOfficialServerCard";

export interface MobileOfficialServerSwitchCardProps {
  officialRelayUrl?: string | null;
  defaultExpanded?: boolean;
  onSwitched?: () => void;
  fetchImpl?: typeof fetch;
  storage?: MobileOfficialAuthStorage;
  probeDebounceMs?: number;
}

export const MobileOfficialServerSwitchCard = memo(function MobileOfficialServerSwitchCard({
  officialRelayUrl,
  defaultExpanded = false,
  onSwitched,
  fetchImpl,
  storage,
  probeDebounceMs,
}: MobileOfficialServerSwitchCardProps) {
  const p = usePalette();
  const currentServer = useSettings((s) => s.server);
  const targetUrl = getMobileOfficialRelayUrl(officialRelayUrl);
  const [expanded, setExpanded] = useState(defaultExpanded);

  if (!targetUrl) return null;

  const usingOfficial = isUsingMobileOfficialRelay(currentServer, targetUrl);
  const actionLabel = expanded
    ? "收起"
    : usingOfficial
      ? "管理官方账号"
      : "一键切用官方香港服务器";

  return (
    <View
      testID="mobile-official-switch-card"
      style={[
        styles.card,
        {
          backgroundColor: p.surface,
          borderColor: usingOfficial ? p.divider : p.primary,
        },
      ]}
    >
      <View style={styles.topRow}>
        <View style={[styles.iconBox, { backgroundColor: p.accentContainer, borderColor: p.accentBorder }]}>
          <MaterialCommunityIcons
            name={usingOfficial ? "cloud-check-outline" : "cloud-outline"}
            size={18}
            color={p.accentText}
          />
        </View>
        <View style={styles.textCol}>
          <View style={styles.titleRow}>
            <Text numberOfLines={1} style={[styles.title, { color: p.ink }]}>
              {OFFICIAL_RELAY_DISPLAY_NAME}
            </Text>
            <View
              style={[
                styles.badge,
                {
                  backgroundColor: usingOfficial ? p.mintContainer : p.accentContainer,
                  borderColor: usingOfficial ? p.mint : p.accentBorder,
                },
              ]}
            >
              <Text style={[styles.badgeText, { color: usingOfficial ? p.mint : p.accentText }]}>
                {usingOfficial ? "已接入" : OFFICIAL_RELAY_REGION_BADGE}
              </Text>
            </View>
          </View>
          <Text numberOfLines={2} style={[styles.desc, { color: p.muted }]}>
            {usingOfficial
              ? "当前已连接官方香港高速节点，可展开生成电脑配对码或管理登录账号。"
              : "已绑定自建或演示账号也可通过 GitHub / Google 登录一键切用，无需先退出。"}
          </Text>
        </View>
      </View>

      <Pressable
        testID="mobile-settings-switch-official-btn"
        accessibilityRole="button"
        accessibilityLabel={actionLabel}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((prev) => !prev)}
        style={({ pressed }) => [
          styles.toggleBtn,
          {
            backgroundColor: pressed ? p.surface3 : usingOfficial ? p.surface2 : p.accentContainer,
            borderColor: usingOfficial ? p.divider : p.primary,
          },
        ]}
      >
        <MaterialCommunityIcons
          name={expanded ? "chevron-up" : usingOfficial ? "account-cog-outline" : "swap-horizontal"}
          size={15}
          color={usingOfficial ? p.ink : p.accentText}
        />
        <Text
          style={[
            styles.toggleLabel,
            { color: usingOfficial ? p.ink : p.accentText },
          ]}
        >
          {actionLabel}
        </Text>
      </Pressable>

      {expanded ? (
        <View testID="mobile-official-switch-body" style={{ paddingTop: space.xs }}>
          <MobileOfficialServerCard
            serverUrl={targetUrl}
            embedded
            fetchImpl={fetchImpl}
            storage={storage}
            probeDebounceMs={probeDebounceMs}
            onSignedIn={(_session, enrolled) => {
              if (enrolled) onSwitched?.();
            }}
          />
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  card: {
    marginTop: space.sm,
    borderRadius: radius.card,
    borderWidth: 1,
    padding: space.md,
    gap: space.sm,
  },
  topRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: space.sm,
  },
  iconBox: {
    width: 34,
    height: 34,
    borderRadius: 11,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 2,
  },
  textCol: {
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
    fontSize: 14,
    flexShrink: 1,
  },
  badge: {
    paddingHorizontal: 7,
    paddingVertical: 1.5,
    borderRadius: radius.pill,
    borderWidth: 1,
  },
  badgeText: {
    fontFamily: fonts.bodySemi,
    fontSize: 10.5,
  },
  desc: {
    fontFamily: fonts.body,
    fontSize: 12,
    lineHeight: 17,
  },
  toggleBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    minHeight: 38,
    paddingHorizontal: 14,
    borderRadius: radius.pill,
    borderWidth: 1,
  },
  toggleLabel: {
    fontFamily: fonts.bodyBold,
    fontSize: 13,
  },
});
