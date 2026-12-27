/**
 * Transient live-preview & WebSocket dirty-marker (`bot_room_changed`) coordinator for Multi-Bot
 * & 1v1 Direct rooms (Room 3a incremental event contract).
 *
 * Architectural invariants:
 * - Strictly delegates preview filtering, cursor checks, and revocation/receipt clearing to the
 *   protocol single source `mergeBotRoomLiveReplies` (zero parallel client heuristics).
 * - Stores live previews in an isolated non-persisted store (`botRoomLiveStore`), physically
 *   separate from `BotRoomRecord.messages`, unread counters, and localStorage.
 * - `bot_room_changed` is a dirty marker only: coalesces into single-flight + 1 trailing GET
 *   for currently subscribed open rooms, never preempts in-flight `beforeSequence` history paging,
 *   and never initiates any `POST`.
 * - Immediately clears transient previews and fences late responses on room unsubscribe/switch,
 *   WebSocket disconnect (`link !== "online"`), room delete/stop, or session reset; triggers a
 *   single-flight catch-up GET on reconnect.
 */
import { mergeBotRoomLiveReplies, type BotRoomLiveReply } from "@herdr-pocket/protocol";
import { isMockServer } from "./mock";
import { createStore, liveStore, settingsStore } from "./store";

export type { BotRoomLiveReply };

export interface BotRoomLiveCursor {
  roomId: string;
  memberBotIds: readonly string[];
  sequence?: number;
  runRevision?: number;
  stoppedThroughSequence?: number;
  busy?: boolean;
  messages: readonly { role: string; runId?: string }[];
}

export const EMPTY_BOT_ROOM_LIVE_REPLIES: readonly BotRoomLiveReply[] = Object.freeze([]);

export const botRoomLiveStore = createStore<{ byRoom: Record<string, readonly BotRoomLiveReply[]> }>({
  byRoom: {},
});

const openRefCounts = new Map<string, number>();
const liveSubGenerations = new Map<string, number>();
const inFlightLiveFetchCount = new Map<string, number>();
const inFlightHistoryFetchCount = new Map<string, number>();
const trailingDirtyRooms = new Set<string>();

let liveSyncEpoch = 0;
let refreshHandler: ((roomId: string) => Promise<void>) | null = null;
let linkUnsubscribe: (() => void) | null = null;
let lastObservedLink: ReturnType<typeof liveStore.get>["link"] = liveStore.get().link;

export function getBotRoomLiveSyncEpoch(): number {
  return liveSyncEpoch;
}

export function getBotRoomLiveSubGen(roomId: string): number {
  return liveSubGenerations.get(roomId) ?? 0;
}

function bumpLiveSubGen(roomId: string): number {
  const next = getBotRoomLiveSubGen(roomId) + 1;
  liveSubGenerations.set(roomId, next);
  return next;
}

export function isBotRoomOpen(roomId: string): boolean {
  return (openRefCounts.get(roomId) ?? 0) > 0;
}

function isLinkLive(): boolean {
  const server = settingsStore.get().server;
  if (server && isMockServer(server)) return true;
  return liveStore.get().link === "online";
}

function sameLiveList(a: readonly BotRoomLiveReply[], b: readonly BotRoomLiveReply[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.roomId !== y.roomId ||
      x.runId !== y.runId ||
      x.botId !== y.botId ||
      x.sourceSequence !== y.sourceSequence ||
      x.runRevision !== y.runRevision ||
      x.revision !== y.revision ||
      x.phase !== y.phase ||
      x.text !== y.text ||
      x.truncated !== y.truncated
    ) {
      return false;
    }
  }
  return true;
}

function setRoomLiveList(roomId: string, next: readonly BotRoomLiveReply[]): void {
  const cur = botRoomLiveStore.get().byRoom[roomId] ?? EMPTY_BOT_ROOM_LIVE_REPLIES;
  if (next.length === 0) {
    if (!(roomId in botRoomLiveStore.get().byRoom)) return;
    botRoomLiveStore.set((prev) => {
      if (!(roomId in prev.byRoom)) return prev;
      const copy = { ...prev.byRoom };
      delete copy[roomId];
      return { byRoom: copy };
    });
    return;
  }
  if (sameLiveList(cur, next)) return;
  botRoomLiveStore.set((prev) => ({ byRoom: { ...prev.byRoom, [roomId]: next } }));
}

