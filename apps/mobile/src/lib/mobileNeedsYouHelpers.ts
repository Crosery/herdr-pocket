/**
 * Pure normalization & local fallback synthesis for Mobile 5-source `needs-you` snapshots.
 * Zero native/React-Native top-level imports.
 */
import type {
  Agent,
  AssistantItem,
  Device,
  NeedsYouItem as ProtocolNeedsYouItem,
  NeedsYouOverview,
  NeedsYouSource,
  ProjectBotOverviewSnapshot,
} from "@herdr-pocket/protocol";
import { agentSpace, agentTitle } from "./format";
import { normalizeNeedsYouSource } from "./mobileDeletionTombstones";
import { allAgents } from "./store";

export const NEEDS_YOU_DEFAULT_ACTIONS: Record<NeedsYouSource, string> = {
  agent_blocked: "打开会话",
  approval: "查看审批",
  bot_decision: "去决定",
  handoff: "查看转交",
  schedule: "查看结果",
};

export interface NeedsYouItem extends ProtocolNeedsYouItem {
  kind: NeedsYouSource;
  subtitle: string;
  ts: number;
  hostId?: string;
  hostName?: string;
  actionId?: string;
  projectId?: string;
  roomId?: string;
  botName?: string;
}

export interface NeedsYouSnapshot extends NeedsYouOverview {
  items: NeedsYouItem[];
  total: number;
  fromFallback: boolean;
  updatedAt: number;
}

const asRec = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const finite = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

export function normalizeNeedsYouItem(raw: unknown): NeedsYouItem | null {
  const r = asRec(raw);
  const id = str(r?.id);
  const title = str(r?.title);
  if (!r || !id || !title) return null;
  const botId = str(r.botId) || str(r.projectId) || undefined;
  const agentKey = str(r.agentKey) || undefined;
  const source = normalizeNeedsYouSource(r.source ?? r.kind, { botId, agentKey });
  const createdAt = finite(r.createdAt) ?? finite(r.updatedAt) ?? finite(r.ts) ?? Date.now();
  const summary = typeof r.summary === "string" ? r.summary : typeof r.subtitle === "string" ? r.subtitle : "";
  const deviceId = str(r.deviceId) || str(r.hostId) || undefined;
  const actionId =
    str(r.actionId) || (source === "approval" && id.startsWith("approval:") ? id.slice("approval:".length) : undefined);
  return {
    id,
    urgency: r.urgency === "today" ? "today" : "now",
    source,
    kind: source,
    title,
    summary,
    subtitle: summary,
    createdAt,
    ts: createdAt,
    ...(deviceId ? { deviceId, hostId: deviceId } : {}),
    ...(str(r.hostName) ? { hostName: str(r.hostName) } : {}),
    ...(str(r.spaceId) ? { spaceId: str(r.spaceId) } : {}),
    ...(str(r.spaceName) ? { spaceName: str(r.spaceName) } : {}),
    ...(agentKey ? { agentKey } : {}),
    ...(botId ? { botId, projectId: botId } : {}),
    ...(str(r.itemId) ? { itemId: str(r.itemId) } : {}),
    ...(str(r.actionLabel) ? { actionLabel: str(r.actionLabel) } : {}),
    ...(actionId ? { actionId } : {}),
    ...(str(r.roomId) ? { roomId: str(r.roomId) } : {}),
    ...(str(r.botName) ? { botName: str(r.botName) } : {}),
  };
}

export function normalizeNeedsYouSnapshot(raw: unknown): NeedsYouSnapshot | null {
  const r = asRec(raw);
  if (!r) return null;
  const items = (Array.isArray(r.items) ? r.items : [])
    .map(normalizeNeedsYouItem)
    .filter((it): it is NeedsYouItem => it !== null);
  const generatedAt = finite(r.generatedAt) ?? finite(r.updatedAt) ?? Date.now();
  const nowCount = finite(r.nowCount) ?? items.filter((it) => it.urgency === "now").length;
  const todayCount = finite(r.todayCount) ?? items.filter((it) => it.urgency === "today").length;
  const total = finite(r.total) !== undefined ? Math.max(items.length, Math.trunc(finite(r.total)!)) : items.length;
  return {
    generatedAt,
    nowCount: Math.max(0, Math.trunc(nowCount)),
    todayCount: Math.max(0, Math.trunc(todayCount)),
    items,
    total,
    fromFallback: false,
    updatedAt: generatedAt,
  };
}

