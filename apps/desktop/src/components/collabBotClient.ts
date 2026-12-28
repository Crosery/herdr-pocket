import {
  botModelToChat, collabBotHeader, UNBOUND_BOT_REPO, type CollabBotChanges, type CollabBotHeader, type CollabBotSettings,
  BOT_DIRECT_ROOM_PATH, BOT_ROOMS_API_PREFIX, type AssistantImageUploadInput, type AssistantItemAttachment,
  type BotRoomDetail, type BotRoomMessage, type CollabBotTopicList,
} from "@herdr-pocket/protocol";
import { getActiveToken, restRequest } from "../lib/relay";
import { isMockServer } from "../lib/mock";
import { settingsStore } from "../lib/store";
import {
  captureProjectIdentity, createProjectBot, deleteProjectBot, detachProjectBot, loadProjectBotOverview, projectBotStore, updateProjectBot,
} from "../lib/projectBotClient";
import { botSideSurfaceStore } from "../lib/botLifecycle";
import { BOT_COLLAB_API_TIMEOUT_MS } from "../lib/botRoomGuards";
import { getBotRoomLiveSyncEpoch } from "../lib/botRoomLiveSync";
import {
  botCollaborationStore, fenceDeletedBotRoom, createBotRoomMessageRequestId, loadBotRoomMessages, loadBotRooms, loadNeedsYouSnapshot,
  openDirectBotRoom, sendBotRoomMessage, setActiveBotRoomId, stopBotRoom, type BotRoomRecord,
} from "../lib/botCollaborationClient";

export type { BotChatModel, BotExecutionFields, BotThinkingEffort, CollabBotChanges, CollabBotHeader, CollabBotProfile, CollabBotSettings,
  CollabBotRoutine } from "@herdr-pocket/protocol";

export interface BotTopic { roomId: string; topicName?: string }
export type RoomExtras = Map<string, Pick<BotRoomMessage, "attachments" | "step">>;
export const collabDraftKey = (id: string, roomId: string) => "collab:" + encodeURIComponent(id) + ":" + roomId;

/** Drop only this identity's local state. A late failed send now observes a missing
 * version, so it cannot restore its old text after deletion. */
export function clearBotDrafts(id: string) {
  const prefix = collabDraftKey(id, "");
  const retain = <T,>(entries: Record<string, T>) => Object.fromEntries(
    Object.entries(entries).filter(([key]) => key !== "direct:" + id && !key.startsWith(prefix)),
  );
  botSideSurfaceStore.set(prev => ({
    ...prev,
    draftByKey: retain(prev.draftByKey),
    draftVersionByKey: retain(prev.draftVersionByKey),
    scrollTopByKey: retain(prev.scrollTopByKey),
    backStack: prev.backStack.filter(frame => frame.botId !== id),
    rosterOrderSnapshot: prev.rosterOrderSnapshot?.filter(botId => botId !== id) ?? null,
    rosterAnchorBotId: prev.rosterAnchorBotId === id ? null : prev.rosterAnchorBotId,
  }));
}

/** The overview may learn about a deletion from another paired client before the
 * room list catches up. Purge its local drafts and live replies in that path too. */
export function retireBotTopics(id: string, removed = new Set<string>()) {
  clearBotDrafts(id);
  examples.delete(id);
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
function demoProfile(id: string): Demo {
  const bot = projectBotStore.get().overview?.projects.find(p => p.bot.projectId === id)?.bot;
  if (!bot) throw new Error("这位助理已不存在");
  const epoch = getBotRoomLiveSyncEpoch();
  const cached = examples.get(id);
  if (cached && cached.epoch === epoch && cached.created === bot.createdAt) {
    cached.settings.bot = { ...cached.settings.bot, name: bot.name, specialty: bot.specialty, avatarId: bot.avatarId };
    return cached;
  }
  const settings: CollabBotSettings = {
    bot: { projectId: id, name: bot.name, specialty: bot.specialty, avatarId: bot.avatarId, skills: bot.skills,
      ...botModelToChat(bot), dailyTurnLimit: bot.dailyTurnLimit,
      allowedTools: bot.allowedTools ?? (bot.repoPath === UNBOUND_BOT_REPO ? [] : undefined) },
    profile: { revision: createBotRoomMessageRequestId(id), soul: "", memory: "", notes: "", routines: [] },
    chatModel: botModelToChat(bot),
  };
  const demo = { settings, epoch, created: bot.createdAt, topics: [] };
  examples.set(id, demo);
  return demo;
}

export async function createIndependentBot(name: string, specialty: string, avatarId: string) {
  return createProjectBot({ name: name.trim(), specialty: specialty.trim(), avatarId,
    repoPath: UNBOUND_BOT_REPO, roleKind: "specialist", advisorEnabled: false });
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
  const request = async <T,>(url: string, method = "GET", body?: unknown) => {
    check();
    const result = await restRequest<T>(server!, url, {
      method, token: token ?? undefined, cache: "no-store", timeoutMs: BOT_COLLAB_API_TIMEOUT_MS,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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
      ...model, dailyTurnLimit: next.dailyTurnLimit, allowedTools: next.allowedTools, skills: next.skills });
    check();
    demo.settings = {
      bot: { projectId: id, name: next.name, avatarId: next.avatarId, specialty: next.specialty, skills: next.skills,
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
  const open = singleFlight(async () => {
    check();
    const room = verify(await openDirectBotRoom(id));
    if (mock && !demoProfile(id).topics.length) demoProfile(id).topics.push({ roomId: room.roomId });
    return room;
  });
  const topics = async (): Promise<{ header: CollabBotHeader; topics: BotTopic[] }> => {
    check();
    if (mock) return { header: collabBotHeader(demoProfile(id).settings), topics: [...demoProfile(id).topics] };
    const { rooms, header } = await request<CollabBotTopicList>(path + "/topics");
    if (header?.bot.projectId !== id || !header.profile?.revision) throw new Error("未能核对助理档案");
    const topics = rooms.filter(r => r.directBotId === id && r.kind === "direct").map(({ roomId, topicName }) => ({ roomId, topicName }));
    return { header, topics };
  };
  const choose = async (roomId: string) => {
    check();
    if (!botCollaborationStore.get().rooms.some(r => r.roomId === roomId)) await loadBotRooms({ kind: "direct" });
    roomFor(roomId);
    const room = verify(await loadBotRoomMessages(roomId));
    setActiveBotRoomId(roomId);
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
    demo.topics.push({ roomId: room.roomId, topicName: name.trim() });
    botCollaborationStore.set(state => ({ ...state, activeRoomId: room.roomId, rooms: [...state.rooms, room] }));
    return room;
  };
  // Normalize once per history page. Image bytes are still fetched only by an authenticated viewer.
  const extras = ({ roomId, messages, directBotId }: BotRoomRecord): RoomExtras => {
    const result: RoomExtras = new Map();
    if (directBotId !== id) return result;
    for (const message of messages) {
      if (message.roomId !== roomId) continue;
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
    if (room.busy) throw new Error("请等这轮回复结束，或先停止");
    verify(await sendBotRoomMessage(roomId, text, { requestId, images }));
  };
  const stop = async (roomId: string) => { roomFor(roomId); return verify(await stopBotRoom(roomId)); };
  return { id, current, sameSession, load, save, remove, open, topics, choose, newTopic, extras, send, stop };
}

export type CollabClient = ReturnType<typeof collabClient>;
