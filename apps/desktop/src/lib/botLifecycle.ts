/**
 * Hoisted multi-bot collaboration lifecycle + right floating dock side-surface state
 * (`botSideSurfaceStore`) + stage-width-aware rail fit math (`computeBotRailFit`).
 * Keeps App.tsx, PureAssistantStage.tsx, and AssistantInlineWorkspace.tsx cleanly within
 * their file-size ratchets while ensuring single-flight hydration and clean logout resets.
 */
import { useEffect, useRef } from "react";
import type { BotTurnFailureCode } from "@herdr-pocket/protocol";
import {
  loadBotRooms,
  loadNeedsYouSnapshot,
  resetBotCollaborationSession,
} from "./botCollaborationClient";
import { isMockServer } from "./mock";
import { loadProjectBotOverview, resetProjectBotSession } from "./projectBotClient";
import { createStore, liveStore, settingsStore } from "./store";
import { setTeaSideTab } from "./teaHouse";

export const BOT_RAIL_MIN_CHAT_WIDTH = 440;
export const BOT_RAIL_CARD_WIDTH = 276;
export const BOT_RAIL_SIDE_WIDTH = 408;
export const BOT_RAIL_SIDE_WIDE_WIDTH = 580;
export const BOT_RAIL_GUTTER_WIDTH = 16;

export interface BotRailFit {
  /** Compact 276px card fits alongside chat (`stageWidth >= 732`). */
  cardFits: boolean;
  /** Standard 408px 1v1/room side panel fits alongside chat (`stageWidth >= 864`). */
  botSideFits: boolean;
  /** Wide 580px side panel is allowed (`stageWidth >= 1036`). */
  canWide: boolean;
  /** True when the 408px side panel must take exclusive focus (`stageWidth < 864`). */
  botSideExclusive: boolean;
}

/**
 * Pure stage-width layout solver measured from `.v3-asst-body` `clientWidth` (never `window.innerWidth`).
 * - `card` (276px + 16px gutter = 292px): fits when `stageWidth >= 732`
 * - `bot-side` (408px + 16px gutter = 424px): fits when `stageWidth >= 864`, else exclusive
 * - `bot-side-wide` (580px + 16px gutter = 596px): allowed ONLY when `stageWidth >= 1036`
 */
export function computeBotRailFit(stageWidth: number): BotRailFit {
  const w = Number.isFinite(stageWidth) ? stageWidth : Infinity;
  const cardFits = w >= BOT_RAIL_MIN_CHAT_WIDTH + BOT_RAIL_CARD_WIDTH + BOT_RAIL_GUTTER_WIDTH;
  const botSideFits = w >= BOT_RAIL_MIN_CHAT_WIDTH + BOT_RAIL_SIDE_WIDTH + BOT_RAIL_GUTTER_WIDTH;
  const canWide = w >= BOT_RAIL_MIN_CHAT_WIDTH + BOT_RAIL_SIDE_WIDE_WIDTH + BOT_RAIL_GUTTER_WIDTH;
  return {
    cardFits,
    botSideFits,
    canWide,
    botSideExclusive: !botSideFits,
  };
}

export type BotSideTab = "assistant" | "bot" | "room";
export type BotDetailSubTab = "chat" | "activity";

export interface BotSideFrame {
  tab: BotSideTab;
  botId: string | null;
  roomId: string | null;
  botSubTab: BotDetailSubTab;
}

export interface BotSideSurfaceState {
  tab: BotSideTab;
  botId: string | null;
  roomId: string | null;
  botSubTab: BotDetailSubTab;
  wide: boolean;
  openRequestSeq: number;
  backStack: BotSideFrame[];
  draftByKey: Record<string, string>;
  draftVersionByKey: Record<string, number>;
  scrollTopByKey: Record<string, number>;
  /** Restored when returning from 1v1/room back to the companion roster. */
  rosterScrollTop: number;
  rosterShowAll: boolean;
  rosterAnchorBotId: string | null;
  /** Exact unclamped Y offset (px inside `.v3-dot-card`) of the clicked roster row for anchor-preserving return. */
  rosterAnchorOffsetY: number | null;
  /** Short-term roster order snapshot captured on row click so sending a message doesn't yank the anchor offscreen on return. */
  rosterOrderSnapshot: string[] | null;
  /** Relative Y offset (px inside `.v3-dot-card`) of the clicked roster row for subtle header arrival settle. */
  transitionOriginY: number | null;
  returnPulseSeq: number;
}

