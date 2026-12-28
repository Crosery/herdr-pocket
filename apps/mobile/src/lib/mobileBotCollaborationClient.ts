/**
 * Mobile client & Zustand store for canonical 5-source `needs-you` triage and Multi-Bot Rooms.
 * Keeps all REST API paths strictly inside this `.ts` module (never in `.tsx` JSX) and
 * degrades gracefully to local synthesis from live agents + assistant actions + project bots.
 */
import { create } from "zustand";
import {
  ASSISTANT_NEEDS_YOU_PATH, BOT_HANDOFFS_API_PREFIX, BOT_PRESET_TEMPLATES, BOT_ROLE_KINDS, BOT_ROOMS_API_PREFIX,
  type Agent, type AssistantItem, type BotHandoffRecord, type BotRoleKind, type BotRoomMessage as ProtocolBotRoomMessage,
  type BotRoomRecord as ProtocolBotRoomRecord, type BotRoomReplyMode, type BotTemplateId, type Device,
  type NeedsYouItem as ProtocolNeedsYouItem, type NeedsYouOverview, type NeedsYouSource, type NeedsYouUrgency, type ProjectBotOverviewSnapshot,
} from "@herdr-pocket/protocol";
import {
  EMPTY_MOBILE_BOT_ROOM_LIVE_REPLIES, applyMobileBotRoomLiveReplies, beginMobileBotRoomHistoryFetch, beginMobileBotRoomLiveFetch,
  clearMobileBotRoomLiveReplies, getMobileBotRoomLinkDisconnectGen, getMobileBotRoomLiveSubGen, getMobileBotRoomLiveSyncEpoch,
  notifyMobileBotRoomChanged, registerMobileBotRoomLiveRefresher, resetMobileBotRoomLiveSync, subscribeOpenMobileBotRoom,
  useMobileBotRoomLive, type BotRoomLiveReply,
} from "./mobileBotRoomLiveSync";
import { loadToken } from "./auth";
import { createCoalescedAsyncGate, MOBILE_FOCUS_RELOAD_COALESCE_TTL_MS } from "./mobileTapPerf";
import { agentSpace, agentTitle } from "./format";
import { isMockServer } from "./mock";
import { useAssistant } from "./assistant";
import { useMobileProjectBots } from "./mobileProjectBotClient";
import { allAgents, useLive, useSettings } from "./store";

export const NEEDS_YOU_API_PATH = ASSISTANT_NEEDS_YOU_PATH;
export const BOT_ROOMS_API_PATH = BOT_ROOMS_API_PREFIX;
export const BOT_HANDOFFS_API_PATH = BOT_HANDOFFS_API_PREFIX;
/** Polling cadence while a multi-bot room has queued/running async handoff replies. */
export const MOBILE_BOT_ROOM_POLL_INTERVAL_MS = 1_500;
/** Upper bound on poll cycles per turn so stalled handoffs cannot poll indefinitely. */
export const MOBILE_BOT_ROOM_POLL_MAX_CYCLES = 20;
export {
  ASSISTANT_NEEDS_YOU_PATH, BOT_HANDOFFS_API_PREFIX, BOT_PRESET_TEMPLATES, BOT_ROLE_KINDS, BOT_ROOMS_API_PREFIX,
  EMPTY_MOBILE_BOT_ROOM_LIVE_REPLIES, clearMobileBotRoomLiveReplies, notifyMobileBotRoomChanged,
  resetMobileBotRoomLiveSync, subscribeOpenMobileBotRoom, useMobileBotRoomLive,
};
export type { BotHandoffRecord, BotRoleKind, BotRoomLiveReply, BotRoomReplyMode, BotTemplateId, NeedsYouOverview, NeedsYouSource, NeedsYouUrgency };

const REQUEST_TIMEOUT_MS = 10_000;
/** Relay direct-message `requestId` maximum length contract. */
const MOBILE_REQUEST_ID_MAX_LEN = 128;
export const MOBILE_BOT_ROLE_KIND_LABELS: Record<BotRoleKind, string> = { project: "项目推进", specialist: "调研分析", reviewer: "代码审查", ops: "日常巡检" };
export const NEEDS_YOU_SOURCE_LABELS: Record<NeedsYouSource, string> = { agent_blocked: "等待输入", approval: "待审批", bot_decision: "助理请示", handoff: "协作交接", schedule: "定时提醒" };
export const NEEDS_YOU_DEFAULT_ACTIONS: Record<NeedsYouSource, string> = { agent_blocked: "打开会话", approval: "查看审批", bot_decision: "去决定", handoff: "查看转交", schedule: "查看结果" };

const VALID_ROLE_KINDS = new Set<string>(BOT_ROLE_KINDS);
const VALID_TEMPLATE_IDS = new Set<string>(BOT_PRESET_TEMPLATES.map((t) => t.id));
export function normalizeMobileBotRoleKind(raw: unknown): BotRoleKind | undefined {
  if (typeof raw !== "string") return undefined;
  const t = raw.trim();
  return t === "pm" ? "project" : t === "researcher" ? "specialist" : VALID_ROLE_KINDS.has(t) ? (t as BotRoleKind) : undefined;
}
export function normalizeMobileBotTemplateId(raw: unknown): BotTemplateId | undefined {
  return typeof raw === "string" && VALID_TEMPLATE_IDS.has(raw.trim()) ? (raw.trim() as BotTemplateId) : undefined;
}

export type BotRoomKind = "group" | "direct";
export type BotRoomRunStatus = "sent" | "answered" | "failed" | "stopped" | "unverified";
export const MOBILE_BOT_ROOM_BUSY_MESSAGE = "该助理正在回复上一条消息，请稍候或先点停止";
export const MOBILE_BOT_ROOM_CONFLICT_MESSAGE = "请求标识冲突，请刷新或重新发送";

export class MobileBotRoomBusyError extends Error {
  readonly code = "busy" as const; readonly httpStatus = 409 as const; readonly activeRunId?: string;
  constructor(activeRunId?: string, message = MOBILE_BOT_ROOM_BUSY_MESSAGE) { super(message); this.name = "MobileBotRoomBusyError"; if (activeRunId) this.activeRunId = activeRunId; }
}
export type MobileBotRoomHttpError = Error & { code: string; httpStatus: number };
const createMobileBotRoomHttpError = (httpStatus: number, code: string, message: string): MobileBotRoomHttpError => Object.assign(new Error(message), { code, httpStatus });

export function isMobileBotRoomBusyError(err: unknown): err is MobileBotRoomBusyError {
  if (err instanceof MobileBotRoomBusyError) return true;
  if (!err || typeof err !== "object") return false;
  const rec = err as { code?: unknown; activeRunId?: unknown };
  return rec.code === "busy" || (typeof rec.activeRunId === "string" && rec.activeRunId.trim().length > 0);
}

function randomMobileEntropyToken(len: number): string {
  try {
    const uuid = globalThis.crypto?.randomUUID?.()?.replace(/[^A-Za-z0-9]/g, "");
    if (uuid && uuid.length >= len) return uuid.slice(0, len);
    if (globalThis.crypto?.getRandomValues) {
      const bytes = new Uint8Array(Math.ceil(len / 2));
      globalThis.crypto.getRandomValues(bytes);
      return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").slice(0, len);
    }
  } catch { /* fallback below */ }
  let out = "";
  while (out.length < len) out += `${Math.random().toString(36).slice(2)}00000000`.replace(/[^A-Za-z0-9]/g, "");
  return out.slice(0, len);
}

const MOBILE_INSTANCE_ENTROPY = randomMobileEntropyToken(8);
let mobileReqSeq = 0;

/** High-entropy cross-client collision-free request ID conforming to `/^[A-Za-z0-9][A-Za-z0-9:._-]*$/` (<= 128 chars). */
export function createMobileBotRoomMessageRequestId(roomId: string): string {
  const safe = roomId.replace(/[^A-Za-z0-9_-]+/g, "").slice(0, 24) || "room";
  return `mreq-${safe}-${Date.now().toString(36)}-${(++mobileReqSeq).toString(36)}-${MOBILE_INSTANCE_ENTROPY}-${randomMobileEntropyToken(16)}`.slice(0, MOBILE_REQUEST_ID_MAX_LEN);
}

