import {
  botRoomRetryPath, type BotRoomRetryRequest, type BotRoomRetryResponse, type BotTurnFailureCode,
  botModelToChat, collabBotHeader, UNBOUND_BOT_REPO, type CollabBotChanges, type CollabBotHeader, type CollabBotLinkedSpace, type CollabBotSettings,
  BOT_DIRECT_ROOM_PATH, BOT_ROOMS_API_PREFIX, type AssistantImageUploadInput, type AssistantItemAttachment,
  type BotRoomDetail, type BotRoomMessage, type CollabBotTopicList,
} from "@herdr-pocket/protocol";
import { getActiveToken, RelayError, restRequest } from "../lib/relay";
import { demoRetry, retryQuestion, type RetryResult, type RetryTarget } from "../lib/directRoomRecovery";
import { isMockServer } from "../lib/mock";
import { settingsStore } from "../lib/store";
import {
  captureProjectIdentity, createProjectBot, deleteProjectBot, detachProjectBot, loadProjectBotOverview, projectBotStore, updateProjectBot,
} from "../lib/projectBotClient";
import {
  advanceCollabNavigation, botSideSurfaceStore, clearBotLastDirectRoom, currentCollabNavigationEpoch,
  getBotLastDirectRoom, getCollabNavigationTarget, inspectDirectTopicAttention, openBotDirectTopicSideSurface,
  rememberBotLastDirectRoom, summarizeBotDirectTopics,
  type BotDirectTopicAttention, type BotDirectTopicsSummary, type BotDraftDelivery,
} from "../lib/botLifecycle";
import { BOT_COLLAB_API_TIMEOUT_MS, localBotPreviews, type BotRoomMessage as LocalMessage } from "../lib/botRoomGuards";
import { getBotRoomLiveSyncEpoch } from "../lib/botRoomLiveSync";
import {
  botCollaborationStore, fenceDeletedBotRoom, createBotRoomMessageRequestId, loadBotRoomMessages, loadBotRooms, loadNeedsYouSnapshot,
  isStaleRoomMetadata, normalizeBotRoomRecord, openDirectBotRoom, sendBotRoomMessage, setActiveBotRoomId, stopBotRoom, type BotRoomRecord,
} from "../lib/botCollaborationClient";

export type { BotChatModel, BotExecutionFields, BotThinkingEffort, CollabBotChanges, CollabBotHeader, CollabBotProfile, CollabBotSettings,
  CollabBotRoutine } from "@herdr-pocket/protocol";
export {
  advanceCollabNavigation, currentCollabNavigationEpoch, getBotLastDirectRoom, getCollabNavigationTarget,
  inspectDirectTopicAttention, openBotDirectTopicSideSurface, rememberBotLastDirectRoom, summarizeBotDirectTopics,
  type BotDirectTopicAttention, type BotDirectTopicsSummary,
};

export interface BotTopic {
  roomId: string;
  topicName?: string;
  isDefault?: boolean;
  busy?: boolean;
  updatedAt?: number;
  failureCode?: BotTurnFailureCode;
  needsAttention?: boolean;
  unresolvedFailureCount?: number;
}
export type RoomExtras = Map<string, Pick<BotRoomMessage, "attachments" | "step">>;
export const collabDraftKey = (id: string, roomId: string) => "collab:" + encodeURIComponent(id) + ":" + roomId;

export const DEFAULT_COLLAB_TOPIC_LABEL = "默认对话";

