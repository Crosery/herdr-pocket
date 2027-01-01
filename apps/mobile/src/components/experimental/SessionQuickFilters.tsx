import { memo, useMemo } from "react";
import { View } from "react-native";
import { PocketChip } from "../pocket";
import type { Agent } from "@herdr-pocket/protocol";
import { matchesMobileAgentQuickFilter, type MobileAgentQuickFilter } from "../../lib/mobileQuickSessions";
import { projectItemToScope, type ActiveSpaceScope, type ProjectSummaryItem } from "../../lib/mobileProjectLocator";
import { space } from "../../theme/tokens";

// A single row of two equal-width project shortcuts; the directory remains complete.
const PROJECT_COLUMNS = 2;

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

// Keep all choices reachable without a second horizontal host navigator. Counts
// reflect the entire selected project, even if the last matching turn was read.
export const SessionQuickFilters = memo(function SessionQuickFilters({
  padLeft, padRight, agents, isOnline, filter, onFilter, projects, activeProject, onProject, openPicker,
}: Props) {
  const options = useMemo(() => {
    const entries = [["blocked", "需要你"], ["active", "仅活跃"], ["done", "已完成"]] as const;
    return entries.map(([value, label]) => ({
      value, label,
      count: agents.reduce((n, agent) => n + Number(matchesMobileAgentQuickFilter(agent, isOnline(agent), value)), 0),
    }));
  }, [agents, isOnline]);
  if (!agents.length && !filter && !projects.length) return null;
  const chip = (testID: string, label: string, selected: boolean, onPress: () => void) => (
    <PocketChip key={testID} testID={testID} on={selected} label={label} onPress={onPress} />
  );
  return (
    <View style={{ paddingLeft: padLeft, paddingRight: padRight, paddingBottom: space.xs, flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
      {chip("mobile-agents-filter-all", "全部", !filter, () => onFilter(null))}
      {options.map(({ value, label, count }) => count || filter === value
        ? chip(`mobile-agents-filter-${value}`, `${label} ${count}`, filter === value, () => onFilter(filter === value ? null : value))
        : null)}
      {!activeProject && projects.length ? (
        <View style={{ width: "100%", flexDirection: "row", gap: space.xs }}>
          {chip("mobile-agents-project-picker-btn", `项目 (${projects.length})`, false, openPicker)}
          {projects.slice(0, PROJECT_COLUMNS).map(project => (
            <View key={project.key} style={{ flex: 1, minWidth: 0 }}>
              {chip(project.deviceId ? `mobile-agents-space-pill-${project.deviceId}-${project.name}` : `mobile-agents-space-pill-${project.name}`,
                project.deviceId ? `${project.name} · ${project.deviceName ?? project.deviceId}` : project.name,
                false, () => onProject(projectItemToScope(project)))}
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
});
