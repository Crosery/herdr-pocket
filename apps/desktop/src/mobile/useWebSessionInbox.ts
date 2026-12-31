import { hasPromptEvidence, promptStatus } from "../lib/agentPromptEvidence";
import { useMemo } from "react";
import { incidentForReview, sessionExtras } from "@herdr-pocket/protocol";
import { ackAssistantIncident, assistantStore } from "../lib/assistant";
import {
  botCollaborationStore, buildLocalNeedsYouFallback, loadNeedsYouSnapshot, NEEDS_YOU_DEFAULT_ACTIONS, type NeedsYouItem,
} from "../lib/botCollaborationClient";
import { projectBotStore } from "../lib/projectBotClient";
import { allAgents, liveStore, settingsStore } from "../lib/store";

/** The tab badge is the size of the visible queue, never the global assistant total. */
export function useWebSessionInbox() {
  const agentsMap = liveStore.use(s => s.agents);
  const devices = liveStore.use(s => s.devices);
  const saved = settingsStore.use(s => s.hostFilter);
  const timeline = assistantStore.use(s => s.items);
  const overview = botCollaborationStore.use(s => s.needsYou);
  const projects = projectBotStore.use(s => s.overview);
  return useMemo(() => {
    const scope = saved && (devices[saved]?.kind === "host" || agentsMap[saved]) ? saved : null;
    const all = allAgents(agentsMap).filter(a => !a.isShell && !a.dormant && !a.exitedToShell);
    const online = all.filter(a => devices[a.deviceId]?.online && (!scope || a.deviceId === scope));
    const blocked = online.filter(a => Boolean(a.errored) || promptStatus(a) === "blocked");
    const candidates: NeedsYouItem[] = projects ? buildLocalNeedsYouFallback().items : [];
    for (const item of timeline) {
      const action = item.action;
      if (action?.state !== "pending") continue;
      candidates.push({
        id: `approval:${action.id}`, itemId: item.id, urgency: "now", source: "approval",
        title: action.summary || "助理待确认操作", summary: item.text || "点按前往助理确认执行",
        agentKey: action.agent, deviceId: action.device, createdAt: action.createdAt,
        updatedAt: action.createdAt, actionLabel: NEEDS_YOU_DEFAULT_ACTIONS.approval,
      });
    }
    if (overview) candidates.push(...overview.items);
    const extras = sessionExtras(candidates, all, blocked, timeline, scope)
      .filter(row => row.source !== "agent_blocked" || online.some(a => a.key === row.agentKey && (a.errored || hasPromptEvidence(a))));
    return { extras, count: extras.length + blocked.length };
  }, [agentsMap, devices, saved, timeline, overview, projects]);
}

export async function reviewWebSchedule(row: NeedsYouItem): Promise<string | null> {
  const key = incidentForReview(assistantStore.get().items, row);
  if (!key) return "提醒尚未同步，请刷新后重试";
  const result = await ackAssistantIncident(key);
  if (!result.ok) return result.error || "标记已读失败，请重试";
  await loadNeedsYouSnapshot();
  return null;
}
