/**
 * Mobile client & Zustand store for canonical 5-source `needs-you` triage and Multi-Bot Rooms.
 * Keeps all REST API paths strictly inside this `.ts` module (never in `.tsx` JSX) and
 * degrades gracefully to local synthesis from live agents + assistant actions + project bots.
 */
import { create } from "zustand";
import { MOBILE_BOT_ROOM_POLL_INTERVAL_MS, ROOM_TIMEOUT_MS as REQUEST_TIMEOUT_MS, MobileBotRoomBusyError, runMobileRoomDeletion,
  createMobileBotRoomHttpError, isMobileBotRoomStopped, type MobileRoomSend, type MobileRoomStopOptions } from "./mobilePhoneTeamRequest";
import {
  ASSISTANT_NEEDS_YOU_PATH, BOT_HANDOFFS_API_PREFIX, BOT_PRESET_TEMPLATES, BOT_ROLE_KINDS, BOT_ROOMS_API_PREFIX,
  BOT_ROOM_FULL_TEXT_UNSUPPORTED, BOT_ROOM_MEMBER_UNSUPPORTED, botRoomComposerPath, botRoomMemberIds, checkBotRoomMemberReceipt, confirmBotRoomDeletion, sameBotRoomMembers,
  botRoomTurnStopPath, checkBotRoomTurnResult, BOT_ROOM_STOP_UNCONFIRMED,
  type BotHandoffRecord, type BotRoleKind, type BotRoomMessage as ProtocolBotRoomMessage,
  type BotRoomRecord as ProtocolBotRoomRecord, type BotRoomReplyMode, type BotTemplateId, type BotTurnFailureCode,
  type NeedsYouOverview, type NeedsYouSource, type NeedsYouUrgency,
} from "@herdr-pocket/protocol";
import {
  EMPTY_MOBILE_BOT_ROOM_LIVE_REPLIES, applyMobileBotRoomLiveReplies, beginMobileBotRoomHistoryFetch, beginMobileBotRoomLiveFetch,
  clearMobileBotRoomLiveReplies, getMobileBotRoomLinkDisconnectGen, getMobileBotRoomLiveSubGen, getMobileBotRoomLiveSyncEpoch,
  notifyMobileBotRoomChanged, registerMobileBotRoomLiveRefresher, resetMobileBotRoomLiveSync, subscribeOpenMobileBotRoom,
  useMobileBotRoomLive, type BotRoomLiveReply,
} from "./mobileBotRoomLiveSync";
import * as auth from "./auth";
import {
  MOBILE_DEFAULT_TOPIC_LABEL, buildMobileBotRoomMessagePayload, buildUniqueMobileTopicLabels,
  captureMobileProjectIdentity, clearAllMobileBotLastDirectRooms, clearMobileBotLastDirectRoom,
  clearMobileBotRoomDeleted, getMobileBotLastDirectRoom, isMobileBotRoomDeleted, isMobileProjectBotDeleted,
  markMobileBotRoomDeleted, normalizeMobileBotRoleKind, normalizeMobileBotRoomRunStatus, normalizeMobileBotTemplateId,
  normalizeNeedsYouSource, observeMobileRemovedBots, parseMobileBotRoom409Body, rememberMobileBotLastDirectRoom,
  resetMobileBotRoomTombstones, summarizeMobileBotDirectTopics,
  type MobileBotDirectTopicsSummary,
} from "./mobileDeletionTombstones";
import {
  NEEDS_YOU_DEFAULT_ACTIONS, buildLocalNeedsYouFallback, computeNeedsYouBadgeCount, normalizeNeedsYouItem,
  normalizeNeedsYouSnapshot, type NeedsYouItem, type NeedsYouSnapshot,
} from "./mobileNeedsYouHelpers";
import { createCoalescedAsyncGate, MOBILE_FOCUS_RELOAD_COALESCE_TTL_MS } from "./mobileTapPerf";
import { isMockServer } from "./mock";
import { useAssistant } from "./assistant";
import { useMobileProjectBots } from "./mobileProjectBotClient";
import { useLive, useSettings } from "./store";

export const NEEDS_YOU_API_PATH = ASSISTANT_NEEDS_YOU_PATH;
export const BOT_ROOMS_API_PATH = BOT_ROOMS_API_PREFIX;
export const BOT_HANDOFFS_API_PATH = BOT_HANDOFFS_API_PREFIX;
export { MOBILE_BOT_ROOM_POLL_INTERVAL_MS, createMobileBotRoomMessageRequestId } from "./mobilePhoneTeamRequest";
/** Upper bound on poll cycles per turn so stalled handoffs cannot poll indefinitely. */
export const MOBILE_BOT_ROOM_POLL_MAX_CYCLES = 20;
export {
  ASSISTANT_NEEDS_YOU_PATH, BOT_HANDOFFS_API_PREFIX, BOT_PRESET_TEMPLATES, BOT_ROLE_KINDS, BOT_ROOMS_API_PREFIX,
  EMPTY_MOBILE_BOT_ROOM_LIVE_REPLIES, clearMobileBotRoomLiveReplies, notifyMobileBotRoomChanged,
  resetMobileBotRoomLiveSync, subscribeOpenMobileBotRoom, useMobileBotRoomLive,
};
export type { BotHandoffRecord, BotRoleKind, BotRoomLiveReply, BotRoomReplyMode, BotTemplateId, NeedsYouOverview, NeedsYouSource, NeedsYouUrgency };

