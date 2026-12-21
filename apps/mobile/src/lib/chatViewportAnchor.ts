/**
 * Pure, zero-runtime-dependency state machine for the mobile golden reading viewport.
 *
 * After a user sends a message, the active turn's user prompt is anchored near the top
 * of the chat viewport with soft breathing room (`GOLDEN_TOP_BREATHING_PX`), while an
 * adaptive bottom spacer opens space below for thinking and streaming replies to grow
 * smoothly downward without pushing the prompt upward:
 *
 *   bottomSpacerHeight = activeAnchorActive
 *     ? Math.max(0, viewportHeight - activeTurnHeight - topBreathingPx - baseBottomInsetPx)
 *     : userScrolledAway && frozenSpacerHeight !== null
 *       ? frozenSpacerHeight
 *       : 0
 *
 * Core invariants:
 * - While `activeTurnHeight <= viewportHeight - topBreathingPx - baseBottomInsetPx`,
 *   every `+ΔH` streaming growth contracts `bottomSpacerHeight` by the exact `-ΔH`,
 *   keeping the active user prompt top Y coordinate locked at `topBreathingPx` (0px drift).
 * - Works identically for 1-message short threads and 200-message long threads.
 * - On manual user drag (`markUserScrolledAway`), immediately releases auto-pin control
 *   (`shouldPinToAnchor = false`, never stealing scroll back while AI streams) while
 *   freezing `bottomSpacerHeight` at its current height so the inverted list experiences
 *   0px jump underneath the user's finger. The frozen spacer resets cleanly on the next
 *   send (`activateViewportAnchorForTurn`) or thread clear/switch (`clearViewportAnchor`).
 * - Recomputes seamlessly when soft keyboard dismissal enlarges `viewportHeight`.
 */

/**
 * Editorial breathing room (px) between the chat viewport top edge and the anchored
 * user prompt bubble. Chosen to keep ~1 comfortable line-height margin across 320–430dp screens.
 */
export const GOLDEN_TOP_BREATHING_PX = 16;

/**
 * Sub-pixel measurement epsilon (px) to filter fractional DPR layout jitter and prevent
 * redundant state updates or layout oscillation loops.
 */
export const VIEWPORT_HEIGHT_EPSILON_PX = 0.5;

/**
 * Bounded capacity of the rolling per-item height measurement map so long conversations
 * never accumulate unbounded measurement entries in memory.
 */
export const MAX_TRACKED_TURN_HEIGHT_ENTRIES = 128;

export interface ChatViewportAnchorOptions {
  readonly topBreathingPx?: number;
  readonly baseBottomInsetPx?: number;
  readonly viewportHeight?: number;
}

export interface ChatViewportAnchorState {
  /** Stable render key / ID of the user message that started the anchored turn, or null when idle. */
  readonly activeTurnId: string | null;
  /** Monotonic send counter incremented on each new anchored user turn. */
  readonly sendEpoch: number;
  /** Real measured height (px) of the scrollable viewport from `onLayout`. */
  readonly viewportHeight: number;
  /**
   * Real measured visual height (px) of the active turn:
   * active user bubble + inter-item separators + active thinking/reply/tool items.
   */
  readonly activeTurnHeight: number;
  /** Set immediately on manual user drag so the viewport never fights user scrolling. */
  readonly userScrolledAway: boolean;
  /**
   * Frozen spacer height captured at the exact instant the user begins dragging so an
   * inverted list never collapses underneath the user's finger (`0px` touch-start jump).
   * Cleared on the next `activateViewportAnchorForTurn` or `clearViewportAnchor`.
   */
  readonly frozenSpacerHeight: number | null;
  /** Top breathing margin (px) between viewport top and anchored user bubble top. */
  readonly topBreathingPx: number;
  /** Fixed visual bottom padding/inset (px) already present underneath the dynamic spacer. */
  readonly baseBottomInsetPx: number;
}

