/**
 * Single Source of Truth for Assistant attention-badge (`unread`) reconciliation.
 *
 * Replaces fragile ad-hoc `prev.unread + 1` counters with a bounded set of visible,
 * actionable, unacknowledged notice IDs so out-of-window historical ack replays,
 * silent Tier-0 progress notices, cap evictions, cross-device acknowledgments, and
 * thread resets can never drift the unread badge above actual visible actionable notices.
 */
import type { AssistantItem } from "./assistantMessages.ts";

/**
 * Number of most-recent assistant thread items served in `GET /v1/assistant` initial
 * snapshots and eligible for live cross-device ack broadcasts.
 */
export const ASSISTANT_INITIAL_SYNC_LIMIT = 120;

/** Maximum canonical assistant items retained live in Desktop & Mobile client stores. */
export const ASSISTANT_CLIENT_HISTORY_LIMIT = 200;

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
  /** True when `incomingItem.id` was not already present in the prior `items` list (or upgraded into actionable). */
  isNewIncoming?: boolean;
  /** Optional newly-observed actionable notices discovered in a post-hydration reconnect/refresh snapshot. */
  snapshotAddedItems?: readonly AssistantItem[];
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

  if (params.snapshotAddedItems?.length) {
    for (let i = 0; i < params.snapshotAddedItems.length; i += 1) {
      const added = params.snapshotAddedItems[i]!;
      const liveItem = nextItemById.get(added.id);
      if (liveItem && isActionableUnreadNotice(liveItem)) {
        working.add(added.id);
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

/**
 * Returns true when an in-place update promotes a previously non-actionable, unacknowledged
 * notice (e.g., Tier-0 running progress) into an actionable unread notice (e.g., Tier-2 blocker),
 * while strictly refusing to revive any already-acknowledged item on stale replay.
 */
export function didNoticeUpgradeToActionable(
  prevItem: AssistantItem | undefined,
  nextItem: AssistantItem,
): boolean {
  if (!prevItem) return isActionableUnreadNotice(nextItem);
  if (prevItem.acknowledged === true || prevItem.notice?.acknowledged === true) return false;
  return !isActionableUnreadNotice(prevItem) && isActionableUnreadNotice(nextItem);
}

/**
 * Preserves monotonic confirmed acknowledgment metadata when a stale unacknowledged replay of
 * the same item arrives after a cross-device acknowledgment was already recorded.
 */
export function preserveConfirmedNoticeAck(
  existing: AssistantItem | undefined,
  incoming: AssistantItem,
): AssistantItem {
  if (!existing) return incoming;
  const existingAcked = existing.acknowledged === true || existing.notice?.acknowledged === true;
  const incomingAcked = incoming.acknowledged === true || incoming.notice?.acknowledged === true;
  if (!existingAcked || incomingAcked) return incoming;
  const acknowledgedAt = existing.acknowledgedAt ?? existing.notice?.acknowledgedAt;
  const acknowledgedBy = existing.acknowledgedBy ?? existing.notice?.acknowledgedBy;
  const ackPatch = {
    acknowledged: true as const,
    ...(acknowledgedAt !== undefined ? { acknowledgedAt } : {}),
    ...(acknowledgedBy !== undefined ? { acknowledgedBy } : {}),
  };
  return {
    ...incoming,
    ...ackPatch,
    ...(incoming.notice ? { notice: { ...incoming.notice, ...ackPatch } } : {}),
  };
}

/**
 * Detects newly-arrived actionable unread notices carried by a post-hydration `GET /v1/assistant`
 * snapshot (e.g., missed while WebSocket was offline). Cold-boot / post-reset empty hydration
 * (`!prevLoaded || prevItems.length === 0`) returns `undefined` so historical boot never floods badges.
 */
export function collectMissedSnapshotUnreadNotices(
  prevItems: readonly AssistantItem[],
  serverItems: readonly AssistantItem[],
  prevLoaded: boolean,
): AssistantItem[] | undefined {
  if (!prevLoaded || prevItems.length === 0 || serverItems.length === 0) return undefined;
  const prevIds = new Set<string>();
  for (let i = 0; i < prevItems.length; i += 1) prevIds.add(prevItems[i]!.id);
  const added: AssistantItem[] = [];
  for (let i = 0; i < serverItems.length; i += 1) {
    const srv = serverItems[i]!;
    if (!prevIds.has(srv.id) && isActionableUnreadNotice(srv)) added.push(srv);
  }
  return added.length > 0 ? added : undefined;
}

/**
 * Rolls back a failed optimistic incident acknowledgment ONLY for items that were NOT confirmed
 * acknowledged by a newer server WS/snapshot update while the local HTTP request was in flight,
 * preventing late local failures from undoing another device's confirmed ack.
 */
export function rollbackFailedIncidentAckItems(params: {
  currentItems: readonly AssistantItem[];
  priorById: ReadonlyMap<string, AssistantItem>;
  itemMutationSeqById: ReadonlyMap<string, number>;
  seqBeforeAck: number;
  priorAckedUnreadIds: readonly string[];
}): { nextItems: AssistantItem[]; restoredUnreadIds: string[] } {
  const remotelyConfirmedIds = new Set<string>();
  const nextItems = params.currentItems.map((it) => {
    const snap = params.priorById.get(it.id);
    if (!snap) return it;
    const remoteUpdated = (params.itemMutationSeqById.get(it.id) ?? 0) > params.seqBeforeAck;
    if (remoteUpdated && (it.acknowledged === true || it.notice?.acknowledged === true)) {
      remotelyConfirmedIds.add(it.id);
      return it;
    }
    return {
      ...it,
      acknowledged: snap.acknowledged,
      acknowledgedAt: snap.acknowledgedAt,
      acknowledgedBy: snap.acknowledgedBy,
      ...(snap.notice ? { notice: { ...snap.notice } } : {}),
    };
  });
  const restoredUnreadIds = params.priorAckedUnreadIds.filter((id) => !remotelyConfirmedIds.has(id));
  return { nextItems, restoredUnreadIds };
}

/**
 * Propagates a confirmed server acknowledgment on an incoming item across cached items that sit
 * strictly outside Relay's live 120-item broadcast window (`idx < items.length - ASSISTANT_INITIAL_SYNC_LIMIT`)
 * and share the exact same incident key (`notice.incidentKey` / `notice.dedupKey` / `item.incidentKey`).
 *
 * This is the exact client-side dual of Relay's `ASSISTANT_INITIAL_SYNC_LIMIT` broadcast fence:
 * - In-window items (`idx >= windowStart`) receive individual Relay updates and keep item-level semantics.
 * - Out-of-window cached items (`121..200`) whose broadcast Relay suppressed because an in-window
 *   sibling was broadcast are synchronized immediately without historical replay storms.
 */
export function syncIncidentAckAcrossItems(
  items: readonly AssistantItem[],
  incoming: AssistantItem,
  onSyncedId?: (id: string) => void,
): AssistantItem[] {
  const isAcked = incoming.acknowledged === true || incoming.notice?.acknowledged === true;
  if (!isAcked) return items as AssistantItem[];
  const windowStart = Math.max(0, items.length - ASSISTANT_INITIAL_SYNC_LIMIT);
  if (windowStart === 0) return items as AssistantItem[];
  const key = (incoming.notice?.incidentKey ?? incoming.notice?.dedupKey ?? incoming.incidentKey)?.trim();
  if (!key) return items as AssistantItem[];
  const acknowledgedAt = incoming.acknowledgedAt ?? incoming.notice?.acknowledgedAt;
  const acknowledgedBy = incoming.acknowledgedBy ?? incoming.notice?.acknowledgedBy;
  const cutoffTs = Math.max(incoming.ts, acknowledgedAt ?? incoming.ts);
  const ackPatch = {
    acknowledged: true as const,
    ...(acknowledgedAt !== undefined ? { acknowledgedAt } : {}),
    ...(acknowledgedBy !== undefined ? { acknowledgedBy } : {}),
  };
  let changed = false;
  const out = items.map((it, idx) => {
    if (idx >= windowStart || it.id === incoming.id || it.ts > cutoffTs) return it;
    if (it.acknowledged === true && (!it.notice || it.notice.acknowledged === true)) return it;
    const matches = Boolean(
      (it.notice && (it.notice.incidentKey === key || it.notice.dedupKey === key || it.notice.id === key)) ||
        it.incidentKey === key,
    );
    if (!matches) return it;
    changed = true;
    onSyncedId?.(it.id);
    return {
      ...it,
      ...ackPatch,
      ...(it.notice ? { notice: { ...it.notice, ...ackPatch } } : {}),
    };
  });
  return changed ? out : (items as AssistantItem[]);
}
