import { memo } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { Device } from "@herdr-pocket/protocol";
import {
  matchesProjectSummaryItem,
  projectItemToScope,
  type ActiveSpaceScope,
  type ProjectSummaryItem,
} from "../lib/mobileProjectLocator";
import type { MobileAgentQuickFilter } from "../lib/mobileQuickSessions";
import { fonts, radius, space, type Palette } from "../theme/tokens";

export interface MobileAgentsFilterStripProps {
  palette: Palette;
  padLeft: number;
  padRight: number;
  totalCount: number;
  activeCount: number;
  blockedCount: number;
  doneCount: number;
  projectCount: number;
  activeProjectCount?: number;
  filter: MobileAgentQuickFilter;
  activeSpace: ActiveSpaceScope | null;
  activeSpaceLabel?: string | null;
  spacePills: readonly ProjectSummaryItem[];
  hosts: readonly Device[];
  hostFilter: string | null;
  onSelectFilter: (next: MobileAgentQuickFilter) => void;
  onSelectSpace: (scope: ActiveSpaceScope | null) => void;
  onSelectHost: (hostId: string | null) => void;
  onOpenProjectPicker: () => void;
}

/**
 * Single-row 1-tap horizontal filter & project/host pill strip directly below the Agents topbar:
 * - Leftmost always-visible `[项目 (N) ▾]` button (or highlighted `[项目名 (K) ✕]` when filtered)
 *   for 2-tap pinpoint navigation across 20+ projects.
 * - Direct status filters `[全部]` `[需要你]` `[仅活跃]` `[已完成]` (with mint dot) + hot project pills.
 */
