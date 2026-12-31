/**
 * Pure Shift-Left ChatUI send stability & hot-path performance helpers.
 *
 * Enforces two core invariants verified against real desktop logs:
 * 1. **Sticky Optimistic Handover**: an outgoing user prompt MUST stay visible until
 *    the host's real persisted `user_message` enters the timeline (or the user dismisses
 *    a failed send). Slow `terminal.send` RPCs (3-8s) and slow/timing-out `session.events`
 *    polls NEVER burn up an 8s slash TTL on slash skills/prompts (`/lead ...`, `/swarm ...`,
 *    `/workspace/demo/...`) or evict `queued_terminal` / active-turn sends.
 * 2. **Zero-Jank Send Hot Path**: O(1) WeakMap caching for `foldedRows` baseline snapshots
 *    and baseline ID sets, plus referential stability for `reconcileOutgoingGated` across
 *    1s timer ticks so `segmentThread`, `useChatWindow`, and `ChatTimeline` avoid redundant
 *    1,500-row scans and layout reads.
 */

import { classifySlashAction, type AgentStatus } from "@herdr-pocket/protocol";
import type { ChatRow } from "./chatFold";
import type { OutgoingSendLike, ReconcileOutgoingResult } from "./chatQueueLogic";

/** Short expiry ONLY for non-turn TUI control slash commands (`/cost`, `/help`, `/status`, `/model`). */
export const CONTROL_SLASH_SENT_TTL_MS = 8_000;
/** Generous post-delivery retention for idle/done normal prompts awaiting delayed transcript sync. */
export const STICKY_SENT_IDLE_TTL_MS = 10 * 60_000;
/** Sticky retention while a send is queued in terminal or the agent turn is actively running. */
export const QUEUED_TERMINAL_STICKY_TTL_MS = 2 * 3_600_000;

/**
 * True strictly for instant TUI control/viewer slash commands that do NOT expect an assistant reply
 * (e.g. `/cost`, `/help`, `/status`, `/model`) and are NOT queued in the terminal.
 * Slash skills, prompt turns (`/lead ...`, `/review ...`), file paths (`/workspace/demo/...`), and messages
 * with attachments return `false` so they NEVER get prematurely evicted at 8s.
 */
export function isEphemeralControlSlashSend(send: Pick<OutgoingSendLike, "text" | "harness" | "attachedCount" | "uploadedPaths" | "state">): boolean {
  if (send.state === "queued_terminal") return false;
  const hasAttachments = send.attachedCount > 0 || Boolean(send.uploadedPaths?.length);
  if (hasAttachments) return false;
  const trimmed = send.text.trim();
  if (!trimmed.startsWith("/")) return false;
  const parsed = classifySlashAction(trimmed, send.harness, { hasAttachments: false });
  return Boolean(parsed && !parsed.expectsAssistantReply);
}

/**
 * Sticky handover expiry predicate for an unmatched outgoing send.
 * - `sending` & `failed` sends NEVER expire automatically (failed sends always offer 1-click retry).
 * - Post-delivery age is measured from `send.sentAt ?? send.ts` so slow `terminal.send` RPCs
 *   never consume the post-delivery echo wait budget.
 * - Regular prompts and slash skills NEVER expire while `busyNow || agentStatus === "working"`
 *   (or while `queued_terminal`), preventing vanished messages during slow `session.events` polls.
 */
export function shouldExpireOutgoingSend(
  send: OutgoingSendLike,
  ctx: { agentStatus: AgentStatus; busyNow: boolean; now: number },
): boolean {
  if (send.state !== "sent" && send.state !== "queued_terminal") return false;
  const deliveredAt = typeof send.sentAt === "number" && Number.isFinite(send.sentAt) && send.sentAt > 0
    ? send.sentAt
    : send.ts;
  const elapsedMs = ctx.now - deliveredAt;
  if (elapsedMs <= 0) return false;
  if (isEphemeralControlSlashSend(send)) {
    return elapsedMs > CONTROL_SLASH_SENT_TTL_MS;
  }
  if (send.state === "queued_terminal" || ctx.busyNow || ctx.agentStatus === "working") {
    return elapsedMs > QUEUED_TERMINAL_STICKY_TTL_MS;
  }
  return elapsedMs > STICKY_SENT_IDLE_TTL_MS;
}

