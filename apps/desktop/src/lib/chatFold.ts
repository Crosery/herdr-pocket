import {
  appendPeer, type PeerRow, canCoalesceFinalDuplicateAssistant, compareConvEvents, FINAL_ASSISTANT_DUP_WINDOW_MS,
  formatModelSwitchSummary, isAskQuestionResultOutput, isAsyncUserVisibleMessageToolName, isCommandErrorOutput,
  isConfirmedUserVisibleMessageResult, isDismissedCommandOutput, isInteractiveQuestionToolName, isOtherProgram,
  isQuestionToolName, isUserVisibleMessageToolName, mergeAdjacentSplitCommandLabel, normalizeAssistantDedupText,
  parseAskQuestionInput, parseHcPeerEnvelope, parseLocalCommandOutputTag, parseModelSwitchEvent,
  parsePeerProtocolEnvelope, parseSlashCommandTag, parseStructuredUserBlock, resolveHcSenderAgentKey,
  resolveUserMessageCopyText, resolveUserVisibleToolPromotions, sanitizeAntigravityUserMessageText, splitFiles, summarizeAskQuestionInput,
  summarizeUserVisibleMessageToolInput, unwrapPastedContent,
  CHAT_DELIVERABLE_EVENT_SUBTYPE, parseChatDeliverableEvent, type ChatDeliverableItem,
  type ChatDisplayMode, type ConvEvent, type PromotedToolMessageMeta,
} from "@herdr-pocket/protocol";

export type ToolCallEvent = Extract<ConvEvent, { kind: "tool_call" }>;
export type ToolResultEvent = Extract<ConvEvent, { kind: "tool_result" }>;

export type ToolCategory = "read" | "edit" | "run" | "search" | "web" | "agent" | "other";

export interface ToolStep {
  id: string;
  callId: string;
  name: string;
  session?: string;
  category: ToolCategory;
  input: unknown;
  summary: string;
  result?: ToolResultEvent;
  ts: number;
  running: boolean;
  isError: boolean;
}

export interface ToolSeriesChip {
  name: string;
  category: ToolCategory;
  count: number;
  running: boolean;
  error: boolean;
}

export type TurnEntry =
  | { kind: "thinking"; id: string; text: string; ts: number; streaming?: boolean }
  | { kind: "tool"; id: string; step: ToolStep; ts: number }
  | { kind: "note"; id: string; summary: string; text: string; ts: number };

export type ChatRow =
  | (PeerRow & { kind: "peer" })
  | {
      kind: "user";
      id: string;
      /** What the person reads: harness paste tags (`<pasted_content …>`) removed. */
      text: string;
      ts: number;
      pos?: string;
      injected?: string;
      attachedLines: string[];
      attachedCount: number;
      /** Verbatim text to copy when the user clicks "复制消息" (only authoritative attachments stripped). */
      copyText?: string;
      /** The transcript copy as the agent got it, when it differs from `text`: matching optimistic sends needs the paste boundaries. */
      matchText?: string;
    }
  | { kind: "assistant"; id: string; text: string; ts: number; pos?: string; partial?: boolean; streaming?: boolean; model?: string; projectedTool?: PromotedToolMessageMeta }
  | { kind: "thinking"; id: string; text: string; ts: number; pos?: string; defaultOpen?: boolean; streaming?: boolean }
  | { kind: "system"; id: string; summary: string; text: string; ts: number; pos?: string }
  | {
      kind: "command_result";
      id: string;
      command: string;
      text: string;
      isError: boolean;
      panelState?: "none" | "closed" | "interactive_open";
      ts: number;
      pos?: string;
    }
  | { kind: "compact_notice"; id: string; summary: string; text: string; ts: number; pos?: string }
  | { kind: "session_reset"; id: string; summary: string; command?: string; ts: number; pos?: string }
  | { kind: "model_switch"; id: string; label: string; model?: string; thinking?: string; ts: number; pos?: string }
  | { kind: "deliverable"; id: string; item: ChatDeliverableItem; ts: number; pos?: string }
  | { kind: "tool"; id: string; ts: number; pos?: string; step: ToolStep }
  | {
      kind: "activity_group";
      id: string;
      ts: number;
      endTs: number;
      pos?: string;
      endPos?: string;
      tools: ToolStep[];
      thoughts: string[];
      notes: Array<{ summary: string; text: string }>;
      entries: TurnEntry[];
      latestThought?: string;
      running: boolean;
      streamingThinking?: boolean;
      failedCount: number;
      headline: string;
      detailLine: string;
      activeStep?: ToolStep;
      series: ToolSeriesChip[];
      defaultOpen?: boolean;
      hasFollowingAssistant?: boolean;
    }
  | { kind: "turn_end"; id: string; ts: number; pos?: string };

export const KEEP_EVENTS = 4000;
export const MAX_PAGINATED_EVENTS = 20_000;

function sameToolInput(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return JSON.stringify(a) === JSON.stringify(b);
    }
    return true;
  }
  const oa = a as Record<string, unknown>;
  const ob = b as Record<string, unknown>;
  const keysA = Object.keys(oa);
  const keysB = Object.keys(ob);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const k = keysA[i]!;
    if (!Object.prototype.hasOwnProperty.call(ob, k)) return false;
    const va = oa[k];
    const vb = ob[k];
    if (va !== vb) {
      if (typeof va !== "object" || typeof vb !== "object" || va === null || vb === null) return false;
      return JSON.stringify(a) === JSON.stringify(b);
    }
  }
  return true;
}

function sameEvent(a: ConvEvent, b: ConvEvent): boolean {
  if (a === b) return true;
  if (
    a.id !== b.id ||
    a.session !== b.session ||
    a.kind !== b.kind ||
    a.ts !== b.ts ||
    a.pos !== b.pos ||
    a.partial !== b.partial ||
    a.truncated !== b.truncated
  ) {
    return false;
  }
  switch (a.kind) {
    case "user_message":
      return b.kind === "user_message" && a.text === b.text && a.injected === b.injected && a.synthetic === b.synthetic;
    case "assistant_message":
      return b.kind === "assistant_message" && a.text === b.text && a.model === b.model;
    case "reasoning":
      return b.kind === "reasoning" && a.text === b.text;
    case "system":
      return b.kind === "system" && a.subtype === b.subtype && a.peer?.id === b.peer?.id && a.text === b.text && a.summary === b.summary;
    case "tool_call":
      return b.kind === "tool_call" && a.name === b.name && a.call_id === b.call_id && sameToolInput(a.input, b.input);
    case "tool_result":
      return (
        b.kind === "tool_result" &&
        a.call_id === b.call_id &&
        a.name === b.name &&
        a.is_error === b.is_error &&
        a.output === b.output
      );
    case "turn_end":
      return b.kind === "turn_end" && a.reason === b.reason;
    case "usage":
      return (
        b.kind === "usage" &&
        a.input === b.input &&
        a.output === b.output &&
        a.cost_usd === b.cost_usd &&
        a.model === b.model
      );
    default:
      return true;
  }
}

function compareConvEventsSafe(a: ConvEvent, b: ConvEvent): number {
  const aPos = a.pos as unknown;
  const bPos = b.pos as unknown;
  if ((aPos !== undefined && typeof aPos !== "string") || (bPos !== undefined && typeof bPos !== "string")) {
    const na = aPos !== undefined && typeof aPos !== "string" ? ({ ...a, pos: String(aPos) } as ConvEvent) : a;
    const nb = bPos !== undefined && typeof bPos !== "string" ? ({ ...b, pos: String(bPos) } as ConvEvent) : b;
    return compareConvEvents(na, nb);
  }
  return compareConvEvents(a, b);
}

/** Within one owner only. A final can replace its provisional text (including
 * redaction); a late partial can never undo a final or shorten a known prefix. */
function advancesEvent(old: ConvEvent, next: ConvEvent): boolean {
  if (sameEvent(old, next)) return false;
  if (old.kind !== next.kind || old.session !== next.session) return true;
  if (Boolean(old.partial) !== Boolean(next.partial)) return !next.partial;
  if ("text" in old && "text" in next && typeof old.text === "string" && typeof next.text === "string") {
    if (old.text.length > next.text.length && old.text.startsWith(next.text) &&
      (next.partial || next.truncated || next.ts <= old.ts)) return false;
    if (next.text.length > old.text.length && next.text.startsWith(old.text)) return true;
  }
  return compareConvEventsSafe(next, old) >= 0;
}


/**
 * Merges incoming events into `prev` by `id` in conversation order.
 * Returns `prev` unchanged when nothing was added or modified to avoid redundant React re-renders.
 * Uses an O(1) tail-update / fast-append path for small streaming batches and preserves explicitly
 * paginated history beyond `KEEP_EVENTS` up to `MAX_PAGINATED_EVENTS`.
 */
export function mergeConvEvents(
  prev: ConvEvent[],
  add: ConvEvent[],
  opts?: { maxEvents?: number },
): ConvEvent[] {
  if (!add.length) return prev;
  const effectiveCap =
    opts?.maxEvents !== undefined
      ? Math.min(MAX_PAGINATED_EVENTS, Math.max(KEEP_EVENTS, opts.maxEvents))
      : prev.length > KEEP_EVENTS
        ? Math.min(MAX_PAGINATED_EVENTS, prev.length + add.length)
        : KEEP_EVENTS;

  // O(1) tail-update & fast-append path for streaming batches (avoids O(N log N) Map + sort every 16ms).
  if (prev.length > 0 && add.length <= 16) {
    let out: ConvEvent[] | null = null;
    let fastOk = true;
    for (let aIdx = 0; aIdx < add.length; aIdx += 1) {
      const e = add[aIdx]!;
      const arr = out ?? prev;
      const tailLen = arr.length;
      // Search backward from tail: hits in 1 step for streaming updates to the latest event.
      let foundIdx = -1;
      for (let i = tailLen - 1; i >= 0; i -= 1) {
        if (arr[i]!.id === e.id) {
          foundIdx = i;
          break;
        }
      }
      if (foundIdx >= 0) {
        const cur = arr[foundIdx]!;
        if (!advancesEvent(cur, e)) continue;
        const okBefore = foundIdx === 0 || compareConvEventsSafe(arr[foundIdx - 1]!, e) <= 0;
        const okAfter = foundIdx === tailLen - 1 || compareConvEventsSafe(e, arr[foundIdx + 1]!) <= 0;
        if (!okBefore || !okAfter) {
          fastOk = false;
          break;
        }
        if (!out) out = prev.slice();
        out[foundIdx] = e;
      } else {
        const last = arr[tailLen - 1]!;
        if (compareConvEventsSafe(last, e) <= 0) {
          if (!out) out = prev.slice();
          out.push(e);
        } else {
          fastOk = false;
          break;
        }
      }
    }
    if (fastOk) {
      if (!out) return prev;
      return out.length > effectiveCap ? out.slice(out.length - effectiveCap) : out;
    }
  }

  // Fast O(N) disjoint monotonic prepend path (used by upward history pagination):
  // avoids O(N log N) Map + sort on every 200-event scroll-up page and preserves `prev` element refs.
  if (prev.length > 0 && add.length > 0 && compareConvEventsSafe(add[add.length - 1]!, prev[0]!) < 0) {
    let addSorted = true;
    const addIds = new Set<string>();
    addIds.add(add[0]!.id);
    for (let i = 1; i < add.length; i += 1) {
      const cur = add[i]!;
      if (addIds.has(cur.id) || compareConvEventsSafe(add[i - 1]!, cur) > 0) {
        addSorted = false;
        break;
      }
      addIds.add(cur.id);
    }
    if (addSorted) {
      let disjoint = true;
      for (let i = 0; i < prev.length; i += 1) {
        if (addIds.has(prev[i]!.id)) {
          disjoint = false;
          break;
        }
      }
      if (disjoint) {
        const combined = [...add, ...prev];
        return combined.length > effectiveCap ? combined.slice(combined.length - effectiveCap) : combined;
      }
    }
  }

  const byId = new Map<string, ConvEvent>();
  for (const e of prev) byId.set(e.id, e);
  let changed = false;
  for (const e of add) {
    const cur = byId.get(e.id);
    if (!cur || advancesEvent(cur, e)) {
      byId.set(e.id, e);
      changed = true;
    }
  }
  if (!changed) return prev;
  const sorted = [...byId.values()].sort(compareConvEventsSafe);
  return sorted.length > effectiveCap ? sorted.slice(sorted.length - effectiveCap) : sorted;
}

/**
 * Fast O(N) structural equivalence check between two ordered `ConvEvent` arrays.
 * Used to skip redundant React `setEventsState` replacements (and downstream `foldConvEvents` /
 * `ChatTimeline` / scroll-anchor re-renders) when an SWR revalidation or tab-return catch-up
 * returns the exact same event stream already painted on screen.
 */