export type NeedsYouItemKind = NeedsYouSource | "blocked_agent" | "pending_action" | "project_bot_item";
export interface BotRoomRecord extends Omit<ProtocolBotRoomRecord, "sequence" | "stoppedThroughSequence" | "createdAt" | "updatedAt"> {
  kind?: BotRoomKind; directBotId?: string; sequence?: number; stoppedThroughSequence?: number; runRevision?: number; createdAt?: number; updatedAt?: number; unreadCount?: number; lastMessagePreview?: string; busy?: boolean;
  hasMoreMessages?: boolean; nextBeforeSequence?: number; nextAfterSequence?: number;
}
export interface BotRoomMessage extends Omit<ProtocolBotRoomMessage, "sequence"> {
  id: string; sequence?: number; botName?: string; mentions?: string[]; ts: number;
  replyToMessageId?: string; runStatus?: BotRoomRunStatus; failureReason?: string;
}
export interface NeedsYouItem extends ProtocolNeedsYouItem {
  kind: NeedsYouSource; subtitle: string; ts: number; hostId?: string; hostName?: string; actionId?: string; projectId?: string; roomId?: string; botName?: string;
}
export interface NeedsYouSnapshot extends NeedsYouOverview { items: NeedsYouItem[]; total: number; fromFallback: boolean; updatedAt: number; }
export interface BotCollaborationClientOptions {
  server?: string; token?: string; fetchImpl?: typeof fetch; requestId?: string; afterSequence?: number; beforeSequence?: number;
  includeDirect?: boolean; kind?: BotRoomKind; force?: boolean;
}
const needsYouLoadGate = createCoalescedAsyncGate<NeedsYouSnapshot>(MOBILE_FOCUS_RELOAD_COALESCE_TTL_MS);
const botRoomsLoadGate = createCoalescedAsyncGate<BotRoomRecord[]>(MOBILE_FOCUS_RELOAD_COALESCE_TTL_MS);

/** Strictly monotonic counters — NEVER reset to 0 across session resets. */
let sessionEpoch = 0, activeOpenSeq = 0, roomFetchSeq = 0, latestGroupListSeq = 0, latestDirectListSeq = 0;
const nextRoomFetchSeq = (): number => ++roomFetchSeq;
const activeRoomListLoads = new Set<{ seq: number; epoch: number; liveEpoch: number; disconnectGen: number }>();
const deletedRoomIds = new Set<string>(), deletedRoomAtSeq = new Map<string, number>(), roomGenerations = new Map<string, number>();
const pendingRoomTargets = new Map<string, { afterSeq: number; expectedReplies: number }>(), activeRoomSyncStops = new Map<string, () => void>();
const roomMetadataFetchSeq = new Map<string, number>(), roomCreatedAtFetchSeq = new Map<string, number>();
const roomGen = (id: string): number => roomGenerations.get(id) ?? 0;
const bumpRoomGen = (id: string): number => { const n = roomGen(id) + 1; roomGenerations.set(id, n); return n; };
const isStaleSession = (epoch: number): boolean => epoch !== sessionEpoch;
const isDeletedAtOrAfter = (id: string, reqSeq: number): boolean => deletedRoomIds.has(id) && (deletedRoomAtSeq.get(id) ?? 0) >= reqSeq;
const isStaleRoom = (id: string, gen: number, epoch: number): boolean => epoch !== sessionEpoch || deletedRoomIds.has(id) || roomGen(id) !== gen;
const recordRoomMetaSeq = (id: string, seq: number): void => { if (seq > (roomMetadataFetchSeq.get(id) ?? 0)) roomMetadataFetchSeq.set(id, seq); };
const recordRoomCreatedSeq = (id: string, seq: number): void => { if (seq > (roomCreatedAtFetchSeq.get(id) ?? 0)) roomCreatedAtFetchSeq.set(id, seq); };

export function isStaleMobileRoomMetadata(prev: BotRoomRecord | undefined, incoming: BotRoomRecord, reqSeq?: number): boolean {
  if (!prev) return false;
  const prevSeq = finite(prev.sequence) ?? 0, incSeq = finite(incoming.sequence) ?? 0;
  if (incSeq < prevSeq) return true;
  const prevStopped = finite(prev.stoppedThroughSequence) ?? 0, incStopped = finite(incoming.stoppedThroughSequence) ?? 0;
  if (incStopped < prevStopped) return true;
  const prevRev = finite(prev.runRevision) ?? 0, incRev = finite(incoming.runRevision) ?? 0;
  if (prev.runRevision !== undefined && incoming.runRevision !== undefined && incRev < prevRev) return true;
  if (incSeq === prevSeq && incStopped === prevStopped) {
    if (incRev > prevRev) return false;
    if (incRev < prevRev) return true;
    if (reqSeq !== undefined && reqSeq < (roomMetadataFetchSeq.get(incoming.roomId) ?? 0)) return true;
  }
  return false;
}
function mergeMobileRoomMetadata(prev: BotRoomRecord | undefined, incoming: BotRoomRecord, reqSeq?: number): BotRoomRecord {
  if (!prev) {
    if (reqSeq !== undefined) recordRoomMetaSeq(incoming.roomId, reqSeq);
    return incoming;
  }
  if (isStaleMobileRoomMetadata(prev, incoming, reqSeq)) return prev;
  if (reqSeq !== undefined) recordRoomMetaSeq(incoming.roomId, reqSeq);
  const busy = incoming.busy !== undefined ? incoming.busy : isMobileBotRoomStopped(incoming) ? false : prev.busy;
  return { ...prev, ...incoming, ...(busy !== undefined ? { busy } : {}) };
}
const asRec = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const finite = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

function parseMobileBotRoom409Body(json: unknown): { isBusy: true; activeRunId?: string } | { isBusy: false; code: string; message: string } {
  const rec = asRec(json), errObj = asRec(rec?.error), activeRunId = str(rec?.activeRunId) || str(errObj?.activeRunId) || undefined;
  if (rec?.error === "busy" || errObj?.code === "busy" || Boolean(activeRunId)) return { isBusy: true, ...(activeRunId ? { activeRunId } : {}) };
  return { isBusy: false, code: str(errObj?.code) || "conflict", message: str(errObj?.message) || str(rec?.error) || MOBILE_BOT_ROOM_CONFLICT_MESSAGE };
}

export function normalizeBotRoomReplyMode(raw: unknown): BotRoomReplyMode { return raw === "all" || raw === "mentions" ? raw : "lead"; }
export function normalizeMobileBotRoomKind(raw: unknown): BotRoomKind | undefined { return raw === "direct" || raw === "group" ? raw : undefined; }
export function normalizeMobileBotRoomRunStatus(raw: unknown): BotRoomRunStatus | undefined {
  return raw === "sent" || raw === "answered" || raw === "failed" || raw === "stopped" || raw === "unverified" ? raw : undefined;
}
export function normalizeNeedsYouSource(raw: unknown, fallback?: { botId?: string; agentKey?: string }): NeedsYouSource {
  if (raw === "agent_blocked" || raw === "approval" || raw === "bot_decision" || raw === "handoff" || raw === "schedule") return raw;
  if (raw === "agent" || raw === "blocked_agent") return "agent_blocked";
  if (raw === "project_bot" || raw === "project_bot_item") return "bot_decision";
  if (raw === "assistant" || raw === "pending_action") return "approval";
  return fallback?.botId ? "bot_decision" : fallback?.agentKey ? "agent_blocked" : "approval";
}
export function isMobileBotRoomStopped(room: { sequence?: number; stoppedThroughSequence?: number } | null | undefined): boolean {
  const stopped = finite(room?.stoppedThroughSequence) ?? 0;
  return stopped > 0 && stopped >= (finite(room?.sequence) ?? 0);
}
export function resolveMobileBotRoomSenderName(
  msg: Pick<BotRoomMessage, "role" | "botId" | "botName">, bots?: ReadonlyArray<{ projectId: string; name: string }>,
): string {
  if (msg.role === "user") return "你";
  if (msg.role === "system") return "系统";
  const matched = msg.botId ? (bots ?? (useMobileProjectBots.getState().overview?.projects ?? []).map((p) => p.bot)).find((b) => b.projectId === msg.botId) : undefined;
  return matched?.name || msg.botName || "协作助理";
}
/** Relay rejects client-supplied identity/sequence fields on room message POST. */
export function buildMobileBotRoomMessagePayload(text: string, requestId?: string): { text: string; requestId?: string } {
  const cleanReq = str(requestId);
  return cleanReq ? { text, requestId: cleanReq } : { text };
}