export const MOBILE_BOT_ROLE_KIND_LABELS: Record<BotRoleKind, string> = { project: "项目推进", specialist: "调研分析", reviewer: "代码审查", ops: "日常巡检" };
export const NEEDS_YOU_SOURCE_LABELS: Record<NeedsYouSource, string> = { agent_blocked: "等待输入", approval: "待审批", bot_decision: "助理请示", handoff: "协作交接", schedule: "定时提醒" };
export {
  MOBILE_DEFAULT_TOPIC_LABEL, NEEDS_YOU_DEFAULT_ACTIONS, buildLocalNeedsYouFallback, buildMobileBotRoomMessagePayload,
  buildUniqueMobileTopicLabels, computeNeedsYouBadgeCount, getMobileBotLastDirectRoom, normalizeMobileBotRoleKind,
  normalizeMobileBotRoomRunStatus, normalizeMobileBotTemplateId, normalizeNeedsYouItem, normalizeNeedsYouSnapshot,
  normalizeNeedsYouSource, rememberMobileBotLastDirectRoom, summarizeMobileBotDirectTopics,
};
export type { MobileBotDirectTopicsSummary, NeedsYouItem, NeedsYouSnapshot };
export function normalizeBotRoomReplyMode(raw: unknown): BotRoomReplyMode { return raw === "all" || raw === "mentions" ? raw : "lead"; }
export function normalizeMobileBotRoomKind(raw: unknown): BotRoomKind | undefined { return raw === "direct" || raw === "group" ? raw : undefined; }
export { isMobileBotRoomStopped, type MobileBotRoomHttpError } from "./mobilePhoneTeamRequest";

export type BotRoomKind = "group" | "direct";
export type BotRoomRunStatus = "sent" | "answered" | "failed" | "stopped" | "unverified";
export { MOBILE_BOT_ROOM_BUSY_MESSAGE, MobileBotRoomBusyError, isMobileBotRoomBusyError } from "./mobilePhoneTeamRequest";
export const MOBILE_BOT_ROOM_CONFLICT_MESSAGE = "请求标识冲突，请刷新或重新发送";

export type NeedsYouItemKind = NeedsYouSource | "blocked_agent" | "pending_action" | "project_bot_item";
export interface BotRoomRecord extends Omit<ProtocolBotRoomRecord, "sequence" | "stoppedThroughSequence" | "createdAt" | "updatedAt"> {
  kind?: BotRoomKind; directBotId?: string; topicName?: string; sequence?: number; stoppedThroughSequence?: number; runRevision?: number; createdAt?: number; updatedAt?: number; unreadCount?: number; lastMessagePreview?: string; busy?: boolean;
  hasMoreMessages?: boolean; nextBeforeSequence?: number; nextAfterSequence?: number;
}
export interface BotRoomMessage extends Omit<ProtocolBotRoomMessage, "sequence"> {
  id: string; sequence?: number; botName?: string; mentions?: string[]; ts: number;
  replyToMessageId?: string; runStatus?: BotRoomRunStatus; failureCode?: BotTurnFailureCode; failureReason?: string;
}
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
const deletedRoomIds = new Set<string>(), deletedRoomAtSeq = new Map<string, number>(), listRemovedAtSeq = new Map<string, number>(), roomGenerations = new Map<string, number>();
const defaultDirectRoomIdByBot = new Map<string, string>();
const pendingRoomTargets = new Map<string, { afterSeq: number; expectedReplies: number }>(), activeRoomSyncStops = new Map<string, () => void>();
const roomMetadataFetchSeq = new Map<string, number>(), roomCreatedAtFetchSeq = new Map<string, number>();
const roomGen = (id: string): number => roomGenerations.get(id) ?? 0;
const bumpRoomGen = (id: string): number => { const n = roomGen(id) + 1; roomGenerations.set(id, n); return n; };
const isStaleSession = (epoch: number): boolean => epoch !== sessionEpoch;
const isRoomDeleted = (id: string): boolean => deletedRoomIds.has(id) || isMobileBotRoomDeleted(id);
const isDeletedAtOrAfter = (id: string, reqSeq: number): boolean =>
  (isRoomDeleted(id) && (deletedRoomAtSeq.get(id) ?? 0) >= reqSeq) || (listRemovedAtSeq.get(id) ?? 0) >= reqSeq;
