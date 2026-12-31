/**
 * Pure triage and row-metadata builders for ExperimentalSessionsHubWeb.
 * Extracted to keep ExperimentalSessionsHubWeb <= 800 lines while adding the
 * dedicated "已完成" (done + lastTurnDone) section and agentTab row metadata.
 */
import type { Agent, Device } from "@herdr-pocket/protocol";
import { promptStatus } from "../lib/agentPromptEvidence";
import { STATUS_LABEL, agentSpace, agentTitle } from "../lib/store";
import { hasWorkingSubagents } from "../shell/agentInfo";
import { agentTab, formatWebSessionPreview, hasLastTurnDone, readWebAgentErrorMeta } from "./mobileSessionFilters";

const recentTs = (a: Agent) => a.statusSince ?? a.updatedAt;
const byRecent = (x: Agent, y: Agent) => recentTs(y) - recentTs(x);

export type WebSessionSemanticStatus = "offline" | "error" | "blocked" | "working" | "done" | "idle" | "unknown";

export function resolveWebSessionStatusKey(
  agent: Partial<Agent>,
  online: boolean,
): WebSessionSemanticStatus {
  if (!online) return "offline";
  if (agent.errored) return "error";
  const status = promptStatus(agent);
  if (status === "blocked") return "blocked";
  if (hasWorkingSubagents(agent)) return "working";
  if (
    status === "idle" &&
    !agent.isShell &&
    !agent.dormant &&
    !agent.exitedToShell &&
    hasLastTurnDone(agent)
  ) {
    return "done";
  }
  return status;
}

export interface WebSessionRowMeta {
  statusKey: WebSessionSemanticStatus;
  statusWord: string;
  semanticHead: "出错了" | "需要你" | null;
  statusTrailingOrigin: string;
  plainSub: string;
  ariaLabel: string;
}

/**
 * Pure row metadata builder mirroring Native B2 `MobileSessionRow`:
 * - Keeps `出错了` / `需要你` as a non-shrinking leading segment.
 * - Preserves `agentTab(agent)` (when distinct from space/title) so same-project sessions stay distinguishable.
 * - Surfaces `lastTurnDone` idle sessions as `已完成`.
 */
export function buildWebSessionRowMeta(
  agent: Agent,
  opts: { online: boolean; hostName: string | null; inNeedsYouSection: boolean },
): WebSessionRowMeta {
  const { online, hostName, inNeedsYouSection } = opts;
  const statusKey = resolveWebSessionStatusKey(agent, online);
  const hasSubWorking = agent.status !== "working" && statusKey === "working";
  const statusWord =
    statusKey === "offline"
      ? "离线"
      : statusKey === "error"
        ? "出错了"
        : hasSubWorking
          ? "后台运行中"
          : STATUS_LABEL[statusKey];
  const spaceName = agentSpace(agent) ?? null;
  const errMeta = readWebAgentErrorMeta(agent);
  const isCompleted = statusKey === "done" || (!errMeta.errored && (agent.status === "done" || hasLastTurnDone(agent)));
  const isErrorOrBlocked = statusKey === "error" || statusKey === "blocked";
  const titleText = formatWebSessionPreview(agentTitle(agent), {
    completed: isCompleted,
    errored: errMeta.errored,
    blocked: statusKey === "blocked",
  });
  const rawTab = agentTab(agent);
  const distinctTab =
    rawTab && rawTab !== spaceName && rawTab !== titleText ? rawTab : null;
  const rawPreview = agent.preview?.trim() ?? "";
  const formattedPreview = formatWebSessionPreview(agent.preview, {
    completed: isCompleted,
    errored: errMeta.errored,
    blocked: statusKey === "blocked",
  });
  const priorityAlertNote =
    statusKey === "error" && errMeta.statusNote
      ? errMeta.statusNote
      : errMeta.warningNote
        ? errMeta.warningNote
        : errMeta.subagentsFailed > 0
          ? `${errMeta.subagentsFailed} 个子代理失败`
          : "";
  // Active error `statusNote` or Swarm failure warning ALWAYS takes precedence over stale historical `agent.preview`.
  const previewText = priorityAlertNote || formattedPreview;
  const semanticHead: "出错了" | "需要你" | null =
    statusKey === "error"
      ? "出错了"
      : statusKey === "blocked" && !inNeedsYouSection
        ? "需要你"
        : null;
  const distinctPreview = previewText && previewText !== semanticHead ? previewText : "";
  const statusTrailingOrigin = (
    isErrorOrBlocked && distinctPreview && distinctPreview !== rawPreview
      ? [distinctPreview, hostName, spaceName, distinctTab]
      : [hostName, spaceName, distinctTab, distinctPreview]
  )
    .filter(Boolean)
    .join(" · ");
  const plainSubParts =
    statusKey === "blocked" && inNeedsYouSection
      ? [hostName, spaceName, distinctTab, previewText || statusWord]
      : [spaceName, distinctTab, hostName, previewText || statusWord];
  const plainSub = plainSubParts.filter(Boolean).join(" · ") || statusWord;
  const a11yDetail = semanticHead ? statusTrailingOrigin : plainSub !== statusWord ? plainSub : "";
  const ariaLabel = [titleText, semanticHead ?? statusWord, a11yDetail].filter(Boolean).join("，");
  return { statusKey, statusWord, semanticHead, statusTrailingOrigin, plainSub, ariaLabel };
}

export function partitionWebSessions(agents: readonly Agent[], devices: Record<string, Device>) {
  const needsYou: Agent[] = [];
  const working: Agent[] = [];
  const done: Agent[] = [];
  const rest: Agent[] = [];
  for (const a of agents) {
    if (!devices[a.deviceId]?.online) {
      rest.push(a);
      continue;
    }
    const eligible = !a.isShell && !a.dormant && !a.exitedToShell;
    const status = promptStatus(a);
    if (a.errored || (status === "blocked" && eligible)) {
      needsYou.push(a);
    } else if (a.status === "working" || hasWorkingSubagents(a)) {
      working.push(a);
    } else if (eligible && (status === "done" || (status === "idle" && hasLastTurnDone(a)))) {
      done.push(a);
    } else {
      rest.push(a);
    }
  }
  needsYou.sort(byRecent);
  working.sort(byRecent);
  // Keep unread `status === "done"` ahead of read `idle + lastTurnDone`.
  done.sort((x, y) => {
    const ux = Number(x.status === "done");
    const uy = Number(y.status === "done");
    return uy - ux || byRecent(x, y);
  });
  rest.sort(byRecent);
  return { needsYou, working, done, rest };
}