export function areConvEventListsEquivalent(
  a: readonly ConvEvent[],
  b: readonly ConvEvent[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!sameEvent(a[i]!, b[i]!)) return false;
  }
  return true;
}

export interface SessionOwner {
  agentKey: string;
  sessionKey: string | null;
  /** What ran in the terminal (`agentProgram`): last known value, absent while unknown. */
  program?: string;
}

export interface SessionTrackTransition {
  /** Tracks last known agent+session without erasing a known sessionKey on transient `undefined`. */
  nextTrack: SessionOwner;
  /** Owner of the currently displayed `events` buffer after applying this transition. */
  nextOwner: SessionOwner;
  /** True when the agent changed or switched to a different non-empty sessionKey. */
  switched: boolean;
}

function normalizeSessionKey(key?: string | null): string | null {
  const trimmed = typeof key === "string" ? key.trim() : "";
  return trimmed || null;
}

/**
 * Reconciles `agent.key` / `agent.sessionKey` transitions for Chat UI ownership.
 * For the same agent, a transient `undefined` / empty `agent.sessionKey` (during `/new`, `/clear`,
 * hostd restart, or Uniflo refresh) preserves the previously known non-empty sessionKey so the
 * subsequent new sessionKey is always detected as a switch and never merged with old events.
 *
 * That keeping applies to the same program only. When the terminal runs another program (`program`,
 * from `agentProgram`: agy quit and codex started, or the agent quit to the shell), the chat follows
 * the terminal: the new program's session, or an empty view until it is found, never the old one.
 */
export function resolveSessionTrackTransition(
  prevTrack: SessionOwner,
  prevOwner: SessionOwner,
  agentKey: string,
  agentSessionKey?: string | null,
  program?: string | null,
): SessionTrackTransition {
  const incoming = normalizeSessionKey(agentSessionKey);
  const prog = program || undefined;
  const withProgram = (o: SessionOwner, p: string | undefined): SessionOwner => (p ? { ...o, program: p } : o);
  if (prevTrack.agentKey !== agentKey || prevOwner.agentKey !== agentKey) {
    const next = withProgram({ agentKey, sessionKey: incoming }, prog);
    return { nextTrack: next, nextOwner: next, switched: true };
  }
  const prevTrackKey = normalizeSessionKey(prevTrack.sessionKey);
  const prevOwnerKey = normalizeSessionKey(prevOwner.sessionKey);
  const hadSession = prevTrackKey !== null || prevOwnerKey !== null;
  if (isOtherProgram(prevTrack.program, prog)) {
    const next = withProgram({ agentKey, sessionKey: incoming }, prog);
    // The same conversation carried over (a resumed program): nothing to clear.
    return { nextTrack: next, nextOwner: next, switched: incoming === null || incoming !== prevOwnerKey };
  }
  // Explicit `null` signals an explicitly cleared/ended/crashed session (distinct from transient `undefined`).
  if (agentSessionKey === null) {
    const next = withProgram({ agentKey, sessionKey: null }, prog ?? prevTrack.program);
    return { nextTrack: next, nextOwner: next, switched: hadSession };
  }
  // Bare shell with no active session (including cold bare-shell transition or crashed-to-shell `exitedToShell`).
  if (prog === "shell" && !incoming) {
    const next = withProgram({ agentKey, sessionKey: null }, "shell");
    return { nextTrack: next, nextOwner: next, switched: hadSession };
  }
  // Previously running agent PID (`pid:*`) vanished (`program === null`) and sessionKey is missing (crash/exit).
  if (
    !incoming &&
    program === null &&
    typeof prevTrack.program === "string" &&
    prevTrack.program.startsWith("pid:")
  ) {
    const next: SessionOwner = { agentKey, sessionKey: null };
    return { nextTrack: next, nextOwner: next, switched: hadSession };
  }
  const keepProg = prog ?? prevTrack.program;
  if (!incoming) {
    return {
      nextTrack: withProgram({ agentKey, sessionKey: prevTrackKey ?? prevOwnerKey }, keepProg),
      nextOwner: withProgram({ agentKey, sessionKey: prevOwnerKey ?? prevTrackKey }, keepProg),
      switched: false,
    };
  }
  const switched =
    (prevOwnerKey !== null && prevOwnerKey !== incoming) ||
    (prevTrackKey !== null && prevTrackKey !== incoming);
  const next = withProgram({ agentKey, sessionKey: incoming }, keepProg);
  return { nextTrack: next, nextOwner: next, switched };
}

export type SessionEventsBatchKind = "initial" | "reopened" | "poll" | "recovery" | "older";

export interface ReconcileSessionEventsInput {
  kind: SessionEventsBatchKind;
  prevEvents: ConvEvent[];
  owner: SessionOwner;
  /** Current tracked agent+session (checked for stale `older` responses). */
  track?: SessionOwner;
  requestAgentKey: string;
  requestSessionKey?: string | null;
  responseSessionKey?: string | null;
  responseEvents: ConvEvent[];
  more?: boolean;
  nextBefore?: string | null;
  beforeCursor?: string | null;
  /** Forces full replacement (e.g. initial page load immediately following a session switch). */
  forceReplace?: boolean;
}

export interface ReconcileSessionEventsResult {
  action: "discard" | "replace" | "merge";
  events: ConvEvent[];
  nextOwner: SessionOwner;
  /** True when `responseSessionKey` belonged to a different session than `owner.sessionKey`. */
  sessionChanged: boolean;
  /** Updated `olderCursor` when applicable (`undefined` leaves existing cursor unchanged). */
  olderCursor?: string | null;
}

/**
 * Pure state reconciliation for `session.events` RPC responses across initial load,
 * stream reopen, polling, visibility recovery, and load-older pagination.
 * Guarantees two different sessions' events are NEVER merged (e.g. a new session with lower
 * byte-offset `pos` sorting above a previous session's high `pos`).
 */
export function reconcileSessionEventsBatch(
  input: ReconcileSessionEventsInput,
): ReconcileSessionEventsResult {
  const {
    kind,
    prevEvents,
    owner,
    track,
    requestAgentKey,
    responseEvents,
    more,
    nextBefore,
    beforeCursor,
    forceReplace,
  } = input;

  if (owner.agentKey !== requestAgentKey || (track && track.agentKey !== requestAgentKey)) {
    return { action: "discard", events: prevEvents, nextOwner: owner, sessionChanged: false };
  }

  const ownerKey = normalizeSessionKey(owner.sessionKey);
  const trackKey = track ? normalizeSessionKey(track.sessionKey) : ownerKey;
  const reqKey = normalizeSessionKey(input.requestSessionKey);
  const resKey = normalizeSessionKey(input.responseSessionKey);

  if (kind === "older") {
    if (
      ownerKey === null ||
      trackKey === null ||
      (reqKey !== null && (reqKey !== ownerKey || reqKey !== trackKey)) ||
      (resKey !== null && resKey !== ownerKey) ||
      (resKey !== null && reqKey !== null && resKey !== reqKey)
    ) {
      return { action: "discard", events: prevEvents, nextOwner: owner, sessionChanged: false };
    }
    const nextOwner: SessionOwner = { agentKey: owner.agentKey, sessionKey: resKey ?? ownerKey };
    const merged = mergeConvEvents(prevEvents, responseEvents, {
      maxEvents: Math.min(MAX_PAGINATED_EVENTS, Math.max(KEEP_EVENTS, prevEvents.length + responseEvents.length)),
    });
    const hitCap = merged.length >= MAX_PAGINATED_EVENTS;
    // Keep advancing through filtered pure-noise pages (`responseEvents.length === 0`) as long as
    // `more` is true and `nextBefore` strictly moved past `beforeCursor`.
    const nextCursor =
      hitCap || !more || !nextBefore || nextBefore === beforeCursor
        ? null
        : nextBefore;
    return {
      action: "merge",
      events: merged,
      nextOwner,
      sessionChanged: false,
      olderCursor: nextCursor,
    };
  }

  // 1. Session was cleared/ended (`ownerKey === null`) while a request for a specific prior session was in flight:
  //    never let that stale response (or an unkeyed response) resurrect the cleared session.
  if (ownerKey === null && reqKey !== null && (resKey === null || resKey === reqKey)) {
    return { action: "discard", events: prevEvents, nextOwner: owner, sessionChanged: false };
  }

  // 2. Owner already moved to a known session (`ownerKey !== null`) different from what this request asked for
  //    (cold `reqKey === null`, old `S1`, multi-hop `S1 -> S2` vs `S3`, or unkeyed `resKey === null`):
  //    discard unless the response actually matches the current `ownerKey`.
  if (ownerKey !== null && reqKey !== ownerKey && resKey !== ownerKey) {
    return { action: "discard", events: prevEvents, nextOwner: owner, sessionChanged: false };
  }

  const sessionChanged = resKey !== null && ownerKey !== null && resKey !== ownerKey;
  const nextOwner: SessionOwner = { agentKey: owner.agentKey, sessionKey: resKey ?? ownerKey };

  if (sessionChanged || forceReplace) {
    const replaced = responseEvents.length ? mergeConvEvents([], responseEvents) : [];
    const olderCursor = more ? (nextBefore ?? null) : null;
    return {
      action: "replace",
      events: replaced,
      nextOwner,
      sessionChanged,
      olderCursor,
    };
  }

  const olderCursor = kind === "initial" ? (more ? (nextBefore ?? null) : null) : undefined;
  return {
    action: "merge",
    events: mergeConvEvents(prevEvents, responseEvents),
    nextOwner,
    sessionChanged: false,
    ...(olderCursor !== undefined ? { olderCursor } : {}),
  };
}

export interface BufferedEventMerger {
  onInitialPage: (
    events: ConvEvent[],
    options?: { replace?: boolean; sessionKey?: string | null; clearBoundaryTs?: number },
  ) => void;
  onInitialReady: () => void;
  onStreamEvent: (ev: ConvEvent) => void;
  reset: () => void;
  dispose: () => void;
}

/**
 * Coordinates initial paged `session.events` fetch with live SSE `session` stream frames:
 * holds early stream frames until the initial page lands (or `fallbackMs` elapses) and
 * coalesces rapid live bursts into 16ms batches to prevent slice artifacts and re-render storms.
 */
export function createBufferedEventMerger(
  applyMerge: (events: ConvEvent[], options?: { replace?: boolean }) => void,
  fallbackMs = 1500,
): BufferedEventMerger {
  let pageReady = false;
  let disposed = false;
  let prePageBuffer: ConvEvent[] = [];
  let liveBatch: ConvEvent[] = [];
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let lastFlushAt = 0;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    fallbackTimer = null;
    if (!disposed) onInitialReady();
  }, fallbackMs);

  const clearFallback = () => {
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
  };

  const reset = () => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    prePageBuffer = [];
    liveBatch = [];
  };

  const onInitialPage = (
    events: ConvEvent[],
    options?: { replace?: boolean; sessionKey?: string | null; clearBoundaryTs?: number },
  ) => {
    if (disposed) return;
    clearFallback();
    pageReady = true;
    const buffered = prePageBuffer;
    prePageBuffer = [];
    if (options?.replace) {
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      const pendingLive = liveBatch;
      liveBatch = [];
      const queued =
        buffered.length && pendingLive.length
          ? [...buffered, ...pendingLive]
          : buffered.length
            ? buffered
            : pendingLive;
      if (!queued.length) {
        applyMerge(events, options);
        return;
      }
      const pageSession =
        normalizeSessionKey(options.sessionKey) ??
        events.reduce<string | null>((acc, ev) => acc ?? normalizeSessionKey(ev.session), null);
      if (!pageSession) {
        // Empty replacement without an explicit session key: cleanly drop all pre-switch frames.
        applyMerge(events, options);
        return;
      }
      const clearBoundaryTs =
        typeof options.clearBoundaryTs === "number" &&
        Number.isFinite(options.clearBoundaryTs) &&
        options.clearBoundaryTs > 0
          ? options.clearBoundaryTs
          : 0;
      const latestById = new Map<string, ConvEvent>();
      for (const ev of events) latestById.set(ev.id, ev);
      const preserved: ConvEvent[] = [];
      for (const ev of queued) {
        if (normalizeSessionKey(ev.session) !== pageSession) continue;
        if (clearBoundaryTs > 0 && ev.ts > 0 && ev.ts <= clearBoundaryTs) continue;
        const existing = latestById.get(ev.id);
        if (!existing || advancesEvent(existing, ev)) {
          latestById.set(ev.id, ev);
          preserved.push(ev);
        }
      }
      // Preserve same-session live frames absent from or fresher than the replacement page,
      // while discarding frames from any other session (or older than an explicit clear boundary).
      const combined = preserved.length ? [...events, ...preserved] : events;
      applyMerge(combined, options);
      return;
    }
    const combined = buffered.length ? [...events, ...buffered] : events;
    applyMerge(combined, options);
  };

  const onInitialReady = () => {
    if (disposed || pageReady) return;
    clearFallback();
    pageReady = true;
    if (prePageBuffer.length) {
      const combined = prePageBuffer;
      prePageBuffer = [];
      applyMerge(combined);
    }
  };

  const onStreamEvent = (ev: ConvEvent) => {
    if (disposed) return;
    if (!pageReady) {
      prePageBuffer.push(ev);
      return;
    }
    liveBatch.push(ev);
    if (flushTimer === null) {
      const delay = Date.now() - lastFlushAt < 24 ? 16 : 0;
      flushTimer = setTimeout(() => {
        flushTimer = null;
        if (disposed || !liveBatch.length) return;
        const batch = liveBatch;
        liveBatch = [];
        lastFlushAt = Date.now();
        applyMerge(batch);
      }, delay);
    }
  };

  const dispose = () => {
    disposed = true;
    clearFallback();
    reset();
  };

  return { onInitialPage, onInitialReady, onStreamEvent, reset, dispose };
}