const stringSetCache = new WeakMap<readonly string[], ReadonlySet<string>>();

/** O(1) cached `ReadonlySet<string>` for immutable ID arrays (`baselineRowIds`, `seenUserRowIds`). */
export function getCachedStringSet(ids: readonly string[]): ReadonlySet<string> {
  const hit = stringSetCache.get(ids);
  if (hit) return hit;
  const created = new Set(ids);
  stringSetCache.set(ids, created);
  return created;
}

export interface FoldedBaselineSnapshot {
  readonly baselineRowIds: readonly string[];
  readonly seenUserRowIds: readonly string[];
}

const foldedBaselineCache = new WeakMap<readonly ChatRow[], FoldedBaselineSnapshot>();

/**
 * Single-pass WeakMap-cached baseline ID snapshot for `buildSendOptions()`.
 * Keeps Enter / Send O(1) (~0.01ms) even on conversations with 1,500+ folded rows.
 */
export function captureFoldedBaselineSnapshot(rows: readonly ChatRow[]): FoldedBaselineSnapshot {
  const hit = foldedBaselineCache.get(rows);
  if (hit) return hit;
  const baselineRowIds: string[] = new Array(rows.length);
  const seenUserRowIds: string[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]!;
    baselineRowIds[i] = r.id;
    if (r.kind === "user") seenUserRowIds.push(r.id);
  }
  const snap: FoldedBaselineSnapshot = { baselineRowIds, seenUserRowIds };
  foldedBaselineCache.set(rows, snap);
  return snap;
}

function sameArrayShallow<T>(a: readonly T[] | undefined, b: readonly T[] | undefined): boolean {
  if (a === b) return true;
  const lenA = a?.length ?? 0;
  const lenB = b?.length ?? 0;
  if (lenA !== lenB) return false;
  for (let i = 0; i < lenA; i += 1) {
    if (a![i] !== b![i]) return false;
  }
  return true;
}

function sameMatchedRowIdx(
  a: ReadonlyMap<string, number> | undefined,
  b: ReadonlyMap<string, number> | undefined,
): boolean {
  if (a === b) return true;
  const sizeA = a?.size ?? 0;
  const sizeB = b?.size ?? 0;
  if (sizeA !== sizeB) return false;
  if (!a || !b) return true;
  for (const [k, v] of a.entries()) {
    if (b.get(k) !== v) return false;
  }
  return true;
}

/**
 * Preserves strict `===` referential stability for `reconcileOutgoingGated` across 1s ticks
 * whenever no send matched, expired, changed state, or toggled `awaitingReply`.
 * Prevents 1Hz full-timeline `segmentThread` & `ChatTimeline` re-renders on long sessions.
 */
export function stabilizeReconcileResult<T extends OutgoingSendLike>(
  prev: ReconcileOutgoingResult<T> | null,
  next: ReconcileOutgoingResult<T>,
): ReconcileOutgoingResult<T> {
  if (!prev) return next;
  if (
    prev === next ||
    (prev.awaitingReply === next.awaitingReply &&
      !next.claimedSpansByRow &&
      !prev.claimedSpansByRow &&
      sameArrayShallow(prev.unmatched, next.unmatched) &&
      sameArrayShallow(prev.matchedIds, next.matchedIds) &&
      sameArrayShallow(prev.expiredIds, next.expiredIds) &&
      sameArrayShallow(prev.claimedRowIds, next.claimedRowIds) &&
      sameMatchedRowIdx(prev.matchedRowIdx, next.matchedRowIdx))
  ) {
    return prev;
  }
  return next;
}

/** True only when at least one outgoing send is actively in-flight or waiting on a time-bound state. */
export function hasActiveOutgoingTickerNeed(
  outgoing: readonly Pick<OutgoingSendLike, "state">[],
  sending: boolean,
): boolean {
  if (sending) return true;
  for (let i = 0; i < outgoing.length; i += 1) {
    if (outgoing[i]!.state !== "failed") return true;
  }
  return false;
}
