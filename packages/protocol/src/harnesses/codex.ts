import type { Agent } from "../agentIdentity.ts";
import type { SubSession } from "../sessionContracts.ts";
import type { HarnessModeBadge, HarnessModuleAdapter } from "./types.ts";

export const codexHarnessAdapter: HarnessModuleAdapter = {
  id: "codex",
  displayName: "Codex",
  subagentParadigm: "subagent",
  subagentUnitLabel: "子线程",
  subagentTriggerPrefix: "",
  subagentPanelTitle: "Codex 子线程",
  coordinatorLabel: "主线程 · Codex",
  activeStatusLabel: "运行中",
  hasNativeSubagents: true,

  detectSpecialModes(
    agent: Pick<Agent, "harness" | "model" | "thinkingLevel" | "title" | "status" | "subagents">,
  ): HarnessModeBadge[] {
    const badges: HarnessModeBadge[] = [];
    if ((agent.thinkingLevel ?? "").trim().toLowerCase() === "persistent") {
      badges.push({
        id: "codex-persistent",
        label: "持续思考",
        title: "Codex Persistent 持续推理档位",
        tone: "mint",
      });
    }
    return badges;
  },
};
