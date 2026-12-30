/**
 * 450ms Same-Conversation Burst Coalescing & Per-Conversation Serial Lock.
 *
 * Prevents fragmented multi-message bursts in IM channels (WeChat / Feishu / QQ)
 * from colliding into parallel out-of-order LLM turns, while keeping distinct
 * conversations concurrently non-blocking and deduplicating retried external message IDs.
 */
import {
  CHANNEL_COALESCE_MAX_CHARS,
  CHANNEL_COALESCE_MAX_PARTS,
  CHANNEL_COALESCE_MAX_WAIT_MS,
  CHANNEL_COALESCE_WINDOW_MS,
  OUTBOUND_LEDGER_MAX_ENTRIES,
  type AssistantOrigin,
} from "@herdr-pocket/protocol";

export interface CoalesceInboundItem {
  text: string;
  origin: AssistantOrigin;
  /** Optional override for this message's coalesce window (defaults to coalescer window, 450ms). */
  coalesceWindowMs?: number;
  /** Flush immediately when an urgent single message should not wait for trailing fragments. */
  flushImmediately?: boolean;
  /** Authoritative phone partition, including assistant, binding, room and topic. */
  partitionId?: string;
  /** Logical handler identity allowing closures from the same ingress pipeline to coalesce safely. */
  handlerKey?: string;
  /** Sender role aggregated across a coalesced burst (`owner` dominates `system` and `external`). */
  senderRole?: "owner" | "external" | "system";
  /** Mention flag aggregated across a coalesced burst (`true` if any item mentioned the bot). */
  isMentioned?: boolean;
}

export interface CoalescedBatch<T = string> {
  conversationKey: string;
  text: string;
  origin: AssistantOrigin;
  parts: number;
  externalMessageIds: string[];
  /** Aggregated senderRole across all merged items (`owner` if any item is from owner). */
  senderRole?: "owner" | "external" | "system";
  /** True if any merged item explicitly mentioned the assistant. */
  isMentioned?: boolean;
  /** True for non-final waiters in a merged burst so callers never send duplicate replies. */
  coalescedFollower?: boolean;
  result?: T;
}

interface PendingBucket<T> {
  conversationKey: string;
  senderScopeKey: string;
  firstEnqueuedAt: number;
  items: CoalesceInboundItem[];
  dedupKeys: string[];
  timer: ReturnType<typeof setTimeout> | null;
  waiters: Array<{
    resolve: (val: CoalescedBatch<T>) => void;
    reject: (err: unknown) => void;
  }>;
  handler: (batch: CoalescedBatch<T>) => Promise<T>;
  handlerKey?: string;
}

/** Deterministic conversation key scoping serial execution to one channel thread. */
export function buildConversationKey(origin: AssistantOrigin): string {
  const scope = origin.threadId || origin.senderId || origin.sender || "default";
  return `${origin.channel}:${origin.connectorId ?? "default"}:${origin.chatType}:${scope}`;
}

/** Trusted sender isolation key ensuring owner and external speakers NEVER coalesce into one batch. */
function buildSenderScopeKey(item: CoalesceInboundItem): string {
  const role = item.senderRole ?? "external";
  const sid = item.origin.senderId?.trim() || item.origin.sender?.trim() || "";
  return `${role}:${sid}`;
}

export class ChannelIngressCoalescer<T = string> {
  private readonly defaultWindowMs: number;
  private readonly maxWaitMs: number;
  private readonly now: () => number;
  private readonly pending = new Map<string, PendingBucket<T>>();
  private readonly serialQueues = new Map<string, Promise<void>>();
  private readonly inFlightExternalIds = new Set<string>();
  private readonly seenExternalIds = new Map<string, number>();
  private closed = false;

  constructor(opts: { windowMs?: number; maxWaitMs?: number; now?: () => number } = {}) {
    this.defaultWindowMs =
      typeof opts.windowMs === "number" && Number.isFinite(opts.windowMs) && opts.windowMs >= 0
        ? opts.windowMs
        : CHANNEL_COALESCE_WINDOW_MS;
    this.maxWaitMs =
      typeof opts.maxWaitMs === "number" && Number.isFinite(opts.maxWaitMs) && opts.maxWaitMs >= 0
        ? Math.max(this.defaultWindowMs, opts.maxWaitMs)
        : Math.max(this.defaultWindowMs, CHANNEL_COALESCE_MAX_WAIT_MS);
    this.now = opts.now ?? Date.now;
  }

