export interface OutgoingSendLike {
  id: string;
  text: string;
  attachedCount: number;
  uploadedPaths?: string[];
  attachmentPlaceholders?: Array<string | undefined>;
  deliveredText?: string;
  attachedNames?: string[];
  harness?: string;
  /** Snapshot of persisted user row IDs already present before this send was created (prevents historical false-matches). */
  seenUserRowIds?: readonly string[];
  /**
   * Snapshot of ALL persisted timeline row IDs already present when this send was created
   * (including explicit `[]` when the timeline was empty). Serves as a clock-skew-proof positional
   * fence (`-600s` to `+600s`) for both echo dedup and live-step interleaving.
   */
  baselineRowIds?: readonly string[];
  /** Host's exact wall clock (`Date.now()`) returned by `terminal.send` immediately before PTY injection. */
  hostTs?: number;
  /** Latest known Uniflo event ID on the host immediately before PTY injection. */
  baselineEventId?: string;
  /** Latest known monotonic numeric Uniflo `pos` on the host immediately before PTY injection. */
  baselinePos?: number;
  /** Uniflo session key bound on the host immediately before PTY injection. */
  sessionKey?: string;
  /** Delivery mode chosen at send time (`"steer"` = mid-turn soft steer without interrupting the active turn). */
  delivery?: "auto" | "steer" | "interrupt";
  ts: number; sentAt?: number;
  state: "sending" | "sent" | "queued_terminal" | "failed";
}

export type TextSpan = readonly [number, number];

export interface ReconcileOutgoingResult<T extends OutgoingSendLike> {
  unmatched: T[];
  matchedIds: string[];
  expiredIds: string[]; matchedRowIdx?: ReadonlyMap<string, number>;
  /** Persisted user row IDs already matched 1:1 to a send in this pass (prevents double-claiming on intentional repeats). */
  claimedRowIds?: string[];
  /** Per-row claimed normalized character spans for partially or coalesced-claimed persisted user rows. */
  claimedSpansByRow?: Record<string, TextSpan[]>;
  awaitingReply: boolean;
}