export function normalizeBotRoom(raw: unknown): BotRoomRecord | null {
  const r = asRec(raw), roomId = str(r?.roomId);
  if (!r || !roomId) return null;
  const memberBotIds = Array.isArray(r.memberBotIds) ? r.memberBotIds.map(str).filter(Boolean) : [];
  const seq = finite(r.sequence), stopped = finite(r.stoppedThroughSequence), rev = finite(r.runRevision), unread = finite(r.unreadCount);
  const directBotId = str(r.directBotId) || undefined;
  const kind = normalizeMobileBotRoomKind(r.kind) ?? (directBotId ? "direct" : undefined);
  const hasMore = typeof r.hasMore === "boolean" ? r.hasMore : typeof r.hasMoreMessages === "boolean" ? r.hasMoreMessages : undefined;
  const nextBefore = finite(r.nextBeforeSequence), nextAfter = finite(r.nextAfterSequence);
  return {
    roomId, name: str(r.name) || (kind === "direct" ? "直聊对话" : "协作房间"), memberBotIds, leadBotId: str(r.leadBotId) || memberBotIds[0] || "", replyMode: normalizeBotRoomReplyMode(r.replyMode),
    ...(kind ? { kind } : {}), ...(directBotId ? { directBotId } : {}),
    ...(seq !== undefined ? { sequence: Math.max(0, Math.trunc(seq)) } : {}), ...(stopped !== undefined ? { stoppedThroughSequence: Math.max(0, Math.trunc(stopped)) } : {}),
    ...(rev !== undefined ? { runRevision: Math.max(0, Math.trunc(rev)) } : {}),
    ...(finite(r.createdAt) !== undefined ? { createdAt: finite(r.createdAt) } : {}), ...(finite(r.updatedAt) !== undefined ? { updatedAt: finite(r.updatedAt) } : {}),
    ...(unread !== undefined ? { unreadCount: Math.max(0, Math.trunc(unread)) } : {}), ...(typeof r.lastMessagePreview === "string" ? { lastMessagePreview: r.lastMessagePreview } : {}),
    ...(typeof r.busy === "boolean" ? { busy: r.busy } : {}),
    ...(hasMore !== undefined ? { hasMoreMessages: hasMore } : {}),
    ...(nextBefore !== undefined ? { nextBeforeSequence: Math.trunc(nextBefore) } : {}),
    ...(nextAfter !== undefined ? { nextAfterSequence: Math.trunc(nextAfter) } : {}),
  };
}

export function normalizeBotRoomMessage(raw: unknown, fallbackRoomId: string, bots?: ReadonlyArray<{ projectId: string; name: string }>): BotRoomMessage | null {
  const r = asRec(raw);
  if (!r) return null;
  const role: "user" | "bot" | "system" = r.role === "user" || r.role === "bot" || r.role === "system" ? r.role
    : r.senderType === "user" || r.senderType === "bot" || r.senderType === "system" ? r.senderType : "bot";
  const createdAt = finite(r.createdAt) ?? finite(r.ts) ?? Date.now(), sequence = finite(r.sequence), roomId = str(r.roomId) || fallbackRoomId;
  const messageId = str(r.messageId) || str(r.id) || `msg:${roomId}:${sequence ?? createdAt}`, rawSenderId = str(r.senderId);
  const botId = str(r.botId) || (role === "bot" && rawSenderId && rawSenderId !== "bot" ? rawSenderId : "") || undefined;
  const botList = bots ?? (useMobileProjectBots.getState().overview?.projects ?? []).map((p) => p.bot);
  const resolvedBotName = (str(r.botName) || str(r.senderName) || undefined) || (botId ? botList.find((b) => b.projectId === botId)?.name : undefined);
  const runStatus = normalizeMobileBotRoomRunStatus(r.runStatus);
  const failureReason = str(r.failureReason) || undefined;
  const rawText = typeof r.text === "string" ? r.text : "";
  const text = rawText.trim() ? rawText : (runStatus === "failed" ? (failureReason || "本轮回复未能完成") : rawText);
  return {
    id: messageId, messageId, roomId, role, createdAt, ts: createdAt, text,
    ...(sequence !== undefined ? { sequence: Math.max(0, Math.trunc(sequence)) } : {}), ...(botId ? { botId } : {}), ...(resolvedBotName ? { botName: resolvedBotName } : {}),
    ...(str(r.runId) ? { runId: str(r.runId) } : {}), ...(str(r.incidentKey) ? { incidentKey: str(r.incidentKey) } : {}),
    ...(str(r.replyToMessageId) ? { replyToMessageId: str(r.replyToMessageId) } : {}),
    ...(runStatus ? { runStatus } : {}), ...(failureReason ? { failureReason } : {}),
    ...(Array.isArray(r.mentions) ? { mentions: r.mentions.filter((x): x is string => typeof x === "string") } : {}),
  };
}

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
  const actionId = str(r.actionId) || (source === "approval" && id.startsWith("approval:") ? id.slice("approval:".length) : undefined);
  return {
    id, urgency: r.urgency === "today" ? "today" : "now", source, kind: source, title, summary, subtitle: summary, createdAt, ts: createdAt,
    ...(deviceId ? { deviceId, hostId: deviceId } : {}), ...(str(r.hostName) ? { hostName: str(r.hostName) } : {}),
    ...(str(r.spaceId) ? { spaceId: str(r.spaceId) } : {}), ...(str(r.spaceName) ? { spaceName: str(r.spaceName) } : {}),
    ...(agentKey ? { agentKey } : {}), ...(botId ? { botId, projectId: botId } : {}),
    ...(str(r.itemId) ? { itemId: str(r.itemId) } : {}), ...(str(r.actionLabel) ? { actionLabel: str(r.actionLabel) } : {}),
    ...(actionId ? { actionId } : {}), ...(str(r.roomId) ? { roomId: str(r.roomId) } : {}), ...(str(r.botName) ? { botName: str(r.botName) } : {}),
  };
}

export function normalizeNeedsYouSnapshot(raw: unknown): NeedsYouSnapshot | null {
  const r = asRec(raw);
  if (!r) return null;
  const items = (Array.isArray(r.items) ? r.items : []).map(normalizeNeedsYouItem).filter((it): it is NeedsYouItem => it !== null);
  const generatedAt = finite(r.generatedAt) ?? finite(r.updatedAt) ?? Date.now();
  const nowCount = finite(r.nowCount) ?? items.filter((it) => it.urgency === "now").length;
  const todayCount = finite(r.todayCount) ?? items.filter((it) => it.urgency === "today").length;
  const total = finite(r.total) !== undefined ? Math.max(items.length, Math.trunc(finite(r.total)!)) : items.length;
  return { generatedAt, nowCount: Math.max(0, Math.trunc(nowCount)), todayCount: Math.max(0, Math.trunc(todayCount)), items, total, fromFallback: false, updatedAt: generatedAt };
}