export const MobileAgentsFilterStrip = memo(function MobileAgentsFilterStrip({
  palette: p,
  padLeft,
  padRight,
  totalCount,
  activeCount,
  blockedCount,
  doneCount,
  projectCount,
  activeProjectCount,
  filter,
  activeSpace,
  activeSpaceLabel,
  spacePills,
  hosts,
  hostFilter,
  onSelectFilter,
  onSelectSpace,
  onSelectHost,
  onOpenProjectPicker,
}: MobileAgentsFilterStripProps) {
  if (totalCount === 0 && !filter && !activeSpace && !hostFilter) return null;

  const activeChipLabel = activeSpaceLabel ?? activeSpace?.space ?? null;
  const isAllSelected = !filter && !activeSpace;
  const showActivePill = activeCount > 0 || filter === "active";
  const showBlockedPill = blockedCount > 0 || filter === "blocked";
  const showDonePill = doneCount > 0 || filter === "done";
  const showMultiHost = hosts.length > 1;

  const pillStyle = (selected: boolean, pressed: boolean) => ({
    height: 28,
    paddingHorizontal: 10,
    borderRadius: radius.pill,
    flexDirection: "row" as const,
    alignItems: "center" as const,
    gap: 5,
    backgroundColor: selected ? p.primary : pressed ? p.surface3 : p.surface2,
    borderWidth: selected ? 0 : StyleSheet.hairlineWidth,
    borderColor: p.divider,
  });

  return (
    <View testID="mobile-agents-filter-strip" style={{ paddingBottom: space.xs }}>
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
        {projectCount > 0 ? (
          activeSpace ? (
            <View
              style={{
                height: 28,
                borderRadius: radius.pill,
                backgroundColor: p.primary,
                flexDirection: "row",
                alignItems: "center",
                overflow: "hidden",
              }}
            >
              <Pressable
                testID="mobile-agents-project-picker-btn"
                accessibilityRole="button"
                accessibilityLabel={`当前项目 ${activeChipLabel}，点按切换项目`}
                onPress={onOpenProjectPicker}
                style={({ pressed }) => ({
                  height: 28,
                  paddingLeft: 10,
                  paddingRight: 5,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  opacity: pressed ? 0.78 : 1,
                })}
              >
                <Text numberOfLines={1} style={{ maxWidth: 164, fontFamily: fonts.bodySemi, fontSize: 12, color: p.onPrimary }}>
                  {activeChipLabel}
                </Text>
                {typeof activeProjectCount === "number" ? (
                  <Text style={{ fontFamily: fonts.mono, fontSize: 11, color: p.onPrimary }}>
                    ({activeProjectCount})
                  </Text>
                ) : null}
              </Pressable>
              <Pressable
                testID="mobile-agents-project-clear-btn"
                accessibilityRole="button"
                accessibilityLabel={`清除项目筛选 ${activeChipLabel}`}
                onPress={() => onSelectSpace(null)}
                hitSlop={4}
                style={({ pressed }) => ({
                  height: 28,
                  paddingLeft: 4,
                  paddingRight: 8,
                  justifyContent: "center",
                  opacity: pressed ? 0.65 : 1,
                })}
              >
                <MaterialCommunityIcons name="close" size={13} color={p.onPrimary} />
              </Pressable>
            </View>
          ) : (
            <Pressable
              testID="mobile-agents-project-picker-btn"
              accessibilityRole="button"
              accessibilityLabel={`按项目筛选，共 ${projectCount} 个项目`}
              onPress={onOpenProjectPicker}
              style={({ pressed }) => ({
                height: 28,
                paddingHorizontal: 10,
                borderRadius: radius.pill,
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                backgroundColor: pressed ? p.surface3 : p.surface,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: p.accentBorder,
              })}
            >
              <MaterialCommunityIcons name="folder-outline" size={13} color={p.accentText} />
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.ink }}>
                项目
              </Text>
              <Text style={{ fontFamily: fonts.mono, fontSize: 11, color: p.accentText }}>
                ({projectCount})
              </Text>
              <MaterialCommunityIcons name="chevron-down" size={13} color={p.muted} />
            </Pressable>
          )
        ) : null}

        <Pressable
          testID="mobile-agents-filter-all"
          accessibilityRole="button"
          accessibilityState={{ selected: isAllSelected }}
          accessibilityLabel={`全部会话 ${totalCount} 个`}
          onPress={() => {
            onSelectFilter(null);
            onSelectSpace(null);
          }}
          style={({ pressed }) => pillStyle(isAllSelected, pressed)}
        >
          <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: isAllSelected ? p.onPrimary : p.ink }}>
            全部
          </Text>
          <Text
            style={{
              fontFamily: fonts.mono,
              fontSize: 11,
              color: isAllSelected ? p.onPrimary : p.faint,
            }}
          >
            {totalCount}
          </Text>
        </Pressable>

        {showBlockedPill ? (
          <Pressable
            testID="mobile-agents-filter-blocked"
            accessibilityRole="button"
            accessibilityState={{ selected: filter === "blocked" }}
            accessibilityLabel={`需要你 ${blockedCount} 个`}
            onPress={() => onSelectFilter(filter === "blocked" ? null : "blocked")}
            style={({ pressed }) => pillStyle(filter === "blocked", pressed)}
          >
            <View
              style={{
                width: 6,
                height: 6,
                borderRadius: 3,
                backgroundColor: filter === "blocked" ? p.onPrimary : p.almaDotBlocked,
              }}
            />
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: filter === "blocked" ? p.onPrimary : p.ink }}>
              需要你
            </Text>
            <Text
              style={{
                fontFamily: fonts.mono,
                fontSize: 11,
                color: filter === "blocked" ? p.onPrimary : p.faint,
              }}
            >
              {blockedCount}
            </Text>
          </Pressable>
        ) : null}

        {showActivePill ? (
          <Pressable
            testID="mobile-agents-filter-active"
            accessibilityRole="button"
            accessibilityState={{ selected: filter === "active" }}
            accessibilityLabel={`仅活跃 ${activeCount} 个`}
            onPress={() => onSelectFilter(filter === "active" ? null : "active")}
            style={({ pressed }) => pillStyle(filter === "active", pressed)}
          >
            <View
              style={{
                width: 6,
                height: 6,
                borderRadius: 3,
                backgroundColor: filter === "active" ? p.onPrimary : p.almaDotWorking,
              }}
            />
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: filter === "active" ? p.onPrimary : p.ink }}>
              仅活跃
            </Text>
            <Text
              style={{
                fontFamily: fonts.mono,
                fontSize: 11,
                color: filter === "active" ? p.onPrimary : p.faint,
              }}
            >
              {activeCount}
            </Text>
          </Pressable>
        ) : null}

        {showDonePill ? (
          <Pressable
            testID="mobile-agents-filter-done"
            accessibilityRole="button"
            accessibilityState={{ selected: filter === "done" }}
            accessibilityLabel={`已完成 ${doneCount} 个`}
            onPress={() => onSelectFilter(filter === "done" ? null : "done")}
            style={({ pressed }) => pillStyle(filter === "done", pressed)}
          >
            <View
              style={{
                width: 6,
                height: 6,
                borderRadius: 3,
                backgroundColor: filter === "done" ? p.onPrimary : p.mint,
              }}
            />
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: filter === "done" ? p.onPrimary : p.ink }}>
              已完成
            </Text>
            <Text
              style={{
                fontFamily: fonts.mono,
                fontSize: 11,
                color: filter === "done" ? p.onPrimary : p.faint,
              }}
            >
              {doneCount}
            </Text>
          </Pressable>
        ) : null}

        {spacePills.length > 0 ? (
          <View style={{ width: 1, height: 14, backgroundColor: p.divider, marginHorizontal: 1 }} />
        ) : null}

        {spacePills.map((sp) => {
          const selected = matchesProjectSummaryItem(sp, activeSpace);
          const pillLabel = sp.duplicateAcrossDevices && sp.deviceName ? `${sp.name} · ${sp.deviceName}` : sp.name;
          const pillTestId =
            sp.duplicateAcrossDevices && sp.deviceId
              ? `mobile-agents-space-pill-${sp.deviceId}-${sp.name}`
              : `mobile-agents-space-pill-${sp.name}`;
          const dotColor =
            sp.tone === "blocked"
              ? p.almaDotBlocked
              : sp.tone === "working"
                ? p.almaDotWorking
                : sp.tone === "done"
                  ? p.mint
                  : null;
          return (
            <Pressable
              key={sp.key}
              testID={pillTestId}
              accessibilityRole="button"
              accessibilityState={{ selected }}
              accessibilityLabel={`空间 ${pillLabel}，${sp.count} 个会话`}
              onPress={() => onSelectSpace(selected ? null : projectItemToScope(sp))}
              style={({ pressed }) => pillStyle(selected, pressed)}
            >
              {dotColor ? (
                <View
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: 3,
                    backgroundColor: selected ? p.onPrimary : dotColor,
                  }}
                />
              ) : null}
              <Text
                numberOfLines={1}
                style={{
                  maxWidth: sp.duplicateAcrossDevices ? 160 : 116,
                  fontFamily: fonts.bodySemi,
                  fontSize: 12,
                  color: selected ? p.onPrimary : p.ink,
                }}
              >
                {pillLabel}
              </Text>
              <Text
                style={{
                  fontFamily: fonts.mono,
                  fontSize: 11,
                  color: selected ? p.onPrimary : p.faint,
                }}
              >
                {sp.count}
              </Text>
            </Pressable>
          );
        })}

        {showMultiHost ? (
          <>
            <View style={{ width: 1, height: 14, backgroundColor: p.divider, marginHorizontal: 1 }} />
            {hosts.map((h) => {
              const selected = hostFilter === h.id;
              return (
                <Pressable
                  key={h.id}
                  testID={`mobile-agents-host-pill-${h.id}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  accessibilityLabel={`电脑 ${h.name}${h.online ? "" : "（离线）"}`}
                  onPress={() => onSelectHost(selected ? null : h.id)}
                  style={({ pressed }) => pillStyle(selected, pressed)}
                >
                  <MaterialCommunityIcons
                    name="laptop"
                    size={12}
                    color={selected ? p.onPrimary : h.online ? p.muted : p.faint}
                  />
                  <Text
                    numberOfLines={1}
                    style={{
                      maxWidth: 92,
                      fontFamily: fonts.bodySemi,
                      fontSize: 12,
                      color: selected ? p.onPrimary : h.online ? p.ink : p.faint,
                    }}
                  >
                    {h.name}
                  </Text>
                </Pressable>
              );
            })}
          </>
        ) : null}
      </ScrollView>
    </View>
  );
});

export interface MobileSpaceDirectoryBarProps {
  palette: Palette;
  padLeft: number;
  padRight: number;
  spaceCount: number;
  allFolded: boolean;
  onToggleCollapseAll: () => void;
}

/**
 * Lightweight 1-tap collapse/expand bar shown atop space-grouped view once a user
 * has >= 6 projects so 23+ projects fit cleanly into ~1.5 screens on demand.
 */
export const MobileSpaceDirectoryBar = memo(function MobileSpaceDirectoryBar({
  palette: p,
  padLeft,
  padRight,
  spaceCount,
  allFolded,
  onToggleCollapseAll,
}: MobileSpaceDirectoryBarProps) {
  return (
    <View
      testID="mobile-agents-space-directory-bar"
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        paddingLeft: padLeft,
        paddingRight: padRight,
        paddingBottom: 4,
      }}
    >
      <Text style={{ fontFamily: fonts.body, fontSize: 11.5, color: p.faint }}>
        共 {spaceCount} 个项目 · 点项目名展开
      </Text>
      <Pressable
        testID="mobile-agents-space-fold-toggle"
        accessibilityRole="button"
        accessibilityLabel={allFolded ? "展开活跃项目" : "全部收起项目"}
        onPress={onToggleCollapseAll}
        hitSlop={6}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 3,
          paddingHorizontal: 8,
          paddingVertical: 3,
          borderRadius: radius.pill,
          backgroundColor: pressed ? p.surface3 : p.surface2,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: p.divider,
        })}
      >
        <MaterialCommunityIcons
          name={allFolded ? "unfold-more-horizontal" : "unfold-less-horizontal"}
          size={13}
          color={p.accentText}
        />
        <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: p.accentText }}>
          {allFolded ? "展开活跃" : "全部收起"}
        </Text>
      </Pressable>
    </View>
  );
});

