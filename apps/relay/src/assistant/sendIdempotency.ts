/**
 * Relay-side send-chain ledger for owner assistant turns:
 * - Maps stable `clientMessageId` -> canonical user `AssistantItem.id` for strict idempotency
 *   across lost HTTP ACKs and retries (zero duplicate attachments, bubbles, or LLM turns).
 * - Tracks bounded pending-cancel tombstones when `POST /v1/assistant/stop` arrives ahead of
 *   the matching `POST /v1/assistant/messages`, preventing late messages from starting a ghost LLM run.
 * - Verifies targeted stop matching so a late stop for turn A never aborts newer turn B.
 */
import type { AssistantItem, AssistantStopTarget } from "@herdr-pocket/protocol";

const MAX_DELIVERED_ENTRIES = 512;
const MAX_CANCELLED_ENTRIES = 256;
/** Pending-cancel tombstone window (5 min) covering extreme cellular/proxy request reordering. */
const CANCEL_TOMBSTONE_TTL_MS = 5 * 60 * 1000;

export interface ActiveTurnIdentity {
  draftId?: string;
  userItemId?: string;
  userClientMessageId?: string;
}

export function doesStopTargetMatchTurn(
  target: AssistantStopTarget,
  turn: ActiveTurnIdentity | null | undefined,
): boolean {
  if (!turn) return false;
  if (target.clientMessageId && turn.userClientMessageId) {
    return target.clientMessageId === turn.userClientMessageId;
  }
  if (target.itemId) {
    if (turn.userItemId && target.itemId === turn.userItemId) return true;
    if (turn.draftId && target.itemId === turn.draftId) return true;
  }
  return false;
}

export class AssistantSendLedger {
  private readonly deliveredByClientId = new Map<string, string>();
  private readonly cancelledByClientId = new Map<string, number>();

  hydrate(items: readonly AssistantItem[]): void {
    this.deliveredByClientId.clear();
    for (const item of items) {
      if (item.role === "user" && typeof item.clientMessageId === "string" && item.clientMessageId.trim()) {
        this.recordDelivered(item.clientMessageId, item.id);
      }
    }
  }

  recordDelivered(clientMessageId: string | undefined, itemId: string): void {
    const cid = clientMessageId?.trim();
    if (!cid || !itemId) return;
    this.deliveredByClientId.delete(cid);
    this.deliveredByClientId.set(cid, itemId);
    while (this.deliveredByClientId.size > MAX_DELIVERED_ENTRIES) {
      const oldest = this.deliveredByClientId.keys().next().value;
      if (oldest !== undefined) this.deliveredByClientId.delete(oldest);
      else break;
    }
  }

  findDeliveredItem(clientMessageId: string | undefined, items: readonly AssistantItem[]): AssistantItem | undefined {
    const cid = clientMessageId?.trim();
    if (!cid) return undefined;
    const mappedId = this.deliveredByClientId.get(cid);
    if (mappedId) {
      const hit = items.find((x) => x.id === mappedId && x.role === "user");
      if (hit) return hit;
    }
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const item = items[i]!;
      if (item.role === "user" && item.clientMessageId === cid) {
        this.recordDelivered(cid, item.id);
        return item;
      }
    }
    return undefined;
  }

  hasKnownClientId(clientMessageId: string | undefined, items: readonly AssistantItem[]): boolean {
    return Boolean(this.findDeliveredItem(clientMessageId, items));
  }

  private pruneCancelled(nowMs: number): void {
    for (const [cid, ts] of this.cancelledByClientId) {
      if (nowMs - ts > CANCEL_TOMBSTONE_TTL_MS) this.cancelledByClientId.delete(cid);
    }
  }

  markCancelled(clientMessageId: string, nowMs: number): void {
    const cid = clientMessageId.trim();
    if (!cid) return;
    this.pruneCancelled(nowMs);
    this.cancelledByClientId.delete(cid);
    this.cancelledByClientId.set(cid, nowMs);
    while (this.cancelledByClientId.size > MAX_CANCELLED_ENTRIES) {
      const oldest = this.cancelledByClientId.keys().next().value;
      if (oldest !== undefined) this.cancelledByClientId.delete(oldest);
      else break;
    }
  }

  consumeCancelled(clientMessageId: string | undefined, nowMs: number): boolean {
    const cid = clientMessageId?.trim();
    if (!cid) return false;
    this.pruneCancelled(nowMs);
    const ts = this.cancelledByClientId.get(cid);
    if (ts === undefined) return false;
    this.cancelledByClientId.delete(cid);
    return true;
  }

  clear(): void {
    this.deliveredByClientId.clear();
    this.cancelledByClientId.clear();
  }
}

export type TargetedStopResolution =
  | { action: "proceed" }
  | { action: "cancel_queued" }
  | { action: "return"; response: import("@herdr-pocket/protocol").AssistantStopResponse };

/** Resolves a scoped stop request against active, queued, mailbox, or not-yet-arrived sends. */
export function resolveTargetedStop(opts: {
  target?: AssistantStopTarget;
  active: ActiveTurnIdentity | null | undefined;
  queued: boolean;
  queuedIdentity: ActiveTurnIdentity | null | undefined;
  items: readonly AssistantItem[];
  ledger: AssistantSendLedger;
  nowMs: number;
  cancelQueuedByClientId: (clientMessageId: string) => boolean;
}): TargetedStopResolution {
  const { target, active, queued, queuedIdentity, items, ledger, nowMs, cancelQueuedByClientId } = opts;
  if (!target || (!target.clientMessageId && !target.itemId)) return { action: "proceed" };
  const activeMatches = doesStopTargetMatchTurn(target, active);
  const queuedMatches = queued && doesStopTargetMatchTurn(target, queuedIdentity);
  if (activeMatches) return { action: "proceed" };
  if (queuedMatches) return { action: "cancel_queued" };
  if (target.clientMessageId && cancelQueuedByClientId(target.clientMessageId)) {
    return { action: "return", response: { stopped: true, hadActiveTurn: false, matched: true } };
  }
  if (target.clientMessageId && !ledger.hasKnownClientId(target.clientMessageId, items)) {
    ledger.markCancelled(target.clientMessageId, nowMs);
    return { action: "return", response: { stopped: true, hadActiveTurn: false, pendingCancel: true } };
  }
  return { action: "return", response: { stopped: false, hadActiveTurn: Boolean(active), stale: true } };
}
