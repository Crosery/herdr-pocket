import type { AssistantItem, ConvEvent } from "@herdr-pocket/protocol";
import type { ChatRow } from "./chatFold";
import type { OutgoingSendLike } from "./chatQueueLogic";
import { resolveIsAssistantTurnActive } from "./assistantExecProgress";
import { shouldRenderStandaloneThinkingOrb } from "./assistantScrollFocus";

export interface TimelineTurn {
  /** Identity from the folded model, before receipt splitting and viewport pagination. */
  owner: ChatRow | null;
  startedAt: number | null;
}

interface TurnClock {
  events?: readonly ConvEvent[];
  statusSince?: number;
  hostClockOffsetMs?: number;
  outgoing?: Pick<OutgoingSendLike, "ts" | "baselineRowIds">;
}

const timestamp = (ts?: number) => ts && Number.isFinite(ts) && ts > 0 ? ts : undefined;

/** The footer and every segment consult the same turn. A tool gap keeps its inline
 * header alive, while command cards and bookkeeping never take over the clock. */
export function resolveTimelineTurn(rows: readonly ChatRow[], clock: TurnClock = {}): TimelineTurn {
  let owner: ChatRow | null = null;
  let prompt: number | undefined;
  let first: number | undefined;
  let boundary: number | undefined;
  let contentSeen = false;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (row.kind === "turn_end" || row.kind === "session_reset") {
      boundary = timestamp(row.ts);
      break;
    }
    if (row.kind === "user") {
      prompt = timestamp(row.ts);
      break;
    }
    if (row.kind !== "activity_group" && row.kind !== "thinking" && row.kind !== "tool" && row.kind !== "assistant") continue;
    first = timestamp(row.ts) ?? first;
    if (contentSeen) continue;
    contentSeen = true;
    if (row.kind === "assistant") {
      // A legacy tail without an explicit partial flag also animates as it grows.
      if (row.partial !== false) owner = row;
    } else if (row.kind === "tool") {
      if (row.step.running) owner = row;
    } else if (row.kind === "thinking" || row.running || row.streamingThinking || !row.hasFollowingAssistant) {
      owner = row;
    }
  }

  // turn_start is intentionally omitted by the folder. A fresh turn can arrive
  // before its first visible row, while the same agent remains continuously busy.
  const events = clock.events ?? [];
  let start: number | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.kind === "turn_end" || event.kind === "user_message" ||
        (event.kind === "system" && /^(session_reset|session_cleared)$/i.test(event.subtype ?? ""))) break;
    if (event.kind === "turn_start") { start = timestamp(event.ts); break; }
  }
  if (start && owner && (owner.kind === "activity_group" ? owner.endTs : owner.ts) < start) owner = null;
  const offset = clock.hostClockOffsetMs ?? 0;
  const status = timestamp(clock.statusSince);
  const current = start ?? prompt ?? first ?? (status && (!boundary || status > boundary) ? status : undefined);
  const startedAt = current ? current + offset : null;
  // A local prompt may not have a persisted echo yet. Its causal watermark
  // excludes stale pre-send drafts without a guessed clock-skew window.
  const sent = timestamp(clock.outgoing?.ts);
  if (sent && (!startedAt || sent > startedAt)) {
    if (owner && clock.outgoing?.baselineRowIds?.includes(owner.id)) owner = null;
    if (!owner || clock.outgoing?.baselineRowIds) return { owner, startedAt: sent };
  }
  return { owner, startedAt };
}

/** A passive notice is not a second turn. Never re-activate older drafts from
 * their own stale streaming flags when a later answer or user is already present. */
export function resolveAssistantTurn(items: readonly AssistantItem[], busy: boolean, afterNotice = false) {
  let owner: AssistantItem | null = null;
  let startedAt: number | undefined;
  let checkedAnswer = false;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.role === "user") { startedAt = timestamp(item.ts); break; }
    // Only the latest answer can own the indicator, but keep looking for the
    // clock boundary through intermediate replies and confirmation cards.
    if (checkedAnswer || item.role === "notice" || item.notice || item.via === "voice") continue;
    checkedAnswer = true;
    if (resolveIsAssistantTurnActive(item, {
      busy: busy || item.thinkingStreaming,
      isLatestPendingAssistantItem: (!afterNotice && i === items.length - 1) || Boolean(item.thinkingStreaming),
    })) owner = item;
  }
  return { owner, startedAt, standalone: !owner && ((afterNotice && busy) || shouldRenderStandaloneThinkingOrb(items, busy)) };
}
