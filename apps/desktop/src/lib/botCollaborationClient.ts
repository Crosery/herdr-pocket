/**
 * Multi-bot collaboration client: canonical 5-source `needs-you` feed, multi-bot rooms,
 * preset templates, Space/Host binding choices, and viewport-clamped popover geometry.
 * All internal API paths live exclusively in this module (never in JSX copy).
 */
import {
  ASSISTANT_NEEDS_YOU_PATH, BOT_HANDOFFS_API_PREFIX, BOT_PRESET_TEMPLATES as PROTOCOL_BOT_PRESET_TEMPLATES,
  BOT_ROLE_KINDS, BOT_ROOMS_API_PREFIX, PROJECT_BOT_DEFAULT_COLORS,
  type Agent, type BotHandoffRecord, type BotRoleKind, type BotRoomMessage as ProtocolBotRoomMessage,
  type BotRoomRecord as ProtocolBotRoomRecord, type BotRoomReplyMode, type BotTemplateId, type Device,
  type NeedsYouItem as ProtocolNeedsYouItem, type NeedsYouOverview, type NeedsYouSource, type NeedsYouUrgency, type SpaceInfo,
} from "@herdr-pocket/protocol";
import { isMockServer } from "./mock";
import { projectBotStore, type ExtendedProjectBotRecord } from "./projectBotClient";
import { getActiveToken, restRequest } from "./relay";
import { agentSpace, allAgents, createStore, liveStore, settingsStore } from "./store";

export const NEEDS_YOU_API_PATH = ASSISTANT_NEEDS_YOU_PATH;
export const BOT_ROOMS_API_PATH = BOT_ROOMS_API_PREFIX;
export const BOT_HANDOFFS_API_PATH = BOT_HANDOFFS_API_PREFIX;
/** Polling cadence while a multi-bot room has queued/running async handoff replies. */
export const BOT_ROOM_POLL_INTERVAL_MS = 1_500;
/** Upper bound on poll cycles per turn so stalled handoffs cannot poll indefinitely. */
export const BOT_ROOM_POLL_MAX_CYCLES = 20;
export { ASSISTANT_NEEDS_YOU_PATH, BOT_HANDOFFS_API_PREFIX, BOT_ROLE_KINDS, BOT_ROOMS_API_PREFIX };
export type { BotHandoffRecord, BotRoleKind, BotRoomReplyMode, BotTemplateId, NeedsYouOverview, NeedsYouSource, NeedsYouUrgency };

const BOT_COLLAB_API_TIMEOUT_MS = 12_000;
const POPOVER_VIEWPORT_MARGIN_PX = 8;
const POPOVER_ANCHOR_GAP_PX = 8;
const TEMPLATE_COLORS: Record<BotTemplateId, string> = {
  project_pm: PROJECT_BOT_DEFAULT_COLORS[0], code_reviewer: PROJECT_BOT_DEFAULT_COLORS[3],
  deep_researcher: PROJECT_BOT_DEFAULT_COLORS[4], ops_watcher: PROJECT_BOT_DEFAULT_COLORS[2],
};

export interface BotPresetTemplate {
  id: BotTemplateId; label: string; roleKind: BotRoleKind; description: string;
  specialty: string; skills: readonly string[]; color: string; soulSummary: string;
}
export const BOT_PRESET_TEMPLATES: readonly BotPresetTemplate[] = PROTOCOL_BOT_PRESET_TEMPLATES.map((tpl) => ({
  id: tpl.id, label: tpl.label, roleKind: tpl.roleKind, description: tpl.description,
  specialty: tpl.specialty, skills: tpl.skills, color: TEMPLATE_COLORS[tpl.id], soulSummary: tpl.description,
}));
export const BOT_ROLE_KIND_LABELS: Record<string, string> = {
  project: "项目推进", pm: "项目推进", reviewer: "代码审查", specialist: "调研分析", researcher: "调研分析", ops: "日常巡检",
};
export const BOT_REPLY_MODE_OPTIONS: ReadonlyArray<{ value: BotRoomReplyMode; label: string }> = [
  { value: "lead", label: "主助理主导" }, { value: "all", label: "全员回复" }, { value: "mentions", label: "仅 @ 触发" },
];
export const NEEDS_YOU_SOURCE_LABELS: Record<NeedsYouSource, string> = {
  agent_blocked: "等待输入", approval: "待审批", bot_decision: "助理请示", handoff: "协作交接", schedule: "定时提醒",
};
export const NEEDS_YOU_DEFAULT_ACTIONS: Record<NeedsYouSource, string> = {
  agent_blocked: "打开会话", approval: "查看审批", bot_decision: "去决定", handoff: "查看转交", schedule: "查看结果",
};

export type BotRoomKind = "group" | "direct";
export type BotRoomRunStatus = "sent" | "answered" | "failed" | "stopped" | "unverified";
export const BOT_ROOM_BUSY_MESSAGE = "该助理正在回复上一条消息，请稍候或先点停止";

export class BotRoomBusyError extends Error {
  readonly code = "busy" as const;
  readonly httpStatus = 409 as const;
  readonly activeRunId?: string;
  constructor(activeRunId?: string, message = BOT_ROOM_BUSY_MESSAGE) {
    super(message);
    this.name = "BotRoomBusyError";
    if (activeRunId) this.activeRunId = activeRunId;
  }
}

export function isBotRoomBusyError(err: unknown): err is BotRoomBusyError {
  if (err instanceof BotRoomBusyError) return true;
  if (!err || typeof err !== "object") return false;
  const rec = err as { httpStatus?: unknown; status?: unknown; code?: unknown; message?: unknown };
  return rec.httpStatus === 409 || rec.status === 409 || rec.code === "busy";
}

let roomMessageReqSeq = 0;
export function createBotRoomMessageRequestId(roomId: string): string {
  const safeRoom = roomId.replace(/[^a-zA-Z0-9_-]+/g, "").slice(0, 24) || "room";
  return `req-${safeRoom}-${Date.now().toString(36)}-${(++roomMessageReqSeq).toString(36)}`;
}

export interface NeedsYouItem extends ProtocolNeedsYouItem { projectId?: string; updatedAt: number; botName?: string; botColor?: string; }
export interface NeedsYouSnapshot extends NeedsYouOverview { items: NeedsYouItem[]; }
export interface BotRoomMessage extends Omit<ProtocolBotRoomMessage, "sequence"> {
  id: string; sequence: number; senderType: "user" | "bot" | "system"; senderId: string; senderName: string; mentions?: string[];
  replyToMessageId?: string; runStatus?: BotRoomRunStatus; failureReason?: string;
}
export interface BotRoomRecord extends Omit<ProtocolBotRoomRecord, "leadBotId" | "sequence" | "stoppedThroughSequence"> {
  leadBotId: string | null; kind?: BotRoomKind; directBotId?: string; sequence?: number; stoppedThroughSequence?: number; runRevision?: number; busy?: boolean;
  hasMoreMessages?: boolean; nextBeforeSequence?: number; nextAfterSequence?: number; messages: BotRoomMessage[];
}
export interface BotCollaborationState {
  needsYou: NeedsYouSnapshot | null; needsYouLoading: boolean; rooms: BotRoomRecord[];
  roomsLoading: boolean; roomsSupported: boolean; activeRoomId: string | null; webActiveRoomId: string | null;
  panelOpen: boolean; panelBotId: string | null; panelTab: "overview" | "rooms"; error: string | null;
}