/** Classifies a tool name from any harness (all 33 Uniflo harnesses, Claude Code, Codex, Gemini, MiniMax/mcode, MiMo, DSH, OMP, Pocket). */
export function toolCategory(name: string | undefined | null): ToolCategory {
  const n = (typeof name === "string" ? name : "").trim().toLowerCase();
  if (/^(read|readfile|read_file|read_files|view_file|view_file_outline|view_code_item|list_dir|list_files|ls|find_by_name|files\.read|files\.list|cat|get_skill|get_skill_file)$/.test(n)) {
    return "read";
  }
  if (/^(edit|edit_file|edit_files|write|writefile|write_file|multiedit|multi_edit|apply_patch|apply_diff|patch_file|replace_file_content|multi_replace_file_content|create_file|notebook_edit)$/.test(n)) {
    return "edit";
  }
  if (/^(bash|ops_bash|shell|shell_command|run_shell|exec|exec_command|execute_command|run_command|command|command_status|send_command_input|terminal|python_repl|eval|task_output|taskoutput|job_output)$/.test(n)) {
    return "run";
  }
  if (/^(grep|grep_files|glob|glob_files|search|search_files|search_tools|codebase_search|grep_search|ripgrep|rg|find|find_files)$/.test(n)) {
    return "search";
  }
  if (/^(webfetch|web_fetch|websearch|web_search|search_web|read_url_content|fetch|mcp_browser|browser_use|open_url)$/.test(n)) {
    return "web";
  }
  if (/^(task|agent|invoke_subagent|send_message|spawn_agent|subagent|taskcreate|task_create|taskupdate|task_update|taskget|task_get|tasklist|task_list|taskstop|task_stop|todowrite|todo_write|todo|update_steps|manage_task|workflow|team_task_list|team_task_update|team_task_get)$/.test(n)) {
    return "agent";
  }
  return "other";
}

function clipChars(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  const arr = [...clean];
  return arr.length > max ? `${arr.slice(0, max - 1).join("")}…` : clean;
}

function cleanPathStr(raw: string): string {
  return raw
    .trim()
    .replace(/^[<("'`]+|[>)"'`]+$/g, "")
    .replace(/[\\/]+$/, "");
}

function shortPath(raw: string): string {
  const s = cleanPathStr(raw);
  if (!s) return raw.trim();
  const parts = s.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 2) return parts.join("/") || s;
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

const FILE_INPUT_KEYS = ["file_path", "path", "Path", "TargetFile", "AbsolutePath", "file", "SearchPath", "SearchDirectory"] as const;

const PARTIAL_FILE_KEY_RE =
  /"(?:file_path|path|Path|TargetFile|AbsolutePath|file|SearchPath|SearchDirectory)"\s*:\s*"((?:\\.|[^"])*)/i;

const PARTIAL_JSON_KEY_RE =
  /"(?:file_path|path|Path|TargetFile|AbsolutePath|command|CommandLine|cmd|Command|pattern|Pattern|query|Query|url|Url|description|Prompt|prompt|toolSummary)"\s*:\s*"((?:\\.|[^"])*)/i;

function unescapePartialJsonStr(raw: string): string {
  return raw.replace(/\\"/g, '"').replace(/\\n/g, " ").replace(/\\\\/g, "\\").trim().replace(/^["']+|["']+$/g, "");
}

/**
 * Extracts the FULL (un-shortened) file path from a tool call input object or JSON string,
 * so clicking "打开文件" opens the exact file rather than a truncated 2-segment display label.
 */
export function toolInputFilePath(input: unknown): string | null {
  if (input == null) return null;
  if (typeof input === "string") {
    const t = input.trim();
    if (!t) return null;
    if (t.startsWith("{") || t.startsWith("[")) {
      try {
        const parsed = JSON.parse(t) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return toolInputFilePath(parsed);
        }
      } catch {
        const m = PARTIAL_FILE_KEY_RE.exec(t);
        if (m?.[1]) {
          const clean = cleanPathStr(unescapePartialJsonStr(m[1]));
          return clean || null;
        }
      }
    }
    return null;
  }
  if (typeof input !== "object" || Array.isArray(input)) return null;
  const o = input as Record<string, unknown>;
  for (const k of FILE_INPUT_KEYS) {
    const v = o[k];
    if (typeof v === "string" && v.trim()) {
      const clean = cleanPathStr(v);
      if (clean) return clean;
    }
  }
  return null;
}

/** Extracts a concise single-line target/argument summary from a tool call input. */
export function toolInputSummary(input: unknown, toolName?: string): string {
  if (input == null) return "";
  if (isQuestionToolName(toolName)) {
    return summarizeAskQuestionInput(input, 96);
  }
  if (isUserVisibleMessageToolName(toolName)) {
    return summarizeUserVisibleMessageToolInput(input, 96);
  }
  if (typeof input === "string") {
    const t = input.trim();
    if (!t) return "";
    if (t.startsWith("{") || t.startsWith("[")) {
      try {
        const parsed = JSON.parse(t) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return toolInputSummary(parsed, toolName);
        }
      } catch {
        const fm = PARTIAL_FILE_KEY_RE.exec(t);
        if (fm?.[1]) return clipChars(shortPath(unescapePartialJsonStr(fm[1])), 72);
        const m = PARTIAL_JSON_KEY_RE.exec(t);
        if (m?.[1]) return clipChars(unescapePartialJsonStr(m[1]), 96);
      }
    }
    return clipChars(t, 96);
  }
  if (typeof input !== "object") return clipChars(String(input), 96);
  const o = input as Record<string, unknown>;
  if ("questions" in o || ("question" in o && ("options" in o || "choices" in o || "follow_up" in o || "suggestions" in o)) || typeof o.html === "string") {
    return summarizeAskQuestionInput(o, 96);
  }
  for (const k of FILE_INPUT_KEYS) {
    const v = o[k];
    if (typeof v === "string" && v.trim()) return clipChars(shortPath(v), 72);
  }
  for (const k of ["command", "CommandLine", "cmd", "Command", "pattern", "Pattern", "query", "Query", "url", "Url", "uri", "description", "toolSummary", "Role", "prompt", "Prompt"]) {
    const v = o[k];
    if (typeof v === "string" && v.trim()) return clipChars(v, 96);
  }
  try {
    const s = JSON.stringify(o);
    return s === "{}" ? "" : clipChars(s, 96);
  } catch {
    return "";
  }
}

/** Formats tool inputs or JSON strings lazily when an individual tool row is expanded. */
export function prettyMaybeJson(v: unknown): string {
  if (v == null) return "";
  if (typeof v !== "string") {
    try {
      return JSON.stringify(v, null, 2);
    } catch {
      return String(v);
    }
  }
  const t = v.trim();
  if ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) {
    try {
      return JSON.stringify(JSON.parse(t), null, 2);
    } catch {
      /* not JSON */
    }
  }
  return v;
}

function systemSummary(text: string): string {
  const first = text
    .replace(/<[^>]+>/g, " ")
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean);
  if (!first) return "系统提醒";
  return clipChars(first, 36);
}

const VERB_BY_CATEGORY: Record<ToolCategory, string> = {
  read: "读取",
  edit: "修改",
  run: "运行",
  search: "搜索",
  web: "联网",
  agent: "子任务",
  other: "调用",
};

function summarizeCategoryCounts(tools: ToolStep[]): string {
  const counts: Record<ToolCategory, number> = { read: 0, edit: 0, run: 0, search: 0, web: 0, agent: 0, other: 0 };
  for (const t of tools) counts[t.category]++;
  const parts: string[] = [];
  if (counts.read) parts.push(`读取 ${counts.read} 项`);
  if (counts.search) parts.push(`搜索 ${counts.search} 次`);
  if (counts.run) parts.push(`运行 ${counts.run} 条命令`);
  if (counts.edit) parts.push(`修改 ${counts.edit} 处`);
  if (counts.web) parts.push(`联网 ${counts.web} 次`);
  if (counts.agent) parts.push(`${counts.agent} 个子任务`);
  if (counts.other && parts.length === 0) parts.push(`${counts.other} 个工具`);
  return parts.join(" · ");
}

const CONCAT_THOUGHT_BOLD_RE = /([^\s*])\*\*\*\*(?=[^\s*])/g;

function stripLeadingThoughtSignatures(text: string): string {
  const len = text.length;
  if (len < 23 || !text.includes("<")) return text;
  let pos = 0;
  let lower: string | null = null;
  let stripped = false;
  while (pos < len) {
    let ws = pos;
    while (ws < len) {
      const c = text.charCodeAt(ws);
      if (c !== 32 && c !== 9 && c !== 10 && c !== 13) break;
      ws += 1;
    }
    if (ws >= len || text.charCodeAt(ws) !== 60) break;
    if (lower === null) lower = text.toLowerCase();
    if (!lower.startsWith("<signature>", ws)) break;
    const closeIdx = lower.indexOf("</signature>", ws + 11);
    if (closeIdx < 0) break;
    pos = closeIdx + 12;
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c !== 32 && c !== 9 && c !== 10 && c !== 13) break;
      pos += 1;
    }
    stripped = true;
  }
  return stripped ? text.slice(pos) : text;
}

function cleanThoughtLinesForPreview(raw: string): string {
  const stripped = stripLeadingThoughtSignatures(raw);
  if (!stripped) return "";
  const split = stripped.includes("****") ? stripped.replace(CONCAT_THOUGHT_BOLD_RE, "$1**\n\n**") : stripped;
  const out: string[] = [];
  for (const line of split.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    const noBold = t.includes("**") ? t.replace(/\*\*/g, "").trim() : t;
    if (!noBold) continue;
    const clean = noBold.charCodeAt(0) === 35 ? noBold.replace(/^#+\s+/, "").trim() : noBold;
    if (clean) out.push(clean);
  }
  return out.join("\n");
}

function pickThoughtPreviewLine(cleanedLines: string, streaming: boolean): string {
  if (!cleanedLines) return "";
  if (!streaming) {
    const nl = cleanedLines.indexOf("\n");
    return nl < 0 ? cleanedLines : cleanedLines.slice(0, nl);
  }
  const nl = cleanedLines.lastIndexOf("\n");
  return nl < 0 ? cleanedLines : cleanedLines.slice(nl + 1);
}

function buildGroupMeta(
  tools: ToolStep[],
  thoughts: string[],
  notes: Array<{ summary: string; text: string }>,
  streamingThinking = false,
): Pick<
  Extract<ChatRow, { kind: "activity_group" }>,
  "running" | "streamingThinking" | "failedCount" | "headline" | "detailLine" | "activeStep" | "series" | "latestThought"
> {
  const runningSteps = tools.filter((t) => t.running);
  const failedCount = tools.filter((t) => t.isError).length;
  const activeStep = runningSteps[runningSteps.length - 1];
  const running = runningSteps.length > 0 || streamingThinking;
  const rawLatestThought = thoughts.length > 0 ? thoughts[thoughts.length - 1] : undefined;
  const latestThought = rawLatestThought ? cleanThoughtLinesForPreview(rawLatestThought) || undefined : undefined;

  const seriesMap = new Map<string, ToolSeriesChip>();
  for (const t of tools) {
    const prev = seriesMap.get(t.name);
    if (prev) {
      prev.count++;
      if (t.running) prev.running = true;
      if (t.isError) prev.error = true;
    } else {
      seriesMap.set(t.name, { name: t.name, category: t.category, count: 1, running: t.running, error: t.isError });
    }
  }
  const series = [...seriesMap.values()];

  const catSummary = summarizeCategoryCounts(tools);
  let headline: string;
  if (runningSteps.length > 0) {
    const verb = activeStep ? VERB_BY_CATEGORY[activeStep.category] : "执行";
    headline = tools.length > 1 ? `正在${verb} · 已调用 ${tools.length} 个工具` : `正在${verb}`;
  } else if (streamingThinking) {
    headline = tools.length > 0 ? `思考中… · 已调用 ${tools.length} 个工具` : "思考中…";
  } else if (tools.length > 0) {
    headline = `已调用 ${tools.length} 个工具`;
  } else if (thoughts.length > 0 && notes.length === 0) {
    headline = `思考与分析（${thoughts.length} 段）`;
  } else if (thoughts.length === 0 && notes.length > 0) {
    headline = `状态与重试记录（${notes.length} 条）`;
  } else {
    headline = `思考与记录（${thoughts.length + notes.length}）`;
  }

  let detailLine = "";
  if (activeStep) {
    detailLine = activeStep.summary ? `${activeStep.name} · ${activeStep.summary}` : activeStep.name;
  } else if (streamingThinking && latestThought) {
    detailLine = clipChars(pickThoughtPreviewLine(latestThought, true), 48);
  } else if (failedCount > 0) {
    detailLine = catSummary ? `${catSummary} · ${failedCount} 个失败` : `${failedCount} 个失败`;
  } else if (catSummary) {
    detailLine = thoughts.length > 0 ? `${catSummary} · ${thoughts.length} 段思考` : catSummary;
  } else if (latestThought) {
    detailLine = clipChars(pickThoughtPreviewLine(latestThought, false), 48);
  } else if (notes.length > 0) {
    detailLine = notes[notes.length - 1]!.summary;
  }

  return {
    running,
    ...(streamingThinking ? { streamingThinking: true } : {}),
    failedCount,
    headline,
    detailLine,
    activeStep,
    series,
    ...(latestThought ? { latestThought } : {}),
  };
}

const NOISY_SYSTEM_SUBTYPES = new Set(["reminder", "自动插入", "system_message", "developer"]);
const NOISY_SYSTEM_PREFIX_RE =
  /^\s*(?:<(?:SYSTEM_MESSAGE|ephemeral_message|session_context|INSTRUCTIONS|system-reminder|environment_context)\b|Base directory for this skill:\s+\S|\[Image:\s*original\b[^\]]*\]\s*$)/i;