export interface ChatViewportAnchorMetrics {
  /** True when an active turn is measured, viewport is laid out, and user has not dragged away. */
  readonly activeAnchorActive: boolean;
  /** Adaptive bottom spacer height (px) placed beneath the newest turn item (>= 0). */
  readonly bottomSpacerHeight: number;
  /** True when send/layout transitions should keep the list pinned at the anchor edge (offset 0 in inverted lists). */
  readonly shouldPinToAnchor: boolean;
  /**
   * Projected visual top Y coordinate (px from viewport top) of the active user bubble
   * when pinned at offset 0. Equals `topBreathingPx` whenever the turn fits inside one viewport.
   */
  readonly projectedUserBubbleTopY: number;
  /** True once the active turn exceeds one golden reading viewport and the spacer naturally hits 0. */
  readonly turnOverflowsViewport: boolean;
}

export interface ViewportDragReleaseProps {
  readonly onScrollBeginDrag: () => void;
}

export interface ComputeMeasuredTurnHeightInput {
  readonly activeTurnKeys: readonly string[] | null;
  readonly heightsByKey: ReadonlyMap<string, number>;
  readonly rowGapPx: number;
  readonly trailingIndicatorHeight?: number;
  /**
   * Previous standalone thinking/status indicator height preserved as a transition floor
   * while a newly mounted active-turn item (e.g. first assistant bubble) awaits its initial
   * `onLayout`, eliminating any 1-frame upward spacer bounce during Thinking -> Bubble handoff.
   */
  readonly pendingTransitionFloorHeight?: number;
}

export interface InvertedAnchorRowLike {
  readonly id: string;
  readonly type: string;
  readonly eventId?: string;
}

export interface ResolveInvertedTurnAnchorInput {
  readonly rows: readonly InvertedAnchorRowLike[];
  readonly startIndex?: number;
  readonly activeTurnId: string | null;
  readonly resolvedCanonicalId: string | null;
  readonly echoedCanonicalId: string | null;
  readonly baselineUserIds: ReadonlySet<string> | null;
}

export interface ResolveInvertedTurnAnchorResult {
  readonly index: number;
  readonly canonicalId: string | null;
}

function sanitizeNonNegativePx(value: number | undefined, fallback = 0): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return value > 0 ? value : 0;
}

export function createChatViewportAnchorState(
  options?: ChatViewportAnchorOptions,
): ChatViewportAnchorState {
  return {
    activeTurnId: null,
    sendEpoch: 0,
    viewportHeight: sanitizeNonNegativePx(options?.viewportHeight, 0),
    activeTurnHeight: 0,
    userScrolledAway: false,
    frozenSpacerHeight: null,
    topBreathingPx: sanitizeNonNegativePx(options?.topBreathingPx, GOLDEN_TOP_BREATHING_PX),
    baseBottomInsetPx: sanitizeNonNegativePx(options?.baseBottomInsetPx, 0),
  };
}

/**
 * Engages (or retargets) the golden reading anchor for a newly sent user turn.
 * Immediately clears `userScrolledAway` and `frozenSpacerHeight` and bumps `sendEpoch` so
 * rapid consecutive sends cleanly transition focus to the latest prompt.
 */
export function activateViewportAnchorForTurn(
  state: ChatViewportAnchorState,
  turnId: string,
  initialTurnHeight?: number,
): ChatViewportAnchorState {
  const cleanId = typeof turnId === "string" ? turnId.trim() : "";
  if (!cleanId) return state;
  return {
    ...state,
    activeTurnId: cleanId,
    sendEpoch: state.sendEpoch + 1,
    activeTurnHeight: sanitizeNonNegativePx(initialTurnHeight, 0),
    userScrolledAway: false,
    frozenSpacerHeight: null,
  };
}

/**
 * Updates measured viewport height (and optional fixed bottom inset) from real `onLayout` metrics.
 * Preserves reference identity when deltas fall within `VIEWPORT_HEIGHT_EPSILON_PX`.
 */
