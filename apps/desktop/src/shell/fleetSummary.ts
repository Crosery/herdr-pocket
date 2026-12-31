/**
 * Single-source-of-truth fleet counting & status classification shared between the desktop
 * sidebar (`ShellSidebar`) and bottom-right status telemetry pill (`StatusRightTelemetry`).
 *
 * Guarantees that:
 * 1. Total visible agent count (`Agent N` in sidebar vs `N 会话` in footer) applies the exact
 *    same `showShells` + `isAgentHiddenBySpaceClose` visibility rules.
 * 2. Active working count (`运行中 K` in sidebar vs `K 运行` in footer) uses `listGroup(a, devices)`
 *    so Swarm coordinators with working subagents (`hasWorkingSubagents(a)`) and online-host checks
 *    are reflected identically in both places.
 * 3. Actionable blocked prompts (`等待确认`) require an online host, non-errored state, and real
 *    prompt evidence (`hasPromptEvidence(a)`).
 */

import type { Agent, Device, SpaceInfo } from "@herdr-pocket/protocol";
import { hasPromptEvidence } from "../lib/agentPromptEvidence";
import { isAgentHiddenBySpaceClose } from "./spaceCloseState";
import { allAgents } from "../lib/store";
import { listGroup } from "./agentInfo";

export interface FleetTelemetrySummary {
  hostDevices: Device[];
  onlineCount: number;
  totalHosts: number;
  totalAgents: number;
  working: Agent[];
  blocked: Agent[];
  focusedAgent: Agent | null;
}

/** Returns the canonical visible fleet agents matching `ShellSidebar`'s scope filter. */
export function selectVisibleFleetAgents(
  agentsMap: Record<string, Agent[]>,
  spacesMap: Record<string, SpaceInfo[] | undefined>,
  opts?: { showShells?: boolean },
): Agent[] {
  const showShells = Boolean(opts?.showShells);
  return allAgents(agentsMap).filter(
    (a) => (showShells || !a.isShell) && !isAgentHiddenBySpaceClose(a, spacesMap[a.deviceId]),
  );
}

/** Summarizes global fleet status for `StatusRightTelemetry` in strict parity with `ShellSidebar`. */
export function summarizeFleetTelemetry(input: {
  agentsMap: Record<string, Agent[]>;
  devicesMap: Record<string, Device>;
  spacesMap: Record<string, SpaceInfo[] | undefined>;
  focusedAgentKey?: string | null;
  showShells?: boolean;
}): FleetTelemetrySummary {
  const { agentsMap, devicesMap, spacesMap, focusedAgentKey, showShells } = input;
  const hostDevices: Device[] = Object.values(devicesMap)
    .filter((d) => d.kind === "host")
    .sort((a, b) => Number(b.online) - Number(a.online) || (a.name || a.id).localeCompare(b.name || b.id));
  const onlineCount = hostDevices.filter((d) => d.online).length;

  let focusedAgent: Agent | null = null;
  if (focusedAgentKey) {
    for (const list of Object.values(agentsMap)) {
      for (const a of list) {
        if (a.key === focusedAgentKey) {
          focusedAgent = a;
          break;
        }
      }
      if (focusedAgent) break;
    }
  }

  const visibleAgents = selectVisibleFleetAgents(agentsMap, spacesMap, { showShells });
  const working = visibleAgents.filter((a) => listGroup(a, devicesMap) === "working");
  const blocked = visibleAgents.filter(
    (a) => Boolean(devicesMap[a.deviceId]?.online) && !a.errored && a.status === "blocked" && hasPromptEvidence(a),
  );

  return {
    hostDevices,
    onlineCount,
    totalHosts: hostDevices.length,
    totalAgents: visibleAgents.length,
    working,
    blocked,
    focusedAgent,
  };
}
