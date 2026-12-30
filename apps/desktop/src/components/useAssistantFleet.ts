import { useMemo } from "react";
import type { Agent } from "@herdr-pocket/protocol";
import { hasPromptEvidence } from "../lib/agentPromptEvidence";
import { liveStore } from "../lib/store";
import { attentionStore, isRuntimeAgentAttentionDismissed } from "../lib/attentionCenter";
import { listGroup } from "../shell/agentInfo";

export function useAssistantFleet() {
  const agentsMap = liveStore.use(s => s.agents);
  const devicesMap = liveStore.use(s => s.devices);
  const dismissSeq = attentionStore.use(s => s.dismissSeq);
  return useMemo(() => {
    const blocked: Agent[] = [];
    const working: Agent[] = [];
    for (const arr of Object.values(agentsMap)) {
      for (const a of arr) {
        if (a.isShell || a.exitedToShell) continue;
        const g = listGroup(a, devicesMap);
        if (g === "blocked") {
          if (hasPromptEvidence(a) && !isRuntimeAgentAttentionDismissed(a)) blocked.push(a);
        } else if (g === "working") working.push(a);
      }
    }
    return { blocked, working };
  }, [agentsMap, devicesMap, dismissSeq]);
}