export function buildLocalNeedsYouFallback(input: {
  agentsByHost: Record<string, Agent[]>;
  devices: Record<string, Device>;
  assistantItems: readonly AssistantItem[];
  projectOverview: ProjectBotOverviewSnapshot | null;
  now?: number;
}): NeedsYouSnapshot {
  const items: NeedsYouItem[] = [];
  const seen = new Set<string>();
  const add = (it: NeedsYouItem) => {
    if (!seen.has(it.id)) {
      seen.add(it.id);
      items.push(it);
    }
  };
  for (const agent of allAgents(input.agentsByHost)) {
    const host = input.devices[agent.deviceId];
    if (agent.isShell || !host?.online || (!agent.errored && agent.status !== "blocked")) continue;
    const ts = agent.statusSince ?? agent.updatedAt ?? Date.now();
    const sp = agentSpace(agent);
    const detail = (agent.errored ? agent.statusNote?.trim() : "") || agent.preview?.trim() || (agent.errored ? "会话出错已暂停" : "等待你的确认或输入");
    const summary = [host.name, sp, detail].filter(Boolean).join(" · ");
    add({
      id: `agent:${agent.key}`,
      urgency: "now",
      source: "agent_blocked",
      kind: "agent_blocked",
      title: agentTitle(agent),
      summary,
      subtitle: summary,
      createdAt: ts,
      ts,
      agentKey: agent.key,
      deviceId: agent.deviceId,
      hostId: agent.deviceId,
      hostName: host.name,
      ...(sp ? { spaceName: sp } : {}),
      actionLabel: NEEDS_YOU_DEFAULT_ACTIONS.agent_blocked,
    });
  }
  for (const it of input.assistantItems) {
    if (it.action?.state !== "pending") continue;
    const ts = it.action.createdAt ?? it.ts ?? Date.now();
    const summary = it.text?.trim() || "点按确认或取消执行";
    add({
      id: `approval:${it.action.id}`,
      urgency: "now",
      source: "approval",
      kind: "approval",
      title: it.action.summary || "助理操作待确认",
      summary,
      subtitle: summary,
      createdAt: ts,
      ts,
      actionId: it.action.id,
      itemId: it.id,
      ...(it.action.agent ? { agentKey: it.action.agent } : {}),
      ...(it.action.device ? { deviceId: it.action.device, hostId: it.action.device } : {}),
      actionLabel: NEEDS_YOU_DEFAULT_ACTIONS.approval,
    });
  }
  for (const entry of input.projectOverview?.projects ?? []) {
    const latest = entry.latestNeedsYouItem;
    if (!latest || latest.status !== "needs_you") continue;
    const ts = latest.updatedAt || entry.latestUpdatedAt || Date.now();
    const summary = [entry.bot.name, latest.summary?.trim() || "需要确认边界或方案"].filter(Boolean).join(" · ");
    add({
      id: `decision:${latest.itemId}`,
      urgency: "now",
      source: "bot_decision",
      kind: "bot_decision",
      title: latest.title || `${entry.bot.name} 等待拍板`,
      summary,
      subtitle: summary,
      createdAt: ts,
      ts,
      botId: entry.bot.projectId,
      projectId: entry.bot.projectId,
      itemId: latest.itemId,
      botName: entry.bot.name,
      ...(entry.bot.boundAgentKey ? { agentKey: entry.bot.boundAgentKey } : {}),
      ...(entry.bot.deviceId ? { deviceId: entry.bot.deviceId, hostId: entry.bot.deviceId } : {}),
      ...(entry.bot.spaceId ? { spaceId: entry.bot.spaceId } : {}),
      ...(entry.bot.spaceName ? { spaceName: entry.bot.spaceName } : {}),
      actionLabel: NEEDS_YOU_DEFAULT_ACTIONS.bot_decision,
    });
  }
  items.sort((a, b) => Number(a.urgency !== "now") - Number(b.urgency !== "now") || b.createdAt - a.createdAt);
  const generatedAt = input.now ?? Date.now();
  const nowCount = items.filter((it) => it.urgency === "now").length;
  return {
    generatedAt,
    nowCount,
    todayCount: items.length - nowCount,
    items,
    total: items.length,
    fromFallback: true,
    updatedAt: generatedAt,
  };
}

export function computeNeedsYouBadgeCount(input: {
  agentsByHost: Record<string, Agent[]>;
  devices: Record<string, Device>;
  assistantItems: readonly AssistantItem[];
  projectOverview: ProjectBotOverviewSnapshot | null;
  remoteTotal?: number | null;
}): number {
  const local = buildLocalNeedsYouFallback(input).total;
  return typeof input.remoteTotal === "number" && Number.isFinite(input.remoteTotal) && input.remoteTotal > local
    ? Math.trunc(input.remoteTotal)
    : local;
}
