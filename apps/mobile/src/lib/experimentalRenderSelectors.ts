/**
 * Zero-React-Native primitive selectors & signatures for Experimental Mobile UI (`mobileUiV3`)
 * and Assistant screen subscriptions.
 *
 * Returning primitive numbers/strings from Zustand selectors prevents volatile agent telemetry
 * heartbeats (CPU/RSS/runtime/cost/context/updatedAt/preview) and assistant streaming chunks
 * from re-rendering navigation chrome, tab bars, session hubs, and assistant chat bodies.
 */
import type {
  Agent,
  AgentStatus,
  AssistantItem,
  Device,
  ProjectBotOverviewSnapshot,
} from "@herdr-pocket/protocol";
import { agentTitle } from "./format.ts";

type ExtendedAgent = Agent & {
  exitedToShell?: boolean;
  dormant?: boolean;
};

const FIELD_SEP = "\u0000";

function effectiveStatus(a: { status: AgentStatus; errored?: boolean; subagentsWorking?: number }): AgentStatus {
  if (a.errored || a.status === "blocked") return "blocked";
  if (a.status === "working" || (a.subagentsWorking ?? 0) > 0) return "working";
  return a.status;
}

/** Counts online non-shell agents whose raw status is `"blocked"` (matches `buildLocalNeedsYouFallback`). */
export function countOnlineBlockedNonShellAgents(
  agentsByHost: Readonly<Record<string, readonly Agent[] | undefined>>,
  devices: Readonly<Record<string, Device | undefined>>,
): number {
  let total = 0;
  for (const hostId in agentsByHost) {
    const list = agentsByHost[hostId];
    if (!list) continue;
    for (let i = 0; i < list.length; i += 1) {
      const a = list[i]!;
      if (a.isShell || (!a.errored && a.status !== "blocked")) continue;
      if (!devices[a.deviceId]?.online) continue;
      total += 1;
    }
  }
  return total;
}

/** Counts online non-shell agents whose effective status is `"blocked"` (used by Assistant tab). */
export function countOnlineBlockedEffectiveAgents(
  agentsByHost: Readonly<Record<string, readonly Agent[] | undefined>>,
  devices: Readonly<Record<string, Device | undefined>>,
): number {
  let total = 0;
  for (const hostId in agentsByHost) {
    if (!devices[hostId]?.online) continue;
    const list = agentsByHost[hostId];
    if (!list) continue;
    for (let i = 0; i < list.length; i += 1) {
      const a = list[i]!;
      if (!a.isShell && effectiveStatus(a) === "blocked") total += 1;
    }
  }
  return total;
}

/** Counts pending assistant approval actions (zero-allocation when 0-1 items). */
export function countPendingAssistantActions(items: readonly AssistantItem[]): number {
  let total = 0;
  let firstId: string | null = null;
  let seen: Set<string> | null = null;
  for (let i = 0; i < items.length; i += 1) {
    const action = items[i]!.action;
    if (!action || action.state !== "pending") continue;
    const id = action.id;
    if (total === 0) {
      firstId = id;
      total = 1;
    } else if (seen) {
      if (!seen.has(id)) {
        seen.add(id);
        total += 1;
      }
    } else if (id !== firstId) {
      seen = new Set<string>([firstId!, id]);
      total = 2;
    }
  }
  return total;
}

/** Counts unique project-bot `needs_you` items (matches `buildLocalNeedsYouFallback`). */
export function countProjectBotNeedsYou(overview: ProjectBotOverviewSnapshot | null): number {
  const projects = overview?.projects;
  if (!projects || projects.length === 0) return 0;
  let total = 0;
  let firstId: string | null = null;
  let seen: Set<string> | null = null;
  for (let i = 0; i < projects.length; i += 1) {
    const latest = projects[i]!.latestNeedsYouItem;
    if (!latest || latest.status !== "needs_you") continue;
    const id = latest.itemId;
    if (total === 0) {
      firstId = id;
      total = 1;
    } else if (seen) {
      if (!seen.has(id)) {
        seen.add(id);
        total += 1;
      }
    } else if (id !== firstId) {
      seen = new Set<string>([firstId!, id]);
      total = 2;
    }
  }
  return total;
}

/** Combines primitive badge counts identically to `computeNeedsYouBadgeCount`. */
export function computeExperimentalTabNeedsYouCount(input: {
  blockedAgents: number;
  pendingApprovals: number;
  projectNeedsYou: number;
  remoteTotal?: number | null;
}): number {
  const local = input.blockedAgents + input.pendingApprovals + input.projectNeedsYou;
  return typeof input.remoteTotal === "number" &&
    Number.isFinite(input.remoteTotal) &&
    input.remoteTotal > local
    ? Math.trunc(input.remoteTotal)
    : local;
}

/**
 * Primitive summary signature for `ExperimentalAssistantHub`'s closed-sheet header & workspace pill.
 * Ignores volatile CPU/RSS/runtime/cost/context/updatedAt/preview heartbeats on all agents.
 */