export interface BotSideTransitionOrigin {
  rosterScrollTop?: number;
  originOffsetY?: number;
  anchorBotId?: string | null;
  orderSnapshot?: string[];
}

const MAX_BACK_STACK = 12;

const INITIAL_BOT_SIDE_STATE: BotSideSurfaceState = {
  tab: "assistant",
  botId: null,
  roomId: null,
  botSubTab: "chat",
  wide: false,
  openRequestSeq: 0,
  backStack: [],
  draftByKey: {},
  draftVersionByKey: {},
  scrollTopByKey: {},
  rosterScrollTop: 0,
  rosterShowAll: false,
  rosterAnchorBotId: null,
  rosterAnchorOffsetY: null,
  rosterOrderSnapshot: null,
  transitionOriginY: null,
  returnPulseSeq: 0,
};

export const botSideSurfaceStore = createStore<BotSideSurfaceState>({ ...INITIAL_BOT_SIDE_STATE });

function clampOriginOffsetY(raw: number | undefined): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return Math.max(0, Math.min(360, Math.round(raw)));
}

function pushFrame(prev: BotSideSurfaceState): BotSideFrame[] {
  const frame: BotSideFrame = {
    tab: prev.tab,
    botId: prev.botId,
    roomId: prev.roomId,
    botSubTab: prev.botSubTab,
  };
  const top = prev.backStack[prev.backStack.length - 1];
  if (top && top.tab === frame.tab && top.botId === frame.botId && top.roomId === frame.roomId && top.botSubTab === frame.botSubTab) {
    return prev.backStack;
  }
  return [...prev.backStack.slice(-(MAX_BACK_STACK - 1)), frame];
}

export function openBotDirectSideSurface(
  botId: string,
  subTab: BotDetailSubTab = "chat",
  origin?: BotSideTransitionOrigin,
): void {
  const cleanId = botId.trim();
  if (!cleanId) return;
  setTeaSideTab("assistant");
  botSideSurfaceStore.set((prev) => ({
    ...prev,
    backStack: prev.tab === "bot" && prev.botId === cleanId ? prev.backStack : pushFrame(prev),
    tab: "bot",
    botId: cleanId,
    botSubTab: subTab,
    openRequestSeq: prev.openRequestSeq + 1,
    rosterScrollTop:
      typeof origin?.rosterScrollTop === "number" && Number.isFinite(origin.rosterScrollTop)
        ? Math.max(0, Math.round(origin.rosterScrollTop))
        : prev.rosterScrollTop,
    rosterAnchorBotId: origin?.anchorBotId !== undefined ? origin.anchorBotId : cleanId,
    rosterAnchorOffsetY:
      typeof origin?.originOffsetY === "number" && Number.isFinite(origin.originOffsetY)
        ? Math.round(origin.originOffsetY)
        : prev.rosterAnchorOffsetY,
    rosterOrderSnapshot: Array.isArray(origin?.orderSnapshot) && origin.orderSnapshot.length > 0
      ? [...origin.orderSnapshot]
      : prev.rosterOrderSnapshot,
    transitionOriginY: clampOriginOffsetY(origin?.originOffsetY),
  }));
}

export function openBotRoomSideSurface(roomId?: string | null, origin?: BotSideTransitionOrigin): void {
  setTeaSideTab("assistant");
  botSideSurfaceStore.set((prev) => ({
    ...prev,
    backStack: prev.tab === "room" && prev.roomId === (roomId ?? prev.roomId) ? prev.backStack : pushFrame(prev),
    tab: "room",
    roomId: roomId !== undefined ? roomId : prev.roomId,
    openRequestSeq: prev.openRequestSeq + 1,
    rosterScrollTop:
      typeof origin?.rosterScrollTop === "number" && Number.isFinite(origin.rosterScrollTop)
        ? Math.max(0, Math.round(origin.rosterScrollTop))
        : prev.rosterScrollTop,
    rosterAnchorBotId: origin?.anchorBotId !== undefined ? origin.anchorBotId : prev.rosterAnchorBotId,
    rosterAnchorOffsetY:
      typeof origin?.originOffsetY === "number" && Number.isFinite(origin.originOffsetY)
        ? Math.round(origin.originOffsetY)
        : prev.rosterAnchorOffsetY,
    rosterOrderSnapshot: Array.isArray(origin?.orderSnapshot) && origin.orderSnapshot.length > 0
      ? [...origin.orderSnapshot]
      : prev.rosterOrderSnapshot,
    transitionOriginY: clampOriginOffsetY(origin?.originOffsetY),
  }));
}

