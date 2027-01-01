import type { Agent } from "../agentIdentity.ts";
import type { SubSession } from "../sessionContracts.ts";
import type { HarnessModeBadge, HarnessModuleAdapter } from "./types.ts";

export const ompHarnessAdapter: HarnessModuleAdapter = {
  id: "omp",
  displayName: "OMP",
  subagentParadigm: "subagent",
  subagentUnitLabel: "支线 Agent",
  subagentTriggerPrefix: "",
  subagentPanelTitle: "OMP 支线与子 Agent",
  coordinatorLabel: "主控 · OMP",
  activeStatusLabel: "运行中",
  hasNativeSubagents: true,

  detectSpecialModes(
    agent: Pick<Agent, "harness" | "model" | "thinkingLevel" | "title" | "status" | "subagents">,
    subs: readonly SubSession[] = [],
  ): HarnessModeBadge[] {
    const badges: HarnessModeBadge[] = [];
    const subCount = Math.max(agent.subagents ?? 0, subs.length);
    if (subCount > 0) {
      badges.push({
        id: "omp-hub",
        label: `支线 ${subCount}`,
        title: "OMP /tan · /hub 并发支线会话",
        tone: "pink",
      });
    }
    return badges;
  },
};
