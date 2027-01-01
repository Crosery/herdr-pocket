import { memo, useEffect, useMemo, useState, type ComponentType, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { stableHash } from "../lib/format";
import {
  filterMobileProjectDirectory,
  matchesProjectSummaryItem,
  normalizeActiveSpaceScope,
  projectItemToScope,
  type ActiveSpaceScope,
  type ProjectSummaryItem,
} from "../lib/mobileProjectLocator";
import { fonts, radius, space, spaceColors, type Palette } from "../theme/tokens";

export interface ProjectPickerSheetWrapperProps {
  visible: boolean;
  onDismiss: () => void;
  title: string;
  sub?: string;
  children: ReactNode;
}

export interface ProjectPickerSearchProps {
  value: string;
  onChangeText: (text: string) => void;
  placeholder?: string;
  style?: StyleProp<ViewStyle>;
}

export interface MobileProjectPickerSheetProps {
  visible: boolean;
  onDismiss: () => void;
  palette: Palette;
  projects: readonly ProjectSummaryItem[];
  totalSessions: number;
  activeProject: ActiveSpaceScope | string | null;
  multiHost?: boolean;
  onSelectProject: (scope: ActiveSpaceScope | null) => void;
  canCloseHost?: (hostId: string) => boolean;
  onRequestClose?: (hostId: string, spaceName: string) => void;
  SheetComponent?: ComponentType<ProjectPickerSheetWrapperProps>;
  SearchComponent?: ComponentType<ProjectPickerSearchProps>;
}

/**
 * Searchable 2-tap project/space directory sheet for navigating 20+ projects and 70+ sessions.
 * Orders projects by live urgency (`blocked > working > unreadDone > completed > recent`).
 * Kept free of direct `pocket`/`agents`/`theme` imports so every test harness links cleanly.
 */
export const MobileProjectPickerSheet = memo(function MobileProjectPickerSheet({
  visible,
  onDismiss,
  palette: p,
  projects,
  totalSessions,
  activeProject,
  multiHost = false,
  onSelectProject,
  canCloseHost,
  onRequestClose,
  SheetComponent,
  SearchComponent,
}: MobileProjectPickerSheetProps) {
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (!visible && query) setQuery("");
  }, [query, visible]);

  const activeScope = useMemo(() => normalizeActiveSpaceScope(activeProject), [activeProject]);
  const filtered = useMemo(
    () => filterMobileProjectDirectory(projects, query),
    [projects, query],
  );

  if (!visible) return null;

  const body = (
    <View style={{ gap: space.sm }}>
      {SearchComponent ? (
        <SearchComponent
          value={query}
          onChangeText={setQuery}
          placeholder="搜索项目名、目录或电脑…"
          style={{ minHeight: 40 }}
        />
      ) : null}

      <Pressable
        testID="mobile-project-picker-all"
        accessibilityRole="button"
        accessibilityState={{ selected: !activeScope }}
        accessibilityLabel={`全部项目，共 ${totalSessions} 个会话`}
        onPress={() => {
          onSelectProject(null);
          onDismiss();
        }}
        style={({ pressed }) => [
          styles.allRow,
          {
            backgroundColor: !activeScope ? p.accentContainer : pressed ? p.surface3 : p.surface2,
            borderColor: !activeScope ? p.accentBorder : p.divider,
          },
        ]}
      >
        <MaterialCommunityIcons
          name="layers-outline"
          size={17}
          color={!activeScope ? p.accentText : p.muted}
        />
        <Text
          style={{
            flex: 1,
            fontFamily: !activeScope ? fonts.bodyBold : fonts.bodySemi,
            fontSize: 14,
            color: !activeScope ? p.accentText : p.ink,
          }}
        >
          全部项目 ({totalSessions})
        </Text>
        {!activeScope ? <MaterialCommunityIcons name="check" size={17} color={p.accentText} /> : null}
      </Pressable>

      <ScrollView
        style={{ maxHeight: 380 }}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {filtered.length === 0 ? (
          <View style={{ paddingVertical: space.xl, alignItems: "center" }}>
            <Text style={{ fontFamily: fonts.body, fontSize: 13, color: p.muted }}>
              {query.trim() ? `没有匹配「${query.trim()}」的项目` : "当前还没有已分组的项目"}
            </Text>
          </View>
        ) : (
          <View style={[styles.listCard, { backgroundColor: p.surface2, borderColor: p.divider }]}>
            {filtered.map((proj, idx) => {
              const selected = matchesProjectSummaryItem(proj, activeScope);
              const badgeColor = spaceColors(proj.name, p, stableHash);
              const rowTestId =
                proj.duplicateAcrossDevices && proj.deviceId
                  ? `mobile-project-picker-item-${proj.deviceId}-${proj.name}`
                  : `mobile-project-picker-item-${proj.name}`;
              const owner = proj.deviceId ?? (proj.deviceIds.length === 1 ? proj.deviceIds[0] : undefined);
              const subParts = [
                proj.repoNames.length > 0 ? proj.repoNames.slice(0, 2).join(" / ") : null,
                !proj.duplicateAcrossDevices && multiHost && proj.hostNames.length > 0
                  ? proj.hostNames.slice(0, 2).join("、")
                  : null,
              ].filter(Boolean);
              return (
                <View key={proj.key} style={{ flexDirection: "row", alignItems: "center",
                  borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0, borderTopColor: p.divider }}>
                <Pressable
                  testID={rowTestId}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  accessibilityLabel={
                    proj.duplicateAcrossDevices && proj.deviceName
                      ? `项目 ${proj.name}，电脑 ${proj.deviceName}，共 ${proj.count} 个会话`
                      : `项目 ${proj.name}，共 ${proj.count} 个会话`
                  }
                  onPress={() => {
                    onSelectProject(projectItemToScope(proj));
                    onDismiss();
                  }}
                  style={({ pressed }) => [
                    styles.projectRow,
                    {
                      flex: 1, minWidth: 0,
                      backgroundColor: selected ? p.accentContainer : pressed ? p.surface3 : "transparent",
                    },
                  ]}
                >
                  <View
                    style={{
                      width: 26,
                      height: 26,
                      borderRadius: 8,
                      backgroundColor: badgeColor.bg,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <Text style={{ color: badgeColor.fg, fontFamily: fonts.bodyBold, fontSize: 14, lineHeight: 20 }}>
                      {Array.from(proj.name)[0] ?? "?"}
                    </Text>
                  </View>
                  <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
                      <Text
                        numberOfLines={1}
                        style={{
                          flexShrink: 1,
                          minWidth: 0,
                          fontFamily: selected ? fonts.bodyBold : fonts.bodySemi,
                          fontSize: 14,
                          color: selected ? p.accentText : p.ink,
                        }}
                      >
                        {proj.name}
                      </Text>
                      {proj.duplicateAcrossDevices && proj.deviceName ? (
                        <View
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            gap: 3,
                            paddingHorizontal: 6,
                            paddingVertical: 1.5,
                            borderRadius: radius.pill,
                            backgroundColor: selected ? p.surface : p.surface3,
                            borderWidth: StyleSheet.hairlineWidth,
                            borderColor: selected ? p.accentBorder : p.divider,
                            flexShrink: 0,
                          }}
                        >
                          <MaterialCommunityIcons name="laptop" size={11} color={selected ? p.accentText : p.muted} />
                          <Text
                            numberOfLines={1}
                            style={{
                              maxWidth: 96,
                              fontFamily: fonts.bodySemi,
                              fontSize: 11,
                              color: selected ? p.accentText : p.ink,
                            }}
                          >
                            {proj.deviceName}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                    {subParts.length > 0 ? (
                      <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.muted }}>
                        {subParts.join(" · ")}
                      </Text>
                    ) : null}
                    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6, marginTop: 1 }}>
                      {proj.blocked > 0 ? (
                        <View style={styles.statChip}>
                          <View style={[styles.dot, { backgroundColor: p.almaDotBlocked }]} />
                          <Text style={{ fontSize: 11, fontFamily: fonts.bodySemi, color: p.almaBlockedText }}>
                            等你处理 {proj.blocked}
                          </Text>
                        </View>
                      ) : null}
                      {proj.working > 0 ? (
                        <View style={styles.statChip}>
                          <View style={[styles.dot, { backgroundColor: p.almaDotWorking }]} />
                          <Text style={{ fontSize: 11, fontFamily: fonts.bodySemi, color: p.almaWorkingText }}>
                            运行中 {proj.working}
                          </Text>
                        </View>
                      ) : null}
                      {proj.completed > 0 ? (
                        <View style={styles.statChip}>
                          <View style={[styles.dot, { backgroundColor: p.mint }]} />
                          <Text style={{ fontSize: 11, fontFamily: fonts.bodySemi, color: p.mint }}>
                            已完成 {proj.completed}
                          </Text>
                        </View>
                      ) : null}
                      <Text style={{ fontSize: 11, fontFamily: fonts.mono, color: p.faint }}>
                        共 {proj.count}
                      </Text>
                    </View>
                  </View>
                  {selected ? (
                    <MaterialCommunityIcons name="check" size={18} color={p.accentText} />
                  ) : (
                    <MaterialCommunityIcons name="chevron-right" size={16} color={p.faint} />
                  )}
                </Pressable>
                {owner && canCloseHost?.(owner) && onRequestClose ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`关闭空间 ${proj.name}，电脑 ${proj.deviceName ?? proj.hostNames[0] ?? owner}`}
                    onPress={() => { onDismiss(); onRequestClose(owner, proj.name); }}
                    style={({ pressed }) => ({ minHeight: 44, minWidth: 44, alignItems: "center",
                      justifyContent: "center", backgroundColor: pressed ? p.surface3 : "transparent" })}
                  >
                    <MaterialCommunityIcons name="folder-remove-outline" size={18} color={p.muted} />
                  </Pressable>
                ) : null}
                </View>
              );
            })}
          </View>
        )}
      </ScrollView>
    </View>
  );

  if (SheetComponent) {
    return (
      <SheetComponent
        visible={visible}
        onDismiss={onDismiss}
        title="按项目定位"
        sub={`${projects.length} 个项目 · 共 ${totalSessions} 个会话`}
      >
        {body}
      </SheetComponent>
    );
  }
  return (
    <View testID="mobile-project-picker-fallback" style={{ backgroundColor: p.surface, padding: space.md, borderRadius: radius.card }}>
      {body}
    </View>
  );
});