  /**
   * Enqueues one inbound channel message into the 450ms same-conversation burst buffer
   * (bounded by `CHANNEL_COALESCE_MAX_WAIT_MS` to prevent continuous-stream starvation)
   * and executes `handler` strictly serially per conversation key without silently overwriting
   * distinct caller handlers.
   * Returns `null` when `externalMessageId` was already processed (idempotent redelivery dedup).
   */
  enqueue(
    item: CoalesceInboundItem,
    handler: (batch: CoalescedBatch<T>) => Promise<T>,
  ): Promise<CoalescedBatch<T> | null> {
    if (this.closed) return Promise.resolve(null);
    const cleanText = item.text.trim();
    if (!cleanText) return Promise.resolve(null);

    const extId = item.origin.externalMessageId?.trim();
    const dedupKey = extId ? JSON.stringify([item.partitionId ?? buildConversationKey(item.origin), extId]) : undefined;
    if (dedupKey) {
      if (this.seenExternalIds.has(dedupKey) || this.inFlightExternalIds.has(dedupKey)) {
        return Promise.resolve(null);
      }
      this.inFlightExternalIds.add(dedupKey);
    }

    const normalizedItem: CoalesceInboundItem = { ...item, text: cleanText };
    const convKey = item.partitionId ?? buildConversationKey(normalizedItem.origin);
    const senderScopeKey = buildSenderScopeKey(normalizedItem);
    const windowMs =
      normalizedItem.flushImmediately
        ? 0
        : normalizedItem.coalesceWindowMs !== undefined
          ? Math.max(0, normalizedItem.coalesceWindowMs)
          : this.defaultWindowMs;

    return new Promise<CoalescedBatch<T>>((resolve, reject) => {
      const nowMs = this.now();
      let bucket = this.pending.get(convKey);
      // Never silently overwrite a pending bucket's distinct handler OR coalesce distinct senders/roles
      // (prevents privilege escalation when an external speaker and owner post in the same group).
      const sameLogicalHandler =
        bucket !== undefined &&
        bucket.senderScopeKey === senderScopeKey &&
        (bucket.handlerKey !== undefined || normalizedItem.handlerKey !== undefined
          ? bucket.handlerKey === normalizedItem.handlerKey
          : bucket.handler === handler);
      if (bucket && !sameLogicalHandler) {
        this.flushBucket(convKey);
        bucket = undefined;
      }
      if (!bucket) {
        bucket = {
          conversationKey: convKey,
          senderScopeKey,
          firstEnqueuedAt: nowMs,
          items: [],
          dedupKeys: [],
          timer: null,
          waiters: [],
          handler,
          handlerKey: normalizedItem.handlerKey,
        };
        this.pending.set(convKey, bucket);
      }
      bucket.items.push(normalizedItem);
      if (dedupKey) bucket.dedupKeys.push(dedupKey);
      bucket.waiters.push({ resolve, reject });

      const totalChars = bucket.items.reduce((acc, it) => acc + it.text.length, 0);
      const elapsedSinceFirst = Math.max(0, nowMs - bucket.firstEnqueuedAt);
      const remainingMaxWait = Math.max(0, this.maxWaitMs - elapsedSinceFirst);
      const nextDelayMs = Math.min(windowMs, remainingMaxWait);
      const hitCap =
        bucket.items.length >= CHANNEL_COALESCE_MAX_PARTS ||
        totalChars >= CHANNEL_COALESCE_MAX_CHARS ||
        nextDelayMs === 0;

      if (bucket.timer) {
        clearTimeout(bucket.timer);
        bucket.timer = null;
      }

      if (hitCap) {
        this.flushBucket(convKey);
      } else {
        bucket.timer = setTimeout(() => {
          this.flushBucket(convKey);
        }, nextDelayMs);
        bucket.timer.unref?.();
      }
    });
  }

  /** Number of conversations currently holding a serial execution lock or pending coalesce buffer. */
  activeConversationCount(): number {
    return new Set([...this.pending.keys(), ...this.serialQueues.keys()]).size;
  }