function isHiddenSystemNoise(text: string, subtype?: string): boolean {
  const sub = subtype?.trim().toLowerCase();
  if (sub && NOISY_SYSTEM_SUBTYPES.has(sub)) return true;
  if (subtype === "自动插入") return true;
  return NOISY_SYSTEM_PREFIX_RE.test(text);
}

type Intermediate =
  | { kind: "tool"; id: string; ts: number; pos?: string; step: ToolStep }
  | { kind: "thinking"; id: string; text: string; ts: number; pos?: string; streaming?: boolean }
  | { kind: "system"; id: string; summary: string; text: string; ts: number; pos?: string };

/**
 * Pairs `tool_call` and `tool_result` by `call_id` and formats non-message activity
 * according to the selected `ChatDisplayMode`:
 * - `"standard"` (default): keeps each thinking block standalone (collapsed by default) and
 *   folds contiguous tool runs or repeated retry/system notices.
 * - `"compact"`: folds contiguous thinking, visible system notes, and tool runs chronologically
 *   into a single cohesive `activity_group`.
 * - `"expanded"`: keeps every thinking block, system note, and tool group separate & open.
 */
export interface IncrementalFoldCache {
  mode: ChatDisplayMode;
  prefixEventCount: number;
  prefixEvents: ConvEvent[];
  prefixRows: ChatRow[];
  prefixCallIds: Set<string>;
  prefixResultIds: Set<string>;
  prefixPromotedScopeCalls?: Set<string>;
  allEvents?: ConvEvent[];
  allRows?: ChatRow[];
  allResultIds?: Set<string>;
  hasAssistantRow?: boolean;
}

export interface IncrementalFoldResult {
  rows: ChatRow[];
  cache: IncrementalFoldCache;
  reusedPrefixRows: number;
}

interface InternalFoldResult {
  rows: ChatRow[];
  lastBarrierEventIdx: number;
  lastBarrierRowCount: number;
  barrierCallIds: Set<string>;
  barrierResultIds: Set<string>;
  barrierPromotedScopeCalls: Set<string>;
  allResultIds: Set<string>;
  hasAssistantRow: boolean;
  mutatedPriorAssistant?: boolean;
}

export interface InlineThinkingSplit {
  thoughts: string[];
  answer: string;
}

interface ParsedThinkTag {
  isClose: boolean;
  name: "think" | "thinking";
  end: number;
}

function matchThinkTag(lower: string, text: string, i: number): ParsedThinkTag | null {
  const len = text.length;
  let isClose = false;
  let name: "think" | "thinking" | "" = "";
  let afterName = -1;
  if (lower.startsWith("</thinking", i)) {
    isClose = true;
    name = "thinking";
    afterName = i + 10;
  } else if (lower.startsWith("</think", i)) {
    isClose = true;
    name = "think";
    afterName = i + 7;
  } else if (lower.startsWith("<thinking", i)) {
    name = "thinking";
    afterName = i + 9;
  } else if (lower.startsWith("<think", i)) {
    name = "think";
    afterName = i + 6;
  }
  if (!name) return null;
  let gt = afterName;
  while (gt < len && (text[gt] === " " || text[gt] === "\t")) gt += 1;
  if (gt >= len || text[gt] !== ">") return null;
  return { isClose, name, end: gt + 1 };
}

function hasClosingFenceAhead(text: string, from: number, fenceChar: string, fenceLen: number): boolean {
  const len = text.length;
  let pos = from;
  while (pos < len) {
    let j = pos;
    while (j < len && j - pos < 3 && text[j] === " ") j += 1;
    let run = 0;
    while (j + run < len && text[j + run] === fenceChar) run += 1;
    if (run >= fenceLen) {
      let tail = j + run;
      while (tail < len && (text[tail] === " " || text[tail] === "\t")) tail += 1;
      if (tail >= len || text[tail] === "\n" || text[tail] === "\r") {
        return true;
      }
    }
    const nl = text.indexOf("\n", pos);
    if (nl < 0) break;
    pos = nl + 1;
  }
  return false;
}

/**
 * Extracts inline `<think>...</think>` / `<thinking>...</thinking>` reasoning blocks (including
 * DeepSeek R1 prompt-prefilled orphan leading `</think>`, nested `<think>` tags, and streaming
 * unclosed `<think>`) in strictly O(n) time while ignoring Markdown fenced code blocks and inline
 * code spans both outside and inside reasoning blocks.
 */
interface InlineThinkingSplitInternal extends InlineThinkingSplit {
  unclosedThinking: boolean;
}

function splitInlineThinkingInternal(
  text: string,
  opts?: { partial?: boolean },
): InlineThinkingSplitInternal {
  if (!text || !text.includes("<")) {
    return { thoughts: [], answer: text, unclosedThinking: false };
  }
  const lower = text.toLowerCase();
  if (!lower.includes("<think") && !lower.includes("</think")) {
    return { thoughts: [], answer: text, unclosedThinking: false };
  }

  const len = text.length;
  const thoughts: string[] = [];
  const answerParts: string[] = [];
  let answerSegStart = 0;
  let hasVisibleAnswerBefore = false;
  let sawAnyOpenThink = false;

  let activeTag: "" | "think" | "thinking" = "";
  let activeDepth = 0;
  let thinkTagPos = -1;
  let thinkStart = -1;

  let i = 0;
  let atLineStart = true;
  let fenceChar = "";
  let fenceLen = 0;
  let inlineTickLen = 0;
  // Minimum fence run length known to have no closing fence ahead per char (` or ~), keeping worst-case O(n).
  let minUnclosedBacktickFence = Infinity;
  let minUnclosedTildeFence = Infinity;

  const markVisible = (from: number, to: number) => {
    if (hasVisibleAnswerBefore || to <= from) return;
    for (let k = from; k < to; k += 1) {
      const c = text.charCodeAt(k);
      if (c !== 32 && c !== 9 && c !== 10 && c !== 13) {
        hasVisibleAnswerBefore = true;
        return;
      }
    }
  };

  while (i < len) {
    const ch = text[i]!;

    if (fenceLen > 0) {
      if (atLineStart) {
        let j = i;
        while (j < len && j - i < 3 && text[j] === " ") j += 1;
        let run = 0;
        while (j + run < len && text[j + run] === fenceChar) run += 1;
        if (run >= fenceLen) {
          let tail = j + run;
          while (tail < len && (text[tail] === " " || text[tail] === "\t")) tail += 1;
          if (tail >= len || text[tail] === "\n" || text[tail] === "\r") {
            fenceChar = "";
            fenceLen = 0;
            i = tail < len ? (text[tail] === "\r" && text[tail + 1] === "\n" ? tail + 2 : tail + 1) : len;
            atLineStart = true;
            continue;
          }
        }
      }
      const nl = text.indexOf("\n", i);
      if (nl < 0) {
        i = len;
      } else {
        i = nl + 1;
        atLineStart = true;
      }
      continue;
    }

    if (inlineTickLen > 0) {
      if (ch === "`") {
        let run = 1;
        while (i + run < len && text[i + run] === "`") run += 1;
        if (run === inlineTickLen) {
          inlineTickLen = 0;
        }
        i += run;
        atLineStart = false;
        continue;
      }
      atLineStart = ch === "\n";
      i += 1;
      continue;
    }

    if (atLineStart) {
      let j = i;
      while (j < len && j - i < 3 && text[j] === " ") j += 1;
      const fc = text[j];
      if (fc === "`" || fc === "~") {
        let run = 0;
        while (j + run < len && text[j + run] === fc) run += 1;
        if (run >= 3) {
          const nl = text.indexOf("\n", j + run);
          const infoEnd = nl < 0 ? len : nl;
          const backtickInInfo = fc === "`" ? text.indexOf("`", j + run) : -1;
          const validFence = fc === "~" || backtickInInfo === -1 || backtickInInfo >= infoEnd;
          if (validFence) {
            const afterNl = nl < 0 ? len : nl + 1;
            let enterFence = true;
            if (activeDepth > 0) {
              const minUnclosed = fc === "`" ? minUnclosedBacktickFence : minUnclosedTildeFence;
              if (run >= minUnclosed) {
                enterFence = false;
              } else if (!hasClosingFenceAhead(text, afterNl, fc, run)) {
                enterFence = false;
                if (fc === "`") minUnclosedBacktickFence = Math.min(minUnclosedBacktickFence, run);
                else minUnclosedTildeFence = Math.min(minUnclosedTildeFence, run);
              }
            }
            if (enterFence) {
              fenceChar = fc;
              fenceLen = run;
              i = afterNl;
              atLineStart = true;
              continue;
            }
          }
        }
      }
    }

    if (ch === "`") {
      let run = 1;
      while (i + run < len && text[i + run] === "`") run += 1;
      const paraBreak = text.indexOf("\n\n", i + run);
      const searchLimit = Math.min(len, paraBreak >= 0 ? paraBreak : len, i + run + 4096);
      let search = i + run;
      let matched = false;
      while (search < searchLimit) {
        const nextTick = text.indexOf("`", search);
        if (nextTick < 0 || nextTick >= searchLimit) break;
        let closeRun = 1;
        while (nextTick + closeRun < len && text[nextTick + closeRun] === "`") closeRun += 1;
        if (closeRun === run) {
          matched = true;
          break;
        }
        search = nextTick + closeRun;
      }
      if (matched) {
        inlineTickLen = run;
      }
      i += run;
      atLineStart = false;
      continue;
    }

    if (ch === "<") {
      const tag = matchThinkTag(lower, text, i);
      if (tag) {
        if (activeDepth > 0) {
          if (!tag.isClose && tag.name === activeTag) {
            activeDepth += 1;
            i = tag.end;
            atLineStart = false;
            continue;
          }
          if (tag.isClose && tag.name === activeTag) {
            activeDepth -= 1;
            if (activeDepth === 0) {
              if (thinkTagPos > answerSegStart) {
                answerParts.push(text.slice(answerSegStart, thinkTagPos));
              }
              const inner = text.slice(thinkStart, i).trim();
              if (inner) thoughts.push(inner);
              activeTag = "";
              thinkTagPos = -1;
              thinkStart = -1;
              answerSegStart = tag.end;
            }
            i = tag.end;
            atLineStart = false;
            continue;
          }
        } else if (!tag.isClose) {
          sawAnyOpenThink = true;
          markVisible(answerSegStart, i);
          activeTag = tag.name;
          activeDepth = 1;
          thinkTagPos = i;
          thinkStart = tag.end;
          i = tag.end;
          atLineStart = false;
          continue;
        } else if (!sawAnyOpenThink && thoughts.length === 0 && answerParts.length === 0) {
          // DeepSeek R1 prompt-prefilled completion: `<think>\n` was in the prompt, so the assistant
          // output begins directly with reasoning and ends with an orphan `</think>` / `</thinking>`.
          const inner = text.slice(answerSegStart, i).trim();
          if (inner) thoughts.push(inner);
          answerSegStart = tag.end;
          hasVisibleAnswerBefore = false;
          i = tag.end;
          atLineStart = false;
          continue;
        }
      }
    }

    if (ch === "\n") {
      atLineStart = true;
    } else if (ch !== "\r") {
      atLineStart = false;
    }
    i += 1;
  }

  let unclosedThinking = false;
  if (activeDepth > 0) {
    if (!hasVisibleAnswerBefore || opts?.partial) {
      if (thinkTagPos > answerSegStart) {
        answerParts.push(text.slice(answerSegStart, thinkTagPos));
      }
      const inner = text.slice(thinkStart).trim();
      if (inner) {
        thoughts.push(inner);
        unclosedThinking = true;
      }
      answerSegStart = len;
    }
  }

  if (thoughts.length === 0 && answerParts.length === 0 && answerSegStart === 0) {
    return { thoughts: [], answer: text, unclosedThinking: false };
  }
  if (answerSegStart < len) {
    answerParts.push(text.slice(answerSegStart));
  }
  const answer = answerParts.join("").replace(/^\s+/, "").trimEnd();
  return { thoughts, answer, unclosedThinking };
}

