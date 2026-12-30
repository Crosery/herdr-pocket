/**
 * Restrained default non-experimental mobile home header (`mobileUiV3 = false`):
 * - Left: Single calm "手机" entry pill (`mobile-default-home-phone-btn`) opening the
 *   official `MobileAssistantPhoneSheet` without forcing V3 or dropping composer drafts.
 * - Center: Compact living companion avatar ONLY when NOT in empty-chat Welcome state
 *   (eliminating double identical Xiaoyang avatars on the default home screen).
 * - Right: Plugins, Memory Mesh, and Reminders shortcuts cleanly sized for 320–390pt.
 */
import { memo, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { AssistantSegment } from "../lib/almaMobile";
import { resolveDefaultMobileHomeHeaderLayout } from "../lib/mobileHomeLayout";
import { fonts, space, type Palette } from "../theme/tokens";

export interface MobileDefaultHomeHeaderProps {
  palette: Palette;
  assistantName: string;
  segment: AssistantSegment;
  visibleSegments: ReadonlyArray<{ key: AssistantSegment; label: string; a11y: string }>;
  loaded: boolean;
  hasChatItems: boolean;
  busy: boolean;
  windowWidth: number;
  topInset: number;
  padLeft: number;
  padRight: number;
  needsYouCount: number;
  remindersCount: number;
  teaHouseEnabled: boolean;
  teaUnread: number;
  centerCompanion: ReactNode;
  onSelectSegment: (segment: AssistantSegment) => void;
  onOpenPhone: () => void;
  onOpenPlugins: () => void;
  onOpenMemories: () => void;
  onOpenReminders: () => void;
}

export const MobileDefaultHomeHeader = memo(function MobileDefaultHomeHeader({
  palette: p,
  assistantName,
  segment,
  visibleSegments,
  loaded,
  hasChatItems,
  busy,
  windowWidth,
  topInset,
  padLeft,
  padRight,
  needsYouCount,
  remindersCount,
  teaHouseEnabled,
  teaUnread,
  centerCompanion,
  onSelectSegment,
  onOpenPhone,
  onOpenPlugins,
  onOpenMemories,
  onOpenReminders,
}: MobileDefaultHomeHeaderProps) {
  const layout = resolveDefaultMobileHomeHeaderLayout({
    segment,
    loaded,
    hasChatItems,
    busy,
    windowWidth,
    padLeft,
    padRight,
  });
  const iconGlyph = layout.iconSize <= 32 ? 16 : 17;

  return (
    <View
      testID="mobile-default-home-header"
      style={{
        flexShrink: 0,
        paddingTop: topInset + space.sm,
        paddingLeft: padLeft,
        paddingRight: padRight,
        backgroundColor: p.pageTop,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: p.divider,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          minHeight: layout.rowMinHeight,
        }}
      >
        {/* Left balanced slot: restrained single Phone entry pill */}
        <View style={{ flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "flex-start" }}>
          <Pressable
            testID="mobile-default-home-phone-btn"
            accessibilityRole="button"
            accessibilityLabel={`打开${assistantName}的手机`}
            hitSlop={6}
            onPress={onOpenPhone}
            style={({ pressed }) => ({
              height: layout.iconSize,
              borderRadius: layout.iconSize / 2,
              paddingHorizontal: layout.phonePillPadH,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 4,
              backgroundColor: pressed ? p.surface3 : p.surface2,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.divider,
            })}
          >
            <MaterialCommunityIcons name="cellphone" size={iconGlyph - 1} color={p.ink} />
            <Text
              numberOfLines={1}
              style={{
                color: p.ink,
                fontSize: layout.iconSize <= 32 ? 12.5 : 13,
                fontFamily: fonts.bodySemi,
              }}
            >
              手机
            </Text>
          </Pressable>
        </View>

        {/* Center slot: living companion avatar ONLY outside empty-chat Welcome (never duplicates hero avatar) */}
        {layout.showHeaderAvatar ? (
          <View
            testID="mobile-default-home-header-avatar-slot"
            style={{ alignItems: "center", justifyContent: "center" }}
          >
            {centerCompanion}
          </View>
        ) : null}

        {/* Right balanced slot: Plugins + Memory Mesh + Reminders */}
        <View
          style={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "flex-end",
            gap: layout.rightGap,
          }}
        >
          <Pressable
            testID="mobile-assistant-plugins-btn"
            accessibilityRole="button"
            accessibilityLabel="助理插件"
            hitSlop={6}
            onPress={onOpenPlugins}
            style={({ pressed }) => ({
              width: layout.iconSize,
              height: layout.iconSize,
              borderRadius: layout.iconSize / 2,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: pressed ? p.surface3 : p.surface2,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.divider,
            })}
          >
            <MaterialCommunityIcons name="puzzle-outline" size={iconGlyph} color={p.ink} />
          </Pressable>
          <Pressable
            testID="mobile-assistant-memories-btn"
            accessibilityRole="button"
            accessibilityLabel="备忘录"
            accessibilityHint="打开随身备忘录，内含助理记忆入口"
            hitSlop={6}
            onPress={onOpenMemories}
            style={({ pressed }) => ({
              width: layout.iconSize,
              height: layout.iconSize,
              borderRadius: layout.iconSize / 2,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: pressed ? p.surface3 : p.surface2,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.divider,
            })}
          >
            <MaterialCommunityIcons name="graph-outline" size={iconGlyph} color={p.ink} />
          </Pressable>
          <View testID="mobile-assistant-reminders-btn">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`提醒，${remindersCount} 个`}
              hitSlop={6}
              onPress={onOpenReminders}
              style={({ pressed }) => ({
                width: layout.iconSize,
                height: layout.iconSize,
                borderRadius: layout.iconSize / 2,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: pressed ? p.surface3 : p.surface2,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: p.divider,
              })}
            >
              <MaterialCommunityIcons name="bell-outline" size={iconGlyph} color={p.ink} />
            </Pressable>
            {remindersCount > 0 ? (
              <View
                pointerEvents="none"
                style={{
                  position: "absolute",
                  right: 2,
                  top: 2,
                  minWidth: 16,
                  height: 16,
                  borderRadius: 8,
                  backgroundColor: p.primary,
                  alignItems: "center",
                  justifyContent: "center",
                  paddingHorizontal: 3,
                }}
              >
                <Text style={{ color: p.onPrimary, fontSize: 10, fontFamily: fonts.monoBold }}>
                  {remindersCount}
                </Text>
              </View>
            ) : null}
          </View>
        </View>
      </View>

      {/* Segment switcher: 对话 | 今日 | 日历 (plus 伙伴 when enabled) */}
      <View
        accessibilityRole="tablist"
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: teaHouseEnabled ? 18 : 24,
          marginTop: space.xs,
        }}
      >
        {visibleSegments.map((tab) => {
          const selected = segment === tab.key;
          const showNeedsDot = tab.key === "today" && needsYouCount > 0;
          const showTeaBadge = tab.key === "teahouse" && teaUnread > 0;
          return (
            <Pressable
              key={tab.key}
              accessibilityRole="tab"
              accessibilityState={{ selected }}
              accessibilityLabel={tab.a11y}
              onPress={() => onSelectSegment(tab.key)}
              hitSlop={{ top: 6, bottom: 4, left: 10, right: 10 }}
              style={{
                alignItems: "center",
                paddingHorizontal: 6,
                paddingTop: 6,
                paddingBottom: 9,
                position: "relative",
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                <Text
                  style={{
                    fontFamily: selected ? fonts.bodyBold : fonts.bodySemi,
                    fontSize: 14,
                    color: selected ? p.ink : p.muted,
                  }}
                >
                  {tab.label}
                </Text>
                {showNeedsDot ? (
                  <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: p.almaDotBlocked }} />
                ) : null}
                {showTeaBadge ? (
                  <View
                    style={{
                      minWidth: 16,
                      height: 16,
                      borderRadius: 8,
                      backgroundColor: p.primary,
                      alignItems: "center",
                      justifyContent: "center",
                      paddingHorizontal: 4,
                    }}
                  >
                    <Text style={{ color: p.onPrimary, fontSize: 10, fontFamily: fonts.monoBold }}>
                      {teaUnread > 99 ? "99+" : String(teaUnread)}
                    </Text>
                  </View>
                ) : null}
              </View>
              {selected ? (
                <View
                  style={{
                    position: "absolute",
                    left: 2,
                    right: 2,
                    bottom: 0,
                    height: 2,
                    borderRadius: 1,
                    backgroundColor: p.primary,
                  }}
                />
              ) : null}
            </Pressable>
          );
        })}
      </View>
    </View>
  );
});