export function goBackBotSideSurface(): void {
  botSideSurfaceStore.set((prev) => {
    const top = prev.backStack[prev.backStack.length - 1];
    if (!top) {
      return {
        ...prev,
        tab: "assistant",
        wide: false,
        backStack: [],
        transitionOriginY: null,
        returnPulseSeq: prev.returnPulseSeq + 1,
      };
    }
    return {
      ...prev,
      tab: top.tab,
      botId: top.botId,
      roomId: top.roomId,
      botSubTab: top.botSubTab,
      wide: top.tab === "assistant" ? false : prev.wide,
      backStack: prev.backStack.slice(0, -1),
      transitionOriginY: null,
      returnPulseSeq: top.tab === "assistant" ? prev.returnPulseSeq + 1 : prev.returnPulseSeq,
    };
  });
}

export function setBotRosterShowAll(showAll: boolean): void {
  botSideSurfaceStore.set((prev) =>
    prev.rosterShowAll === showAll
      ? prev
      : { ...prev, rosterShowAll: showAll, ...(showAll ? {} : { rosterOrderSnapshot: null, rosterAnchorOffsetY: null }) },
  );
}

export function clearBotRosterFreeze(): void {
  botSideSurfaceStore.set((prev) =>
    prev.rosterOrderSnapshot === null && prev.rosterAnchorOffsetY === null
      ? prev
      : { ...prev, rosterOrderSnapshot: null, rosterAnchorOffsetY: null },
  );
}

/**
 * Preserves the short-term roster display order captured when entering a 1v1 bot chat so
 * sending a message doesn't re-sort the clicked row offscreen upon return. Brand-new bots or
 * newly escalated `needs_you` bots absent from the snapshot still surface cleanly at the top.
 */
export function applyRosterOrderFreeze<T extends { entry: { projectId: string }; status: string }>(
  sorted: readonly T[],
  orderSnapshot: readonly string[] | null,
): T[] {
  if (!orderSnapshot || orderSnapshot.length === 0) return [...sorted];
  const rankById = new Map<string, number>();
  for (let i = 0; i < orderSnapshot.length; i++) rankById.set(orderSnapshot[i]!, i);
  const incomingTop: T[] = [];
  const frozen: T[] = [];
  const trailing: T[] = [];
  for (const item of sorted) {
    if (rankById.has(item.entry.projectId)) frozen.push(item);
    else if (item.status === "needs_you") incomingTop.push(item);
    else trailing.push(item);
  }
  frozen.sort((a, b) => (rankById.get(a.entry.projectId) ?? 0) - (rankById.get(b.entry.projectId) ?? 0));
  return [...incomingTop, ...frozen, ...trailing];
}

/**
 * Computes a clamped container `scrollTop` that keeps the returned anchor row at its pre-trip
 * visual offset inside `.v3-dot-card` AND strictly inside the visible viewport bounds.
 */
export function computeAnchorRestoredScrollTop(args: {
  currentScrollTop: number;
  maxScrollTop: number;
  cardTop: number;
  cardBottom: number;
  rowTop: number;
  rowBottom: number;
  targetOffsetY: number | null;
  marginPx?: number;
}): number {
  const maxS = Math.max(0, args.maxScrollTop);
  const clamp = (v: number) => Math.max(0, Math.min(maxS, Math.round(v)));
  const margin = args.marginPx ?? 8;
  let scrollTop = clamp(args.currentScrollTop);
  const curOffset = args.rowTop - args.cardTop;
  if (typeof args.targetOffsetY === "number" && Number.isFinite(args.targetOffsetY)) {
    scrollTop = clamp(scrollTop + (curOffset - args.targetOffsetY));
  }
  const shift = scrollTop - args.currentScrollTop;
  const nextRowTop = args.rowTop - shift;
  const nextRowBottom = args.rowBottom - shift;
  if (nextRowTop < args.cardTop + margin) {
    scrollTop = clamp(scrollTop - (args.cardTop + margin - nextRowTop));
  } else if (nextRowBottom > args.cardBottom - margin) {
    scrollTop = clamp(scrollTop + (nextRowBottom - (args.cardBottom - margin)));
  }
  return scrollTop;
}