const INTERNAL_MEMORY_XML_TAG_RE = /<(?:citation_entries|rollout_ids)>[\s\S]*?<\/(?:citation_entries|rollout_ids)>/gi;

/**
 * Strips internal harness memory/rollout XML tags (`<citation_entries>...</citation_entries>`,
 * `<rollout_ids>...</rollout_ids>`) emitted by Codex outside fenced code blocks so internal
 * metadata never pollutes ChatUI prose.
 */
export function stripInternalAssistantMetaTags(raw: string): string {
  if (!raw || (!raw.includes("<citation_entries>") && !raw.includes("<rollout_ids>"))) return raw;
  const parts = raw.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~)/g);
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = parts[i]!.replace(INTERNAL_MEMORY_XML_TAG_RE, "");
  }
  return parts.join("").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function splitInlineThinking(
  text: string,
  opts?: { partial?: boolean },
): InlineThinkingSplit {
  const { thoughts, answer } = splitInlineThinkingInternal(text, opts);
  return { thoughts, answer: stripInternalAssistantMetaTags(answer) };
}

export interface EditDiffLine {
  kind: "del" | "add";
  text: string;
}

export interface ParsedTodoEntry {
  text: string;
  done: boolean;
  active: boolean;
}

function parseToolInputObject(input: unknown): Record<string, unknown> | null {
  let cur: unknown = input;
  for (let depth = 0; depth < 3 && typeof cur === "string"; depth += 1) {
    const t = cur.trim();
    if (!t || (t[0] !== "{" && t[0] !== '"')) return null;
    try {
      cur = JSON.parse(t) as unknown;
    } catch {
      return null;
    }
  }
  return cur && typeof cur === "object" && !Array.isArray(cur) ? (cur as Record<string, unknown>) : null;
}

function parseToolInputArray(val: unknown): unknown[] | null {
  let cur: unknown = val;
  for (let depth = 0; depth < 3 && typeof cur === "string"; depth += 1) {
    const t = cur.trim();
    if (!t || (t[0] !== "[" && t[0] !== '"')) return null;
    try {
      cur = JSON.parse(t) as unknown;
    } catch {
      return null;
    }
  }
  return Array.isArray(cur) ? cur : null;
}

export function extractInlineEditDiff(step: Pick<ToolStep, "name" | "input">): EditDiffLine[] {
  const n = step.name.trim().toLowerCase();
  if (!/^(edit|edit_file|multiedit|replace_file_content|multi_replace_file_content)$/.test(n)) return [];
  const inp = parseToolInputObject(step.input);
  if (!inp) return [];
  const out: EditDiffLine[] = [];
  const pushPair = (oldStr: unknown, newStr: unknown) => {
    if (typeof oldStr === "string" && oldStr) {
      for (const line of oldStr.split("\n").slice(0, 6)) {
        out.push({ kind: "del", text: line });
      }
    }
    if (typeof newStr === "string" && newStr) {
      for (const line of newStr.split("\n").slice(0, 6)) {
        out.push({ kind: "add", text: line });
      }
    }
  };
  const editsArr = parseToolInputArray(inp.edits);
  const chunksArr = parseToolInputArray(inp.ReplacementChunks);
  if (typeof inp.old_string === "string" || typeof inp.new_string === "string") {
    pushPair(inp.old_string, inp.new_string);
  } else if (typeof inp.TargetContent === "string" || typeof inp.ReplacementContent === "string") {
    pushPair(inp.TargetContent, inp.ReplacementContent);
  } else if (editsArr) {
    for (const chunk of editsArr.slice(0, 2)) {
      const rec = parseToolInputObject(chunk);
      if (rec) {
        pushPair(rec.old_string, rec.new_string);
      }
    }
  } else if (chunksArr) {
    for (const chunk of chunksArr.slice(0, 2)) {
      const rec = parseToolInputObject(chunk);
      if (rec) {
        pushPair(rec.TargetContent, rec.ReplacementContent);
      }
    }
  }
  return out.slice(0, 10);
}

export function extractTodoEntries(input: unknown): ParsedTodoEntry[] {
  const inp = parseToolInputObject(input);
  if (!inp) return [];
  const rawOp = typeof inp.op === "string" ? inp.op.trim().toLowerCase() : "";
  const op = /([a-z_]+)$/.exec(rawOp)?.[1] ?? rawOp;
  const out: ParsedTodoEntry[] = [];
  const pushEntry = (raw: unknown) => {
    if (typeof raw === "string") {
      const text = raw.trim();
      if (!text) return;
      out.push({
        text,
        done: op === "done" || op === "complete" || op === "completed",
        active: op === "start" || op === "in_progress",
      });
      return;
    }
    const rec = parseToolInputObject(raw);
    if (!rec) return;
    if (Array.isArray(rec.items)) {
      for (const child of rec.items) pushEntry(child);
      return;
    }
    if (Array.isArray(rec.tasks)) {
      for (const child of rec.tasks) pushEntry(child);
      return;
    }
    const text = String(rec.content ?? rec.subject ?? rec.step ?? rec.description ?? rec.task ?? rec.title ?? "").trim();
    if (!text) return;
    const status = String(rec.status ?? "").toLowerCase();
    out.push({
      text,
      done: status === "completed" || status === "done" || rec.completed === true || rec.done === true,
      active: status === "in_progress" || status === "active",
    });
  };

  const todos = parseToolInputArray(inp.todos ?? inp.steps ?? inp.plan ?? inp.items ?? inp.tasks ?? inp.list ?? inp.phases);
  if (todos && todos.length > 0) {
    for (const raw of todos) pushEntry(raw);
    return out;
  }
  const single = typeof inp.task === "string" ? inp.task.trim() : typeof inp.item === "string" ? inp.item.trim() : "";
  if (single) {
    out.push({
      text: single,
      done: op === "done" || op === "complete" || op === "completed",
      active: op === "start" || op === "in_progress",
    });
  }
  return out;
}

const APPROVAL_TOOL_NAME_RE = /(?:^|[_-])(?:approve|approval|confirm|permission|request_approval|ask_permission)(?:$|[_-])/i;
function isUnfoldableInteractiveTool(name: string | undefined): boolean {
  if (!name) return false;
  return isInteractiveQuestionToolName(name) || APPROVAL_TOOL_NAME_RE.test(name.trim());
}

function finalizeRowsPass(rows: ChatRow[], initialSawAssistantAfter = false): boolean {
  let sawAssistantAfter = initialSawAssistantAfter;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const r = rows[i]!;
    if (r.kind === "assistant") {
      sawAssistantAfter = true;
    } else if (r.kind === "activity_group") {
      const streamingThinking = Boolean(r.streamingThinking);
      const actualRunning = r.tools.some((t) => t.running) || streamingThinking;
      const actualFailed = r.tools.filter((t) => t.isError).length;
      if (r.running || actualRunning !== r.running || actualFailed !== r.failedCount) {
        Object.assign(r, buildGroupMeta(r.tools, r.thoughts, r.notes, streamingThinking));
      }
      r.hasFollowingAssistant = sawAssistantAfter && !r.running;
    }
  }
  return sawAssistantAfter;
}

