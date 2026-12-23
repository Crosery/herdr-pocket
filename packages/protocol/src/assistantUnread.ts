/**
 * Single Source of Truth for Assistant attention-badge (`unread`) reconciliation.
 *
 * Replaces fragile ad-hoc `prev.unread + 1` counters with a bounded set of visible,
 * actionable, unacknowledged notice IDs so out-of-window historical ack replays,
 * silent Tier-0 progress notices, cap evictions, cross-device acknowledgments, and
 * thread resets can never drift the unread badge above actual visible actionable notices.
 */
import type { AssistantItem } from "./index.ts";

/**
 * Number of most-recent assistant thread items served in `GET /v1/assistant` initial
 * snapshots and eligible for live cross-device ack broadcasts.
 */
export const ASSISTANT_INITIAL_SYNC_LIMIT = 120;

/** Inputs to deterministic unread-notice set reconciliation across Desktop and Mobile stores. */
export interface ReconcileAssistantUnreadParams {
  /** Currently tracked unread notice IDs prior to this state transition. */
  prevUnreadIds: readonly string[];
  /** Previous numeric unread count (honors direct `setState({ unread: 0 })` resets in legacy tests). */
  prevUnreadCount: number;
  /** Post-cap visible assistant thread items resulting from this transition. */
  nextItems: readonly AssistantItem[];
  /** Optional item just received via live `assistant_item` upsert. */
  incomingItem?: AssistantItem;
  /** True when `incomingItem.id` was not already present in the prior `items` list. */
  isNewIncoming?: boolean;
  /** True while the user is actively viewing the Assistant surface. */
  watching: boolean;
  /** True when reconciling a thread clear, remote reset, or server switch. */
  isReset?: boolean;
}

/** Reconciled unread notice set and derived badge count (`unread === unreadNoticeIds.length`). */
export interface ReconcileAssistantUnreadResult {
  unreadNoticeIds: string[];
  unread: number;
}

/**
 * Returns true if an `AssistantItem` warrants an attention-badge increment while unwatched:
 * - Only `role === "notice"` items count.
 * - Already acknowledged items (`item.acknowledged` or `item.notice?.acknowledged`) never count.
 * - Background running/paused status streams (`verdict === "running" | "paused"`) never count
 *   unless explicitly marked `urgent === true`.
 * - Explicit Tier-0 non-urgent items still count when they represent user reminders, blocked
 *   approvals, decisions, or failures (`kind === "reminder" | "blocked"` or `verdict === "decide" | "failed"`);
 *   all other non-urgent Tier-0 notices (`done/ok`, `done/progress`, `done/stopped`, `done/undefined`) do not.
 * - Tier >= 1, `urgent === true`, or legacy/unspecified `triageTier === undefined` notices count.
 */
export function isActionableUnreadNotice(item: AssistantItem): boolean {
  if (item.role !== "notice") return false;
  if (item.acknowledged === true || item.notice?.acknowledged === true) return false;
  const urgent = item.notice?.urgent === true;
  const kind = item.notice?.kind;
  const verdict = item.notice?.verdict;
  if ((verdict === "running" || verdict === "paused") && !urgent) return false;
  const tier = item.triageTier ?? item.notice?.triageTier;
  if (tier === 0 && !urgent) {
    return kind === "reminder" || kind === "blocked" || verdict === "decide" || verdict === "failed";
  }
  return true;
}

/**
 * Compares two ordered unread-notice ID lists for exact value equality so stores can
 * skip redundant state updates when reconciliation produces an unchanged set.
 */
export function isSameUnreadNoticeIds(
  a: readonly string[] | undefined,
  b: readonly string[],
): boolean {
  if (a === b) return true;
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Deterministically reconciles the visible unread notice ID set and derives `unread`
 * directly from its cardinality, enforcing the structural invariant:
 *   `unread === unreadNoticeIds.length <= count(nextItems where isActionableUnreadNotice)`
 */
export function reconcileAssistantUnreadIds(
  params: ReconcileAssistantUnreadParams,
): ReconcileAssistantUnreadResult {
  if (params.watching || params.isReset) {
    return { unreadNoticeIds: [], unread: 0 };
  }

  const nextItemById = new Map<string, AssistantItem>();
  for (let i = 0; i < params.nextItems.length; i += 1) {
    const it = params.nextItems[i]!;
    nextItemById.set(it.id, it);
  }

  const working = new Set<string>();
  if (params.prevUnreadCount > 0 && Array.isArray(params.prevUnreadIds)) {
    for (let i = 0; i < params.prevUnreadIds.length; i += 1) {
      const id = params.prevUnreadIds[i]!;
      const liveItem = nextItemById.get(id);
      if (liveItem && isActionableUnreadNotice(liveItem)) {
        working.add(id);
      }
    }
  }

  const incoming = params.incomingItem;
  if (incoming) {
    if (!isActionableUnreadNotice(incoming)) {
      working.delete(incoming.id);
    } else if (params.isNewIncoming) {
      const liveIncoming = nextItemById.get(incoming.id);
      if (liveIncoming && isActionableUnreadNotice(liveIncoming)) {
        working.add(incoming.id);
      }
    }
  }

  const unreadNoticeIds = [...working];
  return { unreadNoticeIds, unread: unreadNoticeIds.length };
}