export function updateViewportHeight(
  state: ChatViewportAnchorState,
  viewportHeight: number,
  baseBottomInsetPx?: number,
): ChatViewportAnchorState {
  const nextHeight = sanitizeNonNegativePx(viewportHeight, state.viewportHeight);
  const nextInset =
    baseBottomInsetPx === undefined
      ? state.baseBottomInsetPx
      : sanitizeNonNegativePx(baseBottomInsetPx, state.baseBottomInsetPx);
  if (
    Math.abs(nextHeight - state.viewportHeight) < VIEWPORT_HEIGHT_EPSILON_PX &&
    Math.abs(nextInset - state.baseBottomInsetPx) < VIEWPORT_HEIGHT_EPSILON_PX
  ) {
    return state;
  }
  return {
    ...state,
    viewportHeight: nextHeight,
    baseBottomInsetPx: nextInset,
  };
}

/**
 * Updates the measured visual height of the active turn (user bubble + thinking/reply/tool items).
 * Preserves reference identity when deltas fall within `VIEWPORT_HEIGHT_EPSILON_PX`.
 */
export function updateActiveTurnHeight(
  state: ChatViewportAnchorState,
  activeTurnHeight: number,
): ChatViewportAnchorState {
  const nextHeight = sanitizeNonNegativePx(activeTurnHeight, 0);
  if (Math.abs(nextHeight - state.activeTurnHeight) < VIEWPORT_HEIGHT_EPSILON_PX) {
    return state;
  }
  return {
    ...state,
    activeTurnHeight: nextHeight,
  };
}

/**
 * Immediately relinquishes golden viewport anchor auto-pin ownership when the user manually
 * drags the message list while freezing `bottomSpacerHeight` at its current height so the
 * inverted list experiences 0px jump underneath the user's finger.
 * Subsequent streaming growth or viewport resizes will never pull scroll back.
 */
export function markUserScrolledAway(
  state: ChatViewportAnchorState,
): ChatViewportAnchorState {
  if (state.userScrolledAway || state.activeTurnId === null) {
    return state;
  }
  const frozenSpacerHeight = computeViewportAnchorMetrics(state).bottomSpacerHeight;
  return {
    ...state,
    userScrolledAway: true,
    frozenSpacerHeight,
  };
}

/**
 * Resets any active turn anchor (e.g., on thread clear, server switch, or rolled-back failed send)
 * while retaining the measured viewport dimensions.
 */
export function clearViewportAnchor(
  state: ChatViewportAnchorState,
): ChatViewportAnchorState {
  if (
    state.activeTurnId === null &&
    state.activeTurnHeight === 0 &&
    !state.userScrolledAway &&
    state.frozenSpacerHeight === null
  ) {
    return state;
  }
  return {
    ...state,
    activeTurnId: null,
    activeTurnHeight: 0,
    userScrolledAway: false,
    frozenSpacerHeight: null,
  };
}

/**
 * Computes deterministic golden reading viewport geometry from current measured state.
 */
export function computeViewportAnchorMetrics(
  state: ChatViewportAnchorState,
): ChatViewportAnchorMetrics {
  const hasActiveIntent = state.activeTurnId !== null && !state.userScrolledAway;
  const shouldPinToAnchor = hasActiveIntent && state.viewportHeight > 0;
  const activeAnchorActive = shouldPinToAnchor && state.activeTurnHeight > 0;

  const availableReadingHeight = Math.max(
    0,
    state.viewportHeight - state.topBreathingPx - state.baseBottomInsetPx,
  );
  const rawSpacer = availableReadingHeight - state.activeTurnHeight;
  const bottomSpacerHeight = activeAnchorActive
    ? Math.max(0, rawSpacer)
    : state.userScrolledAway && state.frozenSpacerHeight !== null
      ? state.frozenSpacerHeight
      : 0;
  const turnOverflowsViewport = activeAnchorActive && state.activeTurnHeight > availableReadingHeight;
  const projectedUserBubbleTopY =
    activeAnchorActive &&
    !turnOverflowsViewport &&
    state.viewportHeight >= state.topBreathingPx + state.baseBottomInsetPx
      ? state.topBreathingPx
      : state.viewportHeight - state.baseBottomInsetPx - bottomSpacerHeight - state.activeTurnHeight;

  return {
    activeAnchorActive,
    bottomSpacerHeight,
    shouldPinToAnchor,
    projectedUserBubbleTopY,
    turnOverflowsViewport,
  };
}