function foldConvEventsInternal(
  events: ConvEvent[],
  mode: ChatDisplayMode,
  hasPriorNonTurnEndRow: boolean,
  collectBarrierCallIds = true,
  priorAssistant?: Extract<ChatRow, { kind: "assistant" }>,
  initialSawAssistantAfter = false,
  priorPromotedScopeCalls?: ReadonlySet<string>,
): InternalFoldResult {
  const promoPlan = resolveUserVisibleToolPromotions(events, priorPromotedScopeCalls);
  const activePromotedScopeCalls = new Set<string>(priorPromotedScopeCalls);
  let barrierPromotedScopeCalls = new Set<string>();
  let maxPromotedResultIdx = -1;
  const rows: ChatRow[] = [];
  const openByCallId = new Map<string, ToolStep[]>();
  const lastCompletedByCallId = new Map<string, ToolStep>();
  const openSteps = new Set<ToolStep>();
  let openQuestions = 0;
  let sawResultSinceLastCall = false;
  let pending: Intermediate[] = [];
  let lastBarrierEventIdx = -1;
  let lastBarrierRowCount = 0;
  const seenCallIdsList: string[] = [];
  let lastBarrierCallIdCount = 0;
  const seenResultIdsList: string[] = [];
  let lastBarrierResultIdCount = 0;
  let activeStreamingRowIdx = -1;
  let pendingHasStreamingThinking = false;
  let mutatedPriorAssistant = false;

  const clearPriorStreaming = () => {
    if (pendingHasStreamingThinking) {
      for (let pIdx = 0; pIdx < pending.length; pIdx += 1) {
        const pItem = pending[pIdx]!;
        if (pItem.kind === "thinking" && pItem.streaming) {
          delete pItem.streaming;
        }
      }
      pendingHasStreamingThinking = false;
    }
    if (activeStreamingRowIdx >= 0) {
      const r = rows[activeStreamingRowIdx];
      if (r) {
        if (r.kind === "thinking" && r.streaming) {
          delete r.streaming;
        } else if (r.kind === "assistant" && (r.streaming || r.partial)) {
          delete r.streaming;
          if (r.partial) r.partial = false;
        } else if (r.kind === "activity_group" && r.streamingThinking) {
          delete r.streamingThinking;
          for (let eIdx = 0; eIdx < r.entries.length; eIdx += 1) {
            const en = r.entries[eIdx]!;
            if (en.kind === "thinking" && en.streaming) delete en.streaming;
          }
          Object.assign(r, buildGroupMeta(r.tools, r.thoughts, r.notes, false));
        }
      }
      activeStreamingRowIdx = -1;
    }
  };

  const pushOpenCall = (callId: string, step: ToolStep) => {
    let q = openByCallId.get(callId);
    if (!q) {
      q = [];
      openByCallId.set(callId, q);
    }
    q.push(step);
  };

  const shiftOpenCall = (callId: string, session?: string): ToolStep | undefined => {
    const q = openByCallId.get(callId);
    if (!q || q.length === 0) return undefined;
    const matchIdx = session
      ? q.findIndex((s) => !s.session || s.session === session)
      : 0;
    if (matchIdx < 0) return undefined;
    const step = q.splice(matchIdx, 1)[0]!;
    if (q.length === 0) openByCallId.delete(callId);
    return step;
  };

  const removeOpenCall = (step: ToolStep) => {
    const q = openByCallId.get(step.callId);
    if (!q) return;
    const idx = q.indexOf(step);
    if (idx >= 0) {
      q.splice(idx, 1);
      if (q.length === 0) openByCallId.delete(step.callId);
    }
  };

  const finalizeOpenSteps = () => {
    if (openSteps.size) {
      for (const s of openSteps) s.running = false;
      openSteps.clear();
      openByCallId.clear();
      openQuestions = 0;
    }
    sawResultSinceLastCall = false;
  };

  const flushPending = () => {
    if (!pending.length) return;
    const tools: ToolStep[] = [];
    const thoughts: string[] = [];
    const notes: Array<{ summary: string; text: string }> = [];
    const entries: TurnEntry[] = [];
    let streamingThinking = false;
    for (const item of pending) {
      if (item.kind === "tool") {
        tools.push(item.step);
        entries.push({ kind: "tool", id: item.id, step: item.step, ts: item.ts });
      } else if (item.kind === "thinking") {
        thoughts.push(item.text);
        if (item.streaming) streamingThinking = true;
        entries.push({
          kind: "thinking",
          id: item.id,
          text: item.text,
          ts: item.ts,
          ...(item.streaming ? { streaming: true } : {}),
        });
      } else {
        notes.push({ summary: item.summary, text: item.text });
        entries.push({ kind: "note", id: item.id, summary: item.summary, text: item.text, ts: item.ts });
      }
    }
    const first = pending[0]!;
    const last = pending[pending.length - 1]!;
    const firstId = first.id;
    if (mode !== "compact" && tools.length === 0 && thoughts.length === 1 && notes.length === 0) {
      const only = pending[0]!;
      if (only.kind === "thinking") {
        rows.push({ ...only, ...(mode === "expanded" ? { defaultOpen: true } : {}) });
        if (only.streaming) activeStreamingRowIdx = rows.length - 1;
      }
    } else if (mode !== "compact" && tools.length === 0 && thoughts.length === 0 && (notes.length <= 1 || mode === "expanded")) {
      for (const item of pending) rows.push(item);
    } else if (mode === "expanded" && tools.length === 0) {
      for (const item of pending) {
        rows.push(item.kind === "thinking" ? { ...item, defaultOpen: true } : item);
        if (item.kind === "thinking" && item.streaming) activeStreamingRowIdx = rows.length - 1;
      }
    } else if (mode !== "compact" && tools.length === 1 && thoughts.length === 0 && notes.length === 0) {
      rows.push({ kind: "tool", id: firstId, ts: first.ts, pos: first.pos, step: tools[0]! });
    } else {
      rows.push({
        kind: "activity_group",
        id: `group:${firstId}`,
        ts: first.ts,
        endTs: Math.max(first.ts, last.ts),
        pos: first.pos,
        ...(last.pos ?? first.pos ? { endPos: last.pos ?? first.pos } : {}),
        tools, thoughts, notes, entries,
        ...(mode === "expanded" ? { defaultOpen: true } : {}),
        ...buildGroupMeta(tools, thoughts, notes, streamingThinking),
      });
      if (streamingThinking) activeStreamingRowIdx = rows.length - 1;
    }
    pending = [];
    pendingHasStreamingThinking = false;
  };

  const lookaheadCommandOutcome = (idx: number): "error" | "dismissed" | "output" | "model_switch" | null => {
    const cur = events[idx]!;
    for (let j = idx + 1; j < events.length; j += 1) {
      const next = events[j]!;
      if (Math.abs(next.ts - cur.ts) > 15_000) break;
      if (
        next.kind === "assistant_message" ||
        next.kind === "tool_call" ||
        (next.kind === "user_message" && !next.synthetic)
      ) {
        break;
      }
      if (next.kind !== "system") continue;
      const parsedOut = parseLocalCommandOutputTag(next.text);
      const cleanBody = (parsedOut?.body ?? next.text).trim();
      if (!cleanBody) continue;
      if (isDismissedCommandOutput(cleanBody)) return "dismissed";
      if (next.subtype === "command_error" || parsedOut?.isError || isCommandErrorOutput(cleanBody)) {
        return "error";
      }
      const nextSw = parseModelSwitchEvent(next);
      if (nextSw && (nextSw.model || nextSw.thinking || nextSw.ackOnly)) return "model_switch";
      if (next.subtype === "command_output" || parsedOut) return "output";
    }
    return null;
  };

  for (let i = 0; i < events.length; i += 1) {
    const e = events[i]!;
    if (e.kind === "system" && e.subtype === "peer" && e.peer) {
      flushPending();
      const last = rows.at(-1);
      const row = appendPeer(last?.kind === "peer" ? last : undefined, e, e.peer);
      if (row) rows.push({ kind: "peer", ...row });
      continue;
    }
    if (e.kind === "system") {
      const parsedOut = parseLocalCommandOutputTag(e.text);
      const cleanBody = (parsedOut?.body ?? e.text).trim();
      if (!cleanBody || isDismissedCommandOutput(cleanBody)) {
        continue;
      }
      if (mode !== "expanded" && isHiddenSystemNoise(cleanBody, e.subtype)) {
        continue;
      }
    }

    const cmdTag = e.kind === "system" ? parseSlashCommandTag(e.text) : null;
    if (e.kind === "system" && (e.subtype === "command" || cmdTag)) {
      const nextOutcome = lookaheadCommandOutcome(i);
      if (nextOutcome === "error" || nextOutcome === "dismissed" || nextOutcome === "output" || nextOutcome === "model_switch") {
        // Defer cleanly to the following command output / error / dismissal / model_switch event.
        if (nextOutcome === "model_switch" && parseModelSwitchEvent(e)) {
          // Allow `/model ...` + `<local-command-stdout>` / `/effort` coalescing as usual.
        } else {
          continue;
        }
      }
    }

    const sw = parseModelSwitchEvent(e);
    if (sw) {
      const nextOutcome = lookaheadCommandOutcome(i);
      if (nextOutcome === "error" || nextOutcome === "dismissed") {
        continue;
      }
      finalizeOpenSteps();
      flushPending();
      if (sw.ackOnly && !sw.model && !sw.thinking) {
        continue;
      }
      const prev = rows[rows.length - 1];
      if (
        prev?.kind === "model_switch" &&
        Math.abs(e.ts - prev.ts) <= 15_000 &&
        (sw.ackOnly || !(prev.model && sw.model && prev.model !== sw.model))
      ) {
        if (sw.model) prev.model = sw.model;
        if (sw.thinking) prev.thinking = sw.thinking;
        prev.ts = Math.max(prev.ts, e.ts);
        if (e.pos && !prev.pos) prev.pos = e.pos;
        prev.label = formatModelSwitchSummary({ model: prev.model, thinking: prev.thinking });
      } else {
        rows.push({
          kind: "model_switch",
          id: e.id,
          label: formatModelSwitchSummary(sw),
          ...(sw.model ? { model: sw.model } : {}),
          ...(sw.thinking ? { thinking: sw.thinking } : {}),
          ts: e.ts,
          pos: e.pos,
        });
      }
      continue;
    }

    switch (e.kind) {
      case "user_message": {
        const hcPeer = !e.synthetic ? parseHcPeerEnvelope(e.text) : null;
        if (hcPeer) {
          clearPriorStreaming();
          finalizeOpenSteps();
          flushPending();
          const last = rows.at(-1);
          const peerEvent: Extract<ConvEvent, { kind: "system" }> = {
            kind: "system",
            id: e.id,
            ts: e.ts,
            pos: e.pos,
            session: e.session,
            subtype: "peer",
            summary: hcPeer.from,
            text: hcPeer.text,
            peer: {
              id: `hc:${e.id}`,
              sender: { agent: resolveHcSenderAgentKey(hcPeer.from) },
              alias: hcPeer.from,
            },
          };
          const row = appendPeer(last?.kind === "peer" ? last : undefined, peerEvent, peerEvent.peer!);
          if (row) rows.push({ kind: "peer", ...row });
          break;
        }
        const protoPeer = !e.synthetic ? parsePeerProtocolEnvelope(e.text) : null;
        if (protoPeer) {
          clearPriorStreaming();
          finalizeOpenSteps();
          flushPending();
          const last = rows.at(-1);
          const isReply = protoPeer.kind === "peer_reply";
          const peerEvent: Extract<ConvEvent, { kind: "system" }> = {
            kind: "system",
            id: e.id,
            ts: e.ts,
            pos: e.pos,
            session: e.session,
            subtype: "peer",
            summary: protoPeer.from,
            text: protoPeer.text,
            peer: {
              id: `${protoPeer.kind}:${protoPeer.id}:${e.id}`,
              sender: { agent: protoPeer.from },
              alias: protoPeer.from.split(":").at(-1) || protoPeer.from,
              ...(isReply ? { isReply: true, channelLabel: "HRP 协作回复" } : {}),
            },
          };
          const row = appendPeer(last?.kind === "peer" ? last : undefined, peerEvent, peerEvent.peer!);
          if (row) rows.push({ kind: "peer", ...row });
          break;
        }
        const structuredBlock = !e.synthetic ? parseStructuredUserBlock(e.text) : null;
        if (structuredBlock) {
          clearPriorStreaming();
          finalizeOpenSteps();
          flushPending();
          if (structuredBlock.kind === "peer") {
            const last = rows.at(-1);
            const peerEvent: Extract<ConvEvent, { kind: "system" }> = {
              kind: "system",
              id: e.id,
              ts: e.ts,
              pos: e.pos,
              session: e.session,
              subtype: "peer",
              summary: structuredBlock.alias,
              text: structuredBlock.text,
              peer: {
                id: structuredBlock.id,
                sender: { agent: structuredBlock.from },
                alias: structuredBlock.alias,
                channelLabel: structuredBlock.channelLabel,
              },
            };
            const row = appendPeer(last?.kind === "peer" ? last : undefined, peerEvent, peerEvent.peer!);
            if (row) rows.push({ kind: "peer", ...row });
          } else {
            rows.push({
              kind: "system",
              id: e.id,
              summary: structuredBlock.summary,
              text: structuredBlock.text,
              ts: e.ts,
              pos: e.pos,
            });
          }
          break;
        }
        if (e.synthetic) {
          const trimmed = e.text.trim();
          if (trimmed && (mode === "expanded" || !isHiddenSystemNoise(trimmed, "自动插入"))) {
            const note: Intermediate = {
              kind: "system",
              id: e.id,
              summary: systemSummary(trimmed),
              text: trimmed,
              ts: e.ts,
              pos: e.pos,
            };
            if (mode !== "expanded") pending.push(note);
            else {
              flushPending();
              rows.push(note);
            }
          }
          break;
        }
        if (!e.text.trim() && !e.injected?.trim()) break;
        activePromotedScopeCalls.clear();
        clearPriorStreaming();
        finalizeOpenSteps();
        flushPending();
        const sanitizedUser = sanitizeAntigravityUserMessageText(e.text);
        const displaySourceText = sanitizedUser.text;
        const unwrapped = unwrapPastedContent(displaySourceText);
        const split = splitFiles(unwrapped.text);
        const copyText = resolveUserMessageCopyText(unwrapped.text, e.attachments);
        const nextText = split.text || (split.count ? "" : unwrapped.text);
        let prevRow: Extract<ChatRow, { kind: "user" }> | undefined;
        for (let j = rows.length - 1; j >= 0; j -= 1) {
          const cand = rows[j]!;
          if (cand.kind === "user") {
            prevRow = cand;
            break;
          }
          if (cand.kind !== "system" && cand.kind !== "model_switch" && cand.kind !== "compact_notice") {
            break;
          }
        }
        const sameAttachments =
          prevRow !== undefined &&
          (prevRow.attachedLines.length === 0 ||
            split.lines.length === 0 ||
            (prevRow.attachedLines.length === split.lines.length &&
              prevRow.attachedLines.every((line, idx) => line === split.lines[idx])));
        if (
          prevRow !== undefined &&
          (Math.abs((e.ts || 0) - (prevRow.ts || 0)) <= 15_000 || (Boolean(e.pos) && prevRow.pos === e.pos)) &&
          prevRow.text.replace(/[\s\u200B-\u200D\uFEFF]+/g, "") === nextText.replace(/[\s\u200B-\u200D\uFEFF]+/g, "") &&
          prevRow.attachedCount === split.count &&
          sameAttachments
        ) {
          // Coalesce consecutive duplicate user_message echoes emitted with different ids.
          if (split.lines.length > prevRow.attachedLines.length) {
            prevRow.attachedLines = split.lines;
          }
          if (e.pos && !prevRow.pos) prevRow.pos = e.pos;
          break;
        }
        rows.push({
          kind: "user",
          id: e.id,
          text: nextText,
          ts: e.ts,
          pos: e.pos,
          injected: e.injected?.trim() || undefined,
          attachedLines: split.lines,
          attachedCount: split.count,
          copyText,
          ...(unwrapped.pasted.length ? { matchText: e.text } : {}),
        });
        break;
      }
      case "assistant_message": {
        if (!e.text.trim()) break;
        const splitRes = splitInlineThinkingInternal(e.text, { partial: e.partial });
        const thoughts = splitRes.thoughts;
        const answer = stripInternalAssistantMetaTags(splitRes.answer);
        const unclosedThinking = splitRes.unclosedThinking;
        if (thoughts.length === 0 && !answer.trim()) break;
        const prevRowBeforeClear = rows.length > 0 ? rows[rows.length - 1] : priorAssistant;
        const prevAsstWasPartial = Boolean(
          thoughts.length === 0 &&
          prevRowBeforeClear?.kind === "assistant" &&
          (prevRowBeforeClear.partial || prevRowBeforeClear.streaming),
        );
        clearPriorStreaming();
        finalizeOpenSteps();
        for (let tIdx = 0; tIdx < thoughts.length; tIdx += 1) {
          const thought = thoughts[tIdx]!;
          const tid = `${e.id}:think:${tIdx}`;
          const isStreamingThought = Boolean(e.partial && unclosedThinking && tIdx === thoughts.length - 1);
          if (mode === "compact") {
            pending.push({ kind: "thinking", id: tid, text: thought, ts: e.ts, pos: e.pos, ...(isStreamingThought ? { streaming: true } : {}) });
            if (isStreamingThought) pendingHasStreamingThinking = true;
          } else {
            flushPending();
            rows.push({ kind: "thinking", id: tid, text: thought, ts: e.ts, pos: e.pos, defaultOpen: mode === "expanded", ...(isStreamingThought ? { streaming: true } : {}) });
            if (isStreamingThought) activeStreamingRowIdx = rows.length - 1;
          }
        }
        if (!answer.trim()) break;
        flushPending();
        const prevAsst = rows.length > 0 ? rows[rows.length - 1] : priorAssistant;
        if (prevAsst?.kind === "assistant" && prevAsst.id !== e.id && !prevAsst.projectedTool) {
          const prevNorm = normalizeAssistantDedupText(prevAsst.text);
          const nextNorm = normalizeAssistantDedupText(answer);
          if (prevAsstWasPartial && rows.length > 0 && (nextNorm === prevNorm || nextNorm.startsWith(prevNorm) || prevNorm.startsWith(nextNorm))) {
            prevAsst.text = !e.partial || nextNorm.length >= prevNorm.length ? answer : prevAsst.text;
            prevAsst.ts = Math.max(prevAsst.ts, e.ts);
            if (e.pos) prevAsst.pos = e.pos;
            prevAsst.partial = e.partial;
            if (e.partial) { prevAsst.streaming = true; activeStreamingRowIdx = rows.length - 1; }
            else delete prevAsst.streaming;
            if (e.model) prevAsst.model = e.model;
            if (!e.partial && !promoPlan.hasUnconfirmedCall && i >= maxPromotedResultIdx && i < events.length - 1) {
              lastBarrierEventIdx = i; lastBarrierRowCount = rows.length;
              lastBarrierCallIdCount = seenCallIdsList.length; lastBarrierResultIdCount = seenResultIdsList.length;
              barrierPromotedScopeCalls = new Set(activePromotedScopeCalls);
            }
            break;
          }
          if (
            !e.partial &&
            !prevAsst.partial &&
            canCoalesceFinalDuplicateAssistant(
              { id: prevAsst.id, ts: prevAsst.ts, pos: prevAsst.pos, normText: prevNorm, fromProjectedTool: Boolean(prevAsst.projectedTool) },
              { id: e.id, ts: e.ts, pos: e.pos, normText: nextNorm, partial: e.partial },
              FINAL_ASSISTANT_DUP_WINDOW_MS,
            )
          ) {
            if (e.model && !prevAsst.model) {
              if (rows.length > 0) {
                prevAsst.model = e.model;
                if (rows.length === lastBarrierRowCount) {
                  lastBarrierEventIdx = -1; lastBarrierRowCount = 0; lastBarrierCallIdCount = 0; lastBarrierResultIdCount = 0;
                }
              } else {
                mutatedPriorAssistant = true;
              }
            }
            break;
          }
        }
        rows.push({ kind: "assistant", id: e.id, text: answer, ts: e.ts, pos: e.pos, partial: e.partial, ...(e.partial ? { streaming: true } : {}), ...(e.model ? { model: e.model } : {}) });
        if (e.partial) activeStreamingRowIdx = rows.length - 1;
        if (!e.partial && !promoPlan.hasUnconfirmedCall && i >= maxPromotedResultIdx && i < events.length - 1) {
          lastBarrierEventIdx = i; lastBarrierRowCount = rows.length;
          lastBarrierCallIdCount = seenCallIdsList.length; lastBarrierResultIdCount = seenResultIdsList.length;
          barrierPromotedScopeCalls = new Set(activePromotedScopeCalls);
        }
        break;
      }
      case "reasoning": {
        if (!e.text.trim()) break;
        const text = e.text.trim();
        const prevThink = mode === "compact" ? pending[pending.length - 1] : rows[rows.length - 1];
        const prevThinkWasStreaming = Boolean(prevThink?.kind === "thinking" && prevThink.streaming);
        clearPriorStreaming();
        finalizeOpenSteps();
        if (prevThink?.kind === "thinking" && prevThink.id !== e.id) {
          const prevNorm = normalizeAssistantDedupText(prevThink.text);
          const nextNorm = normalizeAssistantDedupText(text);
          const isPartialUpgrade = prevThinkWasStreaming && (nextNorm === prevNorm || nextNorm.startsWith(prevNorm) || prevNorm.startsWith(nextNorm));
          if (isPartialUpgrade || (!prevThinkWasStreaming && !e.partial && prevNorm === nextNorm)) {
            prevThink.text = !e.partial || nextNorm.length >= prevNorm.length ? text : prevThink.text;
            prevThink.ts = Math.max(prevThink.ts, e.ts);
            if (e.pos) prevThink.pos = e.pos;
            if (e.partial) {
              prevThink.streaming = true;
              if (mode === "compact") pendingHasStreamingThinking = true;
              else activeStreamingRowIdx = rows.length - 1;
            } else {
              delete prevThink.streaming;
            }
            break;
          }
        }
        if (mode === "compact") {
          pending.push({ kind: "thinking", id: e.id, text, ts: e.ts, pos: e.pos, ...(e.partial ? { streaming: true } : {}) });
          if (e.partial) pendingHasStreamingThinking = true;
        } else {
          flushPending();
          rows.push({ kind: "thinking", id: e.id, text, ts: e.ts, pos: e.pos, defaultOpen: mode === "expanded", ...(e.partial ? { streaming: true } : {}) });
          if (e.partial) activeStreamingRowIdx = rows.length - 1;
        }
        break;
      }
      case "system": {
        if (!e.text.trim()) break;
        if (e.subtype === CHAT_DELIVERABLE_EVENT_SUBTYPE) {
          const item = parseChatDeliverableEvent(e);
          if (item) { clearPriorStreaming(); finalizeOpenSteps(); flushPending(); rows.push({ kind: "deliverable", id: e.id, item, ts: e.ts, pos: e.pos }); break; }
        }
        const parsedOut = parseLocalCommandOutputTag(e.text);
        const cleanBody = (parsedOut?.body ?? e.text).trim();
        if (!cleanBody || isDismissedCommandOutput(cleanBody)) break;
        const subLower = e.subtype?.trim().toLowerCase();
        if (subLower === "session_reset" || subLower === "session_cleared") {
          clearPriorStreaming();
          finalizeOpenSteps();
          flushPending();
          rows.push({
            kind: "session_reset",
            id: e.id,
            summary: e.summary?.trim() || "已清空上下文，开启新对话",
            command: cleanBody.startsWith("/") ? cleanBody : undefined,
            ts: e.ts,
            pos: e.pos,
          });
          break;
        }
        if (subLower === "compact" || subLower === "checkpoint" || subLower === "compact_boundary") {
          clearPriorStreaming();
          finalizeOpenSteps();
          flushPending();
          rows.push({
            kind: "compact_notice",
            id: e.id,
            summary: e.summary?.trim() || "上下文已压缩",
            text: cleanBody,
            ts: e.ts,
            pos: e.pos,
          });
          break;
        }
        if (e.subtype === "command_output" || e.subtype === "command_error" || parsedOut) {
          clearPriorStreaming();
          finalizeOpenSteps();
          flushPending();
          const isError = e.subtype === "command_error" || Boolean(parsedOut?.isError) || isCommandErrorOutput(cleanBody);
          const command = e.summary?.trim() || (isError ? "命令失败" : "命令输出");
          const prevCmd = rows[rows.length - 1];
          if (prevCmd?.kind === "command_result") {
            const mergedLabel = mergeAdjacentSplitCommandLabel(prevCmd, { command, text: cleanBody, isError, ts: e.ts });
            if (mergedLabel) {
              prevCmd.command = mergedLabel;
              break;
            }
          }
          rows.push({ kind: "command_result", id: e.id, command, text: cleanBody, isError, ts: e.ts, pos: e.pos });
          break;
        }
        const note: Intermediate = {
          kind: "system",
          id: e.id,
          summary: e.summary?.trim() || systemSummary(e.text),
          text: e.text.trim(),
          ts: e.ts,
          pos: e.pos,
        };
        if (mode !== "expanded") {
          pending.push(note);
        } else {
          flushPending();
          rows.push(note);
        }
        break;
      }
      case "tool_call": {
        clearPriorStreaming();
        const promoted = promoPlan.promotedByCallIndex.get(i);
        if (promoted) {
          finalizeOpenSteps();
          flushPending();
          if (collectBarrierCallIds) seenCallIdsList.push(e.call_id);
          if (e.call_id) activePromotedScopeCalls.add(`${e.session}\u0000${e.call_id}`);
          maxPromotedResultIdx = Math.max(maxPromotedResultIdx, promoted.resultIndex);
          rows.push({ kind: "assistant", id: e.id, text: promoted.text, ts: e.ts, pos: e.pos, partial: false, projectedTool: promoted });
          break;
        }
        if (sawResultSinceLastCall) {
          finalizeOpenSteps();
        }
        const step: ToolStep = {
          id: e.id, callId: e.call_id, name: e.name, session: e.session, category: toolCategory(e.name),
          input: e.input, summary: toolInputSummary(e.input, e.name), ts: e.ts, running: true, isError: false,
        };
        pushOpenCall(e.call_id, step);
        if (collectBarrierCallIds) seenCallIdsList.push(e.call_id);
        openSteps.add(step);
        if (isInteractiveQuestionToolName(step.name)) openQuestions++;
        if (isUnfoldableInteractiveTool(step.name)) {
          flushPending();
          rows.push({ kind: "tool", id: e.id, ts: e.ts, pos: e.pos, step });
        } else {
          pending.push({ kind: "tool", id: e.id, ts: e.ts, pos: e.pos, step });
        }
        break;
      }
      case "tool_result": {
        clearPriorStreaming();
        if (collectBarrierCallIds) {
          seenCallIdsList.push(e.call_id);
          seenResultIdsList.push(e.id);
        }
        if (promoPlan.suppressedResultIndices.has(i)) break;
        let existing: ToolStep | undefined = shiftOpenCall(e.call_id, e.session);
        const matchedOpen = Boolean(existing);
        if (!existing) {
          // Allow idempotent streaming updates to the exact same tool_result event ID without
          // letting a reused call_id (e.g. DeepSeek `call_0` across turns) overwrite historical results.
          const prevCompleted = lastCompletedByCallId.get(e.call_id);
          if (prevCompleted && prevCompleted.result?.id === e.id) {
            existing = prevCompleted;
          }
        }
        // Handle upstream transcript FIFO call_id drift: if an ask_question tool call is still
        // running and this tool_result carries its A1:/A2: answers under an older call_id,
        // pair it with the open ask_question step so it stops spinning immediately.
        if (openQuestions && (!existing || !existing.running || !isQuestionToolName(existing.name))) {
          const candidates = Array.from(openSteps);
          for (let j = candidates.length - 1; j >= 0; j -= 1) {
            const openCandidate = candidates[j]!;
            if (!openCandidate.running || !isQuestionToolName(openCandidate.name)) continue;
            const parsedQ = parseAskQuestionInput(openCandidate.input).questions;
            if (isAskQuestionResultOutput(e.output, parsedQ)) {
              if (matchedOpen && existing && existing !== openCandidate) {
                let q = openByCallId.get(existing.callId);
                if (!q) {
                  q = [];
                  openByCallId.set(existing.callId, q);
                }
                q.unshift(existing);
              }
              existing = openCandidate;
              removeOpenCall(openCandidate);
              break;
            }
          }
        }
        if (existing) {
          existing.result = e;
          existing.running = false;
          existing.isError =
            Boolean(e.is_error) ||
            (isUserVisibleMessageToolName(existing.name) &&
              !isConfirmedUserVisibleMessageResult(e.output, e.is_error, isAsyncUserVisibleMessageToolName(existing.name)));
          if (openSteps.delete(existing) && isInteractiveQuestionToolName(existing.name)) openQuestions--;
          lastCompletedByCallId.set(e.call_id, existing);
        } else {
          const step: ToolStep = {
            id: e.id, callId: e.call_id, name: e.name || "tool", session: e.session, category: toolCategory(e.name || "tool"),
            input: undefined, summary: "", result: e, ts: e.ts, running: false, isError: Boolean(e.is_error),
          };
          lastCompletedByCallId.set(e.call_id, step);
          if (isUnfoldableInteractiveTool(step.name)) {
            flushPending();
            rows.push({ kind: "tool", id: e.id, ts: e.ts, pos: e.pos, step });
          } else {
            pending.push({ kind: "tool", id: e.id, ts: e.ts, pos: e.pos, step });
          }
        }
        sawResultSinceLastCall = true;
        break;
      }
      case "turn_end": {
        activePromotedScopeCalls.clear();
        clearPriorStreaming();
        finalizeOpenSteps();
        flushPending();
        const prevIsNonTurnEnd = rows.length > 0 ? rows[rows.length - 1]?.kind !== "turn_end" : hasPriorNonTurnEndRow;
        if (prevIsNonTurnEnd) {
          rows.push({ kind: "turn_end", id: e.id, ts: e.ts, pos: e.pos });
        }
        break;
      }
      default:
        break; // usage, turn_start: omitted
    }
  }

  flushPending();
  const hasAssistantRow = finalizeRowsPass(rows, initialSawAssistantAfter);
  const barrierCallIds =
    collectBarrierCallIds && lastBarrierEventIdx >= 0
      ? new Set(seenCallIdsList.slice(0, lastBarrierCallIdCount))
      : new Set<string>();
  const barrierResultIds =
    collectBarrierCallIds && lastBarrierEventIdx >= 0
      ? new Set(seenResultIdsList.slice(0, lastBarrierResultIdCount))
      : new Set<string>();
  const allResultIds = collectBarrierCallIds && seenResultIdsList.length > 0 ? new Set(seenResultIdsList) : new Set<string>();
  // Because `finalizeOpenSteps()` closes all open calls before an assistant barrier, a later turn
  // reusing `call_0` (common on DeepSeek) can NEVER mutate a finalized prefix ToolStep; ONLY a
  // tail `tool_result` sharing an already-completed prefix `result.id` can mutate a prefix row.
  if (barrierResultIds.size && seenResultIdsList.slice(lastBarrierResultIdCount).some((id) => barrierResultIds.has(id))) {
    lastBarrierEventIdx = -1;
  }
  return {
    rows, lastBarrierEventIdx, lastBarrierRowCount, barrierCallIds, barrierResultIds, barrierPromotedScopeCalls,
    allResultIds, hasAssistantRow, ...(mutatedPriorAssistant ? { mutatedPriorAssistant: true } : {}),
  };
}

