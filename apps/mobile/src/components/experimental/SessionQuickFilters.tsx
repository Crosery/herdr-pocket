import { memo, useMemo } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import type { Agent } from "@herdr-pocket/protocol";
import { matchesMobileAgentQuickFilter, type MobileAgentQuickFilter } from "../../lib/mobileQuickSessions";
import { projectItemToScope, type ActiveSpaceScope, type ProjectSummaryItem } from "../../lib/mobileProjectLocator";
import { usePalette } from "../../theme/theme";
import { fonts, radius, space } from "../../theme/tokens";

const INLINE_PROJECT_PILL_MAX = 4;

interface Props {
  padLeft: number;
  padRight: number;
  agents: readonly Agent[];
  isOnline: (agent: Agent) => boolean;
  filter: MobileAgentQuickFilter;
  onFilter: (next: MobileAgentQuickFilter) => void;
  projects: readonly ProjectSummaryItem[];
  activeProject: string | null;
  onProject: (next: ActiveSpaceScope | null) => void;
  openPicker: () => void;
}

/** Single-row 36dp horizontal filter strip (`项目 ▾ | 全部 | 需要你 | 运行中 | 已完成`), parity with H5. */
export const SessionQuickFilters = memo(function SessionQuickFilters({
  padLeft,
  padRight,
  agents,
  isOnline,
  filter,
  onFilter,
  projects,
  activeProject,
  onProject,
  openPicker,
}: Props) {
  const p = usePalette();
  const options = useMemo(() => {
    const entries = [["blocked", "需要你"], ["active", "仅活跃"], ["done", "已完成"]] as const;
    return entries.map(([value, label]) => ({
      value,
      label,
      count: agents.reduce((n, agent) => n + Number(matchesMobileAgentQuickFilter(agent, isOnline(agent), value)), 0),
    }));
  }, [agents, isOnline]);

  if (!agents.length && !filter && !projects.length) return null;

  const pillStyle = (active: boolean) => [
    styles.pill,
    {
      backgroundColor: active ? p.accentContainer : p.surface,
      borderColor: active ? p.accentBorder : p.divider,
    },
  ];
  const labelStyle = (active: boolean) => [
    styles.label,
    { color: active ? p.accentText : p.muted, fontFamily: active ? fonts.bodyBold : fonts.bodySemi },
  ];

  return (
    <View testID="mobile-sessions-quick-filters" style={styles.wrap}>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingLeft: padLeft, paddingRight: padRight, gap: space.xs, alignItems: "center" }}
      >
        {projects.length > 0 ? (
          <Pressable
            testID="mobile-agents-project-picker-btn"
            accessibilityRole="button"
            onPress={openPicker}
            style={pillStyle(Boolean(activeProject))}
          >
            <Text numberOfLines={1} style={labelStyle(Boolean(activeProject))}>
              {activeProject ? activeProject : `项目 (${projects.length})`}
            </Text>
          </Pressable>
        ) : null}
        <Pressable
          testID="mobile-agents-filter-all"
          accessibilityRole="button"
          onPress={() => onFilter(null)}
          style={pillStyle(!filter)}
        >
          <Text numberOfLines={1} style={labelStyle(!filter)}>{`全部 ${agents.length}`}</Text>
        </Pressable>
        {options.map(({ value, label, count }) =>
          count || filter === value ? (
            <Pressable
              key={value}
              testID={`mobile-agents-filter-${value}`}
              accessibilityRole="button"
              onPress={() => onFilter(filter === value ? null : value)}
              style={pillStyle(filter === value)}
            >
              <Text numberOfLines={1} style={labelStyle(filter === value)}>{`${label} ${count}`}</Text>
            </Pressable>
          ) : null,
        )}
        {!activeProject && projects.length > 0 && projects.length <= INLINE_PROJECT_PILL_MAX
          ? projects.map((project) => {
              const chipLabel = project.deviceId ? `${project.name} · ${project.deviceName ?? project.deviceId}` : project.name;
              const testId = project.deviceId
                ? `mobile-agents-space-pill-${project.deviceId}-${project.name}`
                : `mobile-agents-space-pill-${project.name}`;
              return (
                <Pressable
                  key={project.key}
                  testID={testId}
                  accessibilityRole="button"
                  onPress={() => onProject(projectItemToScope(project))}
                  style={pillStyle(false)}
                >
                  <Text numberOfLines={1} style={labelStyle(false)}>{chipLabel}</Text>
                </Pressable>
              );
            })
          : null}
      </ScrollView>
    </View>
  );
});

const styles = StyleSheet.create({
  wrap: { minHeight: 36, paddingBottom: space.xs },
  pill: {
    minHeight: 30,
    paddingHorizontal: 10,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  label: { fontSize: 12 },
});
