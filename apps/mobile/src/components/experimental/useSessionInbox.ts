import { useMemo } from "react";
import type { Agent, AssistantItem, Device } from "@herdr-pocket/protocol";
import * as assistant from "../../lib/assistant";
import { selectExperimentalSessionsHubSig, selectPendingAssistantActionListSig } from "../../lib/experimentalRenderSelectors";
import {
  buildLocalNeedsYouFallback, loadMobileNeedsYou, useMobileBotCollaboration, type NeedsYouItem,
} from "../../lib/mobileBotCollaborationClient";
import { useMobileProjectBots } from "../../lib/mobileProjectBotClient";
import { incidentForReview, sessionExtras } from "../../lib/sessionAttention";
import { allAgents, useLive } from "../../lib/store";

interface InboxSnapshot {
  agentsByHost: Record<string, Agent[]>;
  devices: Record<string, Device>;
}

// Cache by the exact fields used by the view, not by the identity of a noisy
// socket snapshot. Each mounted consumer owns its own selector and signature.
function selectWhenChanged<Input, Value>(signature: (s: Input) => string, project: (s: Input) => Value) {
  let previous: { key: string; value: Value } | undefined;
  return (s: Input) => {
    const key = signature(s);
    if (previous?.key !== key) previous = { key, value: project(s) };
    return previous.value;
  };
}

type LiveSnapshot = { agents: Record<string, Agent[]>; devices: Record<string, Device> };

function countSignature(s: LiveSnapshot) {
  let keys = "";
  for (const id in s.agents) {
    for (const a of s.agents[id] ?? []) {
      if (a.isShell || a.exitedToShell || a.dormant) continue;
      keys += `${a.key}:${a.deviceId}:${!!s.devices[a.deviceId]?.online}:${a.status === "blocked"}:${!!(a.interaction || a.errored || a.statusKind)}|`;
    }
  }
  return keys;
}

export function useInboxSnapshot(showShells?: boolean) {
  const selector = useMemo(() => selectWhenChanged(
    (s: LiveSnapshot) => showShells === undefined ? countSignature(s)
      : selectExperimentalSessionsHubSig(s.agents, s.devices, showShells),
    s => ({ agentsByHost: s.agents, devices: s.devices }),
  ), [showShells]);
  return useLive(selector);
}

/** The card and the tab count use exactly the same host, deduplication and binding rules. */
export function useSessionInbox(snapshot: InboxSnapshot) {
  const timelineSelector = useMemo(() => selectWhenChanged(
    (s: { items: readonly AssistantItem[] }) => selectPendingAssistantActionListSig(s.items),
    s => s.items,
  ), []);
  const assistantItems = assistant.useAssistant(timelineSelector);
  const projectOverview = useMobileProjectBots(s => s.overview);
  const overview = useMobileBotCollaboration(s => s.needsYou);
  return useMemo(() => {
    const { agentsByHost, devices } = snapshot;
    const agents = allAgents(agentsByHost).filter(a => !a.isShell && !a.dormant && !a.exitedToShell);
    const online = agents.filter(a => devices[a.deviceId]?.online);
    const blocked = online.filter(a => a.status === "blocked");
    const local = buildLocalNeedsYouFallback({ agentsByHost, devices, assistantItems, projectOverview });
    // Authoritative items may not have arrived yet when a live approval was received.
    const candidates = overview && !overview.fromFallback ? [...local.items, ...overview.items] : local.items;
    const extras = sessionExtras(candidates, agents, blocked, assistantItems)
      .filter(row => row.source !== "agent_blocked" || online.some(a => a.key === row.agentKey));
    return { extras, count: blocked.length + extras.length };
  }, [snapshot, assistantItems, projectOverview, overview]);
}

export function useSessionInboxCount() {
  const snapshot = useInboxSnapshot();
  return useSessionInbox(snapshot).count;
}

/** Acknowledge a viewed run, never a task in general (the next run is a new incident). */
export async function reviewSchedule(row: NeedsYouItem, onError: (reason: string) => void) {
  if (row.source !== "schedule") return;
  const key = incidentForReview(assistant.useAssistant.getState().items, row);
  if (!key) {
    onError("提醒尚未同步，请刷新后重试");
    return;
  }
  const result = await assistant.ackIncident(key);
  if (!result.ok) return onError(result.error || "标记已读失败，请重试");
  await loadMobileNeedsYou();
}
