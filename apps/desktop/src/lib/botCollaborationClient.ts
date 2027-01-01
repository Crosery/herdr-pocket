/** Multi-bot collaboration client: needs-you feed, multi-bot rooms, 1v1 direct chat guards & store state. */
import { BOT_ROOM_FULL_TEXT_UNSUPPORTED, BOT_ROOM_MEMBER_UNSUPPORTED, botRoomComposerPath, botRoomMemberIds, confirmBotRoomDeletion, type SendDirectBotRoomMessageRequest } from "@herdr-pocket/protocol";
import { botRoomTurnStopPath, botRoomTurnTarget, checkBotRoomTurnResult } from "@herdr-pocket/protocol";
import { advanceCollabNavigation, botSideSurfaceStore, isBotRoomRemoving, runBotRoomRemoval } from "./botSurfaceState";
import { clearAllBotRoomTombstones, clearBotRoomDeleted, isBotRoomDeleted, isProjectBotDeleted, markBotRoomDeleted, pruneDeletedRoomFromBotSideSurface } from "./deletionTombstones";
import { isMockServer } from "./mock";
import { captureProjectIdentity, observeRemovedBots, projectBotStore, type ExtendedProjectBotRecord } from "./projectBotClient";
import { getActiveToken, restRequest } from "./relay";
import { agentSpace, allAgents, createStore, liveStore, settingsStore } from "./store";
import {
  EMPTY_BOT_ROOM_LIVE_REPLIES,
  applyBotRoomLiveReplies,
  beginBotRoomHistoryFetch,
  beginBotRoomLiveFetch,
  botRoomLiveStore,
  clearBotRoomLiveReplies,
  getBotRoomLinkDisconnectGen,
  getBotRoomLiveSubGen,
  getBotRoomLiveSyncEpoch,
  notifyBotRoomChanged,
  registerBotRoomLiveRefresher,
  resetBotRoomLiveSync,
  subscribeOpenBotRoom,
  type BotRoomLiveReply,
} from "./botRoomLiveSync";
import {
  ASSISTANT_NEEDS_YOU_PATH, BOT_COLLAB_API_TIMEOUT_MS, BOT_HANDOFFS_API_PATH, BOT_HANDOFFS_API_PREFIX,
  BOT_PRESET_TEMPLATES, BOT_REPLY_MODE_OPTIONS, BOT_ROLE_KINDS, BOT_ROLE_KIND_LABELS, BOT_ROOMS_API_PATH,
  BOT_ROOMS_API_PREFIX, BOT_ROOM_BUSY_MESSAGE, BOT_ROOM_CONFLICT_MESSAGE, BOT_ROOM_POLL_INTERVAL_MS,
  BOT_ROOM_POLL_MAX_CYCLES, BotRoomBusyError, CUSTOM_SPACE_BINDING_VALUE, NEEDS_YOU_API_PATH,
  NEEDS_YOU_DEFAULT_ACTIONS, NEEDS_YOU_SOURCE_LABELS, asRecord, buildBotBindingPatch, buildBotRoomMessagePayload,
  buildSpaceBindingChoices, checkBotDraftReceipt, computeAnchoredPopoverBox, createBotRoomHttpError, createBotRoomMessageRequestId,
  finiteNum, isBotRoomBusyError, isBotRoomStopped, isRoomMetadataStale,
  isValidBotReplyMode, matchBotSpaceBindingChoice, matchLiveAgentsForBot, mergeRoomMessages, nonEmpty, normalizeBotRoomKind,
  normalizeBotRoomRunStatus, normalizeNeedsYouSnapshot, normalizeNeedsYouSource, normalizeRoomExtras, normalizeRoomModel,
  localBotPreviews, parseBotRoom409Body, reconcileBotRoomListSnapshot,
  type BotBindingPatchResult, type BotCollaborationState, type BotHandoffRecord, type BotPresetTemplate, type BotRoleKind,
  type BotRoomHttpError, type BotRoomKind, type BotRoomMessage, type BotRoomRecord, type BotRoomReplyMode,
  type BotRoomRunStatus, type BotTemplateId, type NeedsYouItem, type NeedsYouOverview,
  type NeedsYouSnapshot, type NeedsYouSource, type NeedsYouUrgency, type SpaceBindingChoice,
} from "./botRoomGuards";

export {
  ASSISTANT_NEEDS_YOU_PATH, BOT_HANDOFFS_API_PATH, BOT_HANDOFFS_API_PREFIX, BOT_PRESET_TEMPLATES,
  BOT_REPLY_MODE_OPTIONS, BOT_ROLE_KINDS, BOT_ROLE_KIND_LABELS, BOT_ROOMS_API_PATH, BOT_ROOMS_API_PREFIX,
  BOT_ROOM_BUSY_MESSAGE, BOT_ROOM_CONFLICT_MESSAGE, BOT_ROOM_POLL_INTERVAL_MS, BOT_ROOM_POLL_MAX_CYCLES,
  BotRoomBusyError, CUSTOM_SPACE_BINDING_VALUE, NEEDS_YOU_API_PATH, NEEDS_YOU_DEFAULT_ACTIONS,
  NEEDS_YOU_SOURCE_LABELS, buildBotBindingPatch, buildBotRoomMessagePayload, buildSpaceBindingChoices, computeAnchoredPopoverBox,
  createBotRoomMessageRequestId, isBotRoomBusyError, isBotRoomStopped, isValidBotReplyMode,
  matchBotSpaceBindingChoice, matchLiveAgentsForBot, normalizeBotRoomKind, normalizeBotRoomRunStatus, normalizeNeedsYouSnapshot,
  normalizeNeedsYouSource,
  EMPTY_BOT_ROOM_LIVE_REPLIES, botRoomLiveStore, clearBotRoomLiveReplies, notifyBotRoomChanged, subscribeOpenBotRoom,
};
export type {
  BotBindingPatchResult, BotCollaborationState, BotHandoffRecord, BotPresetTemplate, BotRoleKind, BotRoomHttpError, BotRoomKind,
  BotRoomLiveReply, BotRoomMessage, BotRoomRecord, BotRoomReplyMode, BotRoomRunStatus, BotTemplateId, NeedsYouItem,
  NeedsYouOverview, NeedsYouSnapshot, NeedsYouSource, NeedsYouUrgency, SpaceBindingChoice,
};

