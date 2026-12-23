/**
 * Bidirectional 1-click collapsible strip for runs of >= 3 consecutive routine Tier-0
 * background notices on Mobile (1:1 parity with Desktop QuietBackgroundNoticeGroup).
 * Zero `sticky`/`absolute` positioning and zero emoji.
 */
import { memo, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { AssistantItem } from "@herdr-pocket/protocol";
import { fonts, radius, space, type Palette } from "../theme/tokens";

const SHOW_FOOTER_COLLAPSE_MIN_ITEMS = 4;
const TOGGLE_HIT_SLOP = { top: 8, bottom: 8, left: 6, right: 6 } as const;

export type MobileQuietNoticeGroupPalette = Pick<
  Palette,
  "surface2" | "surface3" | "divider" | "muted" | "faint" | "ink"
>;

export const MobileQuietBackgroundNoticeGroup = memo(function MobileQuietBackgroundNoticeGroup({
  items,
  palette: p,
  renderItem,
}: {
  items: readonly AssistantItem[];
  palette: MobileQuietNoticeGroupPalette;
  renderItem: (item: AssistantItem) => ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);

  if (items.length === 0) return null;

  if (!expanded) {
    return (
      <View
        testID="mobile-quiet-group"
        style={{ alignSelf: "stretch", alignItems: "flex-start" }}
      >
        <Pressable
          testID="mobile-quiet-group-toggle"
          accessibilityRole="button"
          accessibilityState={{ expanded: false }}
          hitSlop={TOGGLE_HIT_SLOP}
          onPress={() => setExpanded(true)}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            minHeight: 32,
            maxWidth: "100%",
            paddingHorizontal: 11,
            paddingVertical: 6,
            borderRadius: radius.pill,
            backgroundColor: pressed ? p.surface3 : p.surface2,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: p.divider,
          })}
        >
          <MaterialCommunityIcons name="history" size={14} color={p.faint} />
          <Text
            numberOfLines={1}
            style={{ flexShrink: 1, color: p.muted, fontSize: 12, fontFamily: fonts.bodySemi }}
          >
            已收起 {items.length} 条后台巡检记录 · 展开查看
          </Text>
          <MaterialCommunityIcons name="chevron-down" size={14} color={p.faint} />
        </Pressable>
      </View>
    );
  }

  return (
    <View
      testID="mobile-quiet-group"
      style={{ alignSelf: "stretch", alignItems: "flex-start", gap: space.sm }}
    >
      <Pressable
        testID="mobile-quiet-group-toggle"
        accessibilityRole="button"
        accessibilityState={{ expanded: true }}
        hitSlop={TOGGLE_HIT_SLOP}
        onPress={() => setExpanded(false)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          minHeight: 32,
          maxWidth: "100%",
          paddingHorizontal: 11,
          paddingVertical: 6,
          borderRadius: radius.pill,
          backgroundColor: pressed ? p.surface3 : p.surface2,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: p.divider,
        })}
      >
        <MaterialCommunityIcons name="history" size={14} color={p.faint} />
        <Text
          numberOfLines={1}
          style={{ flexShrink: 1, color: p.ink, fontSize: 12, fontFamily: fonts.bodySemi }}
        >
          收起 {items.length} 条后台巡检记录
        </Text>
        <MaterialCommunityIcons name="chevron-up" size={14} color={p.faint} />
      </Pressable>

      <View
        testID="mobile-quiet-group-list"
        style={{
          alignSelf: "stretch",
          paddingLeft: 10,
          borderLeftWidth: 2,
          borderLeftColor: p.divider,
          gap: space.sm,
        }}
      >
        {items.map((item) => (
          <View key={item.id} style={{ alignSelf: "stretch" }}>
            {renderItem(item)}
          </View>
        ))}
      </View>

      {items.length >= SHOW_FOOTER_COLLAPSE_MIN_ITEMS ? (
        <Pressable
          testID="mobile-quiet-group-collapse-footer"
          accessibilityRole="button"
          accessibilityState={{ expanded: true }}
          hitSlop={TOGGLE_HIT_SLOP}
          onPress={() => setExpanded(false)}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            minHeight: 30,
            paddingHorizontal: 10,
            paddingVertical: 5,
            borderRadius: radius.pill,
            backgroundColor: pressed ? p.surface3 : p.surface2,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: p.divider,
          })}
        >
          <MaterialCommunityIcons name="chevron-up" size={14} color={p.faint} />
          <Text style={{ color: p.muted, fontSize: 12, fontFamily: fonts.bodySemi }}>
            收起 {items.length} 条后台巡检记录
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
});