const styles = StyleSheet.create({
  allRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: 42,
    paddingHorizontal: 12,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  listCard: {
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  projectRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    minHeight: 56,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  statChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
});

export interface MobileActiveProjectChipProps {
  palette: Palette;
  projectName: string;
  sessionCount: number;
  padLeft: number;
  padRight: number;
  onPressSwitch: () => void;
  onClear: () => void;
}

/** Compact removable project filter chip for V3 Sessions Hub without crowding its 52dp topbar. */
export const MobileActiveProjectChip = memo(function MobileActiveProjectChip({
  palette: p,
  projectName,
  sessionCount,
  padLeft,
  padRight,
  onPressSwitch,
  onClear,
}: MobileActiveProjectChipProps) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", paddingLeft: padLeft, paddingRight: padRight, paddingBottom: 6 }}>
      <View
        style={{
          height: 28,
          borderRadius: radius.pill,
          backgroundColor: p.accentContainer,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: p.accentBorder,
          flexDirection: "row",
          alignItems: "center",
          overflow: "hidden",
        }}
      >
        <Pressable
          testID="experimental-active-project-chip"
          accessibilityRole="button"
          accessibilityLabel={`当前项目 ${projectName}，点按切换`}
          onPress={onPressSwitch}
          style={({ pressed }) => ({
            height: 28,
            paddingLeft: 10,
            paddingRight: 6,
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            opacity: pressed ? 0.72 : 1,
          })}
        >
          <MaterialCommunityIcons name="folder-outline" size={13} color={p.accentText} />
          <Text numberOfLines={1} style={{ maxWidth: 210, fontFamily: fonts.bodySemi, fontSize: 12, color: p.accentText }}>
            {projectName} ({sessionCount})
          </Text>
        </Pressable>
        <Pressable
          testID="experimental-active-project-clear"
          accessibilityRole="button"
          accessibilityLabel={`清除项目筛选 ${projectName}`}
          onPress={onClear}
          hitSlop={4}
          style={({ pressed }) => ({
            height: 28,
            paddingLeft: 4,
            paddingRight: 8,
            justifyContent: "center",
            opacity: pressed ? 0.6 : 1,
          })}
        >
          <MaterialCommunityIcons name="close" size={13} color={p.accentText} />
        </Pressable>
      </View>
    </View>
  );
});