export function setBotRosterScrollTop(scrollTop: number): void {
  const safe = Number.isFinite(scrollTop) ? Math.max(0, Math.round(scrollTop)) : 0;
  botSideSurfaceStore.set((prev) => (prev.rosterScrollTop === safe ? prev : { ...prev, rosterScrollTop: safe }));
}

export function setBotSideSubTab(botSubTab: BotDetailSubTab): void {
  botSideSurfaceStore.set((prev) => (prev.botSubTab === botSubTab ? prev : { ...prev, botSubTab }));
}

export function setBotSideWide(wide: boolean): void {
  botSideSurfaceStore.set((prev) => (prev.wide === wide ? prev : { ...prev, wide }));
}

export function setBotSideDraft(key: string, text: string): number {
  let nextVer = 1;
  botSideSurfaceStore.set((prev) => {
    nextVer = (prev.draftVersionByKey[key] ?? 0) + 1;
    return {
      ...prev,
      draftByKey: { ...prev.draftByKey, [key]: text },
      draftVersionByKey: { ...prev.draftVersionByKey, [key]: nextVer },
    };
  });
  return nextVer;
}

/**
 * Restores an unsent draft after a 409 busy or transient send failure ONLY if the user
 * has not modified the composer since that send cleared it (guarded by per-room version).
 */
export function restoreBotSideDraftIfUnchanged(key: string, text: string, expectedVersion: number): boolean {
  let restored = false;
  botSideSurfaceStore.set((prev) => {
    const curVersion = prev.draftVersionByKey[key] ?? 0;
    const curText = prev.draftByKey[key] ?? "";
    if (curVersion !== expectedVersion || curText.trim().length > 0) return prev;
    restored = true;
    return {
      ...prev,
      draftByKey: { ...prev.draftByKey, [key]: text },
      draftVersionByKey: { ...prev.draftVersionByKey, [key]: curVersion + 1 },
    };
  });
  return restored;
}

export function setBotSideScrollTop(key: string, scrollTop: number): void {
  const safe = Number.isFinite(scrollTop) ? Math.max(0, Math.round(scrollTop)) : 0;
  botSideSurfaceStore.set((prev) =>
    prev.scrollTopByKey[key] === safe ? prev : { ...prev, scrollTopByKey: { ...prev.scrollTopByKey, [key]: safe } },
  );
}

export function resetBotSideSurface(): void {
  lastDirectRoomByBotId.clear();
  advanceCollabNavigation(null);
  botSideSurfaceStore.set({ ...INITIAL_BOT_SIDE_STATE });
}

export interface CollabNavigationTarget {
  kind: "direct" | "group";
  roomId: string;
  botId?: string;
}

let collabNavEpoch = 0;
let collabNavTarget: CollabNavigationTarget | null = null;
const lastDirectRoomByBotId = new Map<string, string>();

/** Monotonic global navigation epoch shared across direct topics, bot switches, and group rooms. */
export function advanceCollabNavigation(target?: CollabNavigationTarget | null): number {
  collabNavEpoch += 1;
  if (target !== undefined) collabNavTarget = target;
  return collabNavEpoch;
}

export function currentCollabNavigationEpoch(): number {
  return collabNavEpoch;
}

export function getCollabNavigationTarget(): CollabNavigationTarget | null {
  return collabNavTarget;
}

export function rememberBotLastDirectRoom(botId: string, roomId: string): void {
  const cleanBot = botId.trim();
  const cleanRoom = roomId.trim();
  if (cleanBot && cleanRoom) lastDirectRoomByBotId.set(cleanBot, cleanRoom);
}

export function getBotLastDirectRoom(botId: string): string | null {
  const cleanBot = botId.trim();
  return cleanBot ? (lastDirectRoomByBotId.get(cleanBot) ?? null) : null;
}

