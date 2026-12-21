/**
 * Pure, zero-runtime-dependency state machine for Mobile natural bottom-anchored ChatUI flow.
 *
 * Both the Assistant chat (`(tabs)/index.tsx`) and Agent chat (`components/chat.tsx`) use
 * an inverted message list (`offset 0` = newest visual bottom, right above the composer)
 * with ZERO giant dynamic bottom spacers:
 *
 * - Latest user message, live thinking/tool progress, and streaming replies sit naturally
 *   above the composer with only standard breathing padding (`<= space.md`, never a 500px
 *   white void or pushing the user's own message off the top of the screen).
 * - Historical messages remain immediately visible above the active turn.
 * - Any manual user drag (`reduceChatScrollBeginDrag`) immediately yields auto-follow
 *   (`stickToBottom = false`, `dragging = true`) so incoming stream chunks NEVER hijack
 *   scroll position while reading older history.
 * - Scrolling away from the newest bottom edge surfaces a lightweight floating 「到最新」
 *   capsule button once content overflows and offset crosses
 *   `MOBILE_CHAT_JUMP_LATEST_SHOW_OFFSET_PX`.
 * - Sending a new message while already at bottom needs zero scroll jump (the inverted list
 *   naturally reveals the new row at offset 0); sending while scrolled up in history smoothly
 *   scrolls back to offset 0 (`animated: true`).
 */

/**
 * Maximum inverted scroll offset (px) treated as anchored at the newest visual bottom edge.
 * Aligned with `chat.tsx`'s bottom-edge detection threshold (`48px`).
 */
export const MOBILE_CHAT_BOTTOM_OFFSET_THRESHOLD_PX = 48;

/**
 * Minimum inverted scroll offset (px) above the bottom edge before showing the floating
 * 「到最新」 capsule button, preventing minor bounce or single-line nudges from flickering UI.
 */
export const MOBILE_CHAT_JUMP_LATEST_SHOW_OFFSET_PX = 72;

/**
 * Minimum content overflow beyond viewport height (px) required before floating scroll
 * capsules appear, preventing rubber-band overscroll on short threads from showing 「到最新」.
 */
export const MOBILE_CHAT_SCROLL_OVERFLOW_EPSILON_PX = 24;

/**
 * Hard upper bound (px) on natural bottom padding below the newest message in Assistant chat
 * (`space.md` = 12px <= 16px). Prevents re-introducing large empty bottom voids.
 */
export const MOBILE_CHAT_MAX_BOTTOM_PAD_PX = 16;

export interface MobileChatScrollFlowState {
  /** True when the list should naturally follow newest output at inverted offset 0. */
  readonly stickToBottom: boolean;
  /** True while the user's finger or momentum fling owns scroll position. */
  readonly dragging: boolean;
  /** Latest measured inverted scroll offset (`0` = newest visual bottom). */
  readonly scrollOffsetY: number;
  /** Latest measured scrollable content height (px). */
  readonly contentHeight: number;
  /** Latest measured viewport height (px). */
  readonly viewportHeight: number;
  /** True when the lightweight floating 「到最新」 capsule button should be shown. */
  readonly showJumpToLatest: boolean;
}

export interface ChatScrollMetricsInput {
  readonly offsetY: number;
  readonly contentHeight?: number;
  readonly viewportHeight?: number;
}

export interface ChatSendScrollAction {
  readonly nextState: MobileChatScrollFlowState;
  readonly shouldScrollToBottom: boolean;
  readonly animated: boolean;
}

export interface ChatJumpToLatestAction {
  readonly nextState: MobileChatScrollFlowState;
  readonly offset: number;
  readonly animated: boolean;
}

export interface ChatScrollDragHandlers<TScrollEvent = unknown> {
  readonly onBeginDrag: () => void;
  readonly onEndDrag?: (event: TScrollEvent) => void;
  readonly onMomentumBegin?: () => void;
  readonly onMomentumEnd?: (event: TScrollEvent) => void;
}