export function buildLocalNeedsYouFallback(input: {
  agentsByHost: Record<string, Agent[]>; devices: Record<string, Device>;
  assistantItems: readonly AssistantItem[]; projectOverview: ProjectBotOverviewSnapshot | null; now?: number;
}): NeedsYouSnapshot {
  const items: NeedsYouItem[] = [];
  const seen = new Set<string>();
  const add = (it: NeedsYouItem) => { if (!seen.has(it.id)) { seen.add(it.id); items.push(it); } };
  for (const agent of allAgents(input.agentsByHost)) {
    const host = input.devices[agent.deviceId];
    if (agent.isShell || !host?.online || agent.status !== "blocked") continue;
    const ts = agent.statusSince ?? agent.updatedAt ?? Date.now();
    const sp = agentSpace(agent);
    const summary = [host.name, sp, agent.preview?.trim() || "等待你的确认或输入"].filter(Boolean).join(" · ");
    add({
      id: `agent:${agent.key}`, urgency: "now", source: "agent_blocked", kind: "agent_blocked", title: agentTitle(agent),
      summary, subtitle: summary, createdAt: ts, ts, agentKey: agent.key, deviceId: agent.deviceId, hostId: agent.deviceId,
      hostName: host.name, ...(sp ? { spaceName: sp } : {}), actionLabel: NEEDS_YOU_DEFAULT_ACTIONS.agent_blocked,
    });
  }
  for (const it of input.assistantItems) {
    if (it.action?.state !== "pending") continue;
    const ts = it.action.createdAt ?? it.ts ?? Date.now();
    const summary = it.text?.trim() || "点按确认或取消执行";
    add({
      id: `approval:${it.action.id}`, urgency: "now", source: "approval", kind: "approval", title: it.action.summary || "助理操作待确认",
      summary, subtitle: summary, createdAt: ts, ts, actionId: it.action.id, itemId: it.id,
      ...(it.action.agent ? { agentKey: it.action.agent } : {}), ...(it.action.device ? { deviceId: it.action.device, hostId: it.action.device } : {}),
      actionLabel: NEEDS_YOU_DEFAULT_ACTIONS.approval,
    });
  }
  for (const entry of input.projectOverview?.projects ?? []) {
    const latest = entry.latestNeedsYouItem;
    if (!latest || latest.status !== "needs_you") continue;
    const ts = latest.updatedAt || entry.latestUpdatedAt || Date.now();
    const summary = [entry.bot.name, latest.summary?.trim() || "需要确认边界或方案"].filter(Boolean).join(" · ");
    add({
      id: `decision:${latest.itemId}`, urgency: "now", source: "bot_decision", kind: "bot_decision",
      title: latest.title || `${entry.bot.name} 等待拍板`, summary, subtitle: summary, createdAt: ts, ts,
      botId: entry.bot.projectId, projectId: entry.bot.projectId, itemId: latest.itemId, botName: entry.bot.name,
      ...(entry.bot.boundAgentKey ? { agentKey: entry.bot.boundAgentKey } : {}),
      ...(entry.bot.deviceId ? { deviceId: entry.bot.deviceId, hostId: entry.bot.deviceId } : {}),
      ...(entry.bot.spaceId ? { spaceId: entry.bot.spaceId } : {}), ...(entry.bot.spaceName ? { spaceName: entry.bot.spaceName } : {}),
      actionLabel: NEEDS_YOU_DEFAULT_ACTIONS.bot_decision,
    });
  }
  items.sort((a, b) => Number(a.urgency !== "now") - Number(b.urgency !== "now") || b.createdAt - a.createdAt);
  const generatedAt = input.now ?? Date.now();
  const nowCount = items.filter((it) => it.urgency === "now").length;
  return { generatedAt, nowCount, todayCount: items.length - nowCount, items, total: items.length, fromFallback: true, updatedAt: generatedAt };
}

export function computeNeedsYouBadgeCount(input: {
  agentsByHost: Record<string, Agent[]>; devices: Record<string, Device>;
  assistantItems: readonly AssistantItem[]; projectOverview: ProjectBotOverviewSnapshot | null; remoteTotal?: number | null;
}): number {
  const local = buildLocalNeedsYouFallback(input).total;
  return typeof input.remoteTotal === "number" && Number.isFinite(input.remoteTotal) && input.remoteTotal > local ? Math.trunc(input.remoteTotal) : local;
}

interface MobileBotCollaborationState {
  needsYou: NeedsYouSnapshot | null; rooms: BotRoomRecord[]; messagesByRoom: Record<string, BotRoomMessage[]>;
  activeRoomId: string | null; loadingNeedsYou: boolean; loadingRooms: boolean; sendingRoomId: string | null; error: string | null;
  setActiveRoomId: (roomId: string | null) => void; reset: () => void;
}
const INITIAL = {
  needsYou: null as NeedsYouSnapshot | null, rooms: [] as BotRoomRecord[], messagesByRoom: {} as Record<string, BotRoomMessage[]>,
  activeRoomId: null as string | null, loadingNeedsYou: false, loadingRooms: false, sendingRoomId: null as string | null, error: null as string | null,
};
export const useMobileBotCollaboration = create<MobileBotCollaborationState>()((set) => ({
  ...INITIAL,
  setActiveRoomId: (activeRoomId) => {
    activeOpenSeq += 1;
    set({ activeRoomId });
  },
  reset: () => {
    sessionEpoch += 1;
    activeOpenSeq += 1;
    for (const stop of activeRoomSyncStops.values()) stop();
    activeRoomSyncStops.clear(); deletedRoomIds.clear(); deletedRoomAtSeq.clear(); roomGenerations.clear();
    pendingRoomTargets.clear(); roomMetadataFetchSeq.clear(); roomCreatedAtFetchSeq.clear();
    latestGroupListSeq = 0; latestDirectListSeq = 0; activeRoomListLoads.clear();
    needsYouLoadGate.invalidate(); botRoomsLoadGate.invalidate();
    resetMobileBotRoomLiveSync();
    set({ ...INITIAL });
  },
}));

async function collabRequest<T>(path: string, init: { method?: string; body?: unknown } = {}, opts?: BotCollaborationClientOptions): Promise<{ status: number; ok: boolean; data: T | null }> {
  const server = (opts?.server ?? useSettings.getState().server ?? "").replace(/\/+$/, "");
  if (!server) throw new Error("尚未连接中继服务");
  const token = opts?.token ?? (await loadToken()), controller = new AbortController(), timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await (opts?.fetchImpl ?? fetch)(`${server}${path}`, {
      method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined, signal: controller.signal,
    });
    return { status: res.status, ok: res.ok, data: (await res.json().catch(() => null)) as T | null };
  } finally { clearTimeout(timer); }
}

const currentFallback = (): NeedsYouSnapshot => buildLocalNeedsYouFallback({
  agentsByHost: useLive.getState().agents, devices: useLive.getState().devices,
  assistantItems: useAssistant.getState().items, projectOverview: useMobileProjectBots.getState().overview,
});
function mergeMobileRoomMessages(existing: readonly BotRoomMessage[], incoming: readonly BotRoomMessage[]): BotRoomMessage[] {
  const map = new Map<string, BotRoomMessage>();
  for (const m of existing) map.set(m.messageId || m.id, m);
  for (const m of incoming) map.set(m.messageId || m.id, m);
  const list = [...map.values()];
  return list.some((m) => (m.sequence ?? 0) > 0) ? list.sort((a, b) => ((a.sequence ?? Number.MAX_SAFE_INTEGER) - (b.sequence ?? Number.MAX_SAFE_INTEGER)) || a.ts - b.ts) : list;
}

export async function loadMobileNeedsYou(opts?: BotCollaborationClientOptions): Promise<NeedsYouSnapshot> {
  const epoch = sessionEpoch;
  const server = opts?.server ?? useSettings.getState().server;
  if (!server || isMockServer(server)) { const fb = currentFallback(); useMobileBotCollaboration.setState({ needsYou: fb, loadingNeedsYou: false, error: null }); return fb; }
  return needsYouLoadGate.run(`${epoch}:${server}`, async () => {
    useMobileBotCollaboration.setState({ loadingNeedsYou: true });
    try {
      const res = await collabRequest<unknown>(NEEDS_YOU_API_PATH, { method: "GET" }, opts);
      const fb = currentFallback();
      if (isStaleSession(epoch)) return fb;
      const remote = res.ok && res.data ? normalizeNeedsYouSnapshot(res.data) : null;
      if (!remote) {
        if (!isStaleSession(epoch)) useMobileBotCollaboration.setState({ needsYou: fb, loadingNeedsYou: false, error: null });
        return fb;
      }
      const map = new Map<string, NeedsYouItem>(fb.items.map((x) => [x.id, x]));
      for (const item of remote.items) map.set(item.id, item);
      const items = [...map.values()].sort((a, b) => Number(a.urgency !== "now") - Number(b.urgency !== "now") || b.createdAt - a.createdAt);
      const snap: NeedsYouSnapshot = {
        generatedAt: remote.generatedAt, nowCount: Math.max(remote.nowCount, items.filter((it) => it.urgency === "now").length),
        todayCount: Math.max(remote.todayCount, items.filter((it) => it.urgency === "today").length),
        items, total: Math.max(items.length, remote.total), fromFallback: false, updatedAt: remote.generatedAt,
      };
      if (!isStaleSession(epoch)) useMobileBotCollaboration.setState({ needsYou: snap, loadingNeedsYou: false, error: null });
      return snap;
    } catch {
      const fb = currentFallback();
      if (!isStaleSession(epoch)) useMobileBotCollaboration.setState({ needsYou: fb, loadingNeedsYou: false, error: null });
      return fb;
    }
  }, () => useMobileBotCollaboration.getState().needsYou ?? currentFallback(), { force: opts?.force, bypass: Boolean(opts?.fetchImpl) });
}

