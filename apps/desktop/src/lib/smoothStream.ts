import { useEffect, useRef, useState } from "react";
import {
  createSmoothStreamState, isStreamingPrefixCompatible, stepSmoothStream,
  type SmoothStreamState, type SmoothStreamOptions,
} from "../../../../packages/viewer-core/src/streamStep.ts";
export {
  createSmoothStreamState, isStreamingPrefixCompatible, stepSmoothStream, clampSurrogateSafeIndex,
  type SmoothStreamState, type SmoothStreamStepResult, type SmoothStreamOptions,
} from "../../../../packages/viewer-core/src/streamStep.ts";
export {
  type MarkdownPrefixSplit, type CollapsibleToggleState, splitStableMarkdownPrefix, normalizeReasoningText,
  extractThinkingPreview, syncCollapsibleDefaultOpen, toggleCollapsibleOpen,
} from "../../../../packages/viewer-core/src/streamMarkdown.ts";

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

function isTabHidden(): boolean {
  return typeof document !== "undefined" && Boolean(document.hidden);
}

export interface LiveArrivalItem {
  id: string;
  streamable: boolean;
  ts?: number;
}

export interface LiveArrivalTracker {
  scopeKey: string;
  hydrated: boolean;
  seenIds: Set<string>;
  freshIds: Set<string>;
  /** Arrival timestamp (ms) per fresh ID so idle/backgrounded rows expire instead of replaying on remount. */
  freshAt?: Map<string, number>;
}

const MAX_SEEN_ARRIVAL_IDS = 4000;
const MAX_FRESH_ARRIVAL_IDS = 16;
const LIVE_FRESH_WINDOW_MS = 20_000;
const FRESH_IDLE_TTL_MS = 6_000;

/** Creates a per-chat tracker distinguishing historical hydration from freshly arrived live AI rows. */
export function createLiveArrivalTracker(scopeKey = ""): LiveArrivalTracker {
  return {
    scopeKey,
    hydrated: false,
    seenIds: new Set<string>(),
    freshIds: new Set<string>(),
    freshAt: new Map<string, number>(),
  };
}

function addBoundedId(set: Set<string>, id: string, limit: number): void {
  if (set.has(id)) return;
  set.add(id);
  if (set.size > limit) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
}

function clearFresh(tracker: LiveArrivalTracker): void {
  tracker.freshIds.clear();
  tracker.freshAt?.clear();
}

function markFresh(tracker: LiveArrivalTracker, id: string, nowMs: number): void {
  if (!tracker.freshAt) tracker.freshAt = new Map<string, number>();
  if (tracker.freshIds.has(id)) return;
  tracker.freshIds.add(id);
  tracker.freshAt.set(id, nowMs);
  if (tracker.freshIds.size > MAX_FRESH_ARRIVAL_IDS) {
    const oldest = tracker.freshIds.values().next().value;
    if (oldest !== undefined) {
      tracker.freshIds.delete(oldest);
      tracker.freshAt.delete(oldest);
    }
  }
}

function pruneExpiredIdleFresh(tracker: LiveArrivalTracker, isWorking: boolean, nowMs: number): void {
  if (isWorking || !tracker.freshAt || tracker.freshIds.size === 0) return;
  for (const id of [...tracker.freshIds]) {
    const at = tracker.freshAt.get(id);
    if (at !== undefined && nowMs - at > FRESH_IDLE_TTL_MS) {
      tracker.freshIds.delete(id);
      tracker.freshAt.delete(id);
    }
  }
}

function isStaleTimestamp(ts: number | undefined, nowMs: number): boolean {
  return typeof ts === "number" && ts > 0 && Math.abs(nowMs - ts) > LIVE_FRESH_WINDOW_MS;
}