const INITIAL_BOT_COLLAB_STATE: BotCollaborationState = {
  needsYou: null, needsYouLoading: false, rooms: [], roomsLoading: false, roomsSupported: true,
  activeRoomId: null, webActiveRoomId: null, panelOpen: false, panelBotId: null, panelTab: "overview", error: null,
};

export const botCollaborationStore = createStore<BotCollaborationState>({ ...INITIAL_BOT_COLLAB_STATE });

const deletedRoomIds = new Set<string>();
const roomGenerations = new Map<string, number>();
const pendingRoomTargets = new Map<string, { afterSeq: number; expectedReplies: number }>();
const activeRoomSyncStops = new Map<string, () => void>();
let roomFetchSeq = 0;
const nextRoomFetchSeq = (): number => ++roomFetchSeq;
const roomMetadataFetchSeq = new Map<string, number>();
const roomCreatedAtFetchSeq = new Map<string, number>();
const roomGen = (id: string): number => roomGenerations.get(id) ?? 0;
const bumpRoomGen = (id: string): number => { const n = roomGen(id) + 1; roomGenerations.set(id, n); return n; };
const isStaleRoom = (id: string, gen: number): boolean => deletedRoomIds.has(id) || roomGen(id) !== gen;
const recordRoomMetaSeq = (id: string, seq: number): void => {
  if (seq > (roomMetadataFetchSeq.get(id) ?? 0)) roomMetadataFetchSeq.set(id, seq);
};
const asRecord = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const nonEmpty = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const finiteNum = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

export function resetBotCollaborationSession(): void {
  for (const stop of activeRoomSyncStops.values()) stop();
  activeRoomSyncStops.clear();
  deletedRoomIds.clear();
  roomGenerations.clear();
  pendingRoomTargets.clear();
  roomMetadataFetchSeq.clear();
  roomCreatedAtFetchSeq.clear();
  botCollaborationStore.set({ ...INITIAL_BOT_COLLAB_STATE });
}

export function isValidBotReplyMode(v: unknown): v is BotRoomReplyMode { return v === "lead" || v === "all" || v === "mentions"; }
export function normalizeBotRoomKind(v: unknown): BotRoomKind | undefined { return v === "direct" || v === "group" ? v : undefined; }
export function normalizeBotRoomRunStatus(v: unknown): BotRoomRunStatus | undefined {
  return v === "sent" || v === "answered" || v === "failed" || v === "stopped" || v === "unverified" ? v : undefined;
}
export function normalizeNeedsYouSource(raw: unknown, fallback?: { botId?: string; agentKey?: string }): NeedsYouSource {
  if (raw === "agent_blocked" || raw === "approval" || raw === "bot_decision" || raw === "handoff" || raw === "schedule") return raw;
  if (raw === "agent" || raw === "blocked_agent") return "agent_blocked";
  if (raw === "project_bot" || raw === "project_bot_item") return "bot_decision";
  if (raw === "assistant" || raw === "pending_action") return "approval";
  return fallback?.botId ? "bot_decision" : fallback?.agentKey ? "agent_blocked" : "approval";
}
export function isBotRoomStopped(room: { sequence?: number; stoppedThroughSequence?: number } | null | undefined): boolean {
  if (!room) return false;
  const seq = finiteNum(room.sequence) ?? 0;
  const stopped = finiteNum(room.stoppedThroughSequence) ?? 0;
  return stopped > 0 && stopped >= seq;
}
export function resolveBotRoomSenderName(
  msg: Pick<BotRoomMessage, "role" | "botId" | "senderName">, bots?: ReadonlyArray<{ projectId: string; name: string }>,
): string {
  if (msg.role === "user") return msg.senderName && msg.senderName !== "协作助理" ? msg.senderName : "你";
  if (msg.role === "system") return msg.senderName && msg.senderName !== "协作助理" ? msg.senderName : "系统";
  if (msg.botId) {
    const list = bots ?? (projectBotStore.get().overview?.projects ?? []).map((p) => p.bot);
    const matched = list.find((b) => b.projectId === msg.botId);
    if (matched?.name) return matched.name;
  }
  return msg.senderName || "协作助理";
}
/** Relay rejects client-supplied identity/sequence fields on room message POST. */
export function buildBotRoomMessagePayload(text: string, requestId?: string): { text: string; requestId?: string } {
  const cleanReq = nonEmpty(requestId);
  return cleanReq ? { text, requestId: cleanReq } : { text };
}

export function computeAnchoredPopoverBox(
  anchor: { left: number; top: number; bottom: number; width: number }, preferredWidth: number,
  viewportW = typeof window !== "undefined" ? window.innerWidth : 1280,
  viewportH = typeof window !== "undefined" ? window.innerHeight : 800,
): { left: number; bottom: number; maxWidth: number } {
  const maxWidth = Math.max(220, Math.min(preferredWidth, viewportW - POPOVER_VIEWPORT_MARGIN_PX * 2));
  const clampedLeft = Math.max(POPOVER_VIEWPORT_MARGIN_PX, Math.min(anchor.left, viewportW - maxWidth - POPOVER_VIEWPORT_MARGIN_PX));
  const bottomFromAnchor = viewportH - anchor.top + POPOVER_ANCHOR_GAP_PX;
  const clampedBottom = Math.max(POPOVER_VIEWPORT_MARGIN_PX, Math.min(bottomFromAnchor, Math.max(POPOVER_VIEWPORT_MARGIN_PX, viewportH - 120)));
  return { left: Math.round(clampedLeft), bottom: Math.round(clampedBottom), maxWidth: Math.round(maxWidth) };
}