export function resetBotCollaborationSession(): void {
  useMobileBotCollaboration.getState().reset();
}

export async function loadMobileBotRooms(opts?: BotCollaborationClientOptions): Promise<BotRoomRecord[]> {
  const epoch = sessionEpoch, capturedLiveEpoch = getMobileBotRoomLiveSyncEpoch(), capturedDisconnectGen = getMobileBotRoomLinkDisconnectGen();
  const isListFenced = (): boolean => isStaleSession(epoch) || capturedLiveEpoch !== getMobileBotRoomLiveSyncEpoch() || capturedDisconnectGen !== getMobileBotRoomLinkDisconnectGen();
  const server = opts?.server ?? useSettings.getState().server;
  if (!server || isMockServer(server)) return useMobileBotCollaboration.getState().rooms;
  const startGens = new Map(roomGenerations), listReqSeq = nextRoomFetchSeq();
  const coversGroup = opts?.kind !== "direct", coversDirect = opts?.kind === "direct" || Boolean(opts?.includeDirect);
  const qs = new URLSearchParams();
  if (opts?.kind === "direct" || opts?.kind === "group") qs.set("kind", opts.kind);
  else if (opts?.includeDirect) qs.set("includeDirect", "1");
  const listPath = qs.toString() ? `${BOT_ROOMS_API_PATH}?${qs.toString()}` : BOT_ROOMS_API_PATH;
  const gateKey = `${epoch}:${capturedLiveEpoch}:${capturedDisconnectGen}:${server}:${listPath}`;
  return botRoomsLoadGate.run(gateKey, async () => {
    const loadToken = { seq: listReqSeq, epoch, liveEpoch: capturedLiveEpoch, disconnectGen: capturedDisconnectGen };
    activeRoomListLoads.add(loadToken);
    useMobileBotCollaboration.setState({ loadingRooms: true });
    try {
      const res = await collabRequest<{ rooms?: unknown[] }>(listPath, { method: "GET" }, opts);
      if (isListFenced()) return isStaleSession(epoch) ? [] : useMobileBotCollaboration.getState().rooms;
      if (!res.ok || !res.data) return useMobileBotCollaboration.getState().rooms;
      let nextRoomsSnapshot: BotRoomRecord[] = useMobileBotCollaboration.getState().rooms;
      useMobileBotCollaboration.setState((s) => {
        if (isListFenced()) { nextRoomsSnapshot = s.rooms; return s; }
        const groupFresh = coversGroup && listReqSeq >= latestGroupListSeq, directFresh = coversDirect && listReqSeq >= latestDirectListSeq;
        if (!groupFresh && !directFresh) { nextRoomsSnapshot = s.rooms; return s; }
        const prevById = new Map(s.rooms.map((r) => [r.roomId, r])), returnedIds = new Set<string>();
        const mergedFromServer = (Array.isArray(res.data?.rooms) ? res.data.rooms : []).map(normalizeBotRoom)
          .filter((r): r is BotRoomRecord => r !== null && !deletedRoomIds.has(r.roomId) && !isDeletedAtOrAfter(r.roomId, listReqSeq) && (r.kind === "direct" ? directFresh : groupFresh))
          .map((r) => {
            returnedIds.add(r.roomId);
            if ((startGens.get(r.roomId) ?? 0) !== roomGen(r.roomId)) return prevById.get(r.roomId) ?? r;
            const merged = mergeMobileRoomMetadata(prevById.get(r.roomId), r, listReqSeq);
            applyMobileBotRoomLiveReplies({ ...merged, messages: s.messagesByRoom[merged.roomId] ?? [] }, undefined, { requireOpen: true, capturedEpoch: capturedLiveEpoch, capturedDisconnectGen });
            return merged;
          });
        const preserved = s.rooms.filter((r) => {
          if (returnedIds.has(r.roomId) || deletedRoomIds.has(r.roomId)) return false;
          if ((roomCreatedAtFetchSeq.get(r.roomId) ?? 0) > listReqSeq || (roomMetadataFetchSeq.get(r.roomId) ?? 0) > listReqSeq) return true;
          return r.kind === "direct" ? !directFresh : !groupFresh;
        });
        if (groupFresh) latestGroupListSeq = listReqSeq;
        if (directFresh) latestDirectListSeq = listReqSeq;
        nextRoomsSnapshot = [...preserved, ...mergedFromServer];
        const nextIdSet = new Set(nextRoomsSnapshot.map((r) => r.roomId));
        for (const prevRoom of s.rooms) if (!nextIdSet.has(prevRoom.roomId)) clearMobileBotRoomLiveReplies(prevRoom.roomId);
        return { rooms: nextRoomsSnapshot, error: null };
      });
      return nextRoomsSnapshot;
    } catch {
      return isStaleSession(epoch) ? [] : useMobileBotCollaboration.getState().rooms;
    } finally {
      activeRoomListLoads.delete(loadToken);
      const curLive = getMobileBotRoomLiveSyncEpoch(), curDisc = getMobileBotRoomLinkDisconnectGen();
      for (const t of activeRoomListLoads) if (t.epoch !== sessionEpoch || t.liveEpoch !== curLive || t.disconnectGen !== curDisc) activeRoomListLoads.delete(t);
      if (!isStaleSession(epoch)) useMobileBotCollaboration.setState({ loadingRooms: activeRoomListLoads.size > 0 });
    }
  }, () => useMobileBotCollaboration.getState().rooms, { force: opts?.force, bypass: Boolean(opts?.fetchImpl) });
}