/**
 * Classifies which streamable row IDs arrived LIVE after the conversation hydrated.
 *
 * Guarantees:
 * - Opening an existing chat, switching agents/tabs/modes, hidden background catch-up,
 *   `session_replace` of a full history, or prepending older history (`loadOlderEvents`)
 *   NEVER marks old or off-screen messages as fresh (zero fake replay).
 * - Only genuinely live `assistant` / `thinking` rows arriving while the chat is visible
 *   animate smoothly from char 0, and finished idle rows expire quickly so remounting
 *   never replays them.
 */
export function updateLiveArrivalTracker(
  tracker: LiveArrivalTracker,
  input: {
    scopeKey: string;
    items: readonly LiveArrivalItem[];
    isWorking?: boolean;
    /** Set true when the chat is known to be loaded-empty (e.g. fresh session or user just sent a prompt). */
    emptyReady?: boolean;
    /** False when the chat tab/pane is hidden or unfocused; hidden arrivals are absorbed silently. */
    isVisible?: boolean;
    nowMs?: number;
  },
): ReadonlySet<string> {
  const { scopeKey, items, isWorking = false, emptyReady = false, isVisible = true } = input;
  const nowMs = typeof input.nowMs === "number" && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();

  if (tracker.scopeKey !== scopeKey) {
    tracker.scopeKey = scopeKey;
    tracker.hydrated = false;
    tracker.seenIds.clear();
    clearFresh(tracker);
  }

  // While the pane/tab is hidden (e.g. background tab, Terminal mode, hibernated DOM), absorb
  // all arriving rows into seenIds and drop any pending fresh animations so switching back
  // renders completed text immediately with zero fake streaming.
  if (!isVisible) {
    if (items.length > 0) {
      tracker.hydrated = true;
      for (const item of items) {
        addBoundedId(tracker.seenIds, item.id, MAX_SEEN_ARRIVAL_IDS);
      }
    }
    clearFresh(tracker);
    return tracker.freshIds;
  }

  pruneExpiredIdleFresh(tracker, isWorking, nowMs);

  if (items.length === 0) {
    if (emptyReady) tracker.hydrated = true;
    return tracker.freshIds;
  }

  if (!tracker.hydrated) {
    tracker.hydrated = true;
    for (const item of items) {
      addBoundedId(tracker.seenIds, item.id, MAX_SEEN_ARRIVAL_IDS);
    }
    // DeepSeek Harness parity: entering/hydrating a chat with existing messages NEVER replays
    // from character 0; only genuinely new arrivals after hydration animate.
    return tracker.freshIds;
  }

  let lastSeenIdx = -1;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (tracker.seenIds.has(items[i]!.id)) {
      lastSeenIdx = i;
      break;
    }
  }

  // Full session_replace / rewind OR initial historical batch arriving after a premature
  // emptyReady: re-hydrate cleanly without replaying history.
  const looksLikeHistoricalBatch =
    lastSeenIdx < 0 &&
    ((items.length > 2 && tracker.seenIds.size > 0) ||
      (tracker.seenIds.size === 0 &&
        (items.length > 3 || items.some((it) => it.streamable && isStaleTimestamp(it.ts, nowMs)))));
  if (looksLikeHistoricalBatch) {
    tracker.seenIds.clear();
    clearFresh(tracker);
    for (const item of items) {
      addBoundedId(tracker.seenIds, item.id, MAX_SEEN_ARRIVAL_IDS);
    }
    return tracker.freshIds;
  }

  // Large multi-row tail backfill while idle (e.g. reconnect or catch-up after being away)
  // should render immediately instead of replaying several completed turns.
  let newTailStreamable = 0;
  if (!isWorking) {
    for (let i = Math.max(0, lastSeenIdx + 1); i < items.length; i += 1) {
      const item = items[i]!;
      if (!tracker.seenIds.has(item.id) && item.streamable) newTailStreamable += 1;
    }
  }
  const suppressIdleBackfill = !isWorking && newTailStreamable > 3;

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    if (tracker.seenIds.has(item.id)) continue;
    addBoundedId(tracker.seenIds, item.id, MAX_SEEN_ARRIVAL_IDS);
    // Rows inserted BEFORE the last known row are prepended older history — never animate them.
    if (i > lastSeenIdx && item.streamable) {
      if (suppressIdleBackfill) continue;
      if (!isWorking && isStaleTimestamp(item.ts, nowMs)) continue;
      markFresh(tracker, item.id, nowMs);
    }
  }

  return tracker.freshIds;
}

