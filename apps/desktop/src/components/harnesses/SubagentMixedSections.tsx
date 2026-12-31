import { memo } from "react";
import {
  buildSwarmHiveOverview,
  partitionSwarmAndSubagents,
  type SubSession,
  type SwarmHiveOverview,
} from "@herdr-pocket/protocol";
import { SubTreeRows } from "../SubagentNav";

/**
 * Splits child sessions into genuine `/swarm` workers vs regular `invoke_subagent` subagents
 * and builds a Swarm-scoped `SwarmHiveOverview` so mixed Antigravity sessions keep the Bee Mesh
 * topology clean while rendering regular subagents in their own dedicated section below.
 */
export function resolveMixedSubagentPartitions(
  harness: string | undefined,
  filteredSubs: readonly SubSession[],
  hiveOverview: SwarmHiveOverview,
  isSwarmHive: boolean,
): { swarmWorkers: SubSession[]; subagents: SubSession[]; swarmOverview: SwarmHiveOverview } {
  if (!isSwarmHive) {
    return { swarmWorkers: [], subagents: [...filteredSubs], swarmOverview: hiveOverview };
  }
  const { swarmWorkers, subagents } = partitionSwarmAndSubagents(harness, filteredSubs);
  const swarmOverview =
    swarmWorkers.length > 0 && subagents.length > 0
      ? buildSwarmHiveOverview(harness, swarmWorkers, swarmWorkers.length, { swarmWorkerCount: swarmWorkers.length })
      : hiveOverview;
  return { swarmWorkers, subagents, swarmOverview };
}

export interface SubagentMixedRegularSectionProps {
  deviceId: string;
  agentKey: string;
  subs: readonly SubSession[];
  filteredSubs: readonly SubSession[];
  regularSubs: SubSession[];
  hasSwarmSection: boolean;
  subsLoading: boolean;
  activeSubKey?: string;
  trailPrefix?: SubSession[];
  expanded: Set<string>;
  childrenMap: Record<string, SubSession[]>;
  loadingMap: Record<string, boolean>;
  now: number;
  onToggleBranch: (item: SubSession) => void;
  onSelectSub: (s: SubSession, anc: SubSession[]) => void;
  onOpenAside?: (s: SubSession, anc: SubSession[]) => void;
  closeMenu: () => void;
}

/**
 * Renders the standard `子 Agent` tree section (with a clear divider header when paired below
 * a genuine `/swarm` worker section in mixed Antigravity sessions) plus empty/loading states.
 */
export const SubagentMixedRegularSection = memo(function SubagentMixedRegularSection({
  deviceId,
  agentKey,
  subs,
  filteredSubs,
  regularSubs,
  hasSwarmSection,
  subsLoading,
  activeSubKey,
  trailPrefix = [],
  expanded,
  childrenMap,
  loadingMap,
  now,
  onToggleBranch,
  onSelectSub,
  onOpenAside,
  closeMenu,
}: SubagentMixedRegularSectionProps) {
  if (subsLoading && subs.length === 0) {
    return (
      <div className="sub-pop-notice">
        <span className="act-spin" aria-hidden />
        <span>正在加载子 Agent…</span>
      </div>
    );
  }
  if (filteredSubs.length === 0) {
    return <div className="sub-pop-notice">{subs.length === 0 ? "暂无子 Agent 记录" : "没有匹配的子 Agent"}</div>;
  }
  if (regularSubs.length === 0) return null;

  return (
    <>
      {hasSwarmSection ? (
        <div className="swarm-roster-group-hd" data-testid="mixed-subagents-header" style={{ marginTop: 8 }}>
          <span>子 Agent</span>
          <span className="mono num">{regularSubs.length}</span>
        </div>
      ) : null}
      <SubTreeRows
        deviceId={deviceId}
        agentKey={agentKey}
        items={regularSubs}
        trailPrefix={trailPrefix}
        activeSubKey={activeSubKey}
        childrenMap={childrenMap}
        loadingMap={loadingMap}
        expanded={expanded}
        now={now}
        level={1}
        onToggleBranch={onToggleBranch}
        onSelectSub={onSelectSub}
        onOpenAside={onOpenAside}
        closeMenu={closeMenu}
      />
    </>
  );
});