  close(): void {
    this.closed = true;
    for (const bucket of this.pending.values()) {
      if (bucket.timer) clearTimeout(bucket.timer);
      for (const dk of bucket.dedupKeys) this.inFlightExternalIds.delete(dk);
      for (const w of bucket.waiters) {
        w.resolve({
          conversationKey: bucket.conversationKey,
          text: "",
          origin: bucket.items[0]!.origin,
          parts: 0,
          externalMessageIds: [],
        });
      }
    }
    this.pending.clear();
    this.inFlightExternalIds.clear();
    this.serialQueues.clear();
  }

  private commitDedupKeys(keys: readonly string[]): void {
    const ts = this.now();
    for (const k of keys) {
      this.inFlightExternalIds.delete(k);
      this.seenExternalIds.set(k, ts);
    }
    while (this.seenExternalIds.size > OUTBOUND_LEDGER_MAX_ENTRIES) {
      const oldest = this.seenExternalIds.keys().next().value;
      if (oldest) this.seenExternalIds.delete(oldest);
      else break;
    }
  }

  private releaseDedupKeys(keys: readonly string[]): void {
    for (const k of keys) this.inFlightExternalIds.delete(k);
  }

  private flushBucket(convKey: string): void {
    const bucket = this.pending.get(convKey);
    if (!bucket) return;
    if (bucket.timer) {
      clearTimeout(bucket.timer);
      bucket.timer = null;
    }
    this.pending.delete(convKey);

    const merged = this.mergeItems(convKey, bucket.items);
    const prev = this.serialQueues.get(convKey) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        if (this.closed) {
          this.releaseDedupKeys(bucket.dedupKeys);
          for (const w of bucket.waiters) w.resolve(merged);
          return;
        }
        try {
          const result = await bucket.handler(merged);
          this.commitDedupKeys(bucket.dedupKeys);
          const lastIdx = bucket.waiters.length - 1;
          for (let i = 0; i < bucket.waiters.length; i += 1) {
            const w = bucket.waiters[i]!;
            if (i === lastIdx) {
              w.resolve({ ...merged, result, coalescedFollower: false });
            } else {
              w.resolve({ ...merged, result: undefined, coalescedFollower: true });
            }
          }
        } catch (err) {
          this.releaseDedupKeys(bucket.dedupKeys);
          for (const w of bucket.waiters) w.reject(err);
        }
      })
      .finally(() => {
        if (this.serialQueues.get(convKey) === next) {
          this.serialQueues.delete(convKey);
        }
      });
    this.serialQueues.set(convKey, next);
  }

  private mergeItems(convKey: string, items: readonly CoalesceInboundItem[]): CoalescedBatch<T> {
    const first = items[0]!;
    const last = items[items.length - 1]!;
    const distinctSenders = new Set(items.map((it) => it.origin.sender || it.origin.senderId || "").filter(Boolean));
    const isMultiSenderGroup = first.origin.chatType === "group" && distinctSenders.size > 1;

    const lines = items.map((it) => {
      if (isMultiSenderGroup && it.origin.sender) {
        return `${it.origin.sender}：${it.text}`;
      }
      return it.text;
    });
    const combinedText = lines.join("\n").slice(0, CHANNEL_COALESCE_MAX_CHARS);

    const urgencySignals = [...new Set(items.flatMap((it) => it.origin.urgencySignals ?? []))];
    const externalMessageIds = items
      .map((it) => it.origin.externalMessageId)
      .filter((id): id is string => Boolean(id));

    const mergedOrigin: AssistantOrigin = {
      ...last.origin,
      ...(first.origin.space ? { space: first.origin.space } : {}),
      ...(externalMessageIds.length > 0 ? { externalMessageId: externalMessageIds[externalMessageIds.length - 1] } : {}),
      ...(urgencySignals.length > 0 ? { urgencySignals } : {}),
    };

    const mergedSenderRole: "owner" | "external" | "system" | undefined = items.some((it) => it.senderRole === "owner")
      ? "owner"
      : items.some((it) => it.senderRole === "system")
        ? "system"
        : items.some((it) => it.senderRole === "external")
          ? "external"
          : undefined;
    const mergedIsMentioned = items.some((it) => it.isMentioned === true)
      ? true
      : items.some((it) => it.isMentioned === false)
        ? false
        : undefined;

    return {
      conversationKey: convKey,
      text: combinedText,
      origin: mergedOrigin,
      parts: items.length,
      externalMessageIds,
      ...(mergedSenderRole !== undefined ? { senderRole: mergedSenderRole } : {}),
      ...(mergedIsMentioned !== undefined ? { isMentioned: mergedIsMentioned } : {}),
    };
  }
}
