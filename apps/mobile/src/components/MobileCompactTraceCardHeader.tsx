import { memo, useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { buildMinimalSettledSummary, classifyMinimalTraceAction, mobileTraceActionIconName } from "@herdr-pocket/protocol";
import type { Row } from "../lib/chatFold";
import {
  extractMobileTraceChips,
  formatMobileTraceDuration,
  resolveMobileGroupTitle,
} from "../lib/mobileTraceCardMeta";
import { usePalette } from "../theme/theme";
import { fonts } from "../theme/tokens";
import { PocketSpinner } from "./pocket";

export interface MobileCompactTraceCardHeaderProps {
  tools: Extract<Row, { type: "tool" }>[];
  thoughtCount: number;
  noteCount: number;
  totalEntryCount: number;
  failed: number;
  runningCount: number;
  isThinkingLive: boolean;
  activeGroup: boolean;
  open: boolean;
  thoughtPreview?: string;
  endTs?: number;
  onPress: () => void;
}

/**
 * Elevated rounded compact trace card header matching Desktop's `.ctv-t3-bar`:
 * delicate 1px border, semantic icon badge, `N 步` pill, key file/command chips,
 * right-aligned elapsed duration + chevron, and lavender/rose running accent.
 */
export const MobileCompactTraceCardHeader = memo(function MobileCompactTraceCardHeader({
  tools,
  thoughtCount,
  noteCount,
  totalEntryCount,
  failed,
  runningCount,
  isThinkingLive,
  activeGroup,
  open,
  thoughtPreview,
  endTs,
  onPress,
}: MobileCompactTraceCardHeaderProps) {
  const p = usePalette();
  const lastToolKind = tools.length > 0 ? classifyMinimalTraceAction(tools[tools.length - 1]!.call.name) : "thinking";
  const settledSummary =
    tools.length > 0
      ? buildMinimalSettledSummary(
          tools.map((t) => classifyMinimalTraceAction(t.call.name)),
          { thoughtCount, failedCount: failed },
        )
      : `思考与分析（${thoughtCount}）`;
  const stepCount = Math.max(totalEntryCount, tools.length + thoughtCount);
  const chips = useMemo(() => extractMobileTraceChips(tools, 2), [tools]);
  const durationLabel = useMemo(() => formatMobileTraceDuration(tools, endTs), [tools, endTs]);
  const cardTitle = resolveMobileGroupTitle({
    runningCount,
    isThinkingLive,
    toolCount: tools.length,
    thoughtCount,
    noteCount,
    settledSummary,
    thoughtPreview,
  });

  const isPureThinking = tools.length === 0 && thoughtCount > 0;
  const cardBorder = failed ? p.errorBorder : activeGroup ? p.lavender : open ? p.accentBorder : p.divider;
  const cardBg = failed ? p.errorContainer : p.surface;
  const icBg = failed ? p.errorContainer : activeGroup || isPureThinking ? p.lavenderContainer : p.surface2;
  const iconTone = failed ? p.error : activeGroup || isPureThinking ? p.dusk : p.muted;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      accessibilityLabel={`${cardTitle}，${stepCount} 步${durationLabel ? `，${durationLabel}` : ""}${activeGroup ? "，还在运行" : ""}，${open ? "点按收起" : "点按展开"}`}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: 7,
        paddingHorizontal: 10,
        paddingVertical: 7,
        minHeight: 36,
        borderRadius: 11,
        borderWidth: 1,
        borderColor: cardBorder,
        backgroundColor: pressed ? p.surface2 : cardBg,
        transform: [{ scale: pressed ? 0.985 : 1 }],
      })}
    >
      <View style={{ width: 20, height: 20, borderRadius: 6, backgroundColor: icBg, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
        {activeGroup ? (
          <PocketSpinner size={12} color={p.dusk} />
        ) : (
          <MaterialCommunityIcons name={mobileTraceActionIconName(lastToolKind) as never} size={13} color={iconTone} />
        )}
      </View>
      <Text numberOfLines={1} style={{ fontFamily: fonts.bodySemi, color: failed ? p.error : p.ink, fontSize: 12.5, flexShrink: 1, minWidth: 0 }}>
        {cardTitle}
      </Text>
      <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: 999, borderWidth: 1, borderColor: p.divider, backgroundColor: p.surface2, flexShrink: 0 }}>
        <Text style={{ fontSize: 10.5, fontFamily: fonts.mono, color: p.muted }}>{stepCount} 步</Text>
      </View>
      {chips.map((chip) => (
        <View key={chip.key} style={{ maxWidth: 132, paddingHorizontal: 6, paddingVertical: 1, borderRadius: 6, borderWidth: 1, borderColor: p.divider, backgroundColor: p.surface2, flexShrink: 1 }}>
          <Text numberOfLines={1} style={{ fontSize: 10.5, fontFamily: fonts.mono, color: p.muted }}>{chip.label}</Text>
        </View>
      ))}
      {failed && !open ? (
        <Text style={{ color: p.error, fontFamily: fonts.bodyBold, fontSize: 11 }}>{failed} 失败</Text>
      ) : null}
      <View style={{ marginLeft: "auto", flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 }}>
        {durationLabel ? <Text style={{ fontSize: 11, fontFamily: fonts.mono, color: p.faint }}>{durationLabel}</Text> : null}
        <MaterialCommunityIcons name={open ? "chevron-down" : "chevron-right"} size={14} color={p.faint} />
      </View>
    </Pressable>
  );
});
