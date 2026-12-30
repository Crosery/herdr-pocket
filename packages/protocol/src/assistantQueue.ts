/**
 * Shared protocol types and bounded operational limits for the Personal Assistant
 * non-destructive multi-channel turn mailbox (`GET/POST /v1/assistant/queue`).
 */

export type AssistantBusyMessageMode = "steer" | "queue";

export type AssistantMailboxChannel =
  | "main"
  | `im:${string}`
  | `goal:${string}`
  | `routine:${string}`;

export type AssistantMailboxItemStatus = "queued" | "in_flight" | "done" | "cancelled";

export type AssistantMailboxQueueAction =
  | "enqueue"
  | "edit"
  | "reorder"
  | "remove"
  | "pause"
  | "resume"
  | "steer_now";

/** Bounded limits preventing queue HTTP/SQLite DoS and magic-number drift across packages. */
export const ASSISTANT_QUEUE_LIMITS = {
  /** Maximum HTTP JSON body bytes accepted by `POST /v1/assistant/queue` (64 KiB). */
  maxBodyBytes: 64 * 1024,
  /** Maximum UTF-8 serialized JSON size for optional `meta` payloads (8 KiB). */
  maxMetaBytes: 8 * 1024,
  /** Maximum characters per user message body (single source of truth across Relay/Desktop/Mobile; 16k CJK chars = 48 KiB UTF-8 + 8 KiB meta fits inside 64 KiB queue cap without truncating normal owner prompts). */
  maxTextChars: 16_000,
  /** Maximum channel identifier length. */
  maxChannelLen: 128,
  /** Maximum `saveHash` idempotency key length. */
  maxSaveHashLen: 256,
  /** Global cap on distinct active mailbox channels. */
  maxChannels: 64,
  /** Maximum queued items permitted in a single channel. */
  maxQueuedPerChannel: 500,
  /** Global cap on queued items across all channels. */
  maxTotalQueued: 2_000,
  /** Maximum retained terminal (`done` / `cancelled`) history rows per channel. */
  maxHistoryPerChannel: 200,
  /** Maximum ID entries accepted in a single `reorder` request. */
  maxReorderIds: 500,
  /** Default and maximum row count for `GET /v1/assistant/queue`. */
  defaultListLimit: 100,
  maxListLimit: 200,
  /** Crash-safe edit lock TTL: 10 minutes before abandoned editor locks auto-release. */
  editLockTtlMs: 10 * 60 * 1000,
} as const;