/**
 * Stores a measured row height in a bounded rolling map.
 * Returns true if the stored height changed by at least `VIEWPORT_HEIGHT_EPSILON_PX`.
 */
export function recordBoundedItemHeight(
  heightsByKey: Map<string, number>,
  itemKey: string,
  height: number,
): boolean {
  if (!itemKey || typeof height !== "number" || !Number.isFinite(height) || height <= 0) {
    return false;
  }
  const prev = heightsByKey.get(itemKey);
  if (prev !== undefined && Math.abs(prev - height) < VIEWPORT_HEIGHT_EPSILON_PX) {
    return false;
  }
  if (prev !== undefined) {
    heightsByKey.delete(itemKey);
  }
  heightsByKey.set(itemKey, height);
  while (heightsByKey.size > MAX_TRACKED_TURN_HEIGHT_ENTRIES) {
    const oldest = heightsByKey.keys().next().value;
    if (oldest === undefined) break;
    heightsByKey.delete(oldest);
  }
  return true;
}

/**
 * Resolves all keys belonging to the active turn from a chronological (oldest -> newest) list.
 * Returns null if `activeTurnId` is absent (e.g., cleared or rolled back).
 */
export function resolveChronologicalActiveTurnKeys(
  orderedKeys: readonly string[],
  activeTurnId: string | null,
): string[] | null {
  if (!activeTurnId || orderedKeys.length === 0) return null;
  for (let i = orderedKeys.length - 1; i >= 0; i -= 1) {
    if (orderedKeys[i] === activeTurnId) {
      return orderedKeys.slice(i);
    }
  }
  return null;
}

/**
 * Resolves all keys belonging to the active turn from an inverted (newest -> oldest) list.
 * Returns null if `activeTurnId` is absent.
 */
export function resolveInvertedActiveTurnKeys(
  invertedKeys: readonly string[],
  activeTurnId: string | null,
): string[] | null {
  if (!activeTurnId || invertedKeys.length === 0) return null;
  for (let i = 0; i < invertedKeys.length; i += 1) {
    if (invertedKeys[i] === activeTurnId) {
      return invertedKeys.slice(0, i + 1);
    }
  }
  return null;
}

/**
 * Finds the canonical server event ID mapped to an optimistic pending send ID in `sends.echoes`.
 */
export function findEchoedCanonicalIdForPendingSend(
  echoes: ReadonlyMap<string, { readonly id: string }> | undefined,
  pendingId: string | null,
): string | null {
  if (!echoes || !pendingId) return null;
  for (const [canonicalId, pending] of echoes) {
    if (pending.id === pendingId) return canonicalId;
  }
  return null;
}

/**
 * Deterministically resolves the anchored user row index in an inverted Agent chat list across
 * optimistic `pending` -> echoed `user` -> post-drop canonical `user` transitions without magic
 * time windows:
 *   1. Exact `row.id === activeTurnId` (covers `pending` and echo-aliased `user` rows).
 *   2. Exact canonical ID match (`echoedCanonicalId` or previously captured `resolvedCanonicalId`).
 *   3. First post-baseline canonical `user` row whose identity (`eventId ?? id`) was NOT present
 *      in `baselineUserIds` when the send was initiated.
 */