export function selectExperimentalAssistantLiveSummarySig(
  agentsByHost: Readonly<Record<string, readonly Agent[] | undefined>>,
  devices: Readonly<Record<string, Device | undefined>>,
): string {
  let onlineHostsCount = 0;
  for (const id in devices) {
    const d = devices[id];
    if (d && d.kind === "host" && d.online) onlineHostsCount += 1;
  }

  let workingCount = 0;
  let blockedRawCount = 0;
  let firstBlockedTitle = "";
  let hasFirstBlocked = false;

  for (const hostId in agentsByHost) {
    const list = agentsByHost[hostId];
    if (!list) continue;
    for (let i = 0; i < list.length; i += 1) {
      const a = list[i]!;
      if (a.isShell || !devices[a.deviceId]?.online) continue;
      if (a.errored || a.status === "blocked") blockedRawCount += 1;
      const eff = effectiveStatus(a);
      if (eff === "working") {
        workingCount += 1;
      } else if (eff === "blocked" && !hasFirstBlocked) {
        hasFirstBlocked = true;
        firstBlockedTitle = agentTitle(a);
      }
    }
  }

  return `${onlineHostsCount}${FIELD_SEP}${workingCount}${FIELD_SEP}${blockedRawCount}${FIELD_SEP}${hasFirstBlocked ? "1" : "0"}${FIELD_SEP}${firstBlockedTitle}`;
}

export interface ExperimentalAssistantLiveSummary {
  onlineHostsCount: number;
  workingCount: number;
  blockedRawCount: number;
  firstBlockedTitle: string | null;
}

export function parseExperimentalAssistantLiveSummarySig(sig: string): ExperimentalAssistantLiveSummary {
  const parts = sig.split(FIELD_SEP);
  const hasBlocked = parts[3] === "1";
  return {
    onlineHostsCount: Number(parts[0] ?? 0) || 0,
    workingCount: Number(parts[1] ?? 0) || 0,
    blockedRawCount: Number(parts[2] ?? 0) || 0,
    firstBlockedTitle: hasBlocked ? (parts[4] ?? "") : null,
  };
}

/**
 * Primitive summary signature for pending approval actions inside `ExperimentalAssistantHub`.
 * Unchanged while assistant text streams or routine notices arrive.
 */
export function selectExperimentalAssistantActionSig(items: readonly AssistantItem[]): string {
  let pendingCount = 0;
  let firstSummary = "";
  let hasFirstSummary = false;
  let firstId: string | null = null;
  let seen: Set<string> | null = null;

  for (let i = 0; i < items.length; i += 1) {
    const action = items[i]!.action;
    if (!action || action.state !== "pending") continue;
    if (!hasFirstSummary) {
      hasFirstSummary = true;
      firstSummary = action.summary ?? "";
    }
    const id = action.id;
    if (pendingCount === 0) {
      firstId = id;
      pendingCount = 1;
    } else if (seen) {
      if (!seen.has(id)) {
        seen.add(id);
        pendingCount += 1;
      }
    } else if (id !== firstId) {
      seen = new Set<string>([firstId!, id]);
      pendingCount = 2;
    }
  }

  return `${pendingCount}${FIELD_SEP}${hasFirstSummary ? "1" : "0"}${FIELD_SEP}${firstSummary}`;
}

export interface ExperimentalAssistantActionSummary {
  pendingCount: number;
  firstPendingSummary: string | null;
}

export function parseExperimentalAssistantActionSig(sig: string): ExperimentalAssistantActionSummary {
  const parts = sig.split(FIELD_SEP);
  const hasFirst = parts[1] === "1";
  const summary = parts[2] ?? "";
  return {
    pendingCount: Number(parts[0] ?? 0) || 0,
    firstPendingSummary: hasFirst && summary ? summary : null,
  };
}

/**
 * Primitive signature of reminder states and pending assistant approvals for `ExperimentalSessionsHub`.
 * Keeps `ExperimentalSessionsHub` completely insulated from assistant chat streaming churn.
 */
export function selectPendingAssistantActionListSig(items: readonly AssistantItem[]): string {
  let sig = "";
  for (let i = 0; i < items.length; i += 1) {
    const it = items[i]!;
    if (it.notice?.kind === "reminder") {
      const notice = it.notice;
      const actionable = !!(notice.urgent || notice.actions?.length || it.actions?.length);
      sig += `notice:${it.id}:${notice.taskId}:${notice.verdict}:${it.triageTier ?? notice.triageTier}:${actionable}:${!!(it.acknowledged || notice.acknowledged)}|`;
    }
    if (it.action?.state !== "pending") continue;
    const action = it.action;
    sig += `${it.id}:${action.id}:${action.agent}:${action.device}:${action.kind}:${action.summary ?? ""}:${it.text ?? ""}|`;
  }
  return sig;
}