function ensureLinkSubscription(): void {
  if (linkUnsubscribe) return;
  lastObservedLink = liveStore.get().link;
  linkUnsubscribe = liveStore.subscribe(() => {
    const nextLink = liveStore.get().link;
    if (nextLink === lastObservedLink) return;
    const prevLink = lastObservedLink;
    lastObservedLink = nextLink;
    if (nextLink !== "online") {
      // Disconnect: clear all transient previews immediately and fence any in-flight reads.
      trailingDirtyRooms.clear();
      for (const roomId of new Set([...openRefCounts.keys(), ...Object.keys(botRoomLiveStore.get().byRoom)])) {
        bumpLiveSubGen(roomId);
      }
      if (Object.keys(botRoomLiveStore.get().byRoom).length > 0) {
        botRoomLiveStore.set({ byRoom: {} });
      }
      return;
    }
    if (prevLink !== "online") {
      // Reconnect: catch up sequence & live previews for every currently open subscribed room.
      for (const roomId of openRefCounts.keys()) {
        notifyBotRoomChanged(roomId);
      }
    }
  });
}

export function registerBotRoomLiveRefresher(fn: (roomId: string) => Promise<void>): void {
  refreshHandler = fn;
  ensureLinkSubscription();
}

export function subscribeOpenBotRoom(roomId: string | null | undefined): () => void {
  const cleanId = typeof roomId === "string" ? roomId.trim() : "";
  if (!cleanId) return () => {};
  ensureLinkSubscription();
  const prevCount = openRefCounts.get(cleanId) ?? 0;
  openRefCounts.set(cleanId, prevCount + 1);
  if (prevCount === 0) bumpLiveSubGen(cleanId);

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const cur = openRefCounts.get(cleanId) ?? 0;
    if (cur <= 1) {
      openRefCounts.delete(cleanId);
      bumpLiveSubGen(cleanId);
      trailingDirtyRooms.delete(cleanId);
      setRoomLiveList(cleanId, EMPTY_BOT_ROOM_LIVE_REPLIES);
    } else {
      openRefCounts.set(cleanId, cur - 1);
    }
  };
}

export function clearBotRoomLiveReplies(roomId?: string): void {
  if (roomId !== undefined) {
    bumpLiveSubGen(roomId);
    trailingDirtyRooms.delete(roomId);
    setRoomLiveList(roomId, EMPTY_BOT_ROOM_LIVE_REPLIES);
    return;
  }
  trailingDirtyRooms.clear();
  for (const id of new Set([...openRefCounts.keys(), ...Object.keys(botRoomLiveStore.get().byRoom)])) {
    bumpLiveSubGen(id);
  }
  if (Object.keys(botRoomLiveStore.get().byRoom).length > 0) {
    botRoomLiveStore.set({ byRoom: {} });
  }
}

export function resetBotRoomLiveSync(): void {
  liveSyncEpoch += 1;
  trailingDirtyRooms.clear();
  inFlightLiveFetchCount.clear();
  inFlightHistoryFetchCount.clear();
  for (const id of new Set([...openRefCounts.keys(), ...Object.keys(botRoomLiveStore.get().byRoom)])) {
    bumpLiveSubGen(id);
  }
  botRoomLiveStore.set({ byRoom: {} });
}