export async function openDirectMobileBotRoom(botId: string, opts?: BotCollaborationClientOptions): Promise<BotRoomRecord | null> {
  const cleanBotId = botId.trim();
  if (!cleanBotId) throw new Error("缺少协作助理标识");
  const epoch = sessionEpoch;
  const openSeq = ++activeOpenSeq;
  const server = opts?.server ?? useSettings.getState().server;
  if (!server || isMockServer(server)) {
    const existing = useMobileBotCollaboration.getState().rooms.find((r) => r.kind === "direct" && r.directBotId === cleanBotId);
    if (existing) {
      useMobileBotCollaboration.setState({ activeRoomId: existing.roomId, error: null });
      return existing;
    }
    const botMeta = (useMobileProjectBots.getState().overview?.projects ?? []).find((p) => p.bot.projectId === cleanBotId)?.bot;
    const now = Date.now();
    const room: BotRoomRecord = {
      roomId: `direct:${cleanBotId}`, name: botMeta?.name || "直聊对话", kind: "direct", directBotId: cleanBotId,
      memberBotIds: [cleanBotId], leadBotId: cleanBotId, replyMode: "lead", sequence: 0, stoppedThroughSequence: 0, runRevision: 0, busy: false, createdAt: now, updatedAt: now,
    };
    deletedRoomIds.delete(room.roomId); deletedRoomAtSeq.delete(room.roomId); bumpRoomGen(room.roomId);
    useMobileBotCollaboration.setState((s) => ({
      rooms: [room, ...s.rooms.filter((x) => x.roomId !== room.roomId)], activeRoomId: room.roomId, error: null,
    }));
    return room;
  }
  const reqSeq = nextRoomFetchSeq(), capturedLiveEpoch = getMobileBotRoomLiveSyncEpoch(), capturedDisconnectGen = getMobileBotRoomLinkDisconnectGen();
  let res: { status: number; ok: boolean; data: { room?: unknown; messages?: unknown[]; liveReplies?: unknown; hasMore?: boolean; nextBeforeSequence?: number; error?: { code?: string; message?: string } | string } | null };
  try {
    res = await collabRequest(`${BOT_ROOMS_API_PATH}/direct`, { method: "POST", body: { botId: cleanBotId } }, opts);
  } catch (err) {
    if (isStaleSession(epoch)) return null;
    throw err;
  }
  if (isStaleSession(epoch) || capturedDisconnectGen !== getMobileBotRoomLinkDisconnectGen()) return null;
  if (!res.ok) {
    const errObj = asRec(res.data?.error);
    const code = str(errObj?.code) || (res.status === 404 ? "not_found" : "internal");
    throw createMobileBotRoomHttpError(res.status, code, str(errObj?.message) || str(res.data?.error) || `打开直聊房间失败 (${res.status})`);
  }
  const parsed = normalizeBotRoom(res.data?.room);
  if (!parsed) throw new Error(`打开直聊房间返回数据异常 (${res.status})`);
  const roomId = parsed.roomId;
  if (isDeletedAtOrAfter(roomId, reqSeq)) return null;
  const rawRoomRec = asRec(res.data?.room);
  const incomingMsgs = [...(Array.isArray(rawRoomRec?.messages) ? rawRoomRec.messages : []), ...(Array.isArray(res.data?.messages) ? res.data.messages : [])]
    .map((m) => normalizeBotRoomMessage(m, roomId)).filter((m): m is BotRoomMessage => m !== null);
  const incomingCandidate: BotRoomRecord = {
    ...parsed, kind: "direct", directBotId: parsed.directBotId || cleanBotId,
    ...(typeof res.data?.hasMore === "boolean" && parsed.hasMoreMessages === undefined ? { hasMoreMessages: res.data.hasMore } : {}),
    ...(finite(res.data?.nextBeforeSequence) !== undefined && parsed.nextBeforeSequence === undefined ? { nextBeforeSequence: Math.trunc(res.data!.nextBeforeSequence!) } : {}),
  };
  if (deletedRoomIds.has(roomId)) { deletedRoomIds.delete(roomId); deletedRoomAtSeq.delete(roomId); bumpRoomGen(roomId); }
  const isActiveIntent = openSeq === activeOpenSeq;
  let resolvedRoom: BotRoomRecord | null = null;
  useMobileBotCollaboration.setState((s) => {
    if (isStaleSession(epoch) || capturedDisconnectGen !== getMobileBotRoomLinkDisconnectGen() || isDeletedAtOrAfter(roomId, reqSeq)) return s;
    const existing = s.rooms.find((x) => x.roomId === roomId);
    const staleMeta = isStaleMobileRoomMetadata(existing, incomingCandidate, reqSeq);
    const nextRoom = staleMeta && existing ? existing : (recordRoomMetaSeq(roomId, reqSeq), recordRoomCreatedSeq(roomId, reqSeq), mergeMobileRoomMetadata(existing, incomingCandidate, reqSeq));
    resolvedRoom = nextRoom;
    const prevMsgs = s.messagesByRoom[roomId] ?? [];
    const mergedMsgs = staleMeta ? mergeMobileRoomMessages(incomingMsgs, prevMsgs) : mergeMobileRoomMessages(prevMsgs, incomingMsgs);
    const directIncomingLive = !staleMeta && Object.prototype.hasOwnProperty.call(res.data ?? {}, "liveReplies") ? res.data?.liveReplies : undefined;
    applyMobileBotRoomLiveReplies({ ...nextRoom, messages: mergedMsgs }, directIncomingLive, { requireOpen: true, capturedEpoch: capturedLiveEpoch, capturedDisconnectGen });
    const nextRooms = existing
      ? (isActiveIntent ? [nextRoom, ...s.rooms.filter((x) => x.roomId !== roomId)] : s.rooms.map((x) => (x.roomId === roomId ? nextRoom : x)))
      : (isActiveIntent ? [nextRoom, ...s.rooms] : [...s.rooms, nextRoom]);
    return { rooms: nextRooms, messagesByRoom: { ...s.messagesByRoom, [roomId]: mergedMsgs }, ...(isActiveIntent ? { activeRoomId: roomId, error: null } : {}) };
  });
  return isStaleSession(epoch) || capturedDisconnectGen !== getMobileBotRoomLinkDisconnectGen() || !isActiveIntent ? null : resolvedRoom;
}

export async function loadMobileBotRoomMessages(roomId: string, opts?: BotCollaborationClientOptions): Promise<BotRoomMessage[]> {
  const epoch = sessionEpoch;
  if (deletedRoomIds.has(roomId)) return [];
  const server = opts?.server ?? useSettings.getState().server;
  if (!server || isMockServer(server)) return useMobileBotCollaboration.getState().messagesByRoom[roomId] ?? [];
  const capturedGen = roomGen(roomId), capturedSubGen = getMobileBotRoomLiveSubGen(roomId);
  const capturedLiveEpoch = getMobileBotRoomLiveSyncEpoch(), capturedDisconnectGen = getMobileBotRoomLinkDisconnectGen();
  const isFencedLoad = (): boolean => isStaleRoom(roomId, capturedGen, epoch) || capturedLiveEpoch !== getMobileBotRoomLiveSyncEpoch() || capturedDisconnectGen !== getMobileBotRoomLinkDisconnectGen() || capturedSubGen !== getMobileBotRoomLiveSubGen(roomId);
  const reqSeq = nextRoomFetchSeq(), qs = new URLSearchParams(), isHistory = typeof opts?.beforeSequence === "number" && Number.isFinite(opts.beforeSequence) && opts.beforeSequence > 0;
  if (typeof opts?.afterSequence === "number" && Number.isFinite(opts.afterSequence) && opts.afterSequence >= 0) qs.set("afterSequence", String(Math.trunc(opts.afterSequence)));
  if (isHistory) qs.set("beforeSequence", String(Math.trunc(opts!.beforeSequence!)));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  const endFlight = isHistory ? beginMobileBotRoomHistoryFetch(roomId) : beginMobileBotRoomLiveFetch(roomId);
  try {
    const res = await collabRequest<{ rooms?: unknown[]; room?: unknown; messages?: unknown[]; liveReplies?: unknown; hasMore?: boolean; nextBeforeSequence?: number; nextAfterSequence?: number }>(
      `${BOT_ROOMS_API_PATH}/${encodeURIComponent(roomId)}/messages${suffix}`, { method: "GET" }, opts,
    );
    if (isFencedLoad()) return deletedRoomIds.has(roomId) || isStaleSession(epoch) ? [] : (useMobileBotCollaboration.getState().messagesByRoom[roomId] ?? []);
    if (!res.ok || !res.data) return deletedRoomIds.has(roomId) ? [] : (useMobileBotCollaboration.getState().messagesByRoom[roomId] ?? []);
    const parsedRoom = normalizeBotRoom(res.data.room), incoming = (Array.isArray(res.data.messages) ? res.data.messages : []).map((m) => normalizeBotRoomMessage(m, roomId)).filter((m): m is BotRoomMessage => m !== null);
    const parsedRooms = Array.isArray(res.data.rooms) ? res.data.rooms.map(normalizeBotRoom).filter((r): r is BotRoomRecord => r !== null && !deletedRoomIds.has(r.roomId)) : null;
    const isAfterOnly = opts?.afterSequence !== undefined && !isHistory;
    useMobileBotCollaboration.setState((s) => {
      if (isFencedLoad()) return s;
      const prevById = new Map(s.rooms.map((r) => [r.roomId, r]));
      const prevRoom = prevById.get(roomId);
      const staleTarget = Boolean(parsedRoom && isStaleMobileRoomMetadata(prevRoom, parsedRoom, reqSeq));
      const mergedMsgs = Array.isArray(res.data?.messages)
        ? (staleTarget ? mergeMobileRoomMessages(incoming, s.messagesByRoom[roomId] ?? []) : mergeMobileRoomMessages(s.messagesByRoom[roomId] ?? [], incoming))
        : (s.messagesByRoom[roomId] ?? []);
      const baseRooms = parsedRooms ? parsedRooms.map((r) => mergeMobileRoomMetadata(prevById.get(r.roomId), r, reqSeq)) : s.rooms;
      if (staleTarget && prevRoom) {
        applyMobileBotRoomLiveReplies({ ...prevRoom, messages: mergedMsgs }, undefined, { requireOpen: true, capturedSubGen, capturedEpoch: capturedLiveEpoch, capturedDisconnectGen });
        const rooms = baseRooms.some((r) => r.roomId === roomId) ? baseRooms.map((r) => (r.roomId === roomId ? prevRoom : r)) : [prevRoom, ...baseRooms];
        return { rooms, messagesByRoom: { ...s.messagesByRoom, [roomId]: mergedMsgs }, error: null };
      }
      const mergedTarget = parsedRoom ? mergeMobileRoomMetadata(prevRoom, parsedRoom, reqSeq) : prevRoom;
      const target = pendingRoomTargets.get(roomId);
      const resolvedDone = Boolean(target && mergedMsgs.filter((m) => m.role === "bot" && (m.sequence ?? 0) > target.afterSeq).length >= target.expectedReplies) || isMobileBotRoomStopped(mergedTarget);
      if (resolvedDone) pendingRoomTargets.delete(roomId);
      const hasMoreMessages = !isAfterOnly && typeof res.data?.hasMore === "boolean" ? res.data.hasMore : prevRoom?.hasMoreMessages;
      const nextBeforeSequence = !isAfterOnly && finite(res.data?.nextBeforeSequence) !== undefined ? Math.trunc(res.data!.nextBeforeSequence!) : !isAfterOnly && res.data?.hasMore === false ? undefined : prevRoom?.nextBeforeSequence;
      const nextAfterSequence = finite(res.data?.nextAfterSequence) !== undefined ? Math.trunc(res.data!.nextAfterSequence!) : prevRoom?.nextAfterSequence;
      const pageMeta = { ...(hasMoreMessages !== undefined ? { hasMoreMessages } : {}), ...(nextBeforeSequence !== undefined ? { nextBeforeSequence } : {}), ...(nextAfterSequence !== undefined ? { nextAfterSequence } : {}) };
      const nextTarget = mergedTarget
        ? { ...mergedTarget, ...pageMeta, ...(resolvedDone && asRec(res.data?.room)?.busy === undefined ? { busy: false } : {}) }
        : undefined;
      if (nextTarget) applyMobileBotRoomLiveReplies({ ...nextTarget, messages: mergedMsgs }, isHistory ? undefined : res.data?.liveReplies, { requireOpen: true, capturedSubGen, capturedEpoch: capturedLiveEpoch, capturedDisconnectGen });
      const rooms = nextTarget ? (baseRooms.some((r) => r.roomId === roomId) ? baseRooms.map((r) => (r.roomId === roomId ? nextTarget : r)) : [nextTarget, ...baseRooms]) : baseRooms;
      return { rooms, messagesByRoom: { ...s.messagesByRoom, [roomId]: mergedMsgs }, error: null };
    });
    return isStaleSession(epoch) ? [] : (useMobileBotCollaboration.getState().messagesByRoom[roomId] ?? []);
  } catch {
    return isStaleSession(epoch) || deletedRoomIds.has(roomId) ? [] : (useMobileBotCollaboration.getState().messagesByRoom[roomId] ?? []);
  } finally { endFlight(); }
}
export const loadMobileBotRoomDetail = loadMobileBotRoomMessages;