const INITIAL_BOT_COLLAB_STATE: BotCollaborationState = {
  needsYou: null, needsYouLoading: false, rooms: [], roomsLoading: false, roomsSupported: true,
  activeRoomId: null, webActiveRoomId: null, panelOpen: false, panelBotId: null, panelTab: "overview", error: null,
};

/** Strictly monotonic counters — NEVER reset to 0 across session resets. */
let sessionEpoch = 0, activeOpenSeq = 0, roomFetchSeq = 0;
let nextRoomsListLoadId = 0, activeRoomsListLoadId = 0;
let latestGroupListAppliedSeq = 0, latestDirectListAppliedSeq = 0;
const nextRoomFetchSeq = (): number => ++roomFetchSeq;

const _rawBotCollaborationStore = createStore<BotCollaborationState>({ ...INITIAL_BOT_COLLAB_STATE });
let internalStoreMutation = false;
function mutateBotStore(
  patch: Partial<BotCollaborationState> | ((prev: BotCollaborationState) => BotCollaborationState),
): void {
  internalStoreMutation = true;
  try { _rawBotCollaborationStore.set(patch); } finally { internalStoreMutation = false; }
}

export const botCollaborationStore: typeof _rawBotCollaborationStore = {
  ..._rawBotCollaborationStore,
  set(patch) {
    if (internalStoreMutation) {
      _rawBotCollaborationStore.set(patch);
      return;
    }
    const prev = _rawBotCollaborationStore.get();
    if (typeof patch === "function") {
      const next = (patch as (p: BotCollaborationState) => BotCollaborationState)(prev);
      if (next.activeRoomId !== prev.activeRoomId) {
        activeOpenSeq += 1;
      } else {
        try {
          const sentinel = "__probe_active_room__";
          if ((patch as (p: BotCollaborationState) => BotCollaborationState)({ ...prev, activeRoomId: sentinel }).activeRoomId !== sentinel) {
            activeOpenSeq += 1;
          }
        } catch { /* ignore pure probe error */ }
      }
      _rawBotCollaborationStore.set(next);
      return;
    }
    if (patch && typeof patch === "object" && "activeRoomId" in patch) activeOpenSeq += 1;
    _rawBotCollaborationStore.set(patch);
  },
};

const deletedRoomAtSeq = new Map<string, number>(), listRemovedAtSeq = new Map<string, number>(), roomGenerations = new Map<string, number>();
const pendingRoomTargets = new Map<string, { afterSeq: number; expectedReplies: number }>(), activeRoomSyncStops = new Map<string, () => void>();
const roomMetadataFetchSeq = new Map<string, number>(), roomCreatedAtFetchSeq = new Map<string, number>();
const roomGen = (id: string): number => roomGenerations.get(id) ?? 0;
const bumpRoomGen = (id: string): number => { const n = roomGen(id) + 1; roomGenerations.set(id, n); return n; };
const isStaleSession = (epoch: number): boolean => epoch !== sessionEpoch;
const isDeletedAtOrAfter = (id: string, reqSeq: number): boolean => (isBotRoomDeleted(id) && (deletedRoomAtSeq.get(id) ?? 0) >= reqSeq) || (listRemovedAtSeq.get(id) ?? 0) >= reqSeq;
const isStaleRoom = (id: string, gen: number, epoch: number): boolean => epoch !== sessionEpoch || isBotRoomDeleted(id) || roomGen(id) !== gen;
const recordRoomMetaSeq = (id: string, seq: number): void => { if (seq > (roomMetadataFetchSeq.get(id) ?? 0)) roomMetadataFetchSeq.set(id, seq); };
const recordRoomCreatedSeq = (id: string, seq: number): void => { if (seq > (roomCreatedAtFetchSeq.get(id) ?? 0)) roomCreatedAtFetchSeq.set(id, seq); };

export function resetBotCollaborationSession(): void {
  sessionEpoch += 1; activeOpenSeq += 1; activeRoomsListLoadId = ++nextRoomsListLoadId; advanceCollabNavigation(null);
  latestGroupListAppliedSeq = 0; latestDirectListAppliedSeq = 0;
  for (const stop of activeRoomSyncStops.values()) stop();
  activeRoomSyncStops.clear(); clearAllBotRoomTombstones(); deletedRoomAtSeq.clear(); listRemovedAtSeq.clear();
  roomGenerations.clear(); pendingRoomTargets.clear(); roomMetadataFetchSeq.clear(); roomCreatedAtFetchSeq.clear();
  resetBotRoomLiveSync(); mutateBotStore({ ...INITIAL_BOT_COLLAB_STATE });
}