export function applyBotRoomLiveReplies(
  room: BotRoomLiveCursor,
  incoming: unknown,
  opts?: { requireOpen?: boolean; capturedSubGen?: number; capturedEpoch?: number },
): readonly BotRoomLiveReply[] {
  if (opts?.capturedEpoch !== undefined && opts.capturedEpoch !== liveSyncEpoch) {
    return botRoomLiveStore.get().byRoom[room.roomId] ?? EMPTY_BOT_ROOM_LIVE_REPLIES;
  }
  if (opts?.capturedSubGen !== undefined && opts.capturedSubGen !== getBotRoomLiveSubGen(room.roomId)) {
    return botRoomLiveStore.get().byRoom[room.roomId] ?? EMPTY_BOT_ROOM_LIVE_REPLIES;
  }
  if ((opts?.requireOpen && !isBotRoomOpen(room.roomId)) || !isLinkLive()) {
    setRoomLiveList(room.roomId, EMPTY_BOT_ROOM_LIVE_REPLIES);
    return EMPTY_BOT_ROOM_LIVE_REPLIES;
  }
  const prev = botRoomLiveStore.get().byRoom[room.roomId] ?? EMPTY_BOT_ROOM_LIVE_REPLIES;
  const merged = mergeBotRoomLiveReplies(room, incoming, prev, room.messages);
  setRoomLiveList(room.roomId, merged);
  return merged;
}

function drainTrailingIfReady(roomId: string, epoch: number, subGen: number): void {
  if (
    epoch === liveSyncEpoch &&
    subGen === getBotRoomLiveSubGen(roomId) &&
    isBotRoomOpen(roomId) &&
    isLinkLive() &&
    (inFlightLiveFetchCount.get(roomId) ?? 0) === 0 &&
    (inFlightHistoryFetchCount.get(roomId) ?? 0) === 0 &&
    trailingDirtyRooms.delete(roomId)
  ) {
    queueMicrotask(() => runSingleFlightRefresh(roomId));
  }
}

function runSingleFlightRefresh(roomId: string): void {
  if (!refreshHandler || !isBotRoomOpen(roomId) || !isLinkLive()) return;
  if ((inFlightLiveFetchCount.get(roomId) ?? 0) > 0 || (inFlightHistoryFetchCount.get(roomId) ?? 0) > 0) {
    trailingDirtyRooms.add(roomId);
    return;
  }
  const endLive = beginBotRoomLiveFetch(roomId);
  void refreshHandler(roomId)
    .catch(() => undefined)
    .finally(endLive);
}

export function beginBotRoomLiveFetch(roomId: string): () => void {
  inFlightLiveFetchCount.set(roomId, (inFlightLiveFetchCount.get(roomId) ?? 0) + 1);
  const epoch = liveSyncEpoch;
  const subGen = getBotRoomLiveSubGen(roomId);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const rem = (inFlightLiveFetchCount.get(roomId) ?? 1) - 1;
    if (rem <= 0) inFlightLiveFetchCount.delete(roomId);
    else inFlightLiveFetchCount.set(roomId, rem);
    if (rem <= 0) drainTrailingIfReady(roomId, epoch, subGen);
  };
}

export function beginBotRoomHistoryFetch(roomId: string): () => void {
  inFlightHistoryFetchCount.set(roomId, (inFlightHistoryFetchCount.get(roomId) ?? 0) + 1);
  const epoch = liveSyncEpoch;
  const subGen = getBotRoomLiveSubGen(roomId);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const rem = (inFlightHistoryFetchCount.get(roomId) ?? 1) - 1;
    if (rem <= 0) inFlightHistoryFetchCount.delete(roomId);
    else inFlightHistoryFetchCount.set(roomId, rem);
    if (rem <= 0) drainTrailingIfReady(roomId, epoch, subGen);
  };
}

/**
 * Handles WebSocket `{ type: "bot_room_changed", roomId }` dirty invalidation markers.
 * Never carries body/progress, never triggers POST, never preempts history paging, and
 * coalesces bursts into single-flight + 1 trailing GET for subscribed open rooms only.
 */
export function notifyBotRoomChanged(roomId: string): void {
  const cleanId = typeof roomId === "string" ? roomId.trim() : "";
  if (!cleanId || !isBotRoomOpen(cleanId) || !isLinkLive()) return;
  runSingleFlightRefresh(cleanId);
}