registerMobileBotRoomLiveRefresher(async (roomId: string) => {
  const st = useMobileBotCollaboration.getState(), curRoom = st.rooms.find((r) => r.roomId === roomId);
  const maxSeq = (st.messagesByRoom[roomId] ?? []).reduce((mx, m) => Math.max(mx, m.sequence ?? 0), curRoom?.nextAfterSequence ?? 0);
  await loadMobileBotRoomMessages(roomId, maxSeq > 0 ? { afterSequence: maxSeq } : undefined);
});

export function startMobileBotRoomMessageSync(roomId: string, opts?: BotCollaborationClientOptions & { intervalMs?: number; maxCycles?: number }): () => void {
  activeRoomSyncStops.get(roomId)?.();
  let stopped = false, timer: ReturnType<typeof setTimeout> | null = null, cycles = 0;
  const intervalMs = Math.max(20, opts?.intervalMs ?? MOBILE_BOT_ROOM_POLL_INTERVAL_MS), maxCycles = Math.max(1, opts?.maxCycles ?? MOBILE_BOT_ROOM_POLL_MAX_CYCLES);
  const capturedGen = roomGen(roomId), capturedEpoch = sessionEpoch;
  const stop = () => { stopped = true; if (timer) { clearTimeout(timer); timer = null; } if (activeRoomSyncStops.get(roomId) === stop) activeRoomSyncStops.delete(roomId); };
  activeRoomSyncStops.set(roomId, stop);
  const tick = async () => {
    if (stopped || isStaleRoom(roomId, capturedGen, capturedEpoch)) { stop(); return; }
    cycles += 1;
    const st = useMobileBotCollaboration.getState(), curRoom = st.rooms.find((r) => r.roomId === roomId);
    const maxSeq = (st.messagesByRoom[roomId] ?? []).reduce((mx, m) => Math.max(mx, m.sequence ?? 0), curRoom?.nextAfterSequence ?? 0);
    await loadMobileBotRoomMessages(roomId, maxSeq > 0 ? { ...opts, afterSequence: maxSeq } : opts);
    const room = useMobileBotCollaboration.getState().rooms.find((r) => r.roomId === roomId);
    if (stopped || isStaleRoom(roomId, capturedGen, capturedEpoch) || !room || isMobileBotRoomStopped(room) || room.busy === false || cycles >= maxCycles) { stop(); return; }
    timer = setTimeout(() => { void tick(); }, intervalMs);
  };
  timer = setTimeout(() => { void tick(); }, intervalMs);
  return stop;
}

export async function createMobileBotRoom(
  input: { name: string; memberBotIds: string[]; leadBotId: string; replyMode: BotRoomReplyMode }, opts?: BotCollaborationClientOptions,
): Promise<BotRoomRecord> {
  const epoch = sessionEpoch, openSeq = ++activeOpenSeq;
  const payload = { name: input.name.trim() || "多助理房间", memberBotIds: input.memberBotIds, leadBotId: input.leadBotId || input.memberBotIds[0] || "", replyMode: normalizeBotRoomReplyMode(input.replyMode) };
  const server = opts?.server ?? useSettings.getState().server;
  if (!server || isMockServer(server)) {
    const room: BotRoomRecord = { roomId: `room-${Date.now()}`, ...payload, createdAt: Date.now(), updatedAt: Date.now() };
    deletedRoomIds.delete(room.roomId); deletedRoomAtSeq.delete(room.roomId); bumpRoomGen(room.roomId);
    useMobileBotCollaboration.setState((s) => ({ rooms: [room, ...s.rooms], activeRoomId: room.roomId }));
    return room;
  }
  const createdSeq = nextRoomFetchSeq();
  const res = await collabRequest<{ room?: unknown; error?: { message?: string } }>(BOT_ROOMS_API_PATH, { method: "POST", body: payload }, opts);
  const room = normalizeBotRoom(res.data?.room);
  if (!res.ok || !room) throw new Error(res.data?.error?.message || `创建房间失败 (${res.status})`);
  if (isStaleSession(epoch) || isDeletedAtOrAfter(room.roomId, createdSeq)) return room;
  deletedRoomIds.delete(room.roomId); deletedRoomAtSeq.delete(room.roomId); bumpRoomGen(room.roomId);
  recordRoomMetaSeq(room.roomId, createdSeq); recordRoomCreatedSeq(room.roomId, createdSeq);
  const isActiveIntent = openSeq === activeOpenSeq;
  useMobileBotCollaboration.setState((s) => {
    if (isStaleSession(epoch) || isDeletedAtOrAfter(room.roomId, createdSeq)) return s;
    return {
      rooms: [room, ...s.rooms.filter((x) => x.roomId !== room.roomId)],
      ...(isActiveIntent ? { activeRoomId: room.roomId, error: null } : {}),
    };
  });
  return room;
}

export async function deleteMobileBotRoom(roomId: string, opts?: BotCollaborationClientOptions): Promise<void> {
  const epoch = sessionEpoch;
  const server = opts?.server ?? useSettings.getState().server;
  if (server && !isMockServer(server)) {
    const res = await collabRequest<{ ok?: boolean }>(`${BOT_ROOMS_API_PATH}/${encodeURIComponent(roomId)}`, { method: "DELETE" }, opts);
    if (isStaleSession(epoch)) return;
    if (!res.ok && res.status !== 404) throw new Error(`删除房间失败 (${res.status})`);
  }
  if (isStaleSession(epoch)) return;
  const delSeq = nextRoomFetchSeq();
  deletedRoomIds.add(roomId); deletedRoomAtSeq.set(roomId, delSeq); bumpRoomGen(roomId); pendingRoomTargets.delete(roomId);
  roomMetadataFetchSeq.delete(roomId); roomCreatedAtFetchSeq.delete(roomId); activeRoomSyncStops.get(roomId)?.();
  clearMobileBotRoomLiveReplies(roomId);
  useMobileBotCollaboration.setState((s) => {
    if (isStaleSession(epoch)) return s;
    const messagesByRoom = { ...s.messagesByRoom };
    delete messagesByRoom[roomId];
    return { rooms: s.rooms.filter((r) => r.roomId !== roomId), messagesByRoom, activeRoomId: s.activeRoomId === roomId ? null : s.activeRoomId };
  });
}

