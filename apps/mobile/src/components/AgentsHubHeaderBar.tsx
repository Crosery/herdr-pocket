import { memo } from "react";
import { Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { IconTile } from "../components/ui";
import { usePalette } from "../theme/theme";
import { fonts, space } from "../theme/tokens";

export interface AgentsHubHeaderBarProps {
  scopeTitle: string;
  count: number;
  compact: boolean;
  padLeft: number;
  padRight: number;
  searching: boolean;
  hasQuery: boolean;
  grouping: "space" | "status";
  showShells: boolean;
  activeSpace: string | null;
  onOpenSidebar: () => void;
  onToggleSearch: () => void;
  onToggleGrouping: () => void;
  onToggleShells: () => void;
  onCreate: () => void;
}

/**
 * Monochrome top header for the mobile Agents hub.
 * Compacts circular action buttons to 32dp (with 6dp hitSlop -> 44dp touch targets)
 * and tightens horizontal padding on narrow `<= 360pt` screens so `Agents <N>` never
 * truncates to `Agen...`.
 */
export const AgentsHubHeaderBar = memo(function AgentsHubHeaderBar({
  scopeTitle,
  count,
  compact,
  padLeft,
  padRight,
  searching,
  hasQuery,
  grouping,
  showShells,
  activeSpace,
  onOpenSidebar,
  onToggleSearch,
  onToggleGrouping,
  onToggleShells,
  onCreate,
}: AgentsHubHeaderBarProps) {
  const p = usePalette();
  const btnSize = compact ? 32 : 36;
  const iconSize = compact ? 16 : 17;
  const btnGap = compact ? 4 : 6;

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: compact ? 6 : 8,
        paddingLeft: padLeft,
        paddingRight: padRight,
        paddingTop: space.xs,
        paddingBottom: space.xs,
      }}
    >
      <IconTile icon="menu" tone="plain" size={btnSize} iconSize={iconSize} onPress={onOpenSidebar} a11y="打开侧栏：电脑和空间" />
      <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: compact ? 4 : 6 }}>
        <Text
          numberOfLines={1}
          style={{
            flexShrink: 1,
            fontFamily: fonts.bodyBold,
            fontSize: compact ? 16 : 17,
            color: p.ink,
            letterSpacing: -0.2,
          }}
        >
          {scopeTitle}
        </Text>
        <Text style={{ flexShrink: 0, fontFamily: fonts.mono, fontSize: 12, color: p.faint }}>{count}</Text>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: btnGap, flexShrink: 0 }}>
        <IconTile
          icon="search"
          tone="plain"
          size={btnSize}
          iconSize={iconSize}
          active={searching || hasQuery}
          onPress={onToggleSearch}
          a11y={searching ? "收起搜索" : "搜索 Agent 或空间"}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={grouping === "status" ? "切换为按空间分组" : "切换为按状态分组"}
          onPress={onToggleGrouping}
          hitSlop={6}
          style={({ pressed }) => ({
            width: btnSize,
            height: btnSize,
            borderRadius: btnSize / 2,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: pressed ? p.surface3 : p.surface,
            borderWidth: 1,
            borderColor: p.divider,
          })}
        >
          <MaterialCommunityIcons
            name={grouping === "status" ? "folder-outline" : "format-list-bulleted"}
            size={iconSize}
            color={p.ink}
          />
        </Pressable>
        <IconTile
          icon="terminal"
          tone="plain"
          size={btnSize}
          iconSize={iconSize}
          active={showShells}
          onPress={onToggleShells}
          a11y={showShells ? "隐藏普通终端" : "显示普通终端"}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={activeSpace ? `在空间 ${activeSpace} 新建 agent` : "新建 agent 或空间"}
          onPress={onCreate}
          hitSlop={6}
          style={({ pressed }) => ({
            width: btnSize,
            height: btnSize,
            flexShrink: 0,
            borderRadius: btnSize / 2,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: pressed ? p.primaryPressed : p.primary,
            transform: [{ scale: pressed ? 0.94 : 1 }],
          })}
        >
          <MaterialCommunityIcons name="plus" size={iconSize + 2} color={p.onPrimary} />
        </Pressable>
      </View>
    </View>
  );
});