const isStaleRoom = (id: string, gen: number, epoch: number): boolean => epoch !== sessionEpoch || isRoomDeleted(id) || roomGen(id) !== gen;
const recordRoomMetaSeq = (id: string, seq: number): void => { if (seq > (roomMetadataFetchSeq.get(id) ?? 0)) roomMetadataFetchSeq.set(id, seq); };
const recordRoomCreatedSeq = (id: string, seq: number): void => { if (seq > (roomCreatedAtFetchSeq.get(id) ?? 0)) roomCreatedAtFetchSeq.set(id, seq); };
function fenceDeletedMobileRoom(roomId: string, delSeq: number, persistTombstone = false): void {
  deletedRoomIds.add(roomId); deletedRoomAtSeq.set(roomId, Math.max(deletedRoomAtSeq.get(roomId) ?? 0, delSeq));
  listRemovedAtSeq.delete(roomId);
  if (persistTombstone) markMobileBotRoomDeleted(roomId);
  bumpRoomGen(roomId); pendingRoomTargets.delete(roomId); roomMetadataFetchSeq.delete(roomId); roomCreatedAtFetchSeq.delete(roomId);
  activeRoomSyncStops.get(roomId)?.(); clearMobileBotRoomLiveReplies(roomId);
}
function fenceListRemovedMobileRoom(roomId: string, listSeq: number): void {
  listRemovedAtSeq.set(roomId, Math.max(listRemovedAtSeq.get(roomId) ?? 0, listSeq));
  bumpRoomGen(roomId); pendingRoomTargets.delete(roomId); roomMetadataFetchSeq.delete(roomId); roomCreatedAtFetchSeq.delete(roomId);
  activeRoomSyncStops.get(roomId)?.(); clearMobileBotRoomLiveReplies(roomId);
}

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

export function resolveMobileBotRoomSenderName(
  msg: Pick<BotRoomMessage, "role" | "botId" | "botName">, bots?: readonly { projectId: string; name: string }[],
): string {
  if (msg.role === "user") return "你";
  if (msg.role === "system") return "系统";
  const matched = msg.botId ? (bots ?? (useMobileProjectBots.getState().overview?.projects ?? []).map((p) => p.bot)).find((b) => b.projectId === msg.botId) : undefined;
  return matched?.name || msg.botName || "协作助理";
}