/** Formats topic choices with explicit default label and guaranteed unique labels for duplicate topic names. */
export function buildUniqueTopicMenuLabels(
  topics: readonly BotTopic[],
): Array<BotTopic & { displayLabel: string; isDefault: boolean }> {
  const counts = new Map<string, number>();
  const baseFor = (t: BotTopic) => {
    const clean = t.topicName?.trim();
    return clean ? clean : DEFAULT_COLLAB_TOPIC_LABEL;
  };
  for (const t of topics) {
    const base = baseFor(t);
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  const used = new Set<string>();
  return topics.map((t, idx) => {
    const base = baseFor(t);
    const isDefault = !t.topicName?.trim();
    let label = base;
    if ((counts.get(base) ?? 0) > 1) {
      const compact = t.roomId.replace(/[^A-Za-z0-9]/g, "").slice(-4) || String(idx + 1);
      label = `${base} · #${compact}`;
      let seq = 2;
      while (used.has(label)) {
        label = `${base} · #${compact}-${seq}`;
        seq += 1;
      }
    }
    used.add(label);
    return { ...t, isDefault, displayLabel: label };
  });
}

/** Drop only this identity's local state. A late failed send now observes a missing
 * version, so it cannot restore its old text after deletion. */
export function clearBotDrafts(id: string) {
  clearBotLastDirectRoom(id);
  const prefix = collabDraftKey(id, "");
  const retain = <T,>(entries: Record<string, T>) => Object.fromEntries(
    Object.entries(entries).filter(([key]) => key !== "direct:" + id && !key.startsWith(prefix) && !key.startsWith("web:" + id + ":")),
  );
  botSideSurfaceStore.set(prev => ({
    ...prev,
    draftByKey: retain(prev.draftByKey),
    draftVersionByKey: retain(prev.draftVersionByKey),
    draftAttachmentsByKey: retain(prev.draftAttachmentsByKey),
    deliveriesByKey: retain(prev.deliveriesByKey),
    scrollTopByKey: retain(prev.scrollTopByKey),
    backStack: prev.backStack.filter(frame => frame.botId !== id),
    rosterOrderSnapshot: prev.rosterOrderSnapshot?.filter(botId => botId !== id) ?? null,
    rosterAnchorBotId: prev.rosterAnchorBotId === id ? null : prev.rosterAnchorBotId,
  }));
}

/** Keep an edited-away failed upload recoverable without asserting remote delivery. */
export function recordFailedDirectDraft(botId: string, attempt: BotDraftDelivery) {
  const { roomId, requestId, text, images } = attempt;
  const id = "draft:" + requestId;
  const failure: LocalMessage = { id, messageId: id, roomId, sequence: 0, requestId, localDraftFailure: true,
    role: "user", senderType: "user", senderId: "user", senderName: "你", runStatus: "failed", text,
    failureReason: "草稿未确认送达，请在原话题中重试。", createdAt: Date.now(), attachments: localBotPreviews(roomId, images) };
  botCollaborationStore.set(s => ({ ...s, rooms: s.rooms.map(room =>
    room.roomId !== roomId || room.directBotId !== botId || room.messages.some(m => m.requestId === requestId)
      ? room : { ...room, messages: [...room.messages, failure] }) }));
}

/** The overview may learn about a deletion from another paired client before the
 * room list catches up. Purge its local drafts and live replies in that path too. */
export function retireBotTopics(id: string, removed = new Set<string>()) {
  clearBotDrafts(id);
  examples.delete(id);
  for (const k of defaultDirectRoomByBot.keys()) if (k.endsWith(`:${id}`)) defaultDirectRoomByBot.delete(k);
  for (const room of botCollaborationStore.get().rooms) if (room.directBotId === id) removed.add(room.roomId);
  for (const roomId of removed) fenceDeletedBotRoom(roomId);
  botCollaborationStore.set(prev => ({
    ...prev, rooms: prev.rooms.filter(r => !removed.has(r.roomId)),
    activeRoomId: prev.activeRoomId && removed.has(prev.activeRoomId) ? null : prev.activeRoomId,
    webActiveRoomId: prev.webActiveRoomId && removed.has(prev.webActiveRoomId) ? null : prev.webActiveRoomId,
    panelBotId: prev.panelBotId === id ? null : prev.panelBotId,
  }));
}

const roomPath = (id: string) => BOT_ROOMS_API_PREFIX + "/" + encodeURIComponent(id);
const imageLoaders = new WeakMap<AssistantItemAttachment, () => Promise<string>>();
export function collabImageSource(attachment: AssistantItemAttachment) {
  return imageLoaders.get(attachment)?.();
}

type Demo = {
  epoch: number; created: number; settings: CollabBotSettings;
  topics: BotTopic[];
};
// Demo data stays in memory and must never cross a logout or a deleted identity.
const examples = new Map<string, Demo>();
const defaultDirectRoomByBot = new Map<string, string>();
function demoProfile(id: string): Demo {
  const bot = projectBotStore.get().overview?.projects.find(p => p.bot.projectId === id)?.bot;
  if (!bot) throw new Error("这位助理已不存在");
  const epoch = getBotRoomLiveSyncEpoch();
  const cached = examples.get(id);
  if (cached && cached.epoch === epoch && cached.created === bot.createdAt) {
    cached.settings.bot = {
      ...cached.settings.bot,
      name: bot.name,
      specialty: bot.specialty,
      avatarId: bot.avatarId,
      ...(bot.linkedSpaces !== undefined ? { linkedSpaces: bot.linkedSpaces } : {}),
    };
    return cached;
  }
  const settings: CollabBotSettings = {
    bot: { projectId: id, name: bot.name, specialty: bot.specialty, avatarId: bot.avatarId, skills: bot.skills,
      ...(bot.linkedSpaces !== undefined ? { linkedSpaces: bot.linkedSpaces } : {}),
      ...botModelToChat(bot), dailyTurnLimit: bot.dailyTurnLimit,
      allowedTools: bot.allowedTools ?? (bot.repoPath === UNBOUND_BOT_REPO && !bot.linkedSpaces?.length ? [] : undefined) },
    profile: { revision: createBotRoomMessageRequestId(id), soul: "", memory: "", notes: "", routines: [] },
    chatModel: botModelToChat(bot),
  };
  const demo = { settings, epoch, created: bot.createdAt, topics: [] };
  examples.set(id, demo);
  return demo;
}

export async function createIndependentBot(
  name: string,
  specialty: string,
  avatarId: string,
  linkedSpaces?: readonly CollabBotLinkedSpace[],
) {
  return createProjectBot({
    name: name.trim(),
    specialty: specialty.trim(),
    avatarId,
    repoPath: UNBOUND_BOT_REPO,
    roleKind: "specialist",
    advisorEnabled: false,
    ...(linkedSpaces?.length ? { linkedSpaces: [...linkedSpaces] } : {}),
  });
}

// A replayed mount may read twice before the first response. Never share a
// settled value, a rejected request or an in-flight read with another owner.
function singleFlight<T>(read: () => Promise<T>) {
  let pending: Promise<T> | undefined;
  return () => pending ??= read().finally(() => { pending = undefined; });
}

/** Capture the owner generation before the first await. Never write a successful response into
 * a new session or follow an out-of-date deep link to a different bot. */
export function collabClient(id: string) {
  const server = settingsStore.get().server;
  const epoch = getBotRoomLiveSyncEpoch();
  const token = getActiveToken(server);
  const mock = !!server && isMockServer(server);
  const path = BOT_DIRECT_ROOM_PATH + "/" + encodeURIComponent(id);
  const sameIdentity = captureProjectIdentity(id);
  const sameSession = () => !!server && server === settingsStore.get().server && epoch === getBotRoomLiveSyncEpoch() &&
    token === getActiveToken(server);
  const current = () => sameSession() && sameIdentity();
  function check() {
    if (!sameSession()) throw new Error("连接已切换，请重新打开会话");
    if (!sameIdentity()) throw new Error("这位助理已变更，请重新打开会话");
  }
  const request = async <T,>(url: string, method = "GET", body?: unknown, redirect?: RequestRedirect) => {
    check();
    const result = await restRequest<T>(server!, url, {
      method, token: token ?? undefined, cache: "no-store", timeoutMs: BOT_COLLAB_API_TIMEOUT_MS,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(redirect && { redirect }),
    });
    check();
    return result;
  };
  function verify(room: BotRoomRecord | null) {
    check();
    if (!room || room.kind !== "direct" || room.directBotId !== id) throw new Error("这条直聊已不可用");
    return room;
  }
  function roomFor(roomId: string) {
    return verify(botCollaborationStore.get().rooms.find(r => r.roomId === roomId) ?? null);
  }
  function validate(settings: CollabBotSettings) {
    if (settings.bot?.projectId !== id || !settings.profile?.revision) throw new Error("未能核对助理档案");
    return settings;
  }
  const load = singleFlight(async () => {
    check();
    return validate(mock ? demoProfile(id).settings : await request<CollabBotSettings>(path + "/profile"));
  });
  const save = async (patch: CollabBotChanges) => {
    check();
    if (!mock) {
      const saved = validate(await request<CollabBotSettings>(path + "/profile", "PATCH", patch));
      void loadProjectBotOverview();
      return saved;
    }
    const demo = demoProfile(id);
    const { revision, confirmForget, memory, soul, notes, routines, ...fields } = patch;
    const { profile } = demo.settings;
    if (revision !== profile.revision) throw new Error("档案已更新，请重新打开");
    if (!confirmForget && ((profile.memory && memory === "") || (profile.notes && notes === ""))) throw new Error("请确认忘记");
    const next = { ...demo.settings.bot, ...fields };
    const model = botModelToChat(next);
    await updateProjectBot(id, { name: next.name, specialty: next.specialty ?? "", avatarId: next.avatarId,
      ...model, dailyTurnLimit: next.dailyTurnLimit, allowedTools: next.allowedTools, skills: next.skills,
      ...(next.linkedSpaces !== undefined ? { linkedSpaces: next.linkedSpaces } : {}) });
    check();
    demo.settings = {
      bot: { projectId: id, name: next.name, avatarId: next.avatarId, specialty: next.specialty, skills: next.skills,
        ...(next.linkedSpaces !== undefined ? { linkedSpaces: next.linkedSpaces } : {}),
        dailyTurnLimit: next.dailyTurnLimit, allowedTools: next.allowedTools, ...model },
      chatModel: model, profile: { revision: createBotRoomMessageRequestId(id), memory: memory ?? profile.memory,
        notes: notes ?? profile.notes, soul: soul ?? profile.soul, routines: routines ?? profile.routines },
    };
    return demo.settings;
  };
  const remove = async ({ bot, profile }: CollabBotSettings) => {
    check();
    const removed = new Set(botCollaborationStore.get().rooms.filter(r => r.directBotId === id).map(r => r.roomId));
    if (mock) {
      if (demoProfile(id).settings.profile.revision !== profile.revision) throw new Error("档案已更新，请重新打开");
      await deleteProjectBot(id);
    } else {
      const answer = await request<{ deleted: boolean }>(path + "/profile", "DELETE", {
        revision: profile.revision, confirmName: bot.name,
      });
      if (!answer.deleted) throw new Error("助理已变更，请刷新后再试");
      // Invalidate readers before clearing rooms: removing a focused dialog can
      // synchronously wake the old conversation's topic refresh.
      detachProjectBot(id);
    }
    if (!sameSession()) return;
    retireBotTopics(id, removed);
    if (!mock) {
      void loadProjectBotOverview();
      void loadNeedsYouSnapshot().catch(() => {});
      void loadBotRooms({ includeDirect: true }).catch(() => {});
    }
  };
  const pendingOpens = new Map<string, Promise<BotRoomRecord>>();
  const sessionBotKey = `${epoch}:${server ?? ""}:${id}`;
  const openImpl = async (opts?: { defaultTopic?: boolean; roomId?: string }) => {
    check();
    const explicitRoomId = opts?.roomId?.trim() || null;
    const rememberedRoomId = !opts?.defaultTopic ? getBotLastDirectRoom(id) : null;
    const preferredRoomId = explicitRoomId || rememberedRoomId;
    const navEpoch = advanceCollabNavigation({ kind: "direct", roomId: preferredRoomId ?? "", botId: id });
    if (preferredRoomId && (explicitRoomId || preferredRoomId !== defaultDirectRoomByBot.get(sessionBotKey))) {
      if (!botCollaborationStore.get().rooms.some(r => r.roomId === preferredRoomId && r.directBotId === id)) {
        await loadBotRooms({ kind: "direct" }).catch(() => []);
      }
      const existing = botCollaborationStore.get().rooms.find(r => r.roomId === preferredRoomId && r.directBotId === id) ?? null;
      const isSecondaryTopic = Boolean(
        existing && (explicitRoomId || existing.topicName?.trim() || (defaultDirectRoomByBot.has(sessionBotKey) && existing.roomId !== defaultDirectRoomByBot.get(sessionBotKey))),
      );
      if (existing && isSecondaryTopic) {
        const restored = verify(await loadBotRoomMessages(preferredRoomId));
        if (navEpoch === currentCollabNavigationEpoch()) {
          rememberBotLastDirectRoom(id, restored.roomId);
          setActiveBotRoomId(restored.roomId);
        }
        return restored;
      }
      if (explicitRoomId) throw new Error("指定话题已不可用，请返回后重新选择。");
      if (!existing) clearBotLastDirectRoom(id);
    }
    const room = verify(await openDirectBotRoom(id));
    if (!room.topicName?.trim()) defaultDirectRoomByBot.set(sessionBotKey, room.roomId);
    if (mock && !demoProfile(id).topics.length) demoProfile(id).topics.push({ roomId: room.roomId, isDefault: true });
    if (navEpoch === currentCollabNavigationEpoch()) {
      rememberBotLastDirectRoom(id, room.roomId);
      setActiveBotRoomId(room.roomId);
    }
    return room;
  };
  const open = (opts?: { defaultTopic?: boolean; roomId?: string }): Promise<BotRoomRecord> => {
    const flightKey = `${opts?.defaultTopic ? "1" : "0"}:${opts?.roomId?.trim() ?? ""}`;
    const inflight = pendingOpens.get(flightKey);
    if (inflight) return inflight;
    const task = openImpl(opts).finally(() => {
      if (pendingOpens.get(flightKey) === task) pendingOpens.delete(flightKey);
    });
    pendingOpens.set(flightKey, task);
    return task;
  };
  const topics = async (): Promise<{ header: CollabBotHeader; topics: BotTopic[] }> => {
    check();
    const cachedRooms = botCollaborationStore.get().rooms;
    if (mock) {
      const demo = demoProfile(id);
      return {
        header: collabBotHeader(demo.settings),
        topics: demo.topics.map((t) => {
          const cached = cachedRooms.find(c => c.roomId === t.roomId && c.directBotId === id);
          const att = inspectDirectTopicAttention(cached, id);
          return {
            ...t,
            isDefault: !t.topicName?.trim(),
            busy: att.busy,
            ...(typeof cached?.updatedAt === "number" ? { updatedAt: cached.updatedAt } : {}),
            ...(att.failureCode ? { failureCode: att.failureCode } : {}),
            needsAttention: att.needsAttention,
            ...(att.unresolvedFailureCount > 0 ? { unresolvedFailureCount: att.unresolvedFailureCount } : {}),
          };
        }),
      };
    }
    const { rooms, header } = await request<CollabBotTopicList>(path + "/topics");
    if (header?.bot.projectId !== id || !header.profile?.revision) throw new Error("未能核对助理档案");
    const topics: BotTopic[] = rooms
      .filter(r => r.directBotId === id && r.kind === "direct")
      .map((r) => {
        const cached = cachedRooms.find(c => c.roomId === r.roomId && c.directBotId === id);
        const serverAtt = inspectDirectTopicAttention(r, id);
        const cachedAtt = cached ? inspectDirectTopicAttention(cached, id) : null;
        const hasFailure = Boolean(serverAtt.hasFailure || cachedAtt?.hasFailure);
        const failureCode = serverAtt.failureCode ?? cachedAtt?.failureCode;
        const unresolvedFailureCount = Math.max(serverAtt.unresolvedFailureCount, cachedAtt?.unresolvedFailureCount ?? 0);
        return {
          roomId: r.roomId,
          ...(r.topicName ? { topicName: r.topicName } : {}),
          isDefault: !r.topicName?.trim(),
          busy: serverAtt.busy,
          ...(typeof r.updatedAt === "number" ? { updatedAt: r.updatedAt } : {}),
          ...(failureCode ? { failureCode } : {}),
          needsAttention: hasFailure,
          ...(unresolvedFailureCount > 0 ? { unresolvedFailureCount } : {}),
        };
      });
    return { header, topics };
  };
  const choose = async (roomId: string) => {
    check();
    const navEpoch = advanceCollabNavigation({ kind: "direct", roomId, botId: id });
    if (!botCollaborationStore.get().rooms.some(r => r.roomId === roomId)) await loadBotRooms({ kind: "direct" });
    roomFor(roomId);
    const room = verify(await loadBotRoomMessages(roomId));
    if (navEpoch === currentCollabNavigationEpoch()) {
      rememberBotLastDirectRoom(id, room.roomId);
      setActiveBotRoomId(room.roomId);
    }
    return room;
  };
  const newTopic = async (name: string) => {
    check();
    if (!name.trim()) throw new Error("请输入话题名称");
    if (!mock) {
      const { room } = await request<{ room: BotRoomDetail }>(path + "/topics", "POST", { name: name.trim() });
      if (room.directBotId !== id) throw new Error("未能创建话题");
      return choose(room.roomId);
    }
    const demo = demoProfile(id);
    const base = roomFor(demo.topics[0]!.roomId);
    const room = { ...base, roomId: createBotRoomMessageRequestId(id), topicName: name.trim(), messages: [], busy: false, sequence: 0 };
    demo.topics.push({ roomId: room.roomId, topicName: name.trim(), isDefault: false });
    rememberBotLastDirectRoom(id, room.roomId);
    advanceCollabNavigation({ kind: "direct", roomId: room.roomId, botId: id });
    botCollaborationStore.set(state => ({ ...state, activeRoomId: room.roomId, rooms: [...state.rooms, room] }));
    return room;
  };
  // Normalize once per history page. Image bytes are still fetched only by an authenticated viewer.
  const extras = ({ roomId, messages, directBotId }: BotRoomRecord): RoomExtras => {
    const result: RoomExtras = new Map();
    if (directBotId !== id) return result;
    for (const message of messages) {
      if (message.roomId !== roomId || message.localDraftFailure) continue;
      if (message.role === "bot" && message.botId === id && message.step) result.set(message.messageId, { step: message.step });
      if (message.role !== "user" || !message.attachments?.length) continue;
      for (const image of message.attachments) {
        if (mock || imageLoaders.has(image)) continue;
        imageLoaders.set(image, async () => {
          roomFor(roomId);
          const payload = await request<{ mime: string; data: string }>(roomPath(roomId) + "/images/" + encodeURIComponent(image.id));
          if (payload.mime !== image.mime) throw new Error("无法核对图片格式");
          return "data:" + image.mime + ";base64," + payload.data;
        });
      }
      result.set(message.messageId, { attachments: message.attachments });
    }
    return result;
  };
  const send = async (roomId: string, text: string, images: AssistantImageUploadInput[], requestId: string) => {
    const room = roomFor(roomId);
    const target = getCollabNavigationTarget();
    if (target?.kind === "direct" && target.botId === id && target.roomId && target.roomId !== roomId) {
      throw new Error("当前话题已切换，请确认后再发送");
    }
    if (room.busy) throw new Error("请等这轮回复结束，或先停止");
    verify(await sendBotRoomMessage(roomId, text, { requestId, images }, true));
  };
  // Retries are a distinct server operation, never a second user message. In
  // particular, a transport failure cannot fall back to the normal send path.
  const retryOnce = async (target: RetryTarget, requestId: string): Promise<RetryResult> => {
    const { roomId, messageId, runId } = target;
    const initial = roomFor(roomId);
    const question = retryQuestion(initial, target);
    if (!question) return { status: "rejected", reason: "话题已有变化，请核对最新记录。" };
    const body: BotRoomRetryRequest = { requestId, messageId, runId };
    if (mock) {
      const { response, reply } = demoRetry(initial, id, body);
      botCollaborationStore.set(prev => ({
        ...prev,
        rooms: prev.rooms.map(room => room === initial ? {
          ...room,
          ...response.room,
          messages: [...room.messages, reply],
        } : room),
      }));
      return { status: "accepted" };
    }
    let result: BotRoomRetryResponse;
    try {
      result = await request(botRoomRetryPath(roomId), "POST", body, "error");
    } catch (error) {
      const latest = roomFor(roomId);
      if (error instanceof RelayError) {
        if ((error.httpStatus === 404 || error.httpStatus === 405) && retryQuestion(latest, target)) {
          return { status: "unsupported", question: question.text, hasImages: !!question.attachments?.length };
        }
        if (error.httpStatus === 409) {
          void loadBotRoomMessages(roomId).catch(() => {});
          return { status: "rejected", reason: "话题正在回复或本轮已重试，请核对最新记录。" };
        }
      }
      throw error;
    }
    const latest = roomFor(roomId);
    const accepted = normalizeBotRoomRecord(result?.room);
    if (!accepted || accepted.roomId !== roomId || accepted.kind !== "direct" || accepted.directBotId !== id ||
        typeof result.runId !== "string" || !result.runId.trim() || result.runId === runId) {
      throw new Error("无法核对重试结果");
    }
    // Merge only the acknowledged status, never user messages from the POST.
    // History and live replies go through the same generation-fenced GET as usual.
    if (!isStaleRoomMetadata(latest, accepted) && accepted.busy && retryQuestion(latest, target)) {
      botCollaborationStore.set(prev => ({
        ...prev, rooms: prev.rooms.map(room => room === latest ? {
          ...room, busy: true, runRevision: accepted.runRevision ?? room.runRevision,
        } : room),
      }));
    }
    void loadBotRoomMessages(roomId).catch(() => {});
    return { status: "accepted" };
  };
  // Scope the deduplication keys to the authenticated client, not a React
  // mount. Switching topics and returning after a disconnect must reuse the id.
  const retryAttempts = new Map<string, string>();
  const retrying = new Set<string>();
  const retry = async (target: RetryTarget): Promise<RetryResult> => {
    check();
    const { roomId, messageId, runId } = target;
    if (retrying.has(roomId)) return { status: "rejected", reason: "正在提交重试。" };
    const key = JSON.stringify([roomId, messageId, runId]);
    const requestId = retryAttempts.get(key) ?? createBotRoomMessageRequestId(roomId);
    retryAttempts.set(key, requestId);
    retrying.add(roomId);
    try {
      const outcome = await retryOnce(target, requestId);
      if (outcome.status === "accepted") retryAttempts.delete(key);
      return outcome;
    } finally {
      retrying.delete(roomId);
    }
  };
  const stop = async (roomId: string, turn = roomFor(roomId)) => { roomFor(roomId); return verify(await stopBotRoom(roomId, turn)); };
  return { id, current, sameSession, load, save, remove, open, topics, choose, newTopic, extras, send, retry, stop };
}

export type CollabClient = ReturnType<typeof collabClient>;