let localOptimisticSeq = 0;

export async function sendMobileBotRoomMessage(roomId: string, text: string, opts?: BotCollaborationClientOptions): Promise<BotRoomMessage[]> {
  const epoch = sessionEpoch;
  if (deletedRoomIds.has(roomId)) return [];
  const clean = text.trim();
  if (!clean) return useMobileBotCollaboration.getState().messagesByRoom[roomId] ?? [];
  const capturedGen = roomGen(roomId), reqSeq = nextRoomFetchSeq();
  const now = Date.now();
  const optimisticId = `local-${now}-${++localOptimisticSeq}`;
  const optimistic: BotRoomMessage = { id: optimisticId, messageId: optimisticId, roomId, role: "user", text: clean, createdAt: now, ts: now };
  useMobileBotCollaboration.setState((s) => ({ sendingRoomId: roomId, messagesByRoom: { ...s.messagesByRoom, [roomId]: [...(s.messagesByRoom[roomId] ?? []), optimistic] } }));
  try {
    const server = opts?.server ?? useSettings.getState().server;
    if (!server || isMockServer(server)) return useMobileBotCollaboration.getState().messagesByRoom[roomId] ?? [];
    const res = await collabRequest<{ message?: unknown; messages?: unknown[]; replies?: unknown[]; handoffs?: Array<{ status?: string }>; room?: unknown; error?: unknown; activeRunId?: string }>(
      `${BOT_ROOMS_API_PATH}/${encodeURIComponent(roomId)}/messages`, { method: "POST", body: buildMobileBotRoomMessagePayload(clean, opts?.requestId) }, opts,
    );
    if (isStaleRoom(roomId, capturedGen, epoch)) return [];
    if (res.status === 409) {
      const parsed409 = parseMobileBotRoom409Body(res.data);
      if (parsed409.isBusy) throw new MobileBotRoomBusyError(parsed409.activeRunId);
      throw createMobileBotRoomHttpError(409, parsed409.code, parsed409.message);
    }
    if (!res.ok) {
      const errObj = asRec(res.data?.error);
      const code = str(errObj?.code) || (res.status === 404 ? "not_found" : "internal");
      const msg = str(errObj?.message) || str(res.data?.error) || `发送房间消息失败 (${res.status})`;
      throw createMobileBotRoomHttpError(res.status, code, msg);
    }
    const rawList = [...(res.data?.message ? [res.data.message] : []), ...(Array.isArray(res.data?.replies) ? res.data.replies : []), ...(Array.isArray(res.data?.messages) ? res.data.messages : [])];
    const incoming = rawList.map((m) => normalizeBotRoomMessage(m, roomId)).filter((m): m is BotRoomMessage => m !== null);
    const updatedRoom = normalizeBotRoom(res.data?.room);
    const activeHandoffs = Array.isArray(res.data?.handoffs) ? res.data.handoffs.filter((h) => h?.status === "queued" || h?.status === "running").length : 0;
    const replacesOptimistic = incoming.some((m) => m.role === "user" && m.text.trim() === clean);
    const userSeq = incoming.find((m) => m.role === "user")?.sequence ?? updatedRoom?.sequence ?? 0;
    useMobileBotCollaboration.setState((s) => {
      if (isStaleRoom(roomId, capturedGen, epoch)) return s;
      const base = replacesOptimistic ? (s.messagesByRoom[roomId] ?? []).filter((m) => m.id !== optimistic.id) : (s.messagesByRoom[roomId] ?? []);
      const curRoom = s.rooms.find((r) => r.roomId === roomId);
      const staleMeta = updatedRoom ? isStaleMobileRoomMetadata(curRoom, updatedRoom, reqSeq) : reqSeq < (roomMetadataFetchSeq.get(roomId) ?? 0);
      if (staleMeta) return { messagesByRoom: { ...s.messagesByRoom, [roomId]: mergeMobileRoomMessages(incoming, base) } };
      const mergedRoom = updatedRoom ? mergeMobileRoomMetadata(curRoom, updatedRoom, reqSeq) : curRoom;
      recordRoomMetaSeq(roomId, reqSeq);
      const stopped = isMobileBotRoomStopped(mergedRoom);
      if (!stopped && activeHandoffs > 0) pendingRoomTargets.set(roomId, { afterSeq: userSeq, expectedReplies: activeHandoffs });
      const nextRoom = mergedRoom
        ? { ...mergedRoom, ...(!stopped && activeHandoffs > 0 && asRec(res.data?.room)?.busy === undefined ? { busy: true } : {}) }
        : null;
      const nextMsgs = mergeMobileRoomMessages(base, incoming);
      if (nextRoom) applyMobileBotRoomLiveReplies({ ...nextRoom, messages: nextMsgs }, undefined, { requireOpen: true });
      return {
        messagesByRoom: { ...s.messagesByRoom, [roomId]: nextMsgs },
        ...(nextRoom ? { rooms: s.rooms.map((r) => (r.roomId === nextRoom.roomId ? nextRoom : r)) } : {}),
      };
    });
    return isStaleSession(epoch) ? [] : (useMobileBotCollaboration.getState().messagesByRoom[roomId] ?? []);
  } catch (err) {
    if (!isStaleSession(epoch)) {
      useMobileBotCollaboration.setState((s) => {
        const existing = s.messagesByRoom[roomId];
        if (!existing) return s;
        const filtered = existing.filter((m) => m.id !== optimistic.id);
        return filtered.length === existing.length ? s : { messagesByRoom: { ...s.messagesByRoom, [roomId]: filtered } };
      });
    }
    if (isStaleSession(epoch)) return [];
    throw err;
  } finally {
    if (!isStaleSession(epoch)) useMobileBotCollaboration.setState((s) => ({ sendingRoomId: s.sendingRoomId === roomId ? null : s.sendingRoomId }));
  }
}

export async function stopMobileBotRoom(roomId: string, opts?: BotCollaborationClientOptions): Promise<BotRoomRecord | null> {
  const epoch = sessionEpoch;
  if (deletedRoomIds.has(roomId)) return null;
  const capturedGen = roomGen(roomId), reqSeq = nextRoomFetchSeq();
  const server = opts?.server ?? useSettings.getState().server;
  if (!server || isMockServer(server)) {
    pendingRoomTargets.delete(roomId); activeRoomSyncStops.get(roomId)?.(); clearMobileBotRoomLiveReplies(roomId);
    return null;
  }
  const res = await collabRequest<{ ok?: boolean; room?: unknown }>(`${BOT_ROOMS_API_PATH}/${encodeURIComponent(roomId)}/stop`, { method: "POST", body: {} }, opts);
  if (isStaleSession(epoch)) return null;
  if (!res.ok) throw new Error(`停止房间回复失败 (${res.status})`);
  if (isStaleRoom(roomId, capturedGen, epoch)) return null;
  const updatedRoom = normalizeBotRoom(res.data?.room);
  const curRoom = useMobileBotCollaboration.getState().rooms.find((r) => r.roomId === roomId);
  const staleStop = updatedRoom ? isStaleMobileRoomMetadata(curRoom, updatedRoom, reqSeq) : reqSeq < (roomMetadataFetchSeq.get(roomId) ?? 0);
  if (staleStop) return curRoom ?? null;
  pendingRoomTargets.delete(roomId); activeRoomSyncStops.get(roomId)?.(); clearMobileBotRoomLiveReplies(roomId);
  recordRoomMetaSeq(roomId, reqSeq);
  useMobileBotCollaboration.setState((s) => (isStaleRoom(roomId, capturedGen, epoch) ? s : {
    sendingRoomId: s.sendingRoomId === roomId ? null : s.sendingRoomId,
    rooms: s.rooms.map((r) => {
      if (r.roomId !== roomId) return r;
      if (updatedRoom && isStaleMobileRoomMetadata(r, updatedRoom, reqSeq)) return r;
      return { ...(updatedRoom ? mergeMobileRoomMetadata(r, updatedRoom, reqSeq) : r), busy: false };
    }),
  }));
  return isStaleSession(epoch) ? null : (useMobileBotCollaboration.getState().rooms.find((r) => r.roomId === roomId) ?? updatedRoom);
}