export function normalizeNeedsYouSnapshot(raw: unknown): NeedsYouSnapshot | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const items: NeedsYouItem[] = [];
  for (const entry of Array.isArray(rec.items) ? rec.items : []) {
    const obj = asRecord(entry);
    if (!obj) continue;
    const id = nonEmpty(obj.id);
    const title = nonEmpty(obj.title);
    if (!id && !title) continue;
    const botId = nonEmpty(obj.botId) || nonEmpty(obj.projectId) || undefined;
    const agentKey = nonEmpty(obj.agentKey) || undefined;
    const source = normalizeNeedsYouSource(obj.source ?? obj.kind, { botId, agentKey });
    const createdAt = finiteNum(obj.createdAt) ?? finiteNum(obj.updatedAt) ?? finiteNum(obj.ts) ?? Date.now();
    items.push({
      id: id || `${source}:${title}`, urgency: obj.urgency === "today" ? "today" : "now", source,
      title: title || "待确认事项", summary: typeof obj.summary === "string" ? obj.summary : typeof obj.subtitle === "string" ? obj.subtitle : "",
      createdAt, updatedAt: createdAt,
      ...(nonEmpty(obj.deviceId) ? { deviceId: nonEmpty(obj.deviceId) } : {}),
      ...(nonEmpty(obj.spaceId) ? { spaceId: nonEmpty(obj.spaceId) } : {}),
      ...(nonEmpty(obj.spaceName) ? { spaceName: nonEmpty(obj.spaceName) } : {}),
      ...(agentKey ? { agentKey } : {}), ...(botId ? { botId, projectId: botId } : {}),
      ...(nonEmpty(obj.itemId) ? { itemId: nonEmpty(obj.itemId) } : {}),
      ...(nonEmpty(obj.actionLabel) ? { actionLabel: nonEmpty(obj.actionLabel) } : {}),
      ...(nonEmpty(obj.botName) ? { botName: nonEmpty(obj.botName) } : {}),
      ...(nonEmpty(obj.botColor) ? { botColor: nonEmpty(obj.botColor) } : {}),
    });
  }
  const nowCount = finiteNum(rec.nowCount) ?? items.filter((it) => it.urgency === "now").length;
  const todayCount = finiteNum(rec.todayCount) ?? items.filter((it) => it.urgency === "today").length;
  return { generatedAt: finiteNum(rec.generatedAt) ?? Date.now(), nowCount: Math.max(0, Math.trunc(nowCount)), todayCount: Math.max(0, Math.trunc(todayCount)), items };
}

export function normalizeBotRoomMessage(
  raw: unknown, fallbackRoomId: string, bots?: ReadonlyArray<{ projectId: string; name: string }>,
): BotRoomMessage | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const runStatus = normalizeBotRoomRunStatus(rec.runStatus);
  const failureReason = nonEmpty(rec.failureReason) || undefined;
  const rawText = typeof rec.text === "string" ? rec.text : "";
  const text = rawText.trim() ? rawText : (runStatus === "failed" ? (failureReason || "本轮回复未能完成") : "");
  if (!text.trim()) return null;
  const role: "user" | "bot" | "system" =
    rec.role === "user" || rec.role === "bot" || rec.role === "system" ? rec.role
      : rec.senderType === "user" || rec.senderType === "bot" || rec.senderType === "system" ? rec.senderType : "bot";
  const createdAt = finiteNum(rec.createdAt) ?? finiteNum(rec.ts) ?? Date.now();
  const sequence = Math.max(0, Math.trunc(finiteNum(rec.sequence) ?? 0));
  const roomId = nonEmpty(rec.roomId) || fallbackRoomId;
  const messageId = nonEmpty(rec.messageId) || nonEmpty(rec.id) || `msg:${roomId}:${sequence || createdAt}`;
  const rawSenderId = nonEmpty(rec.senderId);
  const botId = nonEmpty(rec.botId) || (role === "bot" && rawSenderId && rawSenderId !== "bot" ? rawSenderId : "") || undefined;
  const botList = bots ?? (projectBotStore.get().overview?.projects ?? []).map((p) => p.bot);
  const resolvedBotName = botId ? botList.find((b) => b.projectId === botId)?.name : undefined;
  const explicitName = nonEmpty(rec.senderName) || nonEmpty(rec.botName);
  const senderName = explicitName || (role === "user" ? "你" : role === "system" ? "系统" : resolvedBotName || "协作助理");
  return {
    id: messageId, messageId, roomId, sequence, role, senderType: role, senderId: botId || rawSenderId || role, senderName, text, createdAt,
    ...(botId ? { botId } : {}), ...(nonEmpty(rec.runId) ? { runId: nonEmpty(rec.runId) } : {}),
    ...(nonEmpty(rec.incidentKey) ? { incidentKey: nonEmpty(rec.incidentKey) } : {}),
    ...(nonEmpty(rec.replyToMessageId) ? { replyToMessageId: nonEmpty(rec.replyToMessageId) } : {}),
    ...(runStatus ? { runStatus } : {}),
    ...(failureReason ? { failureReason } : {}),
    ...(Array.isArray(rec.mentions) ? { mentions: rec.mentions.filter((x): x is string => typeof x === "string") } : {}),
  };
}

export function normalizeBotRoomRecord(raw: unknown, bots?: ReadonlyArray<{ projectId: string; name: string }>): BotRoomRecord | null {
  const rec = asRecord(raw);
  const roomId = nonEmpty(rec?.roomId);
  if (!rec || !roomId) return null;
  const memberBotIds = Array.isArray(rec.memberBotIds) ? rec.memberBotIds.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : [];
  const messages = (Array.isArray(rec.messages) ? rec.messages : []).map((m) => normalizeBotRoomMessage(m, roomId, bots)).filter((m): m is BotRoomMessage => m !== null);
  const sequence = finiteNum(rec.sequence);
  const stoppedThroughSequence = finiteNum(rec.stoppedThroughSequence);
  const runRevision = finiteNum(rec.runRevision);
  const directBotId = nonEmpty(rec.directBotId) || undefined;
  const kind = normalizeBotRoomKind(rec.kind) ?? (directBotId ? "direct" : undefined);
  const hasMore = typeof rec.hasMore === "boolean" ? rec.hasMore : typeof rec.hasMoreMessages === "boolean" ? rec.hasMoreMessages : undefined;
  const nextBeforeSequence = finiteNum(rec.nextBeforeSequence);
  const nextAfterSequence = finiteNum(rec.nextAfterSequence);
  return {
    roomId, name: nonEmpty(rec.name) || (kind === "direct" ? "直聊对话" : "协作房间"), memberBotIds, leadBotId: nonEmpty(rec.leadBotId) || null,
    replyMode: isValidBotReplyMode(rec.replyMode) ? rec.replyMode : "lead",
    ...(kind ? { kind } : {}),
    ...(directBotId ? { directBotId } : {}),
    ...(sequence !== undefined ? { sequence: Math.max(0, Math.trunc(sequence)) } : {}),
    ...(stoppedThroughSequence !== undefined ? { stoppedThroughSequence: Math.max(0, Math.trunc(stoppedThroughSequence)) } : {}),
    ...(runRevision !== undefined ? { runRevision: Math.max(0, Math.trunc(runRevision)) } : {}),
    ...(typeof rec.busy === "boolean" ? { busy: rec.busy } : {}),
    ...(hasMore !== undefined ? { hasMoreMessages: hasMore } : {}),
    ...(nextBeforeSequence !== undefined ? { nextBeforeSequence: Math.trunc(nextBeforeSequence) } : {}),
    ...(nextAfterSequence !== undefined ? { nextAfterSequence: Math.trunc(nextAfterSequence) } : {}),
    messages, createdAt: finiteNum(rec.createdAt) ?? Date.now(), updatedAt: finiteNum(rec.updatedAt) ?? Date.now(),
  };
}

