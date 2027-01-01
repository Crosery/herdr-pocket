/**
 * Transient live-preview & WebSocket dirty-marker (`bot_room_changed`) coordinator for Mobile
 * Multi-Bot & 1v1 Direct rooms (Room 3a incremental event contract).
 *
 * Architectural invariants (Layer 1 — per-generation slot identity):
 * - Strictly delegates preview filtering, cursor checks, and revocation/receipt clearing to the
 *   protocol single source `mergeBotRoomLiveReplies` (zero parallel client heuristics).
 * - Stores live previews in an isolated non-persisted Zustand store (`useMobileBotRoomLive`),
 *   physically separate from `useMobileBotCollaboration.messagesByRoom`, unread counts, and storage.
 * - Every flight lock (`inFlightLive`, `inFlightHistory`, `trailingDirty`) belongs to a unique
 *   per-generation `FlightGeneration` object bound to `{ roomId, epoch, subGen }`. Any session
 *   reset, WS disconnect, room close, or first open disposes the prior generation object so:
 *     1) Old in-flight live/history GETs never block post-reconnect or reopened room catch-up;
 *     2) Old `finally` handlers can never decrement a newer generation's lock;
 *     3) Queued drain microtasks verify exact generation object identity before running.
 * - Subscriptions (`RoomSubscriptionEntry`) are bound to `epoch`, so an old `unsubscribe()`
 *   cannot decrement a newer session/identity's open refcount after reset.
 */
import { create } from "zustand";
import { mergeBotRoomLiveReplies, type BotRoomLiveReply } from "@herdr-pocket/protocol";
import { isMockServer } from "./mockFlag.ts";
import { useLive, useSettings } from "./store";

export type { BotRoomLiveReply };

export interface MobileBotRoomLiveCursor {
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

export const EMPTY_MOBILE_BOT_ROOM_LIVE_REPLIES: readonly BotRoomLiveReply[] = Object.freeze([]);

export const useMobileBotRoomLive = create<{ byRoom: Record<string, readonly BotRoomLiveReply[]> }>()(() => ({
  byRoom: {},
}));

const openSubscriptions = new Map<string, RoomSubscriptionEntry>();
const flightGens = new Map<string, FlightGeneration>();
const liveSubGenerations = new Map<string, number>();

let liveSyncEpoch = 0;
let linkDisconnectGen = 0;
let refreshHandler: ((roomId: string) => Promise<void>) | null = null;
let linkUnsubscribe: (() => void) | null = null;
let lastObservedLink: ReturnType<typeof useLive.getState>["link"] = useLive.getState?.()?.link ?? "idle";

export function getMobileBotRoomLiveSyncEpoch(): number {
  return liveSyncEpoch;
}

export function getMobileBotRoomLinkDisconnectGen(): number {
  return linkDisconnectGen;
}

export function getMobileBotRoomLiveSubGen(roomId: string): number {
  return liveSubGenerations.get(roomId) ?? 0;
}

function bumpLiveSubGen(roomId: string): number {
  const next = getMobileBotRoomLiveSubGen(roomId) + 1;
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
  const subGen = getMobileBotRoomLiveSubGen(roomId);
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
    gen.subGen === getMobileBotRoomLiveSubGen(gen.roomId) &&
    flightGens.get(gen.roomId) === gen
  );
}

export function isMobileBotRoomOpen(roomId: string): boolean {
  const sub = openSubscriptions.get(roomId);
  return Boolean(sub && !sub.disposed && sub.epoch === liveSyncEpoch && sub.openCount > 0);
}

function isLinkLive(): boolean {
  const server = useSettings.getState().server;
  if (server && isMockServer(server)) return true;
  return useLive.getState().link === "online";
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
  const curByRoom = useMobileBotRoomLive.getState().byRoom;
  const cur = curByRoom[roomId] ?? EMPTY_MOBILE_BOT_ROOM_LIVE_REPLIES;
  if (next.length === 0) {
    if (!(roomId in curByRoom)) return;
    useMobileBotRoomLive.setState((prev) => {
      if (!(roomId in prev.byRoom)) return prev;
      const copy = { ...prev.byRoom };
      delete copy[roomId];
      return { byRoom: copy };
    });
    return;
  }
  if (sameLiveList(cur, next)) return;
  useMobileBotRoomLive.setState((prev) => ({ byRoom: { ...prev.byRoom, [roomId]: next } }));
}

function allTrackedRoomIds(): Set<string> {
  return new Set([
    ...openSubscriptions.keys(),
    ...flightGens.keys(),
    ...Object.keys(useMobileBotRoomLive.getState().byRoom),
  ]);
}

function ensureLinkSubscription(): void {
  if (linkUnsubscribe || typeof useLive.subscribe !== "function") return;
  lastObservedLink = useLive.getState?.()?.link ?? "idle";
  linkUnsubscribe = useLive.subscribe((state) => {
    const nextLink = state.link;
    if (nextLink === lastObservedLink) return;
    const prevLink = lastObservedLink;
    lastObservedLink = nextLink;
    if (nextLink !== "online") {
      // Disconnect: advance disconnect generation and dispose all active flight generations so old
      // in-flight live/history GETs cannot block reconnect catch-up or overwrite post-reconnect state.
      linkDisconnectGen += 1;
      for (const roomId of allTrackedRoomIds()) {
        rotateFlightGen(roomId);
      }
      if (Object.keys(useMobileBotRoomLive.getState().byRoom).length > 0) {
        useMobileBotRoomLive.setState({ byRoom: {} });
      }
      return;
    }
    if (prevLink !== "online") {
      // Reconnect: catch up sequence & live previews for every currently open subscribed room.
      for (const [roomId, sub] of openSubscriptions.entries()) {
        if (!sub.disposed && sub.epoch === liveSyncEpoch && sub.openCount > 0) {
          notifyMobileBotRoomChanged(roomId);
        }
      }
    }
  });
}