export interface ChatScrollDragProps<TScrollEvent = unknown> {
  readonly onScrollBeginDrag: () => void;
  readonly onScrollEndDrag?: (event: TScrollEvent) => void;
  readonly onMomentumScrollBegin?: () => void;
  readonly onMomentumScrollEnd?: (event: TScrollEvent) => void;
}

function sanitizeNonNegativePx(value: number | undefined, fallback = 0): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return value > 0 ? value : 0;
}

function computeShowJumpToLatest(
  offsetY: number,
  contentHeight: number,
  viewportHeight: number,
): boolean {
  if (offsetY < MOBILE_CHAT_JUMP_LATEST_SHOW_OFFSET_PX) return false;
  if (contentHeight > 0 && viewportHeight > 0) {
    return contentHeight > viewportHeight + MOBILE_CHAT_SCROLL_OVERFLOW_EPSILON_PX;
  }
  return true;
}

/**
 * Creates the initial natural bottom-anchored scroll flow state (pinned at newest bottom,
 * zero floating jump button, zero dynamic spacer).
 */
export function createChatScrollFlowState(): MobileChatScrollFlowState {
  return {
    stickToBottom: true,
    dragging: false,
    scrollOffsetY: 0,
    contentHeight: 0,
    viewportHeight: 0,
    showJumpToLatest: false,
  };
}

/**
 * Immediately yields auto-follow ownership the instant the user starts dragging the list
 * so streaming replies never pull scroll position away from the user's finger.
 */
export function reduceChatScrollBeginDrag(
  state: MobileChatScrollFlowState,
): MobileChatScrollFlowState {
  if (!state.stickToBottom && state.dragging) return state;
  return {
    ...state,
    stickToBottom: false,
    dragging: true,
  };
}

/**
 * Updates scroll offset and viewport/content dimensions from real scroll or layout events.
 * Re-engages `stickToBottom` only when the user scrolls back within the bottom threshold.
 */
export function reduceChatScrollMetrics(
  state: MobileChatScrollFlowState,
  input: ChatScrollMetricsInput,
): MobileChatScrollFlowState {
  const offsetY = sanitizeNonNegativePx(input.offsetY, state.scrollOffsetY);
  const contentHeight =
    input.contentHeight === undefined
      ? state.contentHeight
      : sanitizeNonNegativePx(input.contentHeight, state.contentHeight);
  const viewportHeight =
    input.viewportHeight === undefined
      ? state.viewportHeight
      : sanitizeNonNegativePx(input.viewportHeight, state.viewportHeight);

  const atBottom = offsetY <= MOBILE_CHAT_BOTTOM_OFFSET_THRESHOLD_PX;
  const stickToBottom = state.dragging ? atBottom : atBottom ? true : state.stickToBottom;
  const showJumpToLatest = !atBottom && computeShowJumpToLatest(offsetY, contentHeight, viewportHeight);

  if (
    state.scrollOffsetY === offsetY &&
    state.contentHeight === contentHeight &&
    state.viewportHeight === viewportHeight &&
    state.stickToBottom === stickToBottom &&
    state.showJumpToLatest === showJumpToLatest
  ) {
    return state;
  }
  return {
    ...state,
    scrollOffsetY: offsetY,
    contentHeight,
    viewportHeight,
    stickToBottom,
    showJumpToLatest,
  };
}

/**
 * Marks momentum scroll active (fling continues user scroll ownership until momentum stops).
 */
export function reduceChatMomentumBegin(
  state: MobileChatScrollFlowState,
): MobileChatScrollFlowState {
  if (state.dragging) return state;
  return {
    ...state,
    dragging: true,
  };
}

/**
 * Finalizes a user drag or momentum fling, releasing `dragging` while preserving
 * `stickToBottom = (scrollOffsetY <= MOBILE_CHAT_BOTTOM_OFFSET_THRESHOLD_PX)`.
 */