export function resolveInvertedTurnAnchorRow(
  input: ResolveInvertedTurnAnchorInput,
): ResolveInvertedTurnAnchorResult {
  const {
    rows,
    startIndex = 0,
    activeTurnId,
    resolvedCanonicalId,
    echoedCanonicalId,
    baselineUserIds,
  } = input;
  const knownCanonical = echoedCanonicalId ?? resolvedCanonicalId ?? null;
  if (!activeTurnId || rows.length === 0) {
    return { index: -1, canonicalId: knownCanonical };
  }

  const from = Math.max(0, startIndex);

  // 1. Direct match by activeTurnId (`pending` row or echo-aliased `user` row).
  for (let i = from; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.id === activeTurnId) {
      const canonical =
        row.type === "user" ? (row.eventId ?? row.id) : knownCanonical;
      return { index: i, canonicalId: canonical };
    }
  }

  // 2. Match by resolved or echoed canonical event ID after PendingSend is dropped/replaced.
  if (knownCanonical) {
    for (let i = from; i < rows.length; i += 1) {
      const row = rows[i]!;
      if (row.type === "user" && (row.id === knownCanonical || row.eventId === knownCanonical)) {
        return { index: i, canonicalId: row.eventId ?? row.id };
      }
    }
  }

  // 3. Deterministic baseline watermark handoff: first canonical `user` row strictly newer than baseline.
  if (baselineUserIds) {
    for (let i = from; i < rows.length; i += 1) {
      const row = rows[i]!;
      if (row.type !== "user") continue;
      const canonical = row.eventId ?? row.id;
      if (!baselineUserIds.has(canonical)) {
        return { index: i, canonicalId: canonical };
      }
    }
  }

  return { index: -1, canonicalId: knownCanonical };
}

/**
 * Computes the total measured visual height of an active turn from per-item `onLayout` heights,
 * inter-item separators, and an optional standalone trailing thinking/status indicator.
 *
 * When a standalone thinking indicator hands off to a newly mounted active-turn bubble whose
 * `onLayout` has not yet arrived, `pendingTransitionFloorHeight` preserves the prior indicator
 * height as a transition floor so `bottomSpacerHeight` never rebounds upward on that frame.
 */
export function computeMeasuredTurnHeight(input: ComputeMeasuredTurnHeightInput): number {
  const {
    activeTurnKeys,
    heightsByKey,
    rowGapPx,
    trailingIndicatorHeight = 0,
    pendingTransitionFloorHeight = 0,
  } = input;
  if (!activeTurnKeys || activeTurnKeys.length === 0) return 0;

  let measuredSum = 0;
  let measuredCount = 0;
  for (let i = 0; i < activeTurnKeys.length; i += 1) {
    const h = heightsByKey.get(activeTurnKeys[i]!);
    if (typeof h === "number" && Number.isFinite(h) && h > 0) {
      measuredSum += h;
      measuredCount += 1;
    }
  }
  if (measuredCount === 0) return 0;

  const safeGap = sanitizeNonNegativePx(rowGapPx, 0);
  const safeIndicator = sanitizeNonNegativePx(trailingIndicatorHeight, 0);
  const hasUnmeasuredTurnItem = measuredCount < activeTurnKeys.length;
  const transitionFloor =
    safeIndicator === 0 && hasUnmeasuredTurnItem
      ? sanitizeNonNegativePx(pendingTransitionFloorHeight, 0)
      : 0;
  const separatorTotal = Math.max(0, measuredCount - 1) * safeGap;
  return measuredSum + separatorTotal + Math.max(safeIndicator, transitionFloor);
}

/**
 * Builds the minimal scroll drag-release prop object for React Native scrollable lists so
 * any manual user drag immediately releases golden viewport anchoring without touching
 * parent scroll-tracking state.
 */
export function createViewportDragReleaseProps(
  onReleaseAnchor: () => void,
): ViewportDragReleaseProps {
  return { onScrollBeginDrag: onReleaseAnchor };
}
