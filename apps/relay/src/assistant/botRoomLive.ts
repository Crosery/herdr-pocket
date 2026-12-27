import {
  BOT_ROOM_LIVE_PREVIEW_CHARS, mergeBotRoomLiveReplies,
  type AssistantSubagentJob, type BotHandoffRecord, type BotRoomLiveReply, type BotRoomRecord,
} from "@herdr-pocket/protocol";
import { computeSafeStreamedTextPrefix } from "./acpLlmBridge.ts";
import { DELTA_STREAM_THROTTLE_MS } from "./deltaBuffer.ts";
import type { RuntimeVaultInjector } from "./safetyBoundary.ts";

type Job = Readonly<AssistantSubagentJob>;
type Entry = {
  job: Job;
  roomId: string;
  signal: AbortSignal;
  allowed: () => boolean;
  changed: () => void;
  revision: number;
  stage: "thinking" | "reading_project";
  raw: string;
  truncated: boolean;
  filter?: ReturnType<RuntimeVaultInjector["roomOutputFilter"]>;
};

// Only the actual engine invocation can receive this capability. In particular,
// forwarding a copy of job.meta or a user-supplied runId never enables streaming.
const active = new WeakMap<Job, Entry>();

function wholePrefix(text: string) {
  return text.slice(0, BOT_ROOM_LIVE_PREVIEW_CHARS).replace(/[\uD800-\uDBFF]$/, "");
}

/** Never subscribe to reasoning, progress labels, tool arguments or trace events. */
export function roomTextStream(job: Job, vault: RuntimeVaultInjector) {
  const entry = active.get(job);
  if (!entry) return;
  const filter = vault.roomOutputFilter();
  entry.filter = filter;
  return {
    reset() {
      if (entry.signal.aborted || active.get(job) !== entry || !entry.raw) return;
      entry.raw = "";
      entry.truncated = false;
      entry.revision++;
      entry.changed();
    },
    onText(delta: string) {
      if (!delta || entry.signal.aborted || active.get(job) !== entry || entry.truncated || entry.stage === "reading_project") return;
      const left = BOT_ROOM_LIVE_PREVIEW_CHARS - entry.raw.length;
      entry.raw += delta.slice(0, left);
      entry.truncated = delta.length > left;
      entry.revision++;
      entry.changed();
    },
    final: (text: string) => filter(text, false),
  };
}

export function markRoomProjectRead(job: Job) {
  const entry = active.get(job);
  if (!entry || entry.signal.aborted || entry.stage === "reading_project") return;
  entry.stage = "reading_project";
  entry.raw = "";
  entry.revision++;
  entry.changed();
}

function preview(entry: Entry) {
  if (!entry.raw || !entry.filter) return;
  const safe = computeSafeStreamedTextPrefix(wholePrefix(entry.raw));
  if (!safe.trim()) return;
  const visible = entry.filter(safe, true);
  const text = wholePrefix(visible);
  if (!text.trim()) return;
  return { text, ...(entry.truncated || text.length < visible.length ? { truncated: true as const } : {}) };
}

/**
 * Process-local, bounded by actual running engine jobs. No database writes per
 * token. Notifications are dirty hints only; HTTP rechecks room and run scope.
 */
export class RoomLiveFeed {
  private readonly entries = new Map<string, Entry>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly notify?: (roomId: string) => void;

  constructor(notify?: (roomId: string) => void) { this.notify = notify; }

  changed(roomId: string, flush = false) {
    if (!this.notify) return;
    const pending = this.timers.get(roomId);
    if (flush) {
      clearTimeout(pending);
      this.timers.delete(roomId);
      // An unavailable viewer must never invalidate a committed handoff.
      try { this.notify(roomId); } catch { /* HTTP polling recovers missed hints. */ }
    } else if (!pending) {
      const timer = setTimeout(() => this.changed(roomId, true), DELTA_STREAM_THROTTLE_MS);
      timer.unref?.();
      this.timers.set(roomId, timer);
    }
  }

  bind(job: Job, run: BotHandoffRecord, signal: AbortSignal, allowed: () => boolean) {
    const { roomId, runId } = run;
    if (!roomId || signal.aborted) return;
    const entry: Entry = { job, roomId, signal, allowed, changed: () => this.changed(roomId),
      revision: 1, stage: "thinking", raw: "", truncated: false };
    active.set(job, entry);
    this.entries.set(runId, entry);
    this.changed(roomId);
  }

  read(room: BotRoomRecord, lookup: (runId: string) => BotHandoffRecord | undefined): BotRoomLiveReply[] {
    if (!room.busy) return [];
    const replies: BotRoomLiveReply[] = [];
    for (const [runId, entry] of this.entries) {
      if (entry.roomId !== room.roomId || entry.signal.aborted || !entry.allowed()) continue;
      const run = lookup(runId);
      if (run?.status !== "running" || run.roomId !== room.roomId) continue;
      const text = preview(entry);
      replies.push({
        roomId: room.roomId, runId, botId: run.toBotId, sourceSequence: run.sequence,
        runRevision: room.runRevision ?? 0, revision: entry.revision,
        ...(text ? { phase: "responding", ...text } : { phase: entry.stage }),
      });
    }
    return mergeBotRoomLiveReplies(room, replies);
  }

  end(runId: string, settled = false) {
    const entry = this.entries.get(runId);
    if (!entry) return;
    active.delete(entry.job);
    entry.raw = "";
    entry.filter = undefined;
    this.entries.delete(runId);
    this.changed(entry.roomId, settled && ![...this.entries.values()].some(row => row.roomId === entry.roomId));
  }

  close() {
    for (const id of this.entries.keys()) this.end(id);
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}