function mergeRoomMessages(existing: readonly BotRoomMessage[], incoming: readonly BotRoomMessage[]): BotRoomMessage[] {
  const byId = new Map<string, BotRoomMessage>();
  for (const m of existing) byId.set(m.messageId || m.id, m);
  for (const m of incoming) byId.set(m.messageId || m.id, m);
  const list = [...byId.values()];
  return list.some((m) => m.sequence > 0)
    ? list.sort((a, b) => ((a.sequence || Number.MAX_SAFE_INTEGER) - (b.sequence || Number.MAX_SAFE_INTEGER)) || a.createdAt - b.createdAt)
    : list;
}

export function isStaleRoomMetadata(prev: BotRoomRecord | undefined, incoming: BotRoomRecord, reqSeq?: number): boolean {
  if (!prev) return false;
  const prevSeq = finiteNum(prev.sequence) ?? 0;
  const incSeq = finiteNum(incoming.sequence) ?? 0;
  if (incSeq < prevSeq) return true;
  const prevStopped = finiteNum(prev.stoppedThroughSequence) ?? 0;
  const incStopped = finiteNum(incoming.stoppedThroughSequence) ?? 0;
  if (incStopped < prevStopped) return true;
  const prevRev = finiteNum(prev.runRevision) ?? 0;
  const incRev = finiteNum(incoming.runRevision) ?? 0;
  if (incSeq === prevSeq && incStopped === prevStopped) {
    if (incRev > prevRev) return false;
    if (incRev < prevRev) return true;
    if (reqSeq !== undefined && reqSeq < (roomMetadataFetchSeq.get(incoming.roomId) ?? 0)) return true;
  }
  return false;
}

function mergeRoomMetadata(prev: BotRoomRecord | undefined, rawEntry: unknown, reqSeq?: number): BotRoomRecord | null {
  const parsed = normalizeBotRoomRecord(rawEntry);
  if (!parsed || deletedRoomIds.has(parsed.roomId)) return null;
  const hasExplicitMsgs = Array.isArray(asRecord(rawEntry)?.messages);
  if (!prev) {
    if (reqSeq !== undefined) recordRoomMetaSeq(parsed.roomId, reqSeq);
    return parsed;
  }
  const messages = hasExplicitMsgs ? mergeRoomMessages(prev.messages, parsed.messages) : prev.messages;
  if (isStaleRoomMetadata(prev, parsed, reqSeq)) {
    return messages === prev.messages ? prev : { ...prev, messages };
  }
  if (reqSeq !== undefined) recordRoomMetaSeq(parsed.roomId, reqSeq);
  const busy = parsed.busy !== undefined ? parsed.busy : isBotRoomStopped(parsed) ? false : prev.busy;
  return { ...prev, ...parsed, messages, ...(busy !== undefined ? { busy } : {}) };
}

/** Graceful local fallback combining blocked agents + project bot `needs_you` items when relay is offline/404. */
export function buildLocalNeedsYouFallback(): NeedsYouSnapshot {
  const items: NeedsYouItem[] = [];
  for (const entry of projectBotStore.get().overview?.projects ?? []) {
    const pending = entry.latestNeedsYouItem;
    if (!pending) continue;
    const bot = entry.bot as ExtendedProjectBotRecord;
    const ts = pending.updatedAt || entry.latestUpdatedAt || Date.now();
    items.push({
      id: `decision:${pending.itemId}`, urgency: "now", source: "bot_decision", title: pending.title || `${bot.name} 有待确认事项`,
      summary: pending.summary || "", createdAt: ts, updatedAt: ts, botId: bot.projectId, projectId: bot.projectId, itemId: pending.itemId,
      ...(bot.deviceId ? { deviceId: bot.deviceId } : {}), ...(bot.spaceId ? { spaceId: bot.spaceId } : {}),
      ...(bot.spaceName ? { spaceName: bot.spaceName } : {}), ...(bot.boundAgentKey ? { agentKey: bot.boundAgentKey } : {}),
      botName: bot.name, botColor: bot.color, actionLabel: NEEDS_YOU_DEFAULT_ACTIONS.bot_decision,
    });
  }
  for (const agent of allAgents(liveStore.get().agents)) {
    if (agent.status !== "blocked") continue;
    const ts = agent.statusSince || agent.updatedAt || Date.now();
    const sp = agentSpace(agent);
    items.push({
      id: `agent:${agent.key}`, urgency: "now", source: "agent_blocked", title: agent.title || agent.localId || "等待处理的会话",
      summary: agent.where || agent.cwd || "终端正在等待你的输入或确认", createdAt: ts, updatedAt: ts,
      agentKey: agent.key, deviceId: agent.deviceId, ...(sp ? { spaceName: sp } : {}), actionLabel: NEEDS_YOU_DEFAULT_ACTIONS.agent_blocked,
    });
  }
  items.sort((a, b) => Number(a.urgency !== "now") - Number(b.urgency !== "now") || b.createdAt - a.createdAt);
  const nowCount = items.filter((it) => it.urgency === "now").length;
  return { generatedAt: Date.now(), nowCount, todayCount: items.length - nowCount, items };
}

