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
  /** Logical handler identity allowing closures from the same ingress pipeline to coalesce safely. */
  handlerKey?: string;
}

export interface CoalescedBatch<T = string> {
  conversationKey: string;
  text: string;
  origin: AssistantOrigin;
  parts: number;
  externalMessageIds: string[];
  result?: T;
}

interface PendingBucket<T> {
  conversationKey: string;
  firstEnqueuedAt: number;
  items: CoalesceInboundItem[];
  timer: ReturnType<typeof setTimeout> | null;
  waiters: Array<{
    resolve: (val: CoalescedBatch<T>) => void;
    reject: (err: unknown) => void;
  }>;
  handler: (batch: CoalescedBatch<T>) => Promise<T>;
  handlerKey?: string;
}

/** Deterministic conversation key scoping coalescing & serial locks to one channel thread. */
export function buildConversationKey(origin: AssistantOrigin): string {
  const scope = origin.threadId || origin.senderId || origin.sender || "default";
  return `${origin.channel}:${origin.connectorId ?? "default"}:${origin.chatType}:${scope}`;
}

export class ChannelIngressCoalescer<T = string> {
  private readonly defaultWindowMs: number;
  private readonly maxWaitMs: number;
  private readonly now: () => number;
  private readonly pending = new Map<string, PendingBucket<T>>();
  private readonly serialQueues = new Map<string, Promise<void>>();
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
    if (extId) {
      const dedupKey = `${item.origin.channel}:${item.origin.connectorId ?? ""}:${extId}`;
      if (this.seenExternalIds.has(dedupKey)) {
        return Promise.resolve(null);
      }
      this.seenExternalIds.set(dedupKey, this.now());
      while (this.seenExternalIds.size > OUTBOUND_LEDGER_MAX_ENTRIES) {
        const oldest = this.seenExternalIds.keys().next().value;
        if (oldest) this.seenExternalIds.delete(oldest);
        else break;
      }
    }

    const normalizedItem: CoalesceInboundItem = { ...item, text: cleanText };
    const convKey = buildConversationKey(normalizedItem.origin);
    const windowMs =
      normalizedItem.flushImmediately
        ? 0
        : normalizedItem.coalesceWindowMs !== undefined
          ? Math.max(0, normalizedItem.coalesceWindowMs)
          : this.defaultWindowMs;

    return new Promise<CoalescedBatch<T>>((resolve, reject) => {
      const nowMs = this.now();
      let bucket = this.pending.get(convKey);
      // Never silently overwrite a pending bucket's distinct handler: flush the prior bucket first
      // so both handlers execute in strict serial FIFO order on `convKey`.
      const sameLogicalHandler =
        bucket !== undefined &&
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
          firstEnqueuedAt: nowMs,
          items: [],
          timer: null,
          waiters: [],
          handler,
          handlerKey: normalizedItem.handlerKey,
        };
        this.pending.set(convKey, bucket);
      }
      bucket.items.push(normalizedItem);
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
    this.serialQueues.clear();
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
          for (const w of bucket.waiters) w.resolve(merged);
          return;
        }
        try {
          const result = await bucket.handler(merged);
          const resolved: CoalescedBatch<T> = { ...merged, result };
          for (const w of bucket.waiters) w.resolve(resolved);
        } catch (err) {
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

    return {
      conversationKey: convKey,
      text: combinedText,
      origin: mergedOrigin,
      parts: items.length,
      externalMessageIds,
    };
  }
}
