/** Shared dock state and navigation/removal fences, independent of the network client. */
import type { AssistantImageUploadInput } from "@herdr-pocket/protocol";
import type { AssistantAttachment } from "./assistantAttachments";
import { createStore } from "./store";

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
  draftAttachmentsByKey: Record<string, AssistantAttachment[]>;
  deliveriesByKey: Record<string, BotDraftDelivery[]>;
  removingById: Record<string, boolean>;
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
  draftAttachmentsByKey: {},
  deliveriesByKey: {},
  removingById: {},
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

export interface BotDraftDelivery {
  roomId: string;
  requestId: string;
  version: number;
  text: string;
  images: AssistantImageUploadInput[];
  status: "pending" | "failed";
}

const removals = new Map<string, { current: () => boolean; task: Promise<void> }>();
export function isBotRoomRemoving(roomId: string | null) {
  return !!roomId && removals.get(roomId)?.current() === true;
}
export function useBotRoomRemoving(roomId: string | null) {
  const pending = botSideSurfaceStore.use(s => !!roomId && !!s.removingById?.[roomId]);
  return pending && isBotRoomRemoving(roomId);
}

/** Shared by desktop, H5 and Harmony. A remount must neither unlock a pending
 * deletion nor let its eventual callback clear the next room with the same id. */
export function runBotRoomRemoval(roomId: string, current: () => boolean, remove: () => Promise<void>) {
  const previous = removals.get(roomId);
  if (previous?.current()) return previous.task;
  if (!current()) return Promise.resolve();
  const task = Promise.resolve().then(() => current() ? remove() : undefined).finally(() => {
    if (removals.get(roomId)?.task !== task) return;
    removals.delete(roomId);
    botSideSurfaceStore.set(s => {
      const removingById = { ...s.removingById };
      delete removingById[roomId];
      return { ...s, removingById };
    });
  });
  removals.set(roomId, { current, task });
  botSideSurfaceStore.set(s => ({ ...s, removingById: { ...s.removingById, [roomId]: true } }));
  return task;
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

export function resetBotSurfaceState(): void {
  lastDirectRoomByBotId.clear();
  advanceCollabNavigation(null);
  botSideSurfaceStore.set({ ...INITIAL_BOT_SIDE_STATE });
}