async function collabApi<T>(path: string, init: { method?: string; body?: unknown; timeoutMs?: number } = {}): Promise<T> {
  const server = settingsStore.get().server;
  if (!server) throw new Error("尚未连接中继服务");
  return restRequest<T>(server, path, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    token: getActiveToken() ?? undefined, timeoutMs: init.timeoutMs ?? BOT_COLLAB_API_TIMEOUT_MS,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
}

export function openBotActivityPanel(botId?: string | null, tab: "overview" | "rooms" = "overview"): void {
  botCollaborationStore.set((prev) => ({ ...prev, panelOpen: true, panelTab: tab, panelBotId: botId !== undefined ? botId : prev.panelBotId ?? projectBotStore.get().overview?.activeProjectId ?? null }));
}
export function closeBotActivityPanel(): void { botCollaborationStore.set((prev) => ({ ...prev, panelOpen: false })); }
export function setBotActivityPanelTab(tab: "overview" | "rooms"): void { botCollaborationStore.set((prev) => ({ ...prev, panelTab: tab })); }
export function setWebActiveBotRoomId(roomId: string | null): void { botCollaborationStore.set((prev) => ({ ...prev, webActiveRoomId: roomId })); }

export async function loadNeedsYouSnapshot(): Promise<NeedsYouSnapshot> {
  const server = settingsStore.get().server;
  if (!server || isMockServer(server)) {
    const fb = buildLocalNeedsYouFallback();
    botCollaborationStore.set((prev) => ({ ...prev, needsYou: fb, needsYouLoading: false }));
    return fb;
  }
  botCollaborationStore.set((prev) => ({ ...prev, needsYouLoading: true }));
  try {
    const parsed = normalizeNeedsYouSnapshot(await collabApi<unknown>(NEEDS_YOU_API_PATH, { method: "GET" })) ?? buildLocalNeedsYouFallback();
    botCollaborationStore.set((prev) => ({ ...prev, needsYou: parsed, needsYouLoading: false }));
    return parsed;
  } catch {
    const fb = buildLocalNeedsYouFallback();
    botCollaborationStore.set((prev) => ({ ...prev, needsYou: fb, needsYouLoading: false }));
    return fb;
  }
}

export async function loadBotRooms(opts?: { includeDirect?: boolean; kind?: BotRoomKind }): Promise<BotRoomRecord[]> {
  const server = settingsStore.get().server;
  if (!server || isMockServer(server)) return botCollaborationStore.get().rooms;
  const startGens = new Map(roomGenerations);
  const listReqSeq = nextRoomFetchSeq();
  const qs = new URLSearchParams();
  if (opts?.kind === "direct" || opts?.kind === "group") qs.set("kind", opts.kind);
  else if (opts?.includeDirect) qs.set("includeDirect", "1");
  const listPath = qs.toString() ? `${BOT_ROOMS_API_PATH}?${qs.toString()}` : BOT_ROOMS_API_PATH;
  botCollaborationStore.set((prev) => ({ ...prev, roomsLoading: true, error: null }));
  try {
    const raw = await collabApi<{ rooms?: unknown[] }>(listPath, { method: "GET" });
    const prevRooms = botCollaborationStore.get().rooms;
    const prevById = new Map(prevRooms.map((r) => [r.roomId, r]));
    const returnedIds = new Set<string>();
    const mergedFromServer = (Array.isArray(raw?.rooms) ? raw.rooms : []).map((entry) => {
      const id = nonEmpty(asRecord(entry)?.roomId);
      if (!id || deletedRoomIds.has(id)) return null;
      returnedIds.add(id);
      if ((startGens.get(id) ?? 0) !== roomGen(id)) return prevById.get(id) ?? null;
      return mergeRoomMetadata(prevById.get(id), entry, listReqSeq);
    }).filter((r): r is BotRoomRecord => r !== null);
    const preserveOtherKind = (r: BotRoomRecord): boolean => {
      if (returnedIds.has(r.roomId) || deletedRoomIds.has(r.roomId)) return false;
      if ((roomCreatedAtFetchSeq.get(r.roomId) ?? 0) > listReqSeq) return true;
      if (!opts?.includeDirect && opts?.kind !== "direct" && r.kind === "direct") return true;
      if (opts?.kind === "direct" && r.kind !== "direct") return true;
      return false;
    };
    const preserved = prevRooms.filter(preserveOtherKind);
    const rooms = [...preserved, ...mergedFromServer];
    botCollaborationStore.set((prev) => ({
      ...prev, rooms, roomsLoading: false, roomsSupported: true,
      activeRoomId: prev.activeRoomId && rooms.some((r) => r.roomId === prev.activeRoomId) ? prev.activeRoomId : rooms[0]?.roomId ?? null,
    }));
    return rooms;
  } catch (err) {
    const msg = (err as Error)?.message || "";
    const isNotFound = /\b404\b|not[_\s-]?found|unsupported/i.test(msg);
    botCollaborationStore.set((prev) => ({ ...prev, roomsLoading: false, roomsSupported: isNotFound ? false : prev.roomsSupported, error: isNotFound ? null : msg || "加载协作房间失败" }));
    return botCollaborationStore.get().rooms;
  }
}

export async function openDirectBotRoom(botId: string): Promise<BotRoomRecord> {
  const cleanBotId = botId.trim();
  if (!cleanBotId) throw new Error("缺少协作助理标识");
  const buildLocalDirect = (): BotRoomRecord => {
    const existing = botCollaborationStore.get().rooms.find((r) => r.kind === "direct" && r.directBotId === cleanBotId);
    if (existing) {
      botCollaborationStore.set((prev) => ({ ...prev, activeRoomId: existing.roomId, error: null }));
      return existing;
    }
    const botMeta = (projectBotStore.get().overview?.projects ?? []).find((p) => p.bot.projectId === cleanBotId)?.bot;
    const now = Date.now();
    const localRoom: BotRoomRecord = {
      roomId: `direct:${cleanBotId}`, name: botMeta?.name || "直聊对话", kind: "direct", directBotId: cleanBotId,
      memberBotIds: [cleanBotId], leadBotId: cleanBotId, replyMode: "lead", sequence: 0, stoppedThroughSequence: 0,
      runRevision: 0, busy: false, messages: [], createdAt: now, updatedAt: now,
    };
    deletedRoomIds.delete(localRoom.roomId);
    bumpRoomGen(localRoom.roomId);
    botCollaborationStore.set((prev) => ({
      ...prev, rooms: [localRoom, ...prev.rooms.filter((r) => r.roomId !== localRoom.roomId)], activeRoomId: localRoom.roomId, error: null,
    }));
    return localRoom;
  };
  const server = settingsStore.get().server;
  if (!server || isMockServer(server)) return buildLocalDirect();
  const reqSeq = nextRoomFetchSeq();
  try {
    const res = await collabApi<{ room?: unknown; messages?: unknown[]; hasMore?: boolean; nextBeforeSequence?: number }>(
      `${BOT_ROOMS_API_PATH}/direct`, { method: "POST", body: { botId: cleanBotId } },
    );
    const parsed = normalizeBotRoomRecord(res?.room);
    if (!parsed) throw new Error("打开直聊房间返回数据异常");
    const topMsgs = Array.isArray(res?.messages)
      ? res.messages.map((m) => normalizeBotRoomMessage(m, parsed.roomId)).filter((m): m is BotRoomMessage => m !== null)
      : [];
    const existing = botCollaborationStore.get().rooms.find((r) => r.roomId === parsed.roomId);
    const mergedMsgs = mergeRoomMessages(existing?.messages ?? [], mergeRoomMessages(parsed.messages, topMsgs));
    const room: BotRoomRecord = {
      ...parsed, kind: "direct", directBotId: parsed.directBotId || cleanBotId, messages: mergedMsgs,
      ...(typeof res?.hasMore === "boolean" && parsed.hasMoreMessages === undefined ? { hasMoreMessages: res.hasMore } : {}),
      ...(finiteNum(res?.nextBeforeSequence) !== undefined && parsed.nextBeforeSequence === undefined ? { nextBeforeSequence: Math.trunc(res.nextBeforeSequence!) } : {}),
    };
    deletedRoomIds.delete(room.roomId);
    recordRoomMetaSeq(room.roomId, reqSeq);
    roomCreatedAtFetchSeq.set(room.roomId, reqSeq);
    botCollaborationStore.set((prev) => ({
      ...prev, roomsSupported: true, activeRoomId: room.roomId, error: null,
      rooms: [room, ...prev.rooms.filter((r) => r.roomId !== room.roomId)],
    }));
    return room;
  } catch (err) {
    if (isConfirmedHttpNotFound(err)) return buildLocalDirect();
    throw err;
  }
}

export async function loadBotRoomMessages(
  roomId: string, opts?: { afterSequence?: number; beforeSequence?: number },
): Promise<BotRoomRecord | null> {
  if (deletedRoomIds.has(roomId)) return null;
  const server = settingsStore.get().server;
  if (!server || isMockServer(server)) return botCollaborationStore.get().rooms.find((r) => r.roomId === roomId) ?? null;
  const capturedGen = roomGen(roomId);
  const reqSeq = nextRoomFetchSeq();
  const qs = new URLSearchParams();
  if (typeof opts?.afterSequence === "number" && Number.isFinite(opts.afterSequence) && opts.afterSequence >= 0) qs.set("afterSequence", String(Math.trunc(opts.afterSequence)));
  if (typeof opts?.beforeSequence === "number" && Number.isFinite(opts.beforeSequence) && opts.beforeSequence > 0) qs.set("beforeSequence", String(Math.trunc(opts.beforeSequence)));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  try {
    const res = await collabApi<{ rooms?: unknown[]; room?: unknown; messages?: unknown[]; hasMore?: boolean; nextBeforeSequence?: number; nextAfterSequence?: number }>(
      `${BOT_ROOMS_API_PATH}/${encodeURIComponent(roomId)}/messages${suffix}`, { method: "GET" },
    );
    if (isStaleRoom(roomId, capturedGen)) return null;
    const incomingMsgs = (Array.isArray(res?.messages) ? res.messages : []).map((m) => normalizeBotRoomMessage(m, roomId)).filter((m): m is BotRoomMessage => m !== null);
    botCollaborationStore.set((prev) => {
      if (isStaleRoom(roomId, capturedGen)) return prev;
      const prevById = new Map(prev.rooms.map((r) => [r.roomId, r]));
      const baseRooms = Array.isArray(res?.rooms)
        ? res.rooms.map((e) => mergeRoomMetadata(prevById.get(nonEmpty(asRecord(e)?.roomId)), e, reqSeq)).filter((r): r is BotRoomRecord => r !== null)
        : prev.rooms;
      const existing = prevById.get(roomId);
      const parsedTarget = res?.room ? normalizeBotRoomRecord(res.room) : null;
      const staleTarget = Boolean(parsedTarget && isStaleRoomMetadata(existing, parsedTarget, reqSeq));
      const mergedMeta = res?.room ? mergeRoomMetadata(existing, res.room, reqSeq) : existing ?? null;
      if (!mergedMeta) return { ...prev, rooms: baseRooms, roomsSupported: true };
      const messages = Array.isArray(res?.messages) ? mergeRoomMessages(existing?.messages ?? [], incomingMsgs) : mergedMeta.messages;
      if (staleTarget && existing) {
        const nextRoom: BotRoomRecord = { ...existing, messages };
        const nextRooms = baseRooms.some((r) => r.roomId === roomId) ? baseRooms.map((r) => (r.roomId === roomId ? nextRoom : r)) : [nextRoom, ...baseRooms];
        return { ...prev, rooms: nextRooms, roomsSupported: true };
      }
      const target = pendingRoomTargets.get(roomId);
      const receivedReplies = target ? messages.filter((m) => m.role === "bot" && m.sequence > target.afterSeq).length : 0;
      const resolvedDone = Boolean(target && receivedReplies >= target.expectedReplies) || isBotRoomStopped(mergedMeta);
      if (resolvedDone) pendingRoomTargets.delete(roomId);
      const isAfterOnly = opts?.afterSequence !== undefined && opts?.beforeSequence === undefined;
      const hasMoreMessages = !isAfterOnly && typeof res?.hasMore === "boolean" ? res.hasMore : existing?.hasMoreMessages;
      const nextBeforeSequence = !isAfterOnly && finiteNum(res?.nextBeforeSequence) !== undefined ? Math.trunc(res.nextBeforeSequence!) : !isAfterOnly && res?.hasMore === false ? undefined : existing?.nextBeforeSequence;
      const nextAfterSequence = finiteNum(res?.nextAfterSequence) !== undefined ? Math.trunc(res.nextAfterSequence!) : existing?.nextAfterSequence;
      const finalRoom: BotRoomRecord = {
        ...mergedMeta, messages,
        ...(hasMoreMessages !== undefined ? { hasMoreMessages } : {}),
        ...(nextBeforeSequence !== undefined ? { nextBeforeSequence } : {}),
        ...(nextAfterSequence !== undefined ? { nextAfterSequence } : {}),
        ...(resolvedDone && asRecord(res?.room)?.busy === undefined ? { busy: false } : {}),
      };
      const nextRooms = baseRooms.some((r) => r.roomId === roomId) ? baseRooms.map((r) => (r.roomId === roomId ? finalRoom : r)) : [finalRoom, ...baseRooms];
      return { ...prev, rooms: nextRooms, roomsSupported: true };
    });
    return botCollaborationStore.get().rooms.find((r) => r.roomId === roomId) ?? null;
  } catch { return deletedRoomIds.has(roomId) ? null : (botCollaborationStore.get().rooms.find((r) => r.roomId === roomId) ?? null); }
}
export const loadBotRoomDetail = loadBotRoomMessages;

export function startBotRoomMessageSync(roomId: string, opts?: { intervalMs?: number; maxCycles?: number }): () => void {
  activeRoomSyncStops.get(roomId)?.();
  let stopped = false, timer: ReturnType<typeof setTimeout> | null = null, cycles = 0;
  const intervalMs = Math.max(20, opts?.intervalMs ?? BOT_ROOM_POLL_INTERVAL_MS), maxCycles = Math.max(1, opts?.maxCycles ?? BOT_ROOM_POLL_MAX_CYCLES), capturedGen = roomGen(roomId);
  const stop = () => { stopped = true; if (timer) { clearTimeout(timer); timer = null; } if (activeRoomSyncStops.get(roomId) === stop) activeRoomSyncStops.delete(roomId); };
  activeRoomSyncStops.set(roomId, stop);
  const tick = async () => {
    if (stopped || isStaleRoom(roomId, capturedGen)) { stop(); return; }
    cycles += 1;
    const cur = botCollaborationStore.get().rooms.find((r) => r.roomId === roomId);
    const maxSeq = cur ? cur.messages.reduce((mx, m) => Math.max(mx, m.sequence || 0), cur.nextAfterSequence ?? 0) : 0;
    const room = await loadBotRoomMessages(roomId, maxSeq > 0 ? { afterSequence: maxSeq } : undefined);
    if (stopped || isStaleRoom(roomId, capturedGen) || !room || isBotRoomStopped(room) || room.busy === false || cycles >= maxCycles) { stop(); return; }
    timer = setTimeout(() => { void tick(); }, intervalMs);
  };
  timer = setTimeout(() => { void tick(); }, intervalMs);
  return stop;
}

export async function createBotRoom(input: { name: string; memberBotIds: string[]; leadBotId: string | null; replyMode: BotRoomReplyMode }): Promise<BotRoomRecord> {
  const cleanLead = nonEmpty(input.leadBotId) || input.memberBotIds[0] || undefined;
  const payload = { name: input.name.trim() || "多助理协作房间", memberBotIds: input.memberBotIds, ...(cleanLead ? { leadBotId: cleanLead } : {}), replyMode: input.replyMode };
  const server = settingsStore.get().server;
  if (!server || isMockServer(server)) {
    const localRoom: BotRoomRecord = {
      roomId: `room-${Date.now()}`, name: payload.name, memberBotIds: payload.memberBotIds, leadBotId: cleanLead ?? null,
      replyMode: payload.replyMode, sequence: 0, stoppedThroughSequence: 0, messages: [], createdAt: Date.now(), updatedAt: Date.now(),
    };
    deletedRoomIds.delete(localRoom.roomId);
    bumpRoomGen(localRoom.roomId);
    botCollaborationStore.set((prev) => ({ ...prev, rooms: [localRoom, ...prev.rooms], activeRoomId: localRoom.roomId, error: null }));
    return localRoom;
  }
  const res = await collabApi<{ room?: unknown }>(BOT_ROOMS_API_PATH, { method: "POST", body: payload });
  const room = normalizeBotRoomRecord(res?.room);
  if (!room) throw new Error("创建协作房间返回数据异常");
  const createdSeq = nextRoomFetchSeq();
  deletedRoomIds.delete(room.roomId);
  bumpRoomGen(room.roomId);
  recordRoomMetaSeq(room.roomId, createdSeq);
  roomCreatedAtFetchSeq.set(room.roomId, createdSeq);
  botCollaborationStore.set((prev) => ({ ...prev, roomsSupported: true, rooms: [room, ...prev.rooms.filter((r) => r.roomId !== room.roomId)], activeRoomId: room.roomId, error: null }));
  return room;
}

function isConfirmedHttpNotFound(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { httpStatus?: unknown; status?: unknown };
  return rec.httpStatus === 404 || rec.status === 404;
}

export async function deleteBotRoom(roomId: string): Promise<void> {
  const server = settingsStore.get().server;
  if (server && !isMockServer(server)) {
    try {
      await collabApi<{ ok?: boolean }>(`${BOT_ROOMS_API_PATH}/${encodeURIComponent(roomId)}`, { method: "DELETE" });
    } catch (err) {
      if (!isConfirmedHttpNotFound(err)) throw err;
    }
  }
  deletedRoomIds.add(roomId);
  bumpRoomGen(roomId);
  pendingRoomTargets.delete(roomId);
  roomMetadataFetchSeq.delete(roomId);
  roomCreatedAtFetchSeq.delete(roomId);
  activeRoomSyncStops.get(roomId)?.();
  botCollaborationStore.set((prev) => {
    const nextRooms = prev.rooms.filter((r) => r.roomId !== roomId);
    return { ...prev, rooms: nextRooms, activeRoomId: prev.activeRoomId === roomId ? (nextRooms[0]?.roomId ?? null) : prev.activeRoomId, webActiveRoomId: prev.webActiveRoomId === roomId ? null : prev.webActiveRoomId };
  });
}

export async function sendBotRoomMessage(
  roomId: string, text: string, requestIdOrLegacy?: string | { requestId?: string } | readonly string[],
): Promise<BotRoomRecord | null> {
  if (deletedRoomIds.has(roomId)) return null;
  const capturedGen = roomGen(roomId);
  const requestId = typeof requestIdOrLegacy === "string"
    ? requestIdOrLegacy : requestIdOrLegacy && typeof requestIdOrLegacy === "object" && "requestId" in requestIdOrLegacy ? requestIdOrLegacy.requestId : undefined;
  const server = settingsStore.get().server;
  if (!server || isMockServer(server)) {
    const localMsg = normalizeBotRoomMessage({ role: "user", text, createdAt: Date.now() }, roomId);
    if (localMsg && !isStaleRoom(roomId, capturedGen)) {
      botCollaborationStore.set((prev) => ({ ...prev, rooms: prev.rooms.map((r) => (r.roomId === roomId ? { ...r, messages: [...r.messages, localMsg], updatedAt: Date.now() } : r)) }));
    }
    return botCollaborationStore.get().rooms.find((r) => r.roomId === roomId) ?? null;
  }
  const reqSeq = nextRoomFetchSeq();
  const msgPath = `${BOT_ROOMS_API_PATH}/${encodeURIComponent(roomId)}/messages`;
  const payloadBody = JSON.stringify(buildBotRoomMessagePayload(text, requestId));
  let res: { room?: unknown; message?: unknown; messages?: unknown[]; replies?: unknown[]; handoffs?: Array<{ status?: string }> };
  try {
    const token = getActiveToken() ?? undefined;
    const rawRes = await fetch(`${server}${msgPath}`, {
      method: "POST", credentials: "same-origin",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: payloadBody,
    }).catch(() => null);
    if (rawRes) {
      const json = (await rawRes.json().catch(() => ({}))) as Record<string, unknown>;
      if (rawRes.status === 409) throw new BotRoomBusyError(nonEmpty(json.activeRunId) || undefined);
      if (!rawRes.ok) throw new Error(nonEmpty(asRecord(json.error)?.message) || nonEmpty(json.error) || `HTTP ${rawRes.status}`);
      res = json as typeof res;
    } else {
      res = await collabApi<typeof res>(msgPath, { method: "POST", body: buildBotRoomMessagePayload(text, requestId) });
    }
  } catch (err) {
    if (isBotRoomBusyError(err)) throw err instanceof BotRoomBusyError ? err : new BotRoomBusyError();
    throw err;
  }
  if (isStaleRoom(roomId, capturedGen)) return null;
  const extraRaw = [...(res?.message ? [res.message] : []), ...(Array.isArray(res?.replies) ? res.replies : []), ...(Array.isArray(res?.messages) ? res.messages : [])];
  const extraMsgs = extraRaw.map((m) => normalizeBotRoomMessage(m, roomId)).filter((m): m is BotRoomMessage => m !== null);
  const parsedRoom = res?.room ? normalizeBotRoomRecord(res.room) : null;
  const activeHandoffs = Array.isArray(res?.handoffs) ? res.handoffs.filter((h) => h?.status === "queued" || h?.status === "running").length : 0;
  botCollaborationStore.set((prev) => {
    if (isStaleRoom(roomId, capturedGen)) return prev;
    return {
      ...prev,
      rooms: prev.rooms.map((r) => {
        if (r.roomId !== roomId) return r;
        const staleMeta = parsedRoom ? isStaleRoomMetadata(r, parsedRoom, reqSeq) : reqSeq < (roomMetadataFetchSeq.get(roomId) ?? 0);
        if (staleMeta) {
          const messages = extraMsgs.length > 0 ? mergeRoomMessages(r.messages, extraMsgs) : r.messages;
          return messages === r.messages ? r : { ...r, messages };
        }
        const mergedMeta = res?.room ? (mergeRoomMetadata(r, res.room, reqSeq) ?? r) : r;
        recordRoomMetaSeq(roomId, reqSeq);
        const messages = extraMsgs.length > 0 ? mergeRoomMessages(mergedMeta.messages, extraMsgs) : mergedMeta.messages;
        const explicitBusy = asRecord(res?.room)?.busy;
        const stopped = isBotRoomStopped(mergedMeta);
        const busy = typeof explicitBusy === "boolean" ? explicitBusy : (!stopped && activeHandoffs > 0) ? true : mergedMeta.busy;
        const userSeq = extraMsgs.find((m) => m.role === "user")?.sequence ?? mergedMeta.sequence ?? 0;
        if (!stopped && activeHandoffs > 0) pendingRoomTargets.set(roomId, { afterSeq: userSeq, expectedReplies: activeHandoffs });
        return { ...mergedMeta, messages, ...(busy !== undefined ? { busy } : {}), updatedAt: mergedMeta.updatedAt ?? Date.now() };
      }),
    };
  });
  return botCollaborationStore.get().rooms.find((r) => r.roomId === roomId) ?? null;
}

export async function stopBotRoom(roomId: string): Promise<BotRoomRecord | null> {
  if (deletedRoomIds.has(roomId)) return null;
  const capturedGen = roomGen(roomId);
  const reqSeq = nextRoomFetchSeq();
  const server = settingsStore.get().server;
  if (!server || isMockServer(server)) {
    pendingRoomTargets.delete(roomId);
    activeRoomSyncStops.get(roomId)?.();
    return botCollaborationStore.get().rooms.find((r) => r.roomId === roomId) ?? null;
  }
  const res = await collabApi<{ ok?: boolean; room?: unknown }>(`${BOT_ROOMS_API_PATH}/${encodeURIComponent(roomId)}/stop`, { method: "POST", body: {} });
  if (isStaleRoom(roomId, capturedGen)) return null;
  const parsedRoom = res?.room ? normalizeBotRoomRecord(res.room) : null;
  const curRoom = botCollaborationStore.get().rooms.find((r) => r.roomId === roomId);
  const staleStop = parsedRoom ? isStaleRoomMetadata(curRoom, parsedRoom, reqSeq) : reqSeq < (roomMetadataFetchSeq.get(roomId) ?? 0);
  if (staleStop) return curRoom ?? null;
  pendingRoomTargets.delete(roomId);
  activeRoomSyncStops.get(roomId)?.();
  recordRoomMetaSeq(roomId, reqSeq);
  botCollaborationStore.set((prev) => ({
    ...prev,
    rooms: prev.rooms.map((r) => {
      if (r.roomId !== roomId) return r;
      if (parsedRoom && isStaleRoomMetadata(r, parsedRoom, reqSeq)) return r;
      return { ...(res?.room ? (mergeRoomMetadata(r, res.room, reqSeq) ?? r) : r), busy: false };
    }),
  }));
  return botCollaborationStore.get().rooms.find((r) => r.roomId === roomId) ?? null;
}

export interface SpaceBindingChoice {
  value: string; label: string; group: string; badge?: string;
  deviceId?: string; spaceId?: string; spaceName?: string; repoPath: string; boundAgentKey?: string;
}
export const CUSTOM_SPACE_BINDING_VALUE = "__custom__";

export function buildSpaceBindingChoices(
  devices: Readonly<Record<string, Device>>, spacesByDevice: Readonly<Record<string, readonly SpaceInfo[]>>, agentsByDevice: Readonly<Record<string, readonly Agent[]>>,
): SpaceBindingChoice[] {
  const out: SpaceBindingChoice[] = [];
  const seen = new Set<string>();
  const hosts = Object.values(devices).filter((d) => d.kind === "host").sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  for (const host of hosts) {
    const group = host.online ? `${host.name}（在线）` : `${host.name}（离线）`;
    const hostAgents = agentsByDevice[host.id] ?? [];
    for (const sp of spacesByDevice[host.id] ?? []) {
      const matched = hostAgents.find((a) => sp.name && agentSpace(a) === sp.name);
      const repoPath = (sp.folder || matched?.cwd || "").trim();
      const val = `space:${host.id}:${sp.id || sp.name}`;
      if (seen.has(val)) continue;
      seen.add(val);
      out.push({
        value: val, label: sp.name || repoPath || "未命名空间", group, badge: sp.terminals > 0 ? `${sp.terminals} 会话` : undefined,
        deviceId: host.id, spaceId: sp.id, spaceName: sp.name, repoPath: repoPath || `/${sp.name || sp.id}`, ...(matched ? { boundAgentKey: matched.key } : {}),
      });
    }
    for (const a of hostAgents) {
      const cwd = (a.cwd || "").trim();
      const spName = agentSpace(a);
      const val = `agent:${a.key}`;
      if (!cwd || seen.has(val) || out.some((c) => c.deviceId === host.id && c.repoPath === cwd)) continue;
      seen.add(val);
      out.push({ value: val, label: a.title || a.localId || cwd, group, badge: spName || undefined, deviceId: host.id, spaceName: spName, repoPath: cwd, boundAgentKey: a.key });
    }
  }
  out.push({ value: CUSTOM_SPACE_BINDING_VALUE, label: "手动输入本地路径", group: "其他方式", repoPath: "" });
  return out;
}

export function matchLiveAgentsForBot(bot: ExtendedProjectBotRecord, agentsByDevice: Readonly<Record<string, readonly Agent[]>>): Agent[] {
  const all = Object.values(agentsByDevice).flat();
  const normRepo = (bot.repoPath || "").trim().toLowerCase().replace(/\\/g, "/").replace(/\/+$/, "");
  const matched: Agent[] = [];
  const seen = new Set<string>();
  const add = (a: Agent) => { if (!seen.has(a.key)) { seen.add(a.key); matched.push(a); } };
  if (bot.boundAgentKey) { const exact = all.find((a) => a.key === bot.boundAgentKey); if (exact) add(exact); }
  for (const a of all) {
    if (bot.deviceId && a.deviceId !== bot.deviceId) continue;
    const spName = agentSpace(a);
    if (bot.spaceName && spName && spName === bot.spaceName) { add(a); continue; }
    if (normRepo) {
      const cwd = (a.cwd || "").trim().toLowerCase().replace(/\\/g, "/").replace(/\/+$/, "");
      if (cwd === normRepo || cwd.startsWith(`${normRepo}/`)) add(a);
    }
  }
  return matched;
}
