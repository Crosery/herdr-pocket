/**
 * Transient live-preview & WebSocket dirty-marker (`bot_room_changed`) coordinator for Multi-Bot
 * & 1v1 Direct rooms (Room 3a incremental event contract).
 *
 * Architectural invariants (Layer 1 — per-generation slot identity):
 * - Strictly delegates preview filtering, cursor checks, and revocation/receipt clearing to the
 *   protocol single source `mergeBotRoomLiveReplies` (zero parallel client heuristics).
 * - Stores live previews in an isolated non-persisted store (`botRoomLiveStore`), physically
 *   separate from `BotRoomRecord.messages`, unread counters, and localStorage.
 * - Every flight lock (`inFlightLive`, `inFlightHistory`, `trailingDirty`) belongs to a unique
 *   per-generation `FlightGeneration` object bound to `{ roomId, epoch, subGen }`. Any session
 *   reset, WS disconnect, room close, or first open disposes the prior generation object so:
 *     1) Old in-flight live/history GETs never block post-reconnect or reopened room catch-up;
 *     2) Old `finally` handlers can never decrement a newer generation's lock;
 *     3) Queued drain microtasks verify exact generation object identity before running.
 * - Subscriptions (`RoomSubscriptionEntry`) are bound to `epoch`, so an old `unsubscribe()`
 *   cannot decrement a newer session/identity's open refcount after reset.
 */
import { mergeBotRoomLiveReplies, type BotRoomLiveReply } from "@herdr-pocket/protocol";
import { isMockServer } from "./demoIdentity";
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

interface RoomSubscriptionEntry {
  readonly roomId: string;
  readonly epoch: number;
  openCount: number;
  disposed: boolean;
}

interface FlightGeneration {
  readonly roomId: string;
  readonly epoch: number;
  readonly subGen: number;
  inFlightLive: number;
  inFlightHistory: number;
  trailingDirty: boolean;
  drainQueued: boolean;
  disposed: boolean;
}

export const EMPTY_BOT_ROOM_LIVE_REPLIES: readonly BotRoomLiveReply[] = Object.freeze([]);

export const botRoomLiveStore = createStore<{ byRoom: Record<string, readonly BotRoomLiveReply[]> }>({
  byRoom: {},
});

const openSubscriptions = new Map<string, RoomSubscriptionEntry>();
const flightGens = new Map<string, FlightGeneration>();
const liveSubGenerations = new Map<string, number>();

let liveSyncEpoch = 0;
let linkDisconnectGen = 0;
let refreshHandler: ((roomId: string) => Promise<void>) | null = null;
let linkUnsubscribe: (() => void) | null = null;
let lastObservedLink: ReturnType<typeof liveStore.get>["link"] = liveStore.get().link;

export function getBotRoomLiveSyncEpoch(): number {
  return liveSyncEpoch;
}

export function getBotRoomLinkDisconnectGen(): number {
  return linkDisconnectGen;
}

export function getBotRoomLiveSubGen(roomId: string): number {
  return liveSubGenerations.get(roomId) ?? 0;
}

function bumpLiveSubGen(roomId: string): number {
  const next = getBotRoomLiveSubGen(roomId) + 1;
  liveSubGenerations.set(roomId, next);
  return next;
}

function rotateFlightGen(roomId: string): void {
  const old = flightGens.get(roomId);
  if (old) {
    old.disposed = true;
    old.trailingDirty = false;
    flightGens.delete(roomId);
  }
  bumpLiveSubGen(roomId);
}

function getCurrentFlightGen(roomId: string): FlightGeneration {
  const subGen = getBotRoomLiveSubGen(roomId);
  const existing = flightGens.get(roomId);
  if (existing && !existing.disposed && existing.epoch === liveSyncEpoch && existing.subGen === subGen) {
    return existing;
  }
  if (existing) {
    existing.disposed = true;
    existing.trailingDirty = false;
  }
  const fresh: FlightGeneration = {
    roomId,
    epoch: liveSyncEpoch,
    subGen,
    inFlightLive: 0,
    inFlightHistory: 0,
    trailingDirty: false,
    drainQueued: false,
    disposed: false,
  };
  flightGens.set(roomId, fresh);
  return fresh;
}

function isFlightGenCurrent(gen: FlightGeneration): boolean {
  return (
    !gen.disposed &&
    gen.epoch === liveSyncEpoch &&
    gen.subGen === getBotRoomLiveSubGen(gen.roomId) &&
    flightGens.get(gen.roomId) === gen
  );
}

export function isBotRoomOpen(roomId: string): boolean {
  const sub = openSubscriptions.get(roomId);
  return Boolean(sub && !sub.disposed && sub.epoch === liveSyncEpoch && sub.openCount > 0);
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

function allTrackedRoomIds(): Set<string> {
  return new Set([
    ...openSubscriptions.keys(),
    ...flightGens.keys(),
    ...Object.keys(botRoomLiveStore.get().byRoom),
  ]);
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
      // Disconnect: advance disconnect generation, dispose all active flight generations so old
      // in-flight live/history GETs cannot block reconnect catch-up or overwrite post-reconnect state.
      linkDisconnectGen += 1;
      for (const roomId of allTrackedRoomIds()) {
        rotateFlightGen(roomId);
      }
      if (Object.keys(botRoomLiveStore.get().byRoom).length > 0) {
        botRoomLiveStore.set({ byRoom: {} });
      }
      return;
    }
    if (prevLink !== "online") {
      // Reconnect: catch up sequence & live previews for every currently open subscribed room.
      for (const [roomId, sub] of openSubscriptions.entries()) {
        if (!sub.disposed && sub.epoch === liveSyncEpoch && sub.openCount > 0) {
          notifyBotRoomChanged(roomId);
        }
      }
    }
  });
}