/**
 * Primitive signature for `ExperimentalSessionChrome`'s closed-state `新回复` pill.
 * Picks highest-priority online non-shell sibling (`blocked` > `done`, most recent)
 * and returns `""` or `${key}\0${title}` so volatile heartbeats on unrelated agents
 * (or CPU/RSS/preview heartbeats on the same winner) produce zero re-renders.
 */
export function selectNextReplyAgentSig(
  agentsByHost: Readonly<Record<string, readonly Agent[] | undefined>>,
  devices: Readonly<Record<string, Device | undefined>>,
  currentKey: string,
): string {
  let bestBlocked: Agent | null = null;
  let bestBlockedTs = -Infinity;
  let bestDone: Agent | null = null;
  let bestDoneTs = -Infinity;

  for (const hostId in agentsByHost) {
    const list = agentsByHost[hostId];
    if (!list) continue;
    for (let i = 0; i < list.length; i += 1) {
      const agent = list[i]!;
      if (agent.isShell || agent.key === currentKey) continue;
      if (!devices[agent.deviceId]?.online) continue;
      const eff = effectiveStatus(agent);
      const ts = agent.statusSince ?? agent.updatedAt ?? 0;
      if (eff === "blocked") {
        if (!bestBlocked || ts > bestBlockedTs) {
          bestBlocked = agent;
          bestBlockedTs = ts;
        }
      } else if (eff === "done") {
        if (!bestDone || ts > bestDoneTs) {
          bestDone = agent;
          bestDoneTs = ts;
        }
      }
    }
  }

  const picked = bestBlocked ?? bestDone;
  if (!picked) return "";
  return `${picked.key}${FIELD_SEP}${agentTitle(picked)}`;
}

export function parseNextReplyAgentSig(sig: string): { key: string; title: string } | null {
  if (!sig) return null;
  const idx = sig.indexOf(FIELD_SEP);
  if (idx <= 0) return null;
  return { key: sig.slice(0, idx), title: sig.slice(idx + 1) };
}

/**
 * Primitive snapshot signature for `ExperimentalSessionsHub`.
 * Captures every host & agent field rendered in the hub while intentionally ignoring
 * volatile telemetry (`runtime`, `costUsd`, `contextTokens`, `model`, `interaction`,
 * `updatedAt` when `statusSince` is set, and `preview` when `title` is set — matching
 * `sameAgentRowFields`) as well as non-host devices and `device.lastSeenAt` heartbeats.
 */
export function selectExperimentalSessionsHubSig(
  agentsByHost: Readonly<Record<string, readonly Agent[] | undefined>>,
  devices: Readonly<Record<string, Device | undefined>>,
  showShells: boolean,
): string {
  let sig = showShells ? "S1|" : "S0|";

  for (const id in devices) {
    const d = devices[id];
    if (!d || d.kind !== "host") continue;
    sig += `H:${d.id}:${d.online ? 1 : 0}:${d.name}:${d.platform ?? ""}|`;
  }

  for (const hostId in agentsByHost) {
    const list = agentsByHost[hostId];
    if (!list || list.length === 0) continue;
    sig += `B:${hostId}:`;
    for (let i = 0; i < list.length; i += 1) {
      const a = list[i]!;
      if (!showShells && a.isShell) {
        sig += `~${a.key}\x1f${a.where ?? ""}\x1f${a.spaceId ?? ""}\x1f${a.spaceName ?? ""}\x1e`;
        continue;
      }
      const ax = a as ExtendedAgent;
      const hasTitle = typeof a.title === "string" && a.title.trim().length > 0;
      const tsField = a.statusSince !== undefined ? `s${a.statusSince}` : `u${a.updatedAt ?? 0}`;
      const previewField = hasTitle ? "" : (a.preview ?? "");
      const portField = a.listeningPorts?.length ? `${a.listeningPorts.length}:${a.listeningPorts[0]?.port ?? ""}` : "0";
      sig +=
        `${a.key}\x1f${a.deviceId}\x1f${a.localId}\x1f${a.title ?? ""}\x1f${a.name ?? ""}` +
        `\x1f${a.where ?? ""}\x1f${a.spaceId ?? ""}\x1f${a.spaceName ?? ""}\x1f${a.cwd ?? ""}\x1f${a.harness ?? ""}\x1f${a.isShell ? 1 : 0}` +
        `\x1f${ax.exitedToShell ? 1 : 0}\x1f${ax.dormant ? 1 : 0}\x1f${a.status}` +
        `\x1f${a.statusKind ?? ""}\x1f${a.statusNote ?? ""}\x1f${a.errored ? 1 : 0}\x1f${a.errorKind ?? ""}\x1f${a.interaction ? 1 : 0}` +
        `\x1f${a.turn ?? ""}\x1f${tsField}\x1f${previewField}\x1f${a.sessionKey ?? ""}` +
        `\x1f${a.subagents ?? 0}\x1f${a.subagentsWorking ?? 0}\x1f${a.subagentsFailed ?? 0}\x1f${a.warningNote ?? ""}\x1f${a.queued ?? 0}\x1f${portField}\x1e`;
    }
    sig += "|";
  }

  return sig;
}
