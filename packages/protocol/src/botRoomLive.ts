import { PROJECT_BOT_LIMITS } from "./projectBot.ts";

/** Limit the repeated preview to 2 Ki UTF-16 code units per run. The final message is separate. */
export const BOT_ROOM_LIVE_PREVIEW_CHARS = 2 * 1024;

export interface BotRoomLiveReply {
  roomId: string;
  runId: string;
  botId: string;
  sourceSequence: number;
  /** Room-wide handoff cursor from the same read as this page. */
  runRevision: number;
  /** Per-run preview cursor. This is not a message sequence or a resumable token. */
  revision: number;
  phase: "thinking" | "reading_project" | "responding";
  /** Complete plain-text prefix, never a delta. Not authorized for Markdown or remote embeds. */
  text?: string;
  truncated?: true;
}

interface RoomCursor {
  roomId: string;
  memberBotIds: readonly string[];
  sequence?: number;
  runRevision?: number;
  stoppedThroughSequence?: number;
  busy?: boolean;
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value;
}

function snapshot(value: unknown, room: RoomCursor, finished: Set<string>): BotRoomLiveReply | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { roomId, botId, runId, runRevision, sourceSequence, revision, phase, text, truncated } =
    value as Record<keyof BotRoomLiveReply, unknown>;
  if (roomId !== room.roomId || !identifier(botId) || !room.memberBotIds.includes(botId) ||
      !identifier(runId) || finished.has(runId) || !positive(runRevision) || runRevision !== room.runRevision ||
      !positive(sourceSequence) || sourceSequence <= (room.stoppedThroughSequence ?? 0) ||
      sourceSequence > (room.sequence ?? 0) || !positive(revision)) return;
  const cursor = { roomId, runId, botId, sourceSequence, runRevision, revision };
  if (phase === "thinking" || phase === "reading_project") return { ...cursor, phase };
  if (phase !== "responding" || typeof text !== "string" || !text || text.length > BOT_ROOM_LIVE_PREVIEW_CHARS) return;
  return { ...cursor, phase, text, ...(truncated === true ? { truncated } : {}) };
}

/**
 * Apply only after the caller's request/session epoch and room metadata checks.
 * A present array is the complete set of visible previews, including explicit [].
 * A history page (or older relay) has no live field: revalidate, never resurrect.
 */
export function mergeBotRoomLiveReplies(
  room: RoomCursor,
  incoming: unknown,
  previous: readonly BotRoomLiveReply[] = [],
  messages: readonly { role: string; runId?: string }[] = [],
): BotRoomLiveReply[] {
  const stopped = room.stoppedThroughSequence ?? 0;
  if (room.busy !== true || !identifier(room.roomId) || !Array.isArray(room.memberBotIds) ||
      !positive(room.sequence) || !positive(room.runRevision) || !Number.isSafeInteger(stopped) ||
      stopped < 0 || stopped >= room.sequence) return [];
  const rows = incoming === undefined ? previous : incoming;
  if (!Array.isArray(rows) || rows.length > PROJECT_BOT_LIMITS.maxBots) return [];
  const excluded = new Set<string>();
  for (const message of messages) {
    if ((message.role === "bot" || message.role === "system") && message.runId) excluded.add(message.runId);
  }
  const prior = new Map<string, BotRoomLiveReply>();
  for (const item of previous) {
    const old = snapshot(item, room, excluded);
    if (old) prior.set(old.runId, old);
  }
  const result = new Map<string, BotRoomLiveReply>();
  for (const item of rows) {
    const next = snapshot(item, room, excluded);
    if (!next) continue;
    const old = result.get(next.runId) ?? prior.get(next.runId);
    if (old && (old.botId !== next.botId || old.sourceSequence !== next.sourceSequence)) {
      excluded.add(next.runId);
      result.delete(next.runId);
      continue;
    }
    result.set(next.runId, old && old.revision >= next.revision ? old : next);
  }
  return [...result.values()];
}