export function reduceChatScrollEndDrag(
  state: MobileChatScrollFlowState,
  input?: ChatScrollMetricsInput,
): MobileChatScrollFlowState {
  const updated = input ? reduceChatScrollMetrics(state, input) : state;
  const atBottom = updated.scrollOffsetY <= MOBILE_CHAT_BOTTOM_OFFSET_THRESHOLD_PX;
  const showJumpToLatest =
    !atBottom &&
    computeShowJumpToLatest(updated.scrollOffsetY, updated.contentHeight, updated.viewportHeight);
  if (
    !updated.dragging &&
    updated.stickToBottom === atBottom &&
    updated.showJumpToLatest === showJumpToLatest
  ) {
    return updated;
  }
  return {
    ...updated,
    dragging: false,
    stickToBottom: atBottom,
    showJumpToLatest,
  };
}

/**
 * Determines whether sending a new message should gently scroll to the newest bottom edge:
 * - Already at bottom (`stickToBottom && scrollOffsetY <= MOBILE_CHAT_BOTTOM_OFFSET_THRESHOLD_PX`):
 *   returns `shouldScrollToBottom: false` so the inverted list reveals the new turn with 0 jump.
 * - Scrolled away reading older history:
 *   returns `shouldScrollToBottom: true, animated: true` to glide smoothly back to offset 0.
 */
export function resolveSendScrollAction(
  state: MobileChatScrollFlowState,
): ChatSendScrollAction {
  const alreadyAtBottom =
    state.stickToBottom && state.scrollOffsetY <= MOBILE_CHAT_BOTTOM_OFFSET_THRESHOLD_PX;
  const nextState: MobileChatScrollFlowState = {
    ...state,
    stickToBottom: true,
    dragging: false,
    scrollOffsetY: alreadyAtBottom ? state.scrollOffsetY : 0,
    showJumpToLatest: false,
  };
  return {
    nextState,
    shouldScrollToBottom: !alreadyAtBottom,
    animated: !alreadyAtBottom,
  };
}

/**
 * Resolves tapping the floating 「到最新」 capsule button: re-engages bottom auto-follow
 * and smoothly returns to inverted offset 0 (`animated: true`).
 */
export function resolveJumpToLatestAction(
  state: MobileChatScrollFlowState,
): ChatJumpToLatestAction {
  return {
    nextState: {
      ...state,
      stickToBottom: true,
      dragging: false,
      scrollOffsetY: 0,
      showJumpToLatest: false,
    },
    offset: 0,
    animated: true,
  };
}

/**
 * Returns true ONLY when content grew while the user is stuck to bottom (`stickToBottom`),
 * NOT dragging, and slightly displaced from inverted offset 0 (`scrollOffsetY > 0`).
 * At offset 0, inverted lists naturally grow upward without any programmatic scroll call.
 */
export function shouldAutoFollowOnContentGrowth(state: MobileChatScrollFlowState): boolean {
  return state.stickToBottom && !state.dragging && state.scrollOffsetY > 0;
}

/**
 * Builds the React Native scroll-drag listener prop bundle so inverted lists yield scroll
 * ownership on finger touch without touching parent animation/avatar state.
 */
export function createChatScrollDragProps<TScrollEvent = unknown>(
  handlers: ChatScrollDragHandlers<TScrollEvent>,
): ChatScrollDragProps<TScrollEvent> {
  return {
    onScrollBeginDrag: handlers.onBeginDrag,
    ...(handlers.onEndDrag ? { onScrollEndDrag: handlers.onEndDrag } : {}),
    ...(handlers.onMomentumBegin ? { onMomentumScrollBegin: handlers.onMomentumBegin } : {}),
    ...(handlers.onMomentumEnd ? { onMomentumScrollEnd: handlers.onMomentumEnd } : {}),
  };
}