ensureLinkSubscription();

export function registerMobileBotRoomLiveRefresher(fn: (roomId: string) => Promise<void>): void {
  refreshHandler = fn;
  ensureLinkSubscription();
}

export function subscribeOpenMobileBotRoom(roomId: string | null | undefined): () => void {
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
      setRoomLiveList(cleanId, EMPTY_MOBILE_BOT_ROOM_LIVE_REPLIES);
    }
  };
}

export function clearMobileBotRoomLiveReplies(roomId?: string): void {
  if (roomId !== undefined) {
    rotateFlightGen(roomId);
    setRoomLiveList(roomId, EMPTY_MOBILE_BOT_ROOM_LIVE_REPLIES);
    return;
  }
  for (const id of allTrackedRoomIds()) {
    rotateFlightGen(id);
  }
  if (Object.keys(useMobileBotRoomLive.getState().byRoom).length > 0) {
    useMobileBotRoomLive.setState({ byRoom: {} });
  }
}

export function resetMobileBotRoomLiveSync(): void {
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
  useMobileBotRoomLive.setState({ byRoom: {} });
}

export function applyMobileBotRoomLiveReplies(
  room: MobileBotRoomLiveCursor,
  incoming: unknown,
  opts?: { requireOpen?: boolean; capturedSubGen?: number; capturedEpoch?: number; capturedDisconnectGen?: number },
): readonly BotRoomLiveReply[] {
  if (opts?.capturedEpoch !== undefined && opts.capturedEpoch !== liveSyncEpoch) {
    return useMobileBotRoomLive.getState().byRoom[room.roomId] ?? EMPTY_MOBILE_BOT_ROOM_LIVE_REPLIES;
  }
  if (opts?.capturedDisconnectGen !== undefined && opts.capturedDisconnectGen !== linkDisconnectGen) {
    return useMobileBotRoomLive.getState().byRoom[room.roomId] ?? EMPTY_MOBILE_BOT_ROOM_LIVE_REPLIES;
  }
  if (opts?.capturedSubGen !== undefined && opts.capturedSubGen !== getMobileBotRoomLiveSubGen(room.roomId)) {
    return useMobileBotRoomLive.getState().byRoom[room.roomId] ?? EMPTY_MOBILE_BOT_ROOM_LIVE_REPLIES;
  }
  if ((opts?.requireOpen && !isMobileBotRoomOpen(room.roomId)) || !isLinkLive()) {
    setRoomLiveList(room.roomId, EMPTY_MOBILE_BOT_ROOM_LIVE_REPLIES);
    return EMPTY_MOBILE_BOT_ROOM_LIVE_REPLIES;
  }
  const prev = useMobileBotRoomLive.getState().byRoom[room.roomId] ?? EMPTY_MOBILE_BOT_ROOM_LIVE_REPLIES;
  const merged = mergeBotRoomLiveReplies(room, incoming, prev, room.messages);
  setRoomLiveList(room.roomId, merged);
  return merged;
}

function scheduleDrain(gen: FlightGeneration): void {
  if (!isFlightGenCurrent(gen) || !isMobileBotRoomOpen(gen.roomId) || !isLinkLive()) return;
  if (gen.inFlightLive > 0 || gen.inFlightHistory > 0 || !gen.trailingDirty || gen.drainQueued) return;
  gen.trailingDirty = false;
  gen.drainQueued = true;
  queueMicrotask(() => {
    gen.drainQueued = false;
    if (!isFlightGenCurrent(gen) || !isMobileBotRoomOpen(gen.roomId) || !isLinkLive()) return;
    runSingleFlightRefresh(gen.roomId, gen);
  });
}

function runSingleFlightRefresh(roomId: string, expectedGen?: FlightGeneration): void {
  if (!refreshHandler || !isMobileBotRoomOpen(roomId) || !isLinkLive()) return;
  const gen = getCurrentFlightGen(roomId);
  if (expectedGen && gen !== expectedGen) return;
  if (gen.drainQueued) return;
  if (gen.inFlightLive > 0 || gen.inFlightHistory > 0) {
    gen.trailingDirty = true;
    return;
  }
  const endLive = beginMobileBotRoomLiveFetch(roomId);
  void refreshHandler(roomId)
    .catch(() => undefined)
    .finally(endLive);
}

export function beginMobileBotRoomLiveFetch(roomId: string): () => void {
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

export function beginMobileBotRoomHistoryFetch(roomId: string): () => void {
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
export function notifyMobileBotRoomChanged(roomId: string): void {
  const cleanId = typeof roomId === "string" ? roomId.trim() : "";
  if (!cleanId || !isMobileBotRoomOpen(cleanId) || !isLinkLive()) return;
  runSingleFlightRefresh(cleanId);
}