export function clearBotLastDirectRoom(botId: string): void {
  const cleanBot = botId.trim();
  if (cleanBot) lastDirectRoomByBotId.delete(cleanBot);
}

/** Opens a specific direct topic `roomId` for `botId` in 1 click (used by failure/busy jump links). */
export function openBotDirectTopicSideSurface(
  botId: string,
  roomId: string,
  origin?: BotSideTransitionOrigin,
): void {
  const cleanBot = botId.trim();
  const cleanRoom = roomId.trim();
  if (!cleanBot) return;
  if (cleanRoom) {
    rememberBotLastDirectRoom(cleanBot, cleanRoom);
    advanceCollabNavigation({ kind: "direct", roomId: cleanRoom, botId: cleanBot });
  }
  openBotDirectSideSurface(cleanBot, "chat", origin);
}

export interface BotDirectTopicRoomLike {
  roomId: string;
  kind?: string;
  directBotId?: string;
  topicName?: string;
  busy?: boolean;
  sequence?: number;
  stoppedThroughSequence?: number;
  updatedAt?: number;
  messages?: ReadonlyArray<{
    roomId?: string;
    messageId?: string;
    role?: string;
    botId?: string;
    sequence?: number;
    runStatus?: string;
    failureCode?: string;
    replyToMessageId?: string;
  }>;
}

export interface BotDirectTopicAttention {
  busy: boolean;
  hasFailure: boolean;
  failureCode?: BotTurnFailureCode;
  unresolvedFailureCount: number;
  needsAttention: boolean;
}

export interface BotDirectTopicsSummary {
  botId: string;
  topicCount: number;
  anyBusy: boolean;
  busyRoomId: string | null;
  hasFailure: boolean;
  failedRoomId: string | null;
  failureCode?: BotTurnFailureCode;
  unresolvedFailureCount: number;
  needsAttention: boolean;
  latestUpdatedAt: number;
  topicNames: string[];
}

/** Pure topic-level busy/failure inspection (zero private message text exposed). */
export function inspectDirectTopicAttention(
  room: BotDirectTopicRoomLike | null | undefined,
  botId?: string,
): BotDirectTopicAttention {
  if (!room) return { busy: false, hasFailure: false, unresolvedFailureCount: 0, needsAttention: false };
  const stopped =
    typeof room.stoppedThroughSequence === "number" &&
    room.stoppedThroughSequence > 0 &&
    room.stoppedThroughSequence >= (room.sequence ?? 0);
  const busy = Boolean(room.busy) && !stopped;
  const ownerId = botId?.trim() || room.directBotId || "";
  const msgs = Array.isArray(room.messages) ? room.messages : [];
  const latestReplySeqByQuestion = new Map<string, number>();
  for (const m of msgs) {
    if (m.roomId && m.roomId !== room.roomId) continue;
    if (ownerId && m.botId && m.botId !== ownerId) continue;
    if (m.role !== "user" && m.replyToMessageId && typeof m.sequence === "number") {
      latestReplySeqByQuestion.set(
        m.replyToMessageId,
        Math.max(m.sequence, latestReplySeqByQuestion.get(m.replyToMessageId) ?? 0),
      );
    }
  }
  let unresolvedFailureCount = 0;
  let failureCode: BotTurnFailureCode | undefined;
  let latestFailSeq = -1;
  for (const m of msgs) {
    if (m.roomId && m.roomId !== room.roomId) continue;
    if (ownerId && m.botId && m.botId !== ownerId) continue;
    if (m.role !== "system") continue;
    if (m.runStatus !== "failed" && m.runStatus !== "unverified") continue;
    const seq = typeof m.sequence === "number" ? m.sequence : 0;
    if (m.replyToMessageId && (latestReplySeqByQuestion.get(m.replyToMessageId) ?? seq) > seq) continue;
    unresolvedFailureCount += 1;
    if (seq >= latestFailSeq) {
      latestFailSeq = seq;
      if (typeof m.failureCode === "string" && m.failureCode.trim()) {
        failureCode = m.failureCode.trim() as BotTurnFailureCode;
      }
    }
  }
  const hasFailure = unresolvedFailureCount > 0;
  return {
    busy,
    hasFailure,
    ...(failureCode ? { failureCode } : {}),
    unresolvedFailureCount,
    needsAttention: hasFailure,
  };
}

