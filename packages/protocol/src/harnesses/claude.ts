import type { Agent, SubSession } from "../index.ts";
import type { HarnessModeBadge, HarnessModuleAdapter } from "./types.ts";

export const claudeHarnessAdapter: HarnessModuleAdapter = {
  id: "claude",
  displayName: "Claude Code",
  subagentParadigm: "team",
  subagentUnitLabel: "协作成员",
  subagentTriggerPrefix: "协作队",
  subagentPanelTitle: "Claude Code 协作队",
  coordinatorLabel: "主会话 · Lead",
  activeStatusLabel: "运行中",
  hasNativeSubagents: true,

  detectSpecialModes(
    agent: Pick<Agent, "harness" | "model" | "thinkingLevel" | "title" | "status" | "subagentCount">,
    subs: readonly SubSession[] = [],
  ): HarnessModeBadge[] {
    const badges: HarnessModeBadge[] = [];
    const subCount = Math.max(agent.subagentCount ?? 0, subs.length);
    if (subCount > 0) {
      badges.push({
        id: "claude-team",
        label: `协作队 ${subCount}`,
        title: "Claude Code Agent Teams / Subagents",
        tone: "lav",
      });
    }
    return badges;
  },
};
