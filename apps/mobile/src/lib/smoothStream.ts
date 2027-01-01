import { useEffect, useRef, useState } from "react";
import {
  createSmoothStreamState, isStreamingPrefixCompatible, stepSmoothStream,
  type SmoothStreamState, type SmoothStreamOptions as StreamOptions,
} from "../../../../packages/viewer-core/src/streamStep.ts";
export {
  createSmoothStreamState, isStreamingPrefixCompatible, stepSmoothStream, clampSurrogateSafeIndex,
  type SmoothStreamState, type SmoothStreamStepResult,
} from "../../../../packages/viewer-core/src/streamStep.ts";
export {
  type MarkdownPrefixSplit, type CollapsibleToggleState, splitStableMarkdownPrefix, normalizeReasoningText,
  extractThinkingPreview, syncCollapsibleDefaultOpen, toggleCollapsibleOpen,
} from "../../../../packages/viewer-core/src/streamMarkdown.ts";

export interface SmoothStreamOptions extends StreamOptions {
  /** Throttle React commits on mobile independently of the shared reveal algorithm. */
  commitIntervalMs?: number;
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
 * Classifies which streamable row IDs arrived LIVE after the conversation hydrated on Mobile.
 * Guarantees zero fake replay on history load, tab/page switches, hidden background catch-up,
 * or prepended older pages while smoothly streaming genuinely live assistant/thinking blocks.
 */
export function updateLiveArrivalTracker(
  tracker: LiveArrivalTracker,
  input: {
    scopeKey: string;
    items: readonly LiveArrivalItem[];
    isWorking?: boolean;
    emptyReady?: boolean;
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
    // from character 0 ("进去就流式住"); only genuinely new arrivals after hydration animate.
    return tracker.freshIds;
  }

  let lastSeenIdx = -1;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (tracker.seenIds.has(items[i]!.id)) {
      lastSeenIdx = i;
      break;
    }
  }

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
    if (i > lastSeenIdx && item.streamable) {
      if (suppressIdleBackfill) continue;
      if (!isWorking && isStaleTimestamp(item.ts, nowMs)) continue;
      markFresh(tracker, item.id, nowMs);
    }
  }

  return tracker.freshIds;
}

/**
 * React hook driving an isolated uncapped-Hz `requestAnimationFrame` reveal strictly inside the
 * active streaming leaf component on Mobile (Hermes/Fabric & Web).
 */
const CONSUMED_INITIAL_STREAM_KEYS = new Set<string>();
const MAX_CONSUMED_INITIAL_STREAM_KEYS = 1000;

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
  const hardInstant = Boolean(opts?.instant) || !canRaf;
  const allowDrain = Boolean(opts?.allowDrainAfterStop);
  const shouldAnimate = !hardInstant && (streaming || allowDrain);
  const streamKey = opts?.streamKey;

  const stateRef = useRef<SmoothStreamState | null>(null);
  const prevStreamKeyRef = useRef<string | undefined>(streamKey);
  const rafIdRef = useRef<number | null>(null);
  const lastCommitMsRef = useRef<number>(0);
  if (stateRef.current === null) {
    const startFromZero = Boolean(opts?.animateFromStart) && shouldAnimate && claimInitialStreamAnimation(streamKey);
    stateRef.current = createSmoothStreamState(startFromZero ? 0 : targetText.length);
  }
  const initialLen = stateRef.current.displayedLen;
  const prevTargetRef = useRef<string>(targetText);
  const targetTextRef = useRef<string>(targetText);
  const streamingRef = useRef<boolean>(streaming);
  const allowDrainRef = useRef<boolean>(allowDrain);
  const optsRef = useRef<SmoothStreamOptions | undefined>(opts);
  const lastRenderedLenRef = useRef<number>(initialLen);
  const [, setDisplayedLen] = useState<number>(() => initialLen);

  // Reset per-message state cleanly when a FlashList v2 cell is recycled for a new message.
  if (streamKey !== prevStreamKeyRef.current) {
    prevStreamKeyRef.current = streamKey;
    if (rafIdRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    const startFromZero = Boolean(opts?.animateFromStart) && shouldAnimate && claimInitialStreamAnimation(streamKey);
    stateRef.current = createSmoothStreamState(startFromZero ? 0 : targetText.length);
    prevTargetRef.current = targetText;
    lastRenderedLenRef.current = stateRef.current.displayedLen;
    lastCommitMsRef.current = 0;
  }

  targetTextRef.current = targetText;
  streamingRef.current = streaming;
  allowDrainRef.current = allowDrain;
  optsRef.current = opts;

  const compatible = isStreamingPrefixCompatible(prevTargetRef.current, targetText, stateRef.current.displayedLen);
  if (!shouldAnimate || !compatible || targetText.length < stateRef.current.displayedLen) {
    stateRef.current = { displayedLen: targetText.length, carry: 0, lastFrameMs: null };
  }
  prevTargetRef.current = targetText;

  const effectiveLen = Math.min(stateRef.current.displayedLen, targetText.length);
  lastRenderedLenRef.current = effectiveLen;
  const displayedText = effectiveLen >= targetText.length ? targetText : targetText.slice(0, effectiveLen);
  const isAnimating = shouldAnimate && effectiveLen < targetText.length;

  useEffect(() => () => {
    if (rafIdRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (shouldAnimate) return;
    if (rafIdRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    const fullLen = targetTextRef.current.length;
    if (stateRef.current && stateRef.current.displayedLen !== fullLen) {
      stateRef.current = { displayedLen: fullLen, carry: 0, lastFrameMs: null };
      setDisplayedLen(fullLen);
    }
  }, [shouldAnimate]);

  useEffect(() => {
    if (!shouldAnimate || !canRaf) return;
    if (!stateRef.current || stateRef.current.displayedLen >= targetText.length) return;
    if (rafIdRef.current !== null) return;

    const tick = (nowMs: number) => {
      rafIdRef.current = null;
      const curTarget = targetTextRef.current;
      const curOpts = optsRef.current;

      if ((!streamingRef.current && !allowDrainRef.current) || Boolean(curOpts?.instant) || !stateRef.current) {
        stateRef.current = { displayedLen: curTarget.length, carry: 0, lastFrameMs: null };
        if (lastRenderedLenRef.current !== curTarget.length) {
          lastRenderedLenRef.current = curTarget.length;
          setDisplayedLen(curTarget.length);
        }
        return;
      }

      const res = stepSmoothStream(stateRef.current, curTarget, nowMs, curOpts);
      stateRef.current = res.state;
      const minInterval = curOpts?.commitIntervalMs ?? 0;
      const shouldCommit = !res.active || minInterval <= 0 || lastCommitMsRef.current === 0 || nowMs - lastCommitMsRef.current >= minInterval;
      if (shouldCommit && res.state.displayedLen !== lastRenderedLenRef.current) {
        lastCommitMsRef.current = nowMs;
        lastRenderedLenRef.current = res.state.displayedLen;
        setDisplayedLen(res.state.displayedLen);
      }
      if (res.active) rafIdRef.current = requestAnimationFrame(tick);
      else stateRef.current = { ...res.state, lastFrameMs: null };
    };

    rafIdRef.current = requestAnimationFrame(tick);
  }, [allowDrain, canRaf, shouldAnimate, streaming, streamKey, targetText]);

  return { displayedText, isAnimating };
}