ensureLinkSubscription();

export function registerBotRoomLiveRefresher(fn: (roomId: string) => Promise<void>): void {
  refreshHandler = fn;
  ensureLinkSubscription();
}

export function subscribeOpenBotRoom(roomId: string | null | undefined): () => void {
  const cleanId = typeof roomId === "string" ? roomId.trim() : "";
  if (!cleanId) return () => {};
  ensureLinkSubscription();
  let sub = openSubscriptions.get(cleanId);
  if (!sub || sub.disposed || sub.epoch !== liveSyncEpoch) {
    if (sub) sub.disposed = true;
    sub = { roomId: cleanId, epoch: liveSyncEpoch, openCount: 1, disposed: false };
    openSubscriptions.set(cleanId, sub);
    // Dispose any prior unsubscribed flight slot and advance subGen so an earlier unsubscribed GET
    // cannot hold locks for or overwrite this newly subscribed room generation.
    rotateFlightGen(cleanId);
  } else {
    sub.openCount += 1;
  }

  const boundSub = sub;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (boundSub.disposed || boundSub.epoch !== liveSyncEpoch || openSubscriptions.get(cleanId) !== boundSub) {
      return;
    }
    boundSub.openCount -= 1;
    if (boundSub.openCount <= 0) {
      boundSub.disposed = true;
      openSubscriptions.delete(cleanId);
      rotateFlightGen(cleanId);
      setRoomLiveList(cleanId, EMPTY_BOT_ROOM_LIVE_REPLIES);
    }
  };
}

export function clearBotRoomLiveReplies(roomId?: string): void {
  if (roomId !== undefined) {
    rotateFlightGen(roomId);
    setRoomLiveList(roomId, EMPTY_BOT_ROOM_LIVE_REPLIES);
    return;
  }
  for (const id of allTrackedRoomIds()) {
    rotateFlightGen(id);
  }
  if (Object.keys(botRoomLiveStore.get().byRoom).length > 0) {
    botRoomLiveStore.set({ byRoom: {} });
  }
}

export function resetBotRoomLiveSync(): void {
  liveSyncEpoch += 1;
  for (const sub of openSubscriptions.values()) {
    sub.disposed = true;
  }
  const tracked = allTrackedRoomIds();
  openSubscriptions.clear();
  for (const gen of flightGens.values()) {
    gen.disposed = true;
    gen.trailingDirty = false;
  }
  flightGens.clear();
  for (const id of tracked) {
    bumpLiveSubGen(id);
  }
  botRoomLiveStore.set({ byRoom: {} });
}

export function applyBotRoomLiveReplies(
  room: BotRoomLiveCursor,
  incoming: unknown,
  opts?: { requireOpen?: boolean; capturedSubGen?: number; capturedEpoch?: number; capturedDisconnectGen?: number },
): readonly BotRoomLiveReply[] {
  if (opts?.capturedEpoch !== undefined && opts.capturedEpoch !== liveSyncEpoch) {
    return botRoomLiveStore.get().byRoom[room.roomId] ?? EMPTY_BOT_ROOM_LIVE_REPLIES;
  }
  if (opts?.capturedDisconnectGen !== undefined && opts.capturedDisconnectGen !== linkDisconnectGen) {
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

function scheduleDrain(gen: FlightGeneration): void {
  if (!isFlightGenCurrent(gen) || !isBotRoomOpen(gen.roomId) || !isLinkLive()) return;
  if (gen.inFlightLive > 0 || gen.inFlightHistory > 0 || !gen.trailingDirty || gen.drainQueued) return;
  gen.trailingDirty = false;
  gen.drainQueued = true;
  queueMicrotask(() => {
    gen.drainQueued = false;
    if (!isFlightGenCurrent(gen) || !isBotRoomOpen(gen.roomId) || !isLinkLive()) return;
    runSingleFlightRefresh(gen.roomId, gen);
  });
}

function runSingleFlightRefresh(roomId: string, expectedGen?: FlightGeneration): void {
  if (!refreshHandler || !isBotRoomOpen(roomId) || !isLinkLive()) return;
  const gen = getCurrentFlightGen(roomId);
  if (expectedGen && gen !== expectedGen) return;
  if (gen.drainQueued) return;
  if (gen.inFlightLive > 0 || gen.inFlightHistory > 0) {
    gen.trailingDirty = true;
    return;
  }
  const endLive = beginBotRoomLiveFetch(roomId);
  void refreshHandler(roomId)
    .catch(() => undefined)
    .finally(endLive);
}

export function beginBotRoomLiveFetch(roomId: string): () => void {
  const gen = getCurrentFlightGen(roomId);
  gen.inFlightLive += 1;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    if (!isFlightGenCurrent(gen)) return;
    gen.inFlightLive = Math.max(0, gen.inFlightLive - 1);
    if (gen.inFlightLive === 0 && gen.inFlightHistory === 0 && gen.trailingDirty) {
      scheduleDrain(gen);
    }
  };
}

export function beginBotRoomHistoryFetch(roomId: string): () => void {
  const gen = getCurrentFlightGen(roomId);
  gen.inFlightHistory += 1;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    if (!isFlightGenCurrent(gen)) return;
    gen.inFlightHistory = Math.max(0, gen.inFlightHistory - 1);
    if (gen.inFlightLive === 0 && gen.inFlightHistory === 0 && gen.trailingDirty) {
      scheduleDrain(gen);
    }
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