/**
 * React hook that drives an isolated uncapped-Hz `requestAnimationFrame` reveal strictly inside the
 * active streaming leaf component.
 *
 * Guarantees:
 * - Zero fake replay on history load / session switch (`animateFromStart` defaults to `false`).
 * - Smooth reveal from char 0 when `animateFromStart` is enabled for freshly arrived live messages,
 *   with optional `allowDrainAfterStop` so JSONL block arrivals glide cleanly to 100% even if the
 *   turn completes mid-reveal.
 * - Instant synchronous snap on `opts.instant`, `prefers-reduced-motion: reduce`, `document.hidden`,
 *   or when `targetText` shrinks / rewrites non-monotonically.
 * - Uninterrupted locked rAF cadence across incoming SSE chunks until fully caught up, then 0% CPU.
 */
const CONSUMED_INITIAL_STREAM_KEYS = new Set<string>();
const MAX_CONSUMED_INITIAL_STREAM_KEYS = 1000;

/**
 * Claims one-shot permission for a message (`streamKey`) to reveal from char 0.
 * Any subsequent mount for the same message (tab switch, mode toggle, split resize, hibernation wake)
 * returns `false` so already-seen text renders immediately without fake left-to-right replay.
 */
export function claimInitialStreamAnimation(streamKey?: string): boolean {
  if (!streamKey) return true;
  if (CONSUMED_INITIAL_STREAM_KEYS.has(streamKey)) return false;
  CONSUMED_INITIAL_STREAM_KEYS.add(streamKey);
  if (CONSUMED_INITIAL_STREAM_KEYS.size > MAX_CONSUMED_INITIAL_STREAM_KEYS) {
    const oldest = CONSUMED_INITIAL_STREAM_KEYS.values().next().value;
    if (oldest !== undefined) CONSUMED_INITIAL_STREAM_KEYS.delete(oldest);
  }
  return true;
}

export function resetConsumedStreamKeysForTest(): void {
  CONSUMED_INITIAL_STREAM_KEYS.clear();
}