export function setActiveBotRoomId(roomId: string | null): void {
  activeOpenSeq += 1;
  const matched = roomId ? botCollaborationStore.get().rooms.find((r) => r.roomId === roomId) : undefined;
  advanceCollabNavigation(roomId ? { kind: matched?.kind === "direct" ? "direct" : "group", roomId, ...(matched?.directBotId ? { botId: matched.directBotId } : {}) } : null);
  mutateBotStore((prev) => ({ ...prev, activeRoomId: roomId }));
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
    ...(nonEmpty(rec.incidentKey) ? { incidentKey: nonEmpty(rec.incidentKey) } : {}), ...(nonEmpty(rec.requestId) && { requestId: nonEmpty(rec.requestId) }),
    ...(nonEmpty(rec.replyToMessageId) ? { replyToMessageId: nonEmpty(rec.replyToMessageId) } : {}),
    ...(runStatus ? { runStatus } : {}),
    ...(roomId === fallbackRoomId && role === rec.role ? normalizeRoomExtras(rec, role) : {}),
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
  const chatModel = kind === "direct" && directBotId ? normalizeRoomModel(rec.chatModel) : undefined;
  const hasMore = typeof rec.hasMore === "boolean" ? rec.hasMore : typeof rec.hasMoreMessages === "boolean" ? rec.hasMoreMessages : undefined;
  const nextBeforeSequence = finiteNum(rec.nextBeforeSequence);
  const nextAfterSequence = finiteNum(rec.nextAfterSequence);
  return {
    roomId, name: nonEmpty(rec.name) || (kind === "direct" ? "直聊对话" : "协作房间"), memberBotIds, leadBotId: nonEmpty(rec.leadBotId) || null,
    replyMode: isValidBotReplyMode(rec.replyMode) ? rec.replyMode : "lead",
    ...(kind ? { kind } : {}),
    ...(directBotId ? { directBotId } : {}),
    ...(chatModel ? { chatModel } : {}),
    ...(kind === "direct" && nonEmpty(rec.topicName) ? { topicName: nonEmpty(rec.topicName) } : {}),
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

export function isStaleRoomMetadata(prev: BotRoomRecord | undefined, incoming: BotRoomRecord, reqSeq?: number): boolean {
  return isRoomMetadataStale(prev, incoming, reqSeq, roomMetadataFetchSeq.get(incoming.roomId) ?? 0);
}

function mergeRoomMetadata(prev: BotRoomRecord | undefined, rawEntry: unknown, reqSeq?: number): BotRoomRecord | null {
  const parsed = normalizeBotRoomRecord(rawEntry);
  if (!parsed || isBotRoomDeleted(parsed.roomId)) return null;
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
  mutateBotStore((prev) => ({ ...prev, panelOpen: true, panelTab: tab, panelBotId: botId !== undefined ? botId : prev.panelBotId ?? projectBotStore.get().overview?.activeProjectId ?? null }));
}
export function closeBotActivityPanel(): void { mutateBotStore((prev) => ({ ...prev, panelOpen: false })); }
export function setBotActivityPanelTab(tab: "overview" | "rooms"): void { mutateBotStore((prev) => ({ ...prev, panelTab: tab })); }
export function setWebActiveBotRoomId(roomId: string | null): void { mutateBotStore((prev) => ({ ...prev, webActiveRoomId: roomId })); }

export async function loadNeedsYouSnapshot(): Promise<NeedsYouSnapshot> {
  const epoch = sessionEpoch;
  const server = settingsStore.get().server;
  if (!server || isMockServer(server)) {
    const fb = buildLocalNeedsYouFallback();
    mutateBotStore((prev) => ({ ...prev, needsYou: fb, needsYouLoading: false }));
    return fb;
  }
  mutateBotStore((prev) => ({ ...prev, needsYouLoading: true }));
  try {
    const parsed = normalizeNeedsYouSnapshot(await collabApi<unknown>(NEEDS_YOU_API_PATH, { method: "GET" })) ?? buildLocalNeedsYouFallback();
    if (isStaleSession(epoch)) return parsed;
    mutateBotStore((prev) => (isStaleSession(epoch) ? prev : { ...prev, needsYou: parsed, needsYouLoading: false }));
    return parsed;
  } catch {
    const fb = buildLocalNeedsYouFallback();
    if (isStaleSession(epoch)) return fb;
    mutateBotStore((prev) => (isStaleSession(epoch) ? prev : { ...prev, needsYou: fb, needsYouLoading: false }));
    return fb;
  }
}

export async function loadBotRooms(opts?: { includeDirect?: boolean; kind?: BotRoomKind }): Promise<BotRoomRecord[]> {
  const epoch = sessionEpoch;
  const server = settingsStore.get().server;
  if (!server || isMockServer(server)) return botCollaborationStore.get().rooms;
  const startGens = new Map(roomGenerations);
  const capturedDisconnectGen = getBotRoomLinkDisconnectGen();
  const listReqSeq = nextRoomFetchSeq();
  const loadId = ++nextRoomsListLoadId;
  activeRoomsListLoadId = loadId;
  const coversDirect = opts?.kind === "direct" || Boolean(opts?.includeDirect);
  const coversGroup = opts?.kind !== "direct";
  const qs = new URLSearchParams();
  if (opts?.kind === "direct" || opts?.kind === "group") qs.set("kind", opts.kind);
  else if (opts?.includeDirect) qs.set("includeDirect", "1");
  const listPath = qs.toString() ? `${BOT_ROOMS_API_PATH}?${qs.toString()}` : BOT_ROOMS_API_PATH;
  const ownsLoading = (): boolean => !isStaleSession(epoch) && activeRoomsListLoadId === loadId;
  const releaseLoadingOnly = (): void => {
    if (ownsLoading()) mutateBotStore((prev) => (ownsLoading() ? { ...prev, roomsLoading: false } : prev));
  };
  mutateBotStore((prev) => ({ ...prev, roomsLoading: true, error: null }));
  try {
    const raw = await collabApi<{ rooms?: unknown[] }>(listPath, { method: "GET" });
    if (isStaleSession(epoch)) return [];
    if (capturedDisconnectGen !== getBotRoomLinkDisconnectGen()) {
      releaseLoadingOnly();
      return botCollaborationStore.get().rooms;
    }
    let nextRoomsSnapshot: BotRoomRecord[] = botCollaborationStore.get().rooms;
    let removedRoomIds: string[] = [];
    mutateBotStore((prev) => {
      if (isStaleSession(epoch) || capturedDisconnectGen !== getBotRoomLinkDisconnectGen()) return prev;
      const groupFresh = coversGroup && listReqSeq > latestGroupListAppliedSeq;
      const directFresh = coversDirect && listReqSeq > latestDirectListAppliedSeq;
      if (!groupFresh && !directFresh) {
        nextRoomsSnapshot = prev.rooms;
        return ownsLoading() ? { ...prev, roomsLoading: false } : prev;
      }
      if (groupFresh) latestGroupListAppliedSeq = listReqSeq;
      if (directFresh) latestDirectListAppliedSeq = listReqSeq;
      const reconciled = reconcileBotRoomListSnapshot({
        prevRooms: prev.rooms,
        rawEntries: Array.isArray(raw?.rooms) ? raw.rooms : [],
        listReqSeq, groupFresh, directFresh,
        isDeleted: (id) => isBotRoomDeleted(id),
        isDeletedAtOrAfter,
        hasGenChanged: (id) => (startGens.get(id) ?? 0) !== roomGen(id),
        isNewerThanList: (id, seq) => (roomCreatedAtFetchSeq.get(id) ?? 0) > seq || (roomMetadataFetchSeq.get(id) ?? 0) > seq,
        normalizeEntry: normalizeBotRoomRecord,
        mergeEntry: mergeRoomMetadata,
      });
      nextRoomsSnapshot = reconciled.rooms;
      removedRoomIds = reconciled.removedRoomIds;
      for (const room of nextRoomsSnapshot) { listRemovedAtSeq.delete(room.roomId); applyBotRoomLiveReplies(room, undefined, { requireOpen: true }); }
      return {
        ...prev, rooms: nextRoomsSnapshot, roomsLoading: ownsLoading() ? false : prev.roomsLoading, roomsSupported: true,
        activeRoomId: prev.activeRoomId && nextRoomsSnapshot.some((r) => r.roomId === prev.activeRoomId) ? prev.activeRoomId : nextRoomsSnapshot[0]?.roomId ?? null,
        webActiveRoomId: prev.webActiveRoomId && nextRoomsSnapshot.some((r) => r.roomId === prev.webActiveRoomId) ? prev.webActiveRoomId : null,
      };
    });
    for (const removedId of removedRoomIds) {
      fenceListRemovedBotRoom(removedId, listReqSeq);
      botSideSurfaceStore.set((prev) => pruneDeletedRoomFromBotSideSurface(prev, removedId));
    }
    return nextRoomsSnapshot;
  } catch (err) {
    if (isStaleSession(epoch)) return [];
    const superseded = (coversGroup && listReqSeq < latestGroupListAppliedSeq) || (coversDirect && listReqSeq < latestDirectListAppliedSeq);
    if (capturedDisconnectGen !== getBotRoomLinkDisconnectGen() || !ownsLoading() || superseded) {
      releaseLoadingOnly();
      return botCollaborationStore.get().rooms;
    }
    const msg = (err as Error)?.message || "";
    const isNotFound = /\b404\b|not[_\s-]?found|unsupported/i.test(msg);
    mutateBotStore((prev) => (!ownsLoading() || capturedDisconnectGen !== getBotRoomLinkDisconnectGen() ? prev : {
      ...prev, roomsLoading: false, roomsSupported: isNotFound ? false : prev.roomsSupported, error: isNotFound ? null : msg || "加载协作房间失败",
    }));
    return botCollaborationStore.get().rooms;
  }
}

export async function openDirectBotRoom(botId: string): Promise<BotRoomRecord | null> {
  const cleanBotId = botId.trim();
  if (!cleanBotId) throw new Error("缺少协作助理标识");
  if (isProjectBotDeleted(cleanBotId)) return null;
  const sameBotIdentity = captureProjectIdentity(cleanBotId);
  const epoch = sessionEpoch;
  const openSeq = ++activeOpenSeq;
  const server = settingsStore.get().server;
  if (!server || isMockServer(server)) {
    const existing = botCollaborationStore.get().rooms.find((r) => r.kind === "direct" && r.directBotId === cleanBotId && !r.topicName);
    if (existing) {
      mutateBotStore((prev) => ({ ...prev, activeRoomId: existing.roomId, error: null }));
      return existing;
    }
    const botMeta = (projectBotStore.get().overview?.projects ?? []).find((p) => p.bot.projectId === cleanBotId)?.bot;
    const now = Date.now();
    const localRoom: BotRoomRecord = {
      roomId: `direct:${cleanBotId}`, name: botMeta?.name || "直聊对话", kind: "direct", directBotId: cleanBotId,
      memberBotIds: [cleanBotId], leadBotId: cleanBotId, replyMode: "lead", sequence: 0, stoppedThroughSequence: 0,
      runRevision: 0, busy: false, messages: [], createdAt: now, updatedAt: now,
    };
    admitRoom(localRoom.roomId);
    mutateBotStore((prev) => ({
      ...prev, rooms: [localRoom, ...prev.rooms.filter((r) => r.roomId !== localRoom.roomId)], activeRoomId: localRoom.roomId, error: null,
    }));
    return localRoom;
  }
  const reqSeq = nextRoomFetchSeq();
  const capturedLiveEpoch = getBotRoomLiveSyncEpoch();
  const capturedDisconnectGen = getBotRoomLinkDisconnectGen();
  let res: { room?: unknown; messages?: unknown[]; liveReplies?: unknown; hasMore?: boolean; nextBeforeSequence?: number };
  try {
    res = await collabApi<typeof res>(`${BOT_ROOMS_API_PATH}/direct`, { method: "POST", body: { botId: cleanBotId } });
  } catch (err) {
    if (isStaleSession(epoch)) return null;
    throw err;
  }
  if (isStaleSession(epoch) || !sameBotIdentity() || isProjectBotDeleted(cleanBotId) || capturedDisconnectGen !== getBotRoomLinkDisconnectGen()) return null;
  const parsed = normalizeBotRoomRecord(res?.room);
  if (!parsed) throw new Error("打开直聊房间返回数据异常");
  const roomId = parsed.roomId;
  if (isDeletedAtOrAfter(roomId, reqSeq)) return null;

  const topMsgs = Array.isArray(res?.messages)
    ? res.messages.map((m) => normalizeBotRoomMessage(m, roomId)).filter((m): m is BotRoomMessage => m !== null)
    : [];
  const incomingMsgs = mergeRoomMessages(parsed.messages, topMsgs);
  const incomingCandidate: BotRoomRecord = {
    ...parsed, kind: "direct", directBotId: parsed.directBotId || cleanBotId, messages: incomingMsgs,
    ...(typeof res?.hasMore === "boolean" && parsed.hasMoreMessages === undefined ? { hasMoreMessages: res.hasMore } : {}),
    ...(finiteNum(res?.nextBeforeSequence) !== undefined && parsed.nextBeforeSequence === undefined ? { nextBeforeSequence: Math.trunc(res.nextBeforeSequence!) } : {}),
  };

  if (isBotRoomDeleted(roomId)) admitRoom(roomId);

  const isActiveIntent = openSeq === activeOpenSeq;
  let resolvedRoom: BotRoomRecord | null = null;
  mutateBotStore((prev) => {
    if (isStaleSession(epoch) || !sameBotIdentity() || isProjectBotDeleted(cleanBotId) || capturedDisconnectGen !== getBotRoomLinkDisconnectGen() || isDeletedAtOrAfter(roomId, reqSeq)) return prev;
    const existing = prev.rooms.find((r) => r.roomId === roomId);
    const staleMeta = isStaleRoomMetadata(existing, incomingCandidate, reqSeq);
    const mergedMsgs = existing
      ? (staleMeta ? mergeRoomMessages(incomingMsgs, existing.messages) : mergeRoomMessages(existing.messages, incomingMsgs))
      : incomingMsgs;
    let nextRoom: BotRoomRecord;
    if (staleMeta && existing) {
      nextRoom = mergedMsgs === existing.messages ? existing : { ...existing, messages: mergedMsgs };
    } else {
      recordRoomMetaSeq(roomId, reqSeq);
      recordRoomCreatedSeq(roomId, reqSeq);
      const mergedBusy = incomingCandidate.busy !== undefined
        ? incomingCandidate.busy
        : isBotRoomStopped(incomingCandidate) ? false : existing?.busy;
      nextRoom = existing
        ? { ...existing, ...incomingCandidate, messages: mergedMsgs, ...(mergedBusy !== undefined ? { busy: mergedBusy } : {}) }
        : incomingCandidate;
    }
    resolvedRoom = nextRoom;
    const directIncomingLive = !staleMeta && Object.prototype.hasOwnProperty.call(res ?? {}, "liveReplies") ? res.liveReplies : undefined;
    applyBotRoomLiveReplies(nextRoom, directIncomingLive, { requireOpen: true, capturedEpoch: capturedLiveEpoch, capturedDisconnectGen });
    const nextRooms = existing
      ? (isActiveIntent ? [nextRoom, ...prev.rooms.filter((r) => r.roomId !== roomId)] : prev.rooms.map((r) => (r.roomId === roomId ? nextRoom : r)))
      : (isActiveIntent ? [nextRoom, ...prev.rooms] : [...prev.rooms, nextRoom]);
    return {
      ...prev, roomsSupported: true, rooms: nextRooms,
      ...(isActiveIntent ? { activeRoomId: roomId, error: null } : {}),
    };
  });
  if (isStaleSession(epoch) || !isActiveIntent) return null;
  return resolvedRoom;
}

export async function loadBotRoomMessages(
  roomId: string, opts?: { afterSequence?: number; beforeSequence?: number },
): Promise<BotRoomRecord | null> {
  const epoch = sessionEpoch;
  if (isBotRoomDeleted(roomId)) return null;
  const server = settingsStore.get().server;
  if (!server || isMockServer(server)) return botCollaborationStore.get().rooms.find((r) => r.roomId === roomId) ?? null;
  const capturedGen = roomGen(roomId);
  const capturedSubGen = getBotRoomLiveSubGen(roomId);
  const capturedLiveEpoch = getBotRoomLiveSyncEpoch();
  const capturedDisconnectGen = getBotRoomLinkDisconnectGen();
  const isFencedLoad = (): boolean =>
    isStaleRoom(roomId, capturedGen, epoch) ||
    capturedLiveEpoch !== getBotRoomLiveSyncEpoch() ||
    capturedDisconnectGen !== getBotRoomLinkDisconnectGen() ||
    capturedSubGen !== getBotRoomLiveSubGen(roomId);
  const reqSeq = nextRoomFetchSeq();
  const isHistory = typeof opts?.beforeSequence === "number" && Number.isFinite(opts.beforeSequence) && opts.beforeSequence > 0;
  const qs = new URLSearchParams();
  if (typeof opts?.afterSequence === "number" && Number.isFinite(opts.afterSequence) && opts.afterSequence >= 0) qs.set("afterSequence", String(Math.trunc(opts.afterSequence)));
  if (isHistory) qs.set("beforeSequence", String(Math.trunc(opts!.beforeSequence!)));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  const endFetch = isHistory ? beginBotRoomHistoryFetch(roomId) : beginBotRoomLiveFetch(roomId);
  try {
    const res = await collabApi<{ rooms?: unknown[]; room?: unknown; messages?: unknown[]; liveReplies?: unknown; hasMore?: boolean; nextBeforeSequence?: number; nextAfterSequence?: number }>(
      `${BOT_ROOMS_API_PATH}/${encodeURIComponent(roomId)}/messages${suffix}`, { method: "GET" },
    );
    if (isFencedLoad()) return null;
    const incomingMsgs = (Array.isArray(res?.messages) ? res.messages : []).map((m) => normalizeBotRoomMessage(m, roomId)).filter((m): m is BotRoomMessage => m !== null);
    mutateBotStore((prev) => {
      if (isFencedLoad()) return prev;
      const prevById = new Map(prev.rooms.map((r) => [r.roomId, r]));
      const baseRooms = Array.isArray(res?.rooms)
        ? res.rooms.map((e) => mergeRoomMetadata(prevById.get(nonEmpty(asRecord(e)?.roomId)), e, reqSeq)).filter((r): r is BotRoomRecord => r !== null)
        : prev.rooms;
      const existing = prevById.get(roomId);
      const parsedTarget = res?.room ? normalizeBotRoomRecord(res.room) : null;
      const staleTarget = parsedTarget ? isStaleRoomMetadata(existing, parsedTarget, reqSeq) : reqSeq < (roomMetadataFetchSeq.get(roomId) ?? 0);
      const mergedMeta = res?.room ? mergeRoomMetadata(existing, res.room, reqSeq) : existing ?? null;
      if (!mergedMeta) return { ...prev, rooms: baseRooms, roomsSupported: true };
      const messages = Array.isArray(res?.messages)
        ? (staleTarget ? mergeRoomMessages(incomingMsgs, existing?.messages ?? []) : mergeRoomMessages(existing?.messages ?? [], incomingMsgs))
        : mergedMeta.messages;
      if (staleTarget && existing) {
        const nextRoom: BotRoomRecord = { ...existing, messages };
        applyBotRoomLiveReplies(nextRoom, undefined, { requireOpen: true, capturedSubGen, capturedEpoch: capturedLiveEpoch, capturedDisconnectGen });
        const nextRooms = baseRooms.some((r) => r.roomId === roomId) ? baseRooms.map((r) => (r.roomId === roomId ? nextRoom : r)) : [nextRoom, ...baseRooms];
        return { ...prev, rooms: nextRooms, roomsSupported: true };
      }
      const target = pendingRoomTargets.get(roomId);
      const receivedReplies = target ? messages.filter((m) => m.role === "bot" && m.sequence > target.afterSeq).length : 0;
      const resolvedDone = Boolean(target && receivedReplies >= target.expectedReplies) || isBotRoomStopped(mergedMeta);
      if (resolvedDone) pendingRoomTargets.delete(roomId);
      const isAfterOnly = opts?.afterSequence !== undefined && !isHistory;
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
      listRemovedAtSeq.delete(roomId);
      const liveIncoming = isHistory ? undefined : res?.liveReplies;
      applyBotRoomLiveReplies(finalRoom, liveIncoming, { requireOpen: true, capturedSubGen, capturedEpoch: capturedLiveEpoch, capturedDisconnectGen });
      const nextRooms = baseRooms.some((r) => r.roomId === roomId) ? baseRooms.map((r) => (r.roomId === roomId ? finalRoom : r)) : [finalRoom, ...baseRooms];
      return { ...prev, rooms: nextRooms, roomsSupported: true };
    });
    if (isFencedLoad()) return null;
    return botCollaborationStore.get().rooms.find((r) => r.roomId === roomId) ?? null;
  } catch {
    return isStaleSession(epoch) || isBotRoomDeleted(roomId) ? null : (botCollaborationStore.get().rooms.find((r) => r.roomId === roomId) ?? null);
  } finally {
    endFetch();
  }
}
export const loadBotRoomDetail = loadBotRoomMessages;

registerBotRoomLiveRefresher(async (roomId) => {
  if (isBotRoomDeleted(roomId)) return;
  const cur = botCollaborationStore.get().rooms.find((r) => r.roomId === roomId);
  const maxSeq = cur ? cur.messages.reduce((mx, m) => Math.max(mx, m.sequence || 0), cur.nextAfterSequence ?? 0) : 0;
  await loadBotRoomMessages(roomId, maxSeq > 0 ? { afterSequence: maxSeq } : undefined);
});

export function startBotRoomMessageSync(roomId: string, opts?: { intervalMs?: number; maxCycles?: number }): () => void {
  activeRoomSyncStops.get(roomId)?.();
  let stopped = false, timer: ReturnType<typeof setTimeout> | null = null, cycles = 0;
  const intervalMs = Math.max(20, opts?.intervalMs ?? BOT_ROOM_POLL_INTERVAL_MS);
  const maxCycles = Math.max(1, opts?.maxCycles ?? BOT_ROOM_POLL_MAX_CYCLES);
  const capturedGen = roomGen(roomId), capturedEpoch = sessionEpoch;
  const stop = () => { stopped = true; if (timer) { clearTimeout(timer); timer = null; } if (activeRoomSyncStops.get(roomId) === stop) activeRoomSyncStops.delete(roomId); };
  activeRoomSyncStops.set(roomId, stop);
  const tick = async () => {
    if (stopped || isStaleRoom(roomId, capturedGen, capturedEpoch)) { stop(); return; }
    cycles += 1;
    const cur = botCollaborationStore.get().rooms.find((r) => r.roomId === roomId);
    const maxSeq = cur ? cur.messages.reduce((mx, m) => Math.max(mx, m.sequence || 0), cur.nextAfterSequence ?? 0) : 0;
    const room = await loadBotRoomMessages(roomId, maxSeq > 0 ? { afterSequence: maxSeq } : undefined);
    if (stopped || isStaleRoom(roomId, capturedGen, capturedEpoch) || !room || isBotRoomStopped(room) || room.busy === false || cycles >= maxCycles) { stop(); return; }
    timer = setTimeout(() => { void tick(); }, intervalMs);
  };
  timer = setTimeout(() => { void tick(); }, intervalMs);
  return stop;
}

export async function createBotRoom(input: { name: string; memberBotIds: string[]; leadBotId: string | null; replyMode: BotRoomReplyMode }): Promise<BotRoomRecord> {
  const epoch = sessionEpoch;
  const openSeq = ++activeOpenSeq;
  const cleanLead = nonEmpty(input.leadBotId) || input.memberBotIds[0] || undefined;
  const payload = { name: input.name.trim() || "多助理协作房间", memberBotIds: input.memberBotIds, ...(cleanLead ? { leadBotId: cleanLead } : {}), replyMode: input.replyMode };
  const server = settingsStore.get().server;
  if (!server || isMockServer(server)) {
    const localRoom: BotRoomRecord = {
      roomId: `room-${Date.now()}`, name: payload.name, memberBotIds: payload.memberBotIds, leadBotId: cleanLead ?? null,
      replyMode: payload.replyMode, sequence: 0, stoppedThroughSequence: 0, messages: [], createdAt: Date.now(), updatedAt: Date.now(),
    };
    admitRoom(localRoom.roomId);
    mutateBotStore((prev) => ({ ...prev, rooms: [localRoom, ...prev.rooms], activeRoomId: localRoom.roomId, error: null }));
    return localRoom;
  }
  const createdSeq = nextRoomFetchSeq();
  const res = await collabApi<{ room?: unknown }>(BOT_ROOMS_API_PATH, { method: "POST", body: payload });
  const room = normalizeBotRoomRecord(res?.room);
  if (!room) throw new Error("创建协作房间返回数据异常");
  if (isStaleSession(epoch) || isDeletedAtOrAfter(room.roomId, createdSeq)) return room;
  admitRoom(room.roomId);
  recordRoomMetaSeq(room.roomId, createdSeq);
  recordRoomCreatedSeq(room.roomId, createdSeq);
  const isActiveIntent = openSeq === activeOpenSeq;
  mutateBotStore((prev) => {
    if (isStaleSession(epoch) || isDeletedAtOrAfter(room.roomId, createdSeq)) return prev;
    return {
      ...prev, roomsSupported: true, rooms: [room, ...prev.rooms.filter((r) => r.roomId !== room.roomId)],
      ...(isActiveIntent ? { activeRoomId: room.roomId, error: null } : {}),
    };
  });
  return room;
}

function admitRoom(id: string) { clearBotRoomDeleted(id); deletedRoomAtSeq.delete(id); listRemovedAtSeq.delete(id); bumpRoomGen(id); }
function evictBotRoomRuntime(id: string): void {
  bumpRoomGen(id); pendingRoomTargets.delete(id); roomMetadataFetchSeq.delete(id); roomCreatedAtFetchSeq.delete(id); activeRoomSyncStops.get(id)?.(); clearBotRoomLiveReplies(id);
}
function fenceListRemovedBotRoom(id: string, listSeq: number): void { listRemovedAtSeq.set(id, Math.max(listRemovedAtSeq.get(id) ?? 0, listSeq)); evictBotRoomRuntime(id); }
export function fenceDeletedBotRoom(id: string): void { markBotRoomDeleted(id); deletedRoomAtSeq.set(id, nextRoomFetchSeq()); listRemovedAtSeq.delete(id); evictBotRoomRuntime(id); }

observeRemovedBots((botId) => {
  const removed = botCollaborationStore.get().rooms.filter((r) => r.directBotId === botId).map((r) => r.roomId);
  for (const roomId of removed) {
    fenceDeletedBotRoom(roomId);
    botSideSurfaceStore.set((prev) => pruneDeletedRoomFromBotSideSurface(prev, roomId));
  }
  if (removed.length || botCollaborationStore.get().panelBotId === botId) {
    const dead = new Set(removed);
    mutateBotStore((prev) => ({
      ...prev, rooms: prev.rooms.filter((r) => !dead.has(r.roomId)),
      activeRoomId: prev.activeRoomId && dead.has(prev.activeRoomId) ? null : prev.activeRoomId,
      webActiveRoomId: prev.webActiveRoomId && dead.has(prev.webActiveRoomId) ? null : prev.webActiveRoomId,
      panelBotId: prev.panelBotId === botId ? null : prev.panelBotId,
    }));
  }
});

export async function deleteBotRoom(roomId: string): Promise<void> {
  const epoch = sessionEpoch, gen = roomGen(roomId), token = getActiveToken();
  const { server, deviceId } = settingsStore.get();
  const target = () => botCollaborationStore.get().rooms.find(r => r.roomId === roomId);
  const room = target();
  const current = () => !isStaleRoom(roomId, gen, epoch) && settingsStore.get().server === server &&
    settingsStore.get().deviceId === deviceId && token === getActiveToken() && target()?.createdAt === room?.createdAt;
  return runBotRoomRemoval(roomId, current, async () => {
    if (server && !isMockServer(server)) {
      await confirmBotRoomDeletion(roomId, !!room && room.kind !== "direct" && !room.directBotId, current,
        (path, method) => collabApi(path, { method }));
    }
    if (!current()) return;
    fenceDeletedBotRoom(roomId);
    botSideSurfaceStore.set((prev) => pruneDeletedRoomFromBotSideSurface(prev, roomId));
    mutateBotStore((prev) => {
      if (isStaleSession(epoch)) return prev;
      const nextRooms = prev.rooms.filter((r) => r.roomId !== roomId);
      return { ...prev, rooms: nextRooms, activeRoomId: prev.activeRoomId === roomId ? (nextRooms[0]?.roomId ?? null) : prev.activeRoomId, webActiveRoomId: prev.webActiveRoomId === roomId ? null : prev.webActiveRoomId };
    });
  });
}

export async function sendBotRoomMessage(
  roomId: string, text: string, requestIdOrLegacy?: string | Partial<Pick<SendDirectBotRoomMessageRequest, "requestId" | "images">> | readonly string[],
  verifyComposer = false,
): Promise<BotRoomRecord | null> {
  if (isBotRoomDeleted(roomId) || isBotRoomRemoving(roomId)) return null;
  const epoch = sessionEpoch, capturedGen = roomGen(roomId);
  const images = requestIdOrLegacy && typeof requestIdOrLegacy === "object" && "images" in requestIdOrLegacy ? requestIdOrLegacy.images : undefined;
  const requestId = typeof requestIdOrLegacy === "string" ? requestIdOrLegacy : requestIdOrLegacy && "requestId" in requestIdOrLegacy ? requestIdOrLegacy.requestId : undefined;
  const room = botCollaborationStore.get().rooms.find(r => r.roomId === roomId);
  const memberIds = (verifyComposer ? /[@＠]/u : /[@＠]\{/u).test(text) ? botRoomMemberIds(text, room, projectBotStore.get().overview?.projects.map(p => p.bot) ?? []) : undefined;
  const msgPath = botRoomComposerPath(roomId, text, verifyComposer || room?.kind === "direct" ? room : undefined, memberIds);
  const server = settingsStore.get().server;
  if (!server || isMockServer(server)) {
    if (memberIds) throw new Error(BOT_ROOM_MEMBER_UNSUPPORTED);
    const localMsg = normalizeBotRoomMessage({ role: "user", text, createdAt: Date.now() }, roomId);
    if (localMsg && !isStaleRoom(roomId, capturedGen, epoch)) {
      if (images?.length) localMsg.attachments = localBotPreviews(roomId, images);
      mutateBotStore((prev) => ({ ...prev, rooms: prev.rooms.map((r) => (r.roomId === roomId ? { ...r, messages: [...r.messages, localMsg], updatedAt: Date.now() } : r)) }));
    }
    return botCollaborationStore.get().rooms.find((r) => r.roomId === roomId) ?? null;
  }
  const reqSeq = nextRoomFetchSeq();
  const payload = { ...buildBotRoomMessagePayload(text, requestId), ...(images?.length && { images }), memberIds };
  let res: { room?: unknown; message?: unknown; messages?: unknown[]; replies?: unknown[]; handoffs?: Array<{ status?: string }> };
  try {
    const token = getActiveToken() ?? undefined;
    const rawRes = await fetch(`${server}${msgPath}`, {
      method: "POST", credentials: "same-origin",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(payload),
    }).catch(() => null);
    if (rawRes) {
      const json = (await rawRes.json().catch(() => ({}))) as Record<string, unknown>;
      if (msgPath.endsWith("/complete-messages") && [404, 405].includes(rawRes.status)) throw new Error(BOT_ROOM_FULL_TEXT_UNSUPPORTED);
      if (memberIds && [404, 405].includes(rawRes.status)) throw new Error(BOT_ROOM_MEMBER_UNSUPPORTED);
      if (rawRes.status === 409) {
        const parsed409 = parseBotRoom409Body(json);
        if (parsed409.isBusy) throw new BotRoomBusyError(parsed409.activeRunId);
        throw createBotRoomHttpError(409, parsed409.code, parsed409.message);
      }
      if (!rawRes.ok) {
        const errObj = asRecord(json.error);
        const code = nonEmpty(errObj?.code) || (rawRes.status === 404 ? "not_found" : "internal");
        const msg = nonEmpty(errObj?.message) || nonEmpty(json.error) || `HTTP ${rawRes.status}`;
        throw createBotRoomHttpError(rawRes.status, code, msg);
      }
      res = json as typeof res;
    } else {
      if (isStaleRoom(roomId, capturedGen, epoch)) return null;
      if (memberIds || verifyComposer) throw new Error("尚未收到发送回执，草稿已保留。");
      res = await collabApi<typeof res>(msgPath, { method: "POST", body: payload });
    }
  } catch (err) {
    if (isStaleSession(epoch)) return null;
    if (err instanceof BotRoomBusyError) throw err;
    if (isBotRoomBusyError(err)) {
      const rec = asRecord(err);
      throw new BotRoomBusyError(nonEmpty(rec?.activeRunId) || undefined, nonEmpty(rec?.message) || BOT_ROOM_BUSY_MESSAGE);
    }
    throw err;
  }
  if (isStaleRoom(roomId, capturedGen, epoch)) return null;
  if (memberIds || verifyComposer) checkBotDraftReceipt(roomId, text, requestId, res?.message, memberIds, images);
  const extraRaw = [...(res?.message ? [res.message] : []), ...(Array.isArray(res?.replies) ? res.replies : []), ...(Array.isArray(res?.messages) ? res.messages : [])];
  const parsedRoom = res?.room ? normalizeBotRoomRecord(res.room) : null;
  if ((parsedRoom && parsedRoom.roomId !== roomId) || extraRaw.some((m) => { const mr = nonEmpty(asRecord(m)?.roomId); return Boolean(mr && mr !== roomId); })) {
    throw createBotRoomHttpError(502, "mismatched_ack", "服务器返回的房间回执与目标房间不一致");
  }
  const extraMsgs = extraRaw.map((m) => normalizeBotRoomMessage(m, roomId)).filter((m): m is BotRoomMessage => m !== null);
  const activeHandoffs = Array.isArray(res?.handoffs) ? res.handoffs.filter((h) => h?.status === "queued" || h?.status === "running").length : 0;
  mutateBotStore((prev) => {
    if (isStaleRoom(roomId, capturedGen, epoch)) return prev;
    return {
      ...prev,
      rooms: prev.rooms.map((r) => {
        if (r.roomId !== roomId) return r;
        const staleMeta = parsedRoom ? isStaleRoomMetadata(r, parsedRoom, reqSeq) : reqSeq < (roomMetadataFetchSeq.get(roomId) ?? 0);
        if (staleMeta) {
          const messages = extraMsgs.length > 0 ? mergeRoomMessages(extraMsgs, r.messages) : r.messages;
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
        const nextRoom = { ...mergedMeta, messages, ...(busy !== undefined ? { busy } : {}), updatedAt: mergedMeta.updatedAt ?? Date.now() };
        applyBotRoomLiveReplies(nextRoom, undefined, { requireOpen: true });
        return nextRoom;
      }),
    };
  });
  return isStaleSession(epoch) ? null : (botCollaborationStore.get().rooms.find((r) => r.roomId === roomId) ?? null);
}

export async function stopBotRoom(roomId: string, room?: BotRoomRecord, requestId?: string): Promise<BotRoomRecord | null> {
  const epoch = sessionEpoch, capturedGen = roomGen(roomId), reqSeq = nextRoomFetchSeq(), server = settingsStore.get().server;
  if (isBotRoomDeleted(roomId) || isBotRoomRemoving(roomId) || (room && room.roomId !== roomId)) return null;
  if (!server || isMockServer(server)) {
    pendingRoomTargets.delete(roomId); activeRoomSyncStops.get(roomId)?.(); clearBotRoomLiveReplies(roomId);
    return botCollaborationStore.get().rooms.find((r) => r.roomId === roomId) ?? null;
  }
  const turn = room && botRoomTurnTarget(room, requestId);
  const path = turn ? botRoomTurnStopPath(roomId) : `${BOT_ROOMS_API_PATH}/${encodeURIComponent(roomId)}/stop`;
  const res = await collabApi<{ room?: unknown }>(path, { method: "POST", body: turn ?? {} });
  if (isStaleRoom(roomId, capturedGen, epoch)) return null;
  if (turn) checkBotRoomTurnResult(roomId, turn, res);
  const parsedRoom = res?.room ? normalizeBotRoomRecord(res.room) : null;
  const curRoom = botCollaborationStore.get().rooms.find((r) => r.roomId === roomId);
  const staleStop = parsedRoom ? isStaleRoomMetadata(curRoom, parsedRoom, reqSeq) : reqSeq < (roomMetadataFetchSeq.get(roomId) ?? 0);
  if (staleStop || (turn && parsedRoom?.busy)) return curRoom ?? null;
  pendingRoomTargets.delete(roomId);
  activeRoomSyncStops.get(roomId)?.();
  clearBotRoomLiveReplies(roomId);
  recordRoomMetaSeq(roomId, reqSeq);
  mutateBotStore((prev) => {
    if (isStaleRoom(roomId, capturedGen, epoch)) return prev;
    return {
      ...prev,
      rooms: prev.rooms.map((r) => {
        if (r.roomId !== roomId) return r;
        if (parsedRoom && isStaleRoomMetadata(r, parsedRoom, reqSeq)) return r;
        return { ...(res?.room ? (mergeRoomMetadata(r, res.room, reqSeq) ?? r) : r), busy: false };
      }),
    };
  });
  return isStaleSession(epoch) ? null : (botCollaborationStore.get().rooms.find((r) => r.roomId === roomId) ?? null);
}