/**
 * Pairs `tool_call` and `tool_result` by `call_id` and formats non-message activity
 * according to the selected `ChatDisplayMode`:
 * - `"standard"` (default): keeps each thinking block standalone (collapsed by default) and
 *   folds contiguous tool runs or repeated retry/system notices.
 * - `"compact"`: folds contiguous thinking, visible system notes, and tool runs chronologically
 *   into a single cohesive `activity_group`.
 * - `"expanded"`: keeps every thinking block, system note, and tool group separate & open.
 */
export function foldConvEvents(events: ConvEvent[], mode: ChatDisplayMode = "standard"): ChatRow[] {
  return foldConvEventsInternal(events, mode, false, false).rows;
}

/**
 * Incrementally folds `events` by reusing finalized, immutable prefix `ChatRow`s before the
 * latest clean assistant-message barrier whenever no prefix event changed and no appended
 * `tool_result` shares an already-completed prefix `result.id`.
 * Preserves referential equality (`===`) on historical rows for React.memo (even when DeepSeek
 * reuses `call_0` across turns) and guarantees bit-for-bit structural equivalence with `foldConvEvents`.
 */
export function foldConvEventsIncremental(
  prevCache: IncrementalFoldCache | null,
  events: ConvEvent[],
  mode: ChatDisplayMode = "standard",
): IncrementalFoldResult {
  if (
    prevCache &&
    prevCache.mode === mode &&
    prevCache.prefixEventCount > 0 &&
    events.length >= prevCache.prefixEventCount
  ) {
    let canReuse = true;
    for (let k = 0; k < prevCache.prefixEventCount; k += 1) {
      if (events[k] !== prevCache.prefixEvents[k]) {
        canReuse = false;
        break;
      }
    }
    if (canReuse && prevCache.prefixResultIds.size > 0) {
      for (let k = prevCache.prefixEventCount; k < events.length; k += 1) {
        const ev = events[k]!;
        if (ev.kind === "tool_result" && prevCache.prefixResultIds.has(ev.id)) {
          canReuse = false;
          break;
        }
      }
    }
    if (canReuse) {
      const tailEvents = events.slice(prevCache.prefixEventCount);
      const lastPrefixRow = prevCache.prefixRows[prevCache.prefixRows.length - 1];
      const priorAssistant = lastPrefixRow?.kind === "assistant" ? lastPrefixRow : undefined;
      const tailRes = foldConvEventsInternal(tailEvents, mode, true, true, priorAssistant, false, prevCache.prefixPromotedScopeCalls);
      if (!tailRes.mutatedPriorAssistant) {
        const combinedRows = tailRes.rows.length
          ? [...prevCache.prefixRows, ...tailRes.rows]
          : prevCache.prefixRows;

        let nextCache: IncrementalFoldCache;
        if (tailRes.lastBarrierEventIdx >= 0) {
          const newPrefixEventCount = prevCache.prefixEventCount + tailRes.lastBarrierEventIdx + 1;
          const newPrefixRows = [
            ...prevCache.prefixRows,
            ...tailRes.rows.slice(0, tailRes.lastBarrierRowCount),
          ];
          let mergedCallIds = prevCache.prefixCallIds;
          if (tailRes.barrierCallIds.size > 0) {
            mergedCallIds = new Set(prevCache.prefixCallIds);
            for (const cid of tailRes.barrierCallIds) mergedCallIds.add(cid);
          }
          let mergedResultIds = prevCache.prefixResultIds;
          if (tailRes.barrierResultIds.size > 0) {
            mergedResultIds = new Set(prevCache.prefixResultIds);
            for (const rid of tailRes.barrierResultIds) mergedResultIds.add(rid);
          }
          nextCache = {
            mode, prefixEventCount: newPrefixEventCount, prefixEvents: events.slice(0, newPrefixEventCount),
            prefixRows: newPrefixRows, prefixCallIds: mergedCallIds, prefixResultIds: mergedResultIds,
            prefixPromotedScopeCalls: tailRes.barrierPromotedScopeCalls,
            allEvents: events.slice(), allRows: combinedRows,
            allResultIds: prevCache.allResultIds && tailRes.allResultIds.size > 0
              ? new Set([...prevCache.allResultIds, ...tailRes.allResultIds])
              : (prevCache.allResultIds ?? tailRes.allResultIds),
            hasAssistantRow: Boolean(prevCache.hasAssistantRow) || tailRes.hasAssistantRow,
          };
        } else {
          nextCache = {
            ...prevCache,
            allEvents: events.slice(),
            allRows: combinedRows,
            allResultIds: prevCache.allResultIds && tailRes.allResultIds.size > 0
              ? new Set([...prevCache.allResultIds, ...tailRes.allResultIds])
              : (prevCache.allResultIds ?? tailRes.allResultIds),
            hasAssistantRow: Boolean(prevCache.hasAssistantRow) || tailRes.hasAssistantRow,
          };
        }
        return {
          rows: combinedRows,
          cache: nextCache,
          reusedPrefixRows: prevCache.prefixRows.length,
        };
      }
    }
  }

  // O(K) prepend-suffix reuse path: when older history pages are prepended strictly before an
  // unchanged suffix starting at a clean user turn, fold only the prepended head and keep every
  // previously rendered suffix `ChatRow` reference (`===`) intact for React.memo.
  if (
    prevCache &&
    prevCache.mode === mode &&
    prevCache.allEvents &&
    prevCache.allRows &&
    prevCache.allEvents.length > 0 &&
    prevCache.allRows.length > 0 &&
    events.length > prevCache.allEvents.length
  ) {
    const shift = events.length - prevCache.allEvents.length;
    const prevFirstEv = prevCache.allEvents[0]!;
    const prevFirstRow = prevCache.allRows[0]!;
    let suffixMatches =
      prevFirstEv.kind === "user_message" &&
      !prevFirstEv.synthetic &&
      prevFirstRow.kind === "user";
    if (suffixMatches) {
      for (let k = 0; k < prevCache.allEvents.length; k += 1) {
        if (events[shift + k] !== prevCache.allEvents[k]) {
          suffixMatches = false;
          break;
        }
      }
    }
    if (suffixMatches) {
      const headEvents = events.slice(0, shift);
      const headLastEv = headEvents[headEvents.length - 1]!;
      const headEndsCleanEvent =
        (headLastEv.kind === "assistant_message" && !headLastEv.partial) || headLastEv.kind === "turn_end";
      if (headEndsCleanEvent) {
        const headRes = foldConvEventsInternal(headEvents, mode, false, true, undefined, Boolean(prevCache.hasAssistantRow));
        const hLen = headRes.rows.length;
        const headLastRow = hLen > 0 ? headRes.rows[hLen - 1] : undefined;
        const headPrevRow = hLen > 1 ? headRes.rows[hLen - 2] : undefined;
        const headEndsCleanRow =
          (headLastRow?.kind === "assistant" && !headLastRow.partial && !headLastRow.streaming) ||
          (headLastRow?.kind === "turn_end" &&
            headPrevRow?.kind === "assistant" &&
            !headPrevRow.partial &&
            !headPrevRow.streaming);
        let resultIdsDisjoint = true;
        if (headEndsCleanRow && prevCache.allResultIds && prevCache.allResultIds.size > 0 && headRes.allResultIds.size > 0) {
          for (const rid of headRes.allResultIds) {
            if (prevCache.allResultIds.has(rid)) {
              resultIdsDisjoint = false;
              break;
            }
          }
        }
        if (headEndsCleanRow && resultIdsDisjoint) {
          const combinedRows = [...headRes.rows, ...prevCache.allRows];
          const nextPrefixEventCount = prevCache.prefixEventCount > 0 ? shift + prevCache.prefixEventCount : 0;
          const nextPrefixEvents =
            nextPrefixEventCount > 0 ? [...headEvents, ...prevCache.prefixEvents] : [];
          const nextPrefixRows =
            nextPrefixEventCount > 0 ? [...headRes.rows, ...prevCache.prefixRows] : [];
          const mergedResultIds =
            prevCache.allResultIds && headRes.allResultIds.size > 0
              ? new Set([...headRes.allResultIds, ...prevCache.allResultIds])
              : (prevCache.allResultIds ?? headRes.allResultIds);
          const mergedPrefixResultIds =
            nextPrefixEventCount > 0
              ? headRes.allResultIds.size > 0
                ? new Set([...headRes.allResultIds, ...prevCache.prefixResultIds])
                : prevCache.prefixResultIds
              : new Set<string>();
          const nextCache: IncrementalFoldCache = {
            mode,
            prefixEventCount: nextPrefixEventCount,
            prefixEvents: nextPrefixEvents,
            prefixRows: nextPrefixRows,
            prefixCallIds: prevCache.prefixCallIds,
            prefixResultIds: mergedPrefixResultIds,
            allEvents: events.slice(),
            allRows: combinedRows,
            allResultIds: mergedResultIds,
            hasAssistantRow: Boolean(prevCache.hasAssistantRow) || headRes.hasAssistantRow,
          };
          return {
            rows: combinedRows,
            cache: nextCache,
            reusedPrefixRows: prevCache.allRows.length,
          };
        }
      }
    }
  }

  const full = foldConvEventsInternal(events, mode, false);
  const prefixEventCount = full.lastBarrierEventIdx >= 0 ? full.lastBarrierEventIdx + 1 : 0;
  const cache: IncrementalFoldCache = {
    mode, prefixEventCount,
    prefixEvents: prefixEventCount > 0 ? events.slice(0, prefixEventCount) : [],
    prefixRows: prefixEventCount > 0 ? full.rows.slice(0, full.lastBarrierRowCount) : [],
    prefixCallIds: prefixEventCount > 0 ? full.barrierCallIds : new Set(),
    prefixResultIds: prefixEventCount > 0 ? full.barrierResultIds : new Set(),
    prefixPromotedScopeCalls: prefixEventCount > 0 ? full.barrierPromotedScopeCalls : new Set(),
    allEvents: events.slice(), allRows: full.rows, allResultIds: full.allResultIds, hasAssistantRow: full.hasAssistantRow,
  };
  return { rows: full.rows, cache, reusedPrefixRows: 0 };
}