export function useSmoothStreamText(
  targetText: string,
  streaming: boolean,
  opts?: SmoothStreamOptions,
): { displayedText: string; isAnimating: boolean } {
  const canRaf = typeof requestAnimationFrame === "function" && typeof cancelAnimationFrame === "function";
  const hardInstant = Boolean(opts?.instant) || !canRaf || prefersReducedMotion() || isTabHidden();
  const allowDrain = Boolean(opts?.allowDrainAfterStop);
  const shouldAnimate = !hardInstant && (streaming || allowDrain);

  const stateRef = useRef<SmoothStreamState | null>(null);
  if (stateRef.current === null) {
    const startFromZero =
      Boolean(opts?.animateFromStart) &&
      shouldAnimate &&
      claimInitialStreamAnimation(opts?.streamKey);
    stateRef.current = createSmoothStreamState(startFromZero ? 0 : targetText.length);
  }
  const initialLen = stateRef.current.displayedLen;
  const prevTargetRef = useRef<string>(targetText);
  const targetTextRef = useRef<string>(targetText);
  const streamingRef = useRef<boolean>(streaming);
  const allowDrainRef = useRef<boolean>(allowDrain);
  const optsRef = useRef<SmoothStreamOptions | undefined>(opts);
  const rafIdRef = useRef<number | null>(null);
  const lastRenderedLenRef = useRef<number>(initialLen);
  const [, setDisplayedLen] = useState<number>(() => initialLen);

  targetTextRef.current = targetText;
  streamingRef.current = streaming;
  allowDrainRef.current = allowDrain;
  optsRef.current = opts;

  const compatible = isStreamingPrefixCompatible(
    prevTargetRef.current,
    targetText,
    stateRef.current.displayedLen,
  );

  if (!shouldAnimate || !compatible || targetText.length < stateRef.current.displayedLen) {
    stateRef.current = {
      displayedLen: targetText.length,
      carry: 0,
      lastFrameMs: null,
    };
  }
  prevTargetRef.current = targetText;

  const effectiveLen = Math.min(stateRef.current.displayedLen, targetText.length);
  lastRenderedLenRef.current = effectiveLen;
  const displayedText = effectiveLen >= targetText.length ? targetText : targetText.slice(0, effectiveLen);
  const isAnimating = shouldAnimate && effectiveLen < targetText.length;

  // Effect A: Own unmount cancellation ONLY so `streaming: true -> false` with `allowDrainAfterStop: true`
  // NEVER cancels an active draining rAF loop mid-reveal.
  useEffect(() => {
    return () => {
      if (rafIdRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, []);

  // Effect B: Snap & cancel when animation is disabled (`!shouldAnimate`), or watch tab hide while active.
  // Cleanup ONLY unregisters `visibilitychange` — NEVER cancels an active draining rAF on state flips.
  useEffect(() => {
    if (!shouldAnimate) {
      if (rafIdRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      const fullLen = targetTextRef.current.length;
      if (stateRef.current && stateRef.current.displayedLen !== fullLen) {
        stateRef.current = {
          displayedLen: fullLen,
          carry: 0,
          lastFrameMs: null,
        };
        setDisplayedLen(fullLen);
      }
      return;
    }

    const onVisibilityChange = () => {
      if (!isTabHidden()) return;
      if (rafIdRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      const fullLen = targetTextRef.current.length;
      if (stateRef.current && stateRef.current.displayedLen !== fullLen) {
        stateRef.current = { displayedLen: fullLen, carry: 0, lastFrameMs: null };
        setDisplayedLen(fullLen);
      }
    };

    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }

    return () => {
      if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, [shouldAnimate]);

  // Effect C: Lazily start the rAF loop when new text arrives or drain continues, without cancelling an active loop.
  useEffect(() => {
    if (!shouldAnimate || !canRaf) return;
    if (!stateRef.current || stateRef.current.displayedLen >= targetText.length) return;
    if (rafIdRef.current !== null) return;

    const tick = (nowMs: number) => {
      rafIdRef.current = null;
      const curTarget = targetTextRef.current;
      const curStreaming = streamingRef.current;
      const curAllowDrain = allowDrainRef.current;
      const curOpts = optsRef.current;

      if ((!curStreaming && !curAllowDrain) || Boolean(curOpts?.instant) || prefersReducedMotion() || isTabHidden() || !stateRef.current) {
        stateRef.current = {
          displayedLen: curTarget.length,
          carry: 0,
          lastFrameMs: null,
        };
        if (lastRenderedLenRef.current !== curTarget.length) {
          lastRenderedLenRef.current = curTarget.length;
          setDisplayedLen(curTarget.length);
        }
        return;
      }

      const res = stepSmoothStream(stateRef.current, curTarget, nowMs, curOpts);
      stateRef.current = res.state;
      if (res.state.displayedLen !== lastRenderedLenRef.current) {
        lastRenderedLenRef.current = res.state.displayedLen;
        setDisplayedLen(res.state.displayedLen);
      }
      if (res.active) {
        rafIdRef.current = requestAnimationFrame(tick);
      } else {
        stateRef.current = {
          ...res.state,
          lastFrameMs: null,
        };
      }
    };

    rafIdRef.current = requestAnimationFrame(tick);
  }, [allowDrain, canRaf, shouldAnimate, streaming, targetText]);

  return { displayedText, isAnimating };
}
