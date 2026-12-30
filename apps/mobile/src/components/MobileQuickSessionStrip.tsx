import { memo } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { QuickSessionItem } from "../lib/mobileQuickSessions";
import { effectiveAgentStatus, fonts, radius, space, statusColors, type Palette } from "../theme/tokens";

export interface MobileQuickSessionStripProps {
  items: readonly QuickSessionItem[];
  palette: Palette;
  padLeft: number;
  padRight: number;
  onOpen: (item: QuickSessionItem) => void;
  onLongPress?: (item: QuickSessionItem) => void;
}

/**
 * Single-row ultra-compact quick-resume strip (~34dp capsule height) rendered atop the
 * Agents list for 1-tap switching to desktop-focused, pinned, or recent sessions.
 * Zero emoji, palette-native, safe down to 320px viewports.
 */
export const MobileQuickSessionStrip = memo(function MobileQuickSessionStrip({
  items,
  palette: p,
  padLeft,
  padRight,
  onOpen,
  onLongPress,
}: MobileQuickSessionStripProps) {
  if (!items.length) return null;

  return (
    <View testID="mobile-quick-session-strip" style={{ paddingBottom: 6 }}>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          paddingLeft: padLeft,
          paddingRight: padRight,
          gap: 6,
          alignItems: "center",
        }}
      >
        {items.map((item) => {
          const st = statusColors(effectiveAgentStatus(item.agent), p);
          const isRemote = item.source === "remote";
          const isPinned = item.source === "pinned";
          return (
            <Pressable
              key={item.key}
              testID={`mobile-quick-session-${item.key}`}
              accessibilityRole="button"
              accessibilityLabel={`${item.badge}：${item.title}${item.space ? `，空间 ${item.space}` : ""}`}
              onPress={() => onOpen(item)}
              onLongPress={onLongPress ? () => onLongPress(item) : undefined}
              hitSlop={4}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                height: 34,
                maxWidth: 214,
                paddingHorizontal: 10,
                borderRadius: radius.pill,
                backgroundColor: pressed ? p.surface3 : p.surface,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: isRemote ? p.accentBorder : p.divider,
                transform: [{ scale: pressed ? 0.97 : 1 }],
              })}
            >
              <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: st.fg, flexShrink: 0 }} />
              <Text
                numberOfLines={1}
                style={{
                  flexShrink: 1,
                  minWidth: 0,
                  maxWidth: 112,
                  fontFamily: fonts.bodySemi,
                  fontSize: 12,
                  color: p.ink,
                }}
              >
                {item.title}
              </Text>
              {item.space ? (
                <Text
                  numberOfLines={1}
                  style={{
                    flexShrink: 1,
                    minWidth: 0,
                    maxWidth: 56,
                    fontFamily: fonts.body,
                    fontSize: 10.5,
                    color: p.faint,
                  }}
                >
                  · {item.space}
                </Text>
              ) : null}
              <View
                style={{
                  flexShrink: 0,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 2,
                  paddingHorizontal: 5,
                  paddingVertical: 1.5,
                  borderRadius: radius.pill,
                  backgroundColor: isRemote ? p.accentContainer : p.surface2,
                }}
              >
                {isRemote ? (
                  <MaterialCommunityIcons name="laptop" size={10.5} color={p.accentText} />
                ) : isPinned ? (
                  <MaterialCommunityIcons name="pin" size={10} color={p.accentText} />
                ) : null}
                <Text
                  style={{
                    fontFamily: fonts.bodySemi,
                    fontSize: 10,
                    lineHeight: 12,
                    color: isRemote || isPinned ? p.accentText : p.muted,
                  }}
                >
                  {item.shortBadge}
                </Text>
              </View>
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
});

export interface MobileHomeQuickResumePillProps {
  item: QuickSessionItem | null;
  palette: Palette;
  padLeft: number;
  padRight: number;
  onOpen: (item: QuickSessionItem) => void;
}

/**
 * Restrained single-row resume capsule rendered below the default Home header only when
 * an online desktop-focused or pinned session exists. Never crowds the header or avatar.
 */
export const MobileHomeQuickResumePill = memo(function MobileHomeQuickResumePill({
  item,
  palette: p,
  padLeft,
  padRight,
  onOpen,
}: MobileHomeQuickResumePillProps) {
  if (!item || !item.online) return null;
  const st = statusColors(effectiveAgentStatus(item.agent), p);
  const isRemote = item.source === "remote";

  return (
    <View style={{ paddingLeft: padLeft, paddingRight: padRight, paddingTop: 4, paddingBottom: 2 }}>
      <Pressable
        testID="mobile-home-quick-resume-pill"
        accessibilityRole="button"
        accessibilityLabel={`继续会话 ${item.title}，${item.badge}`}
        onPress={() => onOpen(item)}
        hitSlop={4}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          minHeight: 32,
          paddingHorizontal: 11,
          paddingVertical: 4,
          borderRadius: radius.pill,
          backgroundColor: pressed ? p.surface3 : p.surface,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: isRemote ? p.accentBorder : p.divider,
          transform: [{ scale: pressed ? 0.985 : 1 }],
        })}
      >
        <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: st.fg, flexShrink: 0 }} />
        <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.accentText, flexShrink: 0 }}>继续 ·</Text>
        <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontFamily: fonts.bodySemi, fontSize: 12, color: p.ink }}>
          {item.title}
        </Text>
        <Text
          numberOfLines={1}
          style={{
            flexShrink: 0,
            fontFamily: fonts.body,
            fontSize: 11,
            color: isRemote ? p.accentText : p.muted,
          }}
        >
          {item.badge}
        </Text>
        <MaterialCommunityIcons name="chevron-right" size={14} color={p.faint} />
      </Pressable>
    </View>
  );
});