/** Pure per-bot aggregation across ALL direct topics (never leaks private text to shared feeds). */
export function summarizeBotDirectTopics(
  botId: string,
  rooms: readonly BotDirectTopicRoomLike[],
): BotDirectTopicsSummary {
  const cleanId = botId.trim();
  let topicCount = 0;
  let anyBusy = false;
  let busyRoomId: string | null = null;
  let busyUpdatedAt = -1;
  let hasFailure = false;
  let failedRoomId: string | null = null;
  let failedUpdatedAt = -1;
  let failureCode: BotTurnFailureCode | undefined;
  let unresolvedFailureCount = 0;
  let latestUpdatedAt = 0;
  const topicNameSet = new Set<string>();

  for (const room of rooms) {
    if (!cleanId || room.kind !== "direct" || room.directBotId !== cleanId) continue;
    topicCount += 1;
    const updated = typeof room.updatedAt === "number" && Number.isFinite(room.updatedAt) ? room.updatedAt : 0;
    if (updated > latestUpdatedAt) latestUpdatedAt = updated;
    const cleanName = room.topicName?.trim();
    if (cleanName) topicNameSet.add(cleanName);
    const att = inspectDirectTopicAttention(room, cleanId);
    if (att.busy) {
      anyBusy = true;
      if (updated >= busyUpdatedAt) {
        busyUpdatedAt = updated;
        busyRoomId = room.roomId;
      }
    }
    if (att.hasFailure) {
      hasFailure = true;
      unresolvedFailureCount += att.unresolvedFailureCount;
      if (updated >= failedUpdatedAt) {
        failedUpdatedAt = updated;
        failedRoomId = room.roomId;
        if (att.failureCode) failureCode = att.failureCode;
      }
    }
  }

  return {
    botId: cleanId,
    topicCount,
    anyBusy,
    busyRoomId,
    hasFailure,
    failedRoomId,
    ...(failureCode ? { failureCode } : {}),
    unresolvedFailureCount,
    needsAttention: hasFailure,
    latestUpdatedAt,
    topicNames: [...topicNameSet],
  };
}

let inFlightHydrationKey: string | null = null;
let inFlightHydrationPromise: Promise<void> | null = null;

/** Single-flight hydration helper shared by the hoisted app lifecycle hook. */
export function hydrateBotCollaborationState(sessionKey: string): Promise<void> {
  if (inFlightHydrationPromise && inFlightHydrationKey === sessionKey) {
    return inFlightHydrationPromise;
  }
  inFlightHydrationKey = sessionKey;
  const run = Promise.all([
    loadProjectBotOverview().catch(() => null),
    loadNeedsYouSnapshot().catch(() => null),
    loadBotRooms({ includeDirect: true }).catch(() => []),
  ])
    .then(() => undefined)
    .finally(() => {
      if (inFlightHydrationKey === sessionKey) {
        inFlightHydrationKey = null;
        inFlightHydrationPromise = null;
      }
    });
  inFlightHydrationPromise = run;
  return run;
}

/**
 * Hoisted app-level lifecycle hook replacing the old sidebar-mounted bot fetches.
 * Keyed strictly on `[server, deviceId, link === "online"]`, single-flight per generation,
 * and clears all bot/room/side-surface state immediately on logout or server switch.
 */
export function useBotCollaborationLifecycle(): void {
  const server = settingsStore.use((s) => s.server);
  const deviceId = settingsStore.use((s) => s.deviceId);
  const online = liveStore.use((s) => s.link === "online");
  const prevIdentityRef = useRef<string | null>(null);

  useEffect(() => {
    const cleanServer = (server ?? "").trim();
    const cleanDevice = (deviceId ?? "").trim();
    const identityKey = cleanServer ? `${cleanServer}::${cleanDevice}` : "";

    if (prevIdentityRef.current !== null && prevIdentityRef.current !== identityKey) {
      resetBotCollaborationSession();
      resetProjectBotSession();
      resetBotSideSurface();
    }
    prevIdentityRef.current = identityKey;

    if (!cleanServer) return;
    if (!online && !isMockServer(cleanServer)) return;

    const hydrationKey = `${identityKey}::${online ? "1" : "0"}`;
    void hydrateBotCollaborationState(hydrationKey);
  }, [server, deviceId, online]);
}