export function normalizeBotRoom(raw: unknown): BotRoomRecord | null {
  const r = asRec(raw), roomId = str(r?.roomId);
  if (!r || !roomId) return null;
  const memberBotIds = Array.isArray(r.memberBotIds) ? r.memberBotIds.map(str).filter(Boolean) : [];
  const seq = finite(r.sequence), stopped = finite(r.stoppedThroughSequence), rev = finite(r.runRevision), unread = finite(r.unreadCount);
  const directBotId = str(r.directBotId) || undefined, topicName = str(r.topicName) || undefined;
  const kind = normalizeMobileBotRoomKind(r.kind) ?? (directBotId ? "direct" : undefined);
  const hasMore = typeof r.hasMore === "boolean" ? r.hasMore : typeof r.hasMoreMessages === "boolean" ? r.hasMoreMessages : undefined;
  const nextBefore = finite(r.nextBeforeSequence), nextAfter = finite(r.nextAfterSequence);
  return {
    roomId, name: str(r.name) || (kind === "direct" ? "直聊对话" : "协作房间"), memberBotIds, leadBotId: str(r.leadBotId) || memberBotIds[0] || "", replyMode: normalizeBotRoomReplyMode(r.replyMode),
    ...(kind ? { kind } : {}), ...(directBotId ? { directBotId } : {}), ...(topicName ? { topicName } : {}),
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

export function normalizeBotRoomMessage(raw: unknown, fallbackRoomId: string, bots?: readonly { projectId: string; name: string }[]): BotRoomMessage | null {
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
  const failureCode = str(r.failureCode) as BotTurnFailureCode | "";
  const failureReason = str(r.failureReason) || undefined;
  const rawText = typeof r.text === "string" ? r.text : "";
  const text = rawText.trim() ? rawText : (runStatus === "failed" ? (failureReason || "本轮回复未能完成") : rawText);
  return {
    id: messageId, messageId, roomId, role, createdAt, ts: createdAt, text,
    ...(sequence !== undefined ? { sequence: Math.max(0, Math.trunc(sequence)) } : {}), ...(botId ? { botId } : {}), ...(resolvedBotName ? { botName: resolvedBotName } : {}),
    ...(r.role === "bot" && r.step === "read_project_progress" && !failureCode && runStatus === "answered"
      ? { step: r.step } : {}),
    ...(str(r.runId) ? { runId: str(r.runId) } : {}), ...(str(r.incidentKey) ? { incidentKey: str(r.incidentKey) } : {}),
    ...(str(r.replyToMessageId) ? { replyToMessageId: str(r.replyToMessageId) } : {}),
    ...(runStatus ? { runStatus } : {}), ...(failureCode ? { failureCode } : {}), ...(failureReason ? { failureReason } : {}),
    ...(Array.isArray(r.mentions) ? { mentions: r.mentions.filter((x): x is string => typeof x === "string") } : {}),
  };
}

interface MobileBotCollaborationState {
  roomDrafts: Record<string, { text: string; roster: string; cancelled?: boolean }>;
  roomRoster: (room: BotRoomRecord) => string;
  roomSends: Record<string, MobileRoomSend>;
  roomDeletes: Partial<Record<string, Promise<void>>>;
  roomDraftKey: (room: BotRoomRecord) => string;
  roomVisit: () => number;
  needsYou: NeedsYouSnapshot | null; rooms: BotRoomRecord[]; messagesByRoom: Record<string, BotRoomMessage[]>;
  activeRoomId: string | null; loadingNeedsYou: boolean; loadingRooms: boolean; sendingRoomId: string | null; error: string | null;
  setActiveRoomId: (roomId: string | null) => void; reset: () => void;
}
const INITIAL = {
  roomDrafts: {}, roomSends: {}, roomDeletes: {},
  needsYou: null as NeedsYouSnapshot | null, rooms: [] as BotRoomRecord[], messagesByRoom: {} as Record<string, BotRoomMessage[]>,
  activeRoomId: null as string | null, loadingNeedsYou: false, loadingRooms: false, sendingRoomId: null as string | null, error: null as string | null,
};
export const useMobileBotCollaboration = create<MobileBotCollaborationState>()((set) => ({
  ...INITIAL,
  roomRoster: r => JSON.stringify([r.directBotId, r.leadBotId, [...r.memberBotIds].sort()]),
  // A room name, bot id or device alone can all be reused. Never persist drafts.
  roomDraftKey: (r) => {
    const { server, deviceId } = useSettings.getState();
    return JSON.stringify([server, deviceId, auth.getMobileTokenEpoch?.(), sessionEpoch, r.roomId, roomGen(r.roomId), r.createdAt, r.kind ?? "group",
      r.kind === "group" && !r.directBotId && r.createdAt ? null : [r.directBotId, r.leadBotId, [...r.memberBotIds].sort()]]);
  },
  roomVisit: () => activeOpenSeq,
  setActiveRoomId: (activeRoomId) => { activeOpenSeq += 1; set({ activeRoomId }); },
  reset: () => {
    sessionEpoch += 1;
    activeOpenSeq += 1;
    for (const stop of activeRoomSyncStops.values()) stop();
    activeRoomSyncStops.clear(); deletedRoomIds.clear(); deletedRoomAtSeq.clear(); listRemovedAtSeq.clear(); roomGenerations.clear(); defaultDirectRoomIdByBot.clear();
    pendingRoomTargets.clear(); roomMetadataFetchSeq.clear(); roomCreatedAtFetchSeq.clear();
    latestGroupListSeq = 0; latestDirectListSeq = 0; activeRoomListLoads.clear();
    needsYouLoadGate.invalidate(); botRoomsLoadGate.invalidate(); resetMobileBotRoomTombstones(); clearAllMobileBotLastDirectRooms();
    resetMobileBotRoomLiveSync();
    set({ ...INITIAL });
  },
}));
observeMobileRemovedBots((botId) => {
  clearMobileBotLastDirectRoom(botId); defaultDirectRoomIdByBot.delete(botId);
  const retiredIds = useMobileBotCollaboration.getState().rooms.filter((r) => r.kind === "direct" && r.directBotId === botId).map((r) => r.roomId);
  const directKey = `direct:${botId}`;
  if (!retiredIds.includes(directKey)) retiredIds.push(directKey);
  const delSeq = nextRoomFetchSeq();
  for (const rid of retiredIds) fenceDeletedMobileRoom(rid, delSeq, false);
  const retiredSet = new Set(retiredIds);
  useMobileBotCollaboration.setState((s) => {
    const messagesByRoom = { ...s.messagesByRoom };
    for (const rid of retiredIds) delete messagesByRoom[rid];
    return {
      rooms: s.rooms.filter((r) => !retiredSet.has(r.roomId) && !(r.kind === "direct" && r.directBotId === botId)),
      messagesByRoom,
      activeRoomId: s.activeRoomId && retiredSet.has(s.activeRoomId) ? null : s.activeRoomId,
    };
  });
});

async function collabRequest<T>(path: string, init: { method?: string; body?: unknown; beforeSend?: () => boolean } = {}, opts?: BotCollaborationClientOptions): Promise<{ status: number; ok: boolean; data: T | null }> {
  const server = (opts?.server ?? useSettings.getState().server ?? "").replace(/\/+$/, "");
  if (!server) throw new Error("尚未连接中继服务");
  const token = opts?.token ?? (await auth.loadToken()), controller = new AbortController(), timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    if (init.beforeSend && !init.beforeSend()) {
      throw createMobileBotRoomHttpError(409, "room_switched", "当前会话已切换，请确认目标后再发送");
    }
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
          .filter((r): r is BotRoomRecord => r !== null && !isRoomDeleted(r.roomId) && !isDeletedAtOrAfter(r.roomId, listReqSeq) && !(r.kind === "direct" && r.directBotId && isMobileProjectBotDeleted(r.directBotId)) && (r.kind === "direct" ? directFresh : groupFresh))
          .map((r) => {
            returnedIds.add(r.roomId);
            listRemovedAtSeq.delete(r.roomId);
            if ((startGens.get(r.roomId) ?? 0) !== roomGen(r.roomId)) return prevById.get(r.roomId) ?? r;
            const merged = mergeMobileRoomMetadata(prevById.get(r.roomId), r, listReqSeq);
            applyMobileBotRoomLiveReplies({ ...merged, messages: s.messagesByRoom[merged.roomId] ?? [] }, undefined, { requireOpen: true, capturedEpoch: capturedLiveEpoch, capturedDisconnectGen });
            return merged;
          });
        const preserved = s.rooms.filter((r) => {
          if (returnedIds.has(r.roomId) || isRoomDeleted(r.roomId) || (r.kind === "direct" && r.directBotId && isMobileProjectBotDeleted(r.directBotId))) return false;
          if ((roomCreatedAtFetchSeq.get(r.roomId) ?? 0) > listReqSeq || (roomMetadataFetchSeq.get(r.roomId) ?? 0) > listReqSeq) return true;
          return r.kind === "direct" ? !directFresh : !groupFresh;
        });
        if (groupFresh) latestGroupListSeq = listReqSeq;
        if (directFresh) latestDirectListSeq = listReqSeq;
        nextRoomsSnapshot = [...preserved, ...mergedFromServer];
        const nextIdSet = new Set(nextRoomsSnapshot.map((r) => r.roomId));
        const removedIds = new Set<string>();
        for (const prevRoom of s.rooms) {
          if (!nextIdSet.has(prevRoom.roomId)) { removedIds.add(prevRoom.roomId); fenceListRemovedMobileRoom(prevRoom.roomId, listReqSeq); }
        }
        let messagesByRoom = s.messagesByRoom;
        if (removedIds.size > 0) {
          messagesByRoom = { ...s.messagesByRoom };
          for (const rid of removedIds) delete messagesByRoom[rid];
        }
        const activeRemoved = Boolean(s.activeRoomId && !nextIdSet.has(s.activeRoomId) && (removedIds.has(s.activeRoomId) || isRoomDeleted(s.activeRoomId)));
        return { rooms: nextRoomsSnapshot, ...(removedIds.size > 0 ? { messagesByRoom } : {}), ...(activeRemoved ? { activeRoomId: null } : {}), error: null };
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

export async function chooseMobileBotRoom(roomId: string, opts?: BotCollaborationClientOptions): Promise<BotRoomRecord | null> {
  const cleanId = roomId.trim();
  if (!cleanId || isRoomDeleted(cleanId)) return null;
  const epoch = sessionEpoch, openSeq = ++activeOpenSeq;
  const stBefore = useMobileBotCollaboration.getState();
  const cachedBefore = stBefore.rooms.find((r) => r.roomId === cleanId) ?? null;
  if (stBefore.activeRoomId === cleanId && cachedBefore && !opts?.force) {
    if (cachedBefore.kind === "direct" && cachedBefore.directBotId) rememberMobileBotLastDirectRoom(cachedBefore.directBotId, cleanId);
    return cachedBefore;
  }
  await loadMobileBotRoomMessages(cleanId, opts);
  if (isStaleSession(epoch) || isRoomDeleted(cleanId)) return null;
  const latest = useMobileBotCollaboration.getState().rooms.find((r) => r.roomId === cleanId) ?? null;
  if (!latest) return null;
  if (openSeq === activeOpenSeq) {
    if (latest.kind === "direct" && latest.directBotId) rememberMobileBotLastDirectRoom(latest.directBotId, cleanId);
    useMobileBotCollaboration.setState({ activeRoomId: cleanId, error: null });
    return latest;
  }
  return null;
}

export async function openDirectMobileBotRoom(
  botId: string,
  opts?: BotCollaborationClientOptions & { defaultTopic?: boolean; roomId?: string },
): Promise<BotRoomRecord | null> {
  const cleanBotId = botId.trim();
  if (!cleanBotId) throw new Error("缺少协作助理标识");
  if (isMobileProjectBotDeleted(cleanBotId)) return null;
  const epoch = sessionEpoch, sameBotIdentity = captureMobileProjectIdentity(cleanBotId), openSeq = ++activeOpenSeq;
  const explicitRoomId = opts?.roomId?.trim() || null;
  const preferredRoomId = explicitRoomId || (!opts?.defaultTopic ? getMobileBotLastDirectRoom(cleanBotId) : null);
  if (preferredRoomId && !isRoomDeleted(preferredRoomId)) {
    const existingPref = useMobileBotCollaboration.getState().rooms.find((r) => r.roomId === preferredRoomId && r.kind === "direct" && r.directBotId === cleanBotId);
    const isSecondaryTopic = Boolean(
      existingPref && (explicitRoomId || existingPref.topicName?.trim() || (defaultDirectRoomIdByBot.has(cleanBotId) && existingPref.roomId !== defaultDirectRoomIdByBot.get(cleanBotId))),
    );
    if (existingPref && isSecondaryTopic) {
      await loadMobileBotRoomMessages(preferredRoomId, opts);
      if (isStaleSession(epoch) || !sameBotIdentity() || isMobileProjectBotDeleted(cleanBotId) || isRoomDeleted(preferredRoomId)) return null;
      const latestPref = useMobileBotCollaboration.getState().rooms.find((r) => r.roomId === preferredRoomId && r.directBotId === cleanBotId) ?? null;
      if (latestPref && openSeq === activeOpenSeq) {
        rememberMobileBotLastDirectRoom(cleanBotId, latestPref.roomId);
        useMobileBotCollaboration.setState({ activeRoomId: latestPref.roomId, error: null });
        return latestPref;
      }
      return null;
    }
    if (!existingPref) clearMobileBotLastDirectRoom(cleanBotId);
  }
  const server = opts?.server ?? useSettings.getState().server;
  if (!server || isMockServer(server)) {
    const existing = useMobileBotCollaboration.getState().rooms.find((r) => r.kind === "direct" && r.directBotId === cleanBotId);
    if (existing) {
      rememberMobileBotLastDirectRoom(cleanBotId, existing.roomId);
      useMobileBotCollaboration.setState({ activeRoomId: existing.roomId, error: null });
      return existing;
    }
    const botMeta = (useMobileProjectBots.getState().overview?.projects ?? []).find((p) => p.bot.projectId === cleanBotId)?.bot;
    const now = Date.now();
    const room: BotRoomRecord = {
      roomId: `direct:${cleanBotId}`, name: botMeta?.name || "直聊对话", kind: "direct", directBotId: cleanBotId,
      memberBotIds: [cleanBotId], leadBotId: cleanBotId, replyMode: "lead", sequence: 0, stoppedThroughSequence: 0, runRevision: 0, busy: false, createdAt: now, updatedAt: now,
    };
    deletedRoomIds.delete(room.roomId); clearMobileBotRoomDeleted(room.roomId); deletedRoomAtSeq.delete(room.roomId); bumpRoomGen(room.roomId);
    rememberMobileBotLastDirectRoom(cleanBotId, room.roomId);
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
    if (isStaleSession(epoch) || !sameBotIdentity() || isMobileProjectBotDeleted(cleanBotId)) return null;
    throw err;
  }
  if (isStaleSession(epoch) || capturedDisconnectGen !== getMobileBotRoomLinkDisconnectGen() || !sameBotIdentity() || isMobileProjectBotDeleted(cleanBotId)) return null;
  if (!res.ok) {
    const errObj = asRec(res.data?.error);
    const code = str(errObj?.code) || (res.status === 404 ? "not_found" : "internal");
    throw createMobileBotRoomHttpError(res.status, code, str(errObj?.message) || str(res.data?.error) || `打开直聊房间失败 (${res.status})`);
  }
  const parsed = normalizeBotRoom(res.data?.room);
  if (!parsed) throw new Error(`打开直聊房间返回数据异常 (${res.status})`);
  const roomId = parsed.roomId;
  if (isDeletedAtOrAfter(roomId, reqSeq) || !sameBotIdentity() || isMobileProjectBotDeleted(cleanBotId)) return null;
  const rawRoomRec = asRec(res.data?.room);
  const incomingMsgs = [...(Array.isArray(rawRoomRec?.messages) ? rawRoomRec.messages : []), ...(Array.isArray(res.data?.messages) ? res.data.messages : [])]
    .map((m) => normalizeBotRoomMessage(m, roomId)).filter((m): m is BotRoomMessage => m !== null);
  const incomingCandidate: BotRoomRecord = {
    ...parsed, kind: "direct", directBotId: parsed.directBotId || cleanBotId,
    ...(typeof res.data?.hasMore === "boolean" && parsed.hasMoreMessages === undefined ? { hasMoreMessages: res.data.hasMore } : {}),
    ...(finite(res.data?.nextBeforeSequence) !== undefined && parsed.nextBeforeSequence === undefined ? { nextBeforeSequence: Math.trunc(res.data!.nextBeforeSequence!) } : {}),
  };
  if (isRoomDeleted(roomId)) { deletedRoomIds.delete(roomId); clearMobileBotRoomDeleted(roomId); deletedRoomAtSeq.delete(roomId); bumpRoomGen(roomId); }
  listRemovedAtSeq.delete(roomId);
  if (!incomingCandidate.topicName) defaultDirectRoomIdByBot.set(cleanBotId, roomId);
  const isActiveIntent = openSeq === activeOpenSeq;
  let resolvedRoom: BotRoomRecord | null = null;
  useMobileBotCollaboration.setState((s) => {
    if (isStaleSession(epoch) || capturedDisconnectGen !== getMobileBotRoomLinkDisconnectGen() || !sameBotIdentity() || isMobileProjectBotDeleted(cleanBotId) || isDeletedAtOrAfter(roomId, reqSeq)) return s;
    const existing = s.rooms.find((x) => x.roomId === roomId);
    const staleMeta = isStaleMobileRoomMetadata(existing, incomingCandidate, reqSeq);
    const nextRoom = staleMeta && existing ? existing : (recordRoomMetaSeq(roomId, reqSeq), recordRoomCreatedSeq(roomId, reqSeq), mergeMobileRoomMetadata(existing, incomingCandidate, reqSeq));
    resolvedRoom = nextRoom;
    if (isActiveIntent) rememberMobileBotLastDirectRoom(cleanBotId, nextRoom.roomId);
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
  if (isRoomDeleted(roomId)) return [];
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
    if (isFencedLoad()) return isRoomDeleted(roomId) || isStaleSession(epoch) ? [] : (useMobileBotCollaboration.getState().messagesByRoom[roomId] ?? []);
    if (!res.ok || !res.data) return isRoomDeleted(roomId) ? [] : (useMobileBotCollaboration.getState().messagesByRoom[roomId] ?? []);
    const parsedRoom = normalizeBotRoom(res.data.room), incoming = (Array.isArray(res.data.messages) ? res.data.messages : []).map((m) => normalizeBotRoomMessage(m, roomId)).filter((m): m is BotRoomMessage => m !== null);
    const parsedRooms = Array.isArray(res.data.rooms) ? res.data.rooms.map(normalizeBotRoom).filter((r): r is BotRoomRecord => r !== null && !isRoomDeleted(r.roomId)) : null;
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
  input: { name: string; memberBotIds: string[]; leadBotId: string; replyMode: BotRoomReplyMode }, opts?: BotCollaborationClientOptions & { beforeSend?: () => boolean },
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
  const res = await collabRequest<{ room?: unknown; error?: { message?: string } }>(BOT_ROOMS_API_PATH, { method: "POST", body: payload, beforeSend: opts?.beforeSend }, opts);
  const room = normalizeBotRoom(res.data?.room);
  if (!res.ok || !room) throw new Error(res.data?.error?.message || `创建房间失败 (${res.status})`);
  if (isStaleSession(epoch) || isDeletedAtOrAfter(room.roomId, createdSeq)) return room;
  deletedRoomIds.delete(room.roomId); clearMobileBotRoomDeleted(room.roomId); deletedRoomAtSeq.delete(room.roomId); bumpRoomGen(room.roomId);
  recordRoomMetaSeq(room.roomId, createdSeq); recordRoomCreatedSeq(room.roomId, createdSeq);
  const isActiveIntent = openSeq === activeOpenSeq && (!opts?.beforeSend || opts.beforeSend());
  useMobileBotCollaboration.setState((s) => {
    if (isStaleSession(epoch) || isDeletedAtOrAfter(room.roomId, createdSeq)) return s;
    return {
      rooms: [room, ...s.rooms.filter((x) => x.roomId !== room.roomId)],
      ...(isActiveIntent ? { activeRoomId: room.roomId, error: null } : {}),
    };
  });
  return room;
}

export async function deleteMobileBotRoom(roomId: string, opts?: BotCollaborationClientOptions & { beforeSend?: () => boolean; sameOwner?: () => boolean }): Promise<void> {
  const epoch = sessionEpoch, server = opts?.server ?? useSettings.getState().server, generation = roomGen(roomId);
  const state = useMobileBotCollaboration.getState, tokenEpoch = auth.getMobileTokenEpoch?.();
  const target = () => state().rooms.find(r => r.roomId === roomId);
  const room = target(), key = room && state().roomDraftKey(room);
  const current = (live = target()) => !isStaleRoom(roomId, generation, epoch) && tokenEpoch === auth.getMobileTokenEpoch?.() &&
    (!opts?.sameOwner || opts.sameOwner()) && (!key || (!!live && key === state().roomDraftKey(live)));
  return runMobileRoomDeletion(useMobileBotCollaboration, key, async () => {
    if (server && !isMockServer(server)) {
      await confirmBotRoomDeletion(roomId, !!room && room.kind !== "direct" && !room.directBotId, current, async (path, method) => {
        const beforeSend = () => current() && (method === "GET" || !opts?.beforeSend || opts.beforeSend());
        const res = await collabRequest(path, { method, beforeSend }, opts);
        if (!res.ok) throw createMobileBotRoomHttpError(res.status, "delete_failed", `删除房间失败 (${res.status})`);
        return res.data;
      });
    }
    if (!current()) return;
    fenceDeletedMobileRoom(roomId, nextRoomFetchSeq(), true);
    useMobileBotCollaboration.setState((s) => {
      if (isStaleSession(epoch)) return s;
      const messagesByRoom = { ...s.messagesByRoom }, roomDrafts = { ...s.roomDrafts }, roomSends = { ...s.roomSends };
      if (key) { delete roomDrafts[key]; delete roomSends[key]; }
      delete messagesByRoom[roomId];
      return { rooms: s.rooms.filter((r) => r.roomId !== roomId), messagesByRoom, roomDrafts, roomSends, activeRoomId: s.activeRoomId === roomId ? null : s.activeRoomId };
    });
  });
}

let localOptimisticSeq = 0;

export async function sendMobileBotRoomMessage(
  roomId: string, text: string,
  opts?: BotCollaborationClientOptions & { requireActiveRoom?: boolean; roomDraftKey?: string; visit?: number },
): Promise<BotRoomMessage[]> {
  const epoch = sessionEpoch;
  if (isRoomDeleted(roomId)) return [];
  const visit = opts?.visit ?? activeOpenSeq, key = opts?.roomDraftKey;
  const state = useMobileBotCollaboration.getState, roster = key && state().roomDrafts[key]?.roster;
  const current = () => state().rooms.find(r => r.roomId === roomId);
  const matchesRoom = (r = current()) => !key || (!!r && state().roomDraftKey(r) === key && (!roster || state().roomRoster(r) === roster));
  const recipients = () => /[@＠]/u.test(text) ? botRoomMemberIds(text, current(), useMobileProjectBots.getState().overview?.projects.map(p => p.bot) ?? []) : undefined;
  const memberIds = recipients();
  const beforeSend = () => epoch === sessionEpoch && !isRoomDeleted(roomId) && (!key || !state().roomDeletes[key]) && matchesRoom() && (!memberIds || sameBotRoomMembers(memberIds, recipients())) &&
    (!opts?.requireActiveRoom || (visit === activeOpenSeq && state().activeRoomId === roomId));
  if (!beforeSend()) throw createMobileBotRoomHttpError(409, "room_switched", "当前会话已切换，请确认目标后再发送");
  const clean = text.trim();
  if (!clean) return state().messagesByRoom[roomId] ?? [];
  const msgPath = botRoomComposerPath(roomId, clean, key || current()?.kind === "direct" ? current() : undefined, memberIds);
  const capturedGen = roomGen(roomId), reqSeq = nextRoomFetchSeq(), now = Date.now(), optimisticId = `local-${now}-${++localOptimisticSeq}`;
  const optimistic: BotRoomMessage = { id: optimisticId, messageId: optimisticId, roomId, role: "user", text: clean, createdAt: now, ts: now };
  if (key && state().roomSends[key]) throw new MobileBotRoomBusyError();
  useMobileBotCollaboration.setState(s => ({
    ...(key ? { roomSends: { ...s.roomSends, [key]: { id: optimisticId, requestId: opts?.requestId, draft: s.roomDrafts[key] } } } : { sendingRoomId: roomId }),
    messagesByRoom: { ...s.messagesByRoom, [roomId]: [...(s.messagesByRoom[roomId] ?? []), optimistic] },
  }));
  try {
    const server = opts?.server ?? useSettings.getState().server;
    if (memberIds && (!server || isMockServer(server))) throw new Error(BOT_ROOM_MEMBER_UNSUPPORTED);
    if (!server || isMockServer(server)) return state().messagesByRoom[roomId] ?? [];
    const res = await collabRequest<{ message?: unknown; messages?: unknown[]; replies?: unknown[]; handoffs?: { status?: string }[]; room?: unknown; error?: unknown; activeRunId?: string }>(
      msgPath,
      { method: "POST", beforeSend, body: { ...buildMobileBotRoomMessagePayload(clean, opts?.requestId), memberIds } }, opts,
    );
    if (!matchesRoom()) throw createMobileBotRoomHttpError(409, "room_switched", "会话已变更，请重新同步");
    if (isStaleRoom(roomId, capturedGen, epoch)) return [];
    if (msgPath.endsWith("/complete-messages") && [404, 405].includes(res.status)) throw new Error(BOT_ROOM_FULL_TEXT_UNSUPPORTED);
    if (memberIds && [404, 405].includes(res.status)) throw new Error(BOT_ROOM_MEMBER_UNSUPPORTED);
    if (memberIds && res.ok) checkBotRoomMemberReceipt(roomId, clean, memberIds, res.data?.message);
    if (res.status === 409) {
      const parsed409 = parseMobileBotRoom409Body(res.data, MOBILE_BOT_ROOM_CONFLICT_MESSAGE);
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
    const updatedRoom = normalizeBotRoom(res.data?.room);
    if ((updatedRoom && updatedRoom.roomId !== roomId) || rawList.some((m) => { const mr = str(asRec(m)?.roomId); return Boolean(mr && mr !== roomId); })) {
      throw createMobileBotRoomHttpError(502, "mismatched_ack", "服务器返回的房间回执与目标房间不一致");
    }
    const incoming = rawList.map((m) => normalizeBotRoomMessage(m, roomId)).filter((m): m is BotRoomMessage => m !== null);
    const activeHandoffs = Array.isArray(res.data?.handoffs) ? res.data.handoffs.filter((h) => h?.status === "queued" || h?.status === "running").length : 0;
    const replacesOptimistic = incoming.some((m) => m.role === "user" && m.text.trim() === clean);
    if (key && !replacesOptimistic) throw createMobileBotRoomHttpError(502, "missing_ack", "未收到发送回执，请重试");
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
    if (!isStaleSession(epoch)) useMobileBotCollaboration.setState(s => {
      if (!key) return { sendingRoomId: s.sendingRoomId === roomId ? null : s.sendingRoomId };
      if (s.roomSends[key]?.id !== optimisticId) return s;
      const roomSends = { ...s.roomSends }; delete roomSends[key];
      return { roomSends };
    });
  }
}

export async function stopMobileBotRoom(roomId: string, opts?: BotCollaborationClientOptions & MobileRoomStopOptions): Promise<BotRoomRecord | null> {
  const epoch = sessionEpoch;
  if (isRoomDeleted(roomId)) return null;
  const capturedGen = roomGen(roomId), reqSeq = nextRoomFetchSeq();
  const server = opts?.server ?? useSettings.getState().server;
  if (!server || isMockServer(server)) {
    pendingRoomTargets.delete(roomId); activeRoomSyncStops.get(roomId)?.(); clearMobileBotRoomLiveReplies(roomId);
    return null;
  }
  const path = opts?.turn ? botRoomTurnStopPath(roomId) : `${BOT_ROOMS_API_PATH}/${encodeURIComponent(roomId)}/stop`;
  const res = await collabRequest<{ ok?: boolean; room?: unknown }>(path, { method: "POST", body: opts?.turn ?? {}, beforeSend: opts?.beforeSend }, opts);
  if (isStaleSession(epoch)) return null;
  if (!res.ok) throw new Error(opts?.turn ? BOT_ROOM_STOP_UNCONFIRMED : `停止房间回复失败 (${res.status})`);
  if (isStaleRoom(roomId, capturedGen, epoch)) return null;
  if (opts?.turn) { const result = checkBotRoomTurnResult(roomId, opts.turn, res.data); opts.onResult?.(result); }
  const updatedRoom = normalizeBotRoom(res.data?.room);
  const curRoom = useMobileBotCollaboration.getState().rooms.find((r) => r.roomId === roomId);
  const staleStop = updatedRoom ? isStaleMobileRoomMetadata(curRoom, updatedRoom, reqSeq) : reqSeq < (roomMetadataFetchSeq.get(roomId) ?? 0);
  if (staleStop || (opts?.turn && updatedRoom?.busy)) return curRoom ?? null;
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
