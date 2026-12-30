import type { BotRoomTurnResult, BotRoomTurnTarget } from "@herdr-pocket/protocol";

/** Shared transport limits for mobile collaboration and internal phone messages. */
export const MOBILE_BOT_ROOM_POLL_INTERVAL_MS = 1_500;
export const ROOM_TIMEOUT_MS = 10_000;
export const MOBILE_BOT_ROOM_BUSY_MESSAGE = "该助理正在回复上一条消息，请稍候或先点停止";
export type MobileBotRoomHttpError = Error & { code: string; httpStatus: number };
export const createMobileBotRoomHttpError = (httpStatus: number, code: string, message: string): MobileBotRoomHttpError =>
  Object.assign(new Error(message), { code, httpStatus });

export interface MobileRoomStopOptions {
  turn?: BotRoomTurnTarget;
  beforeSend?: () => boolean;
  onResult?: (result: BotRoomTurnResult) => void;
}
export interface MobileRoomSend {
  id: string;
  requestId?: string;
  draft?: object;
  terminal?: BotRoomTurnResult;
}

export function isMobileBotRoomStopped(room: { sequence?: number; stoppedThroughSequence?: number } | null | undefined): boolean {
  const stopped = room?.stoppedThroughSequence ?? 0;
  const sequence = room?.sequence ?? 0;
  return Number.isFinite(stopped) && stopped > 0 && stopped >= (Number.isFinite(sequence) ? sequence : 0);
}

export class MobileBotRoomBusyError extends Error {
  readonly code = "busy" as const;
  readonly httpStatus = 409 as const;
  readonly activeRunId?: string;
  constructor(activeRunId?: string, message = MOBILE_BOT_ROOM_BUSY_MESSAGE) {
    super(message);
    this.name = "MobileBotRoomBusyError";
    if (activeRunId) this.activeRunId = activeRunId;
  }
}

export function isMobileBotRoomBusyError(err: unknown): err is MobileBotRoomBusyError {
  if (err instanceof MobileBotRoomBusyError) return true;
  if (!err || typeof err !== "object") return false;
  const rec = err as { code?: unknown; activeRunId?: unknown };
  return rec.code === "busy" || (typeof rec.activeRunId === "string" && rec.activeRunId.trim().length > 0);
}

interface RemovalState { roomDeletes: Partial<Record<string, Promise<void>>> }

/** Deletion outlives a mounted room. Publish the lock before token lookup so even
 * stale press handlers and a remounted composer observe the same pending request. */
export function runMobileRoomDeletion(
  store: { getState(): RemovalState; setState(change: (state: RemovalState) => RemovalState): void },
  key: string | undefined,
  remove: () => Promise<void>,
): Promise<void> {
  if (!key) return remove();
  const existing = store.getState().roomDeletes[key];
  if (existing) return existing;
  const task = Promise.resolve().then(remove).finally(() => {
    store.setState(s => {
      if (s.roomDeletes[key] !== task) return s;
      const roomDeletes = { ...s.roomDeletes };
      delete roomDeletes[key];
      return { roomDeletes };
    });
  });
  store.setState(s => ({ roomDeletes: { ...s.roomDeletes, [key]: task } }));
  return task;
}

/** Relay direct-message `requestId` maximum length contract. */
const MOBILE_REQUEST_ID_MAX_LEN = 128;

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

// The object is a particular revision, not the text: explicitly retyping
// identical content is a new send, retrying a timeout is the same send.
const requestByDraft = new WeakMap<object, string>();
export function mobileRoomDraftRequestId(roomId: string, revision: object): string {
  const known = requestByDraft.get(revision);
  if (known) return known;
  const id = createMobileBotRoomMessageRequestId(roomId);
  requestByDraft.set(revision, id);
  return id;
}
