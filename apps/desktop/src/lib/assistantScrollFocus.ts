import type { AssistantItem } from "@herdr-pocket/protocol";

/** Distance (px) from the bottom edge within which the thread remains pinned to live updates. */
export const ASSISTANT_SCROLL_PIN_THRESHOLD_PX = 72;

export interface ScrollContainerMetrics {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}

/**
 * Returns true when the scroll container is already at or near its bottom edge
 * so incoming streaming tokens, execution steps, or thinking indicators keep focus pinned.
 */
export function isNearScrollBottom(
  metrics: ScrollContainerMetrics,
  thresholdPx = ASSISTANT_SCROLL_PIN_THRESHOLD_PX,
): boolean {
  const { scrollTop, clientHeight, scrollHeight } = metrics;
  if (!Number.isFinite(scrollTop) || !Number.isFinite(clientHeight) || !Number.isFinite(scrollHeight)) {
    return true;
  }
  const distanceFromBottom = scrollHeight - (scrollTop + clientHeight);
  return distanceFromBottom <= Math.max(0, thresholdPx);
}

/**
 * Computes a compact deterministic signature for the live assistant thread so React
 * scroll-pinning effects trigger on streaming text deltas, execution step updates,
 * action state changes, and busy label transitions — not only on `items.length`.
 */
export function computeAssistantThreadSignature(
  items: readonly AssistantItem[],
  busy: boolean,
  busyLabel: string | null,
): string {
  const count = items.length;
  const last = count > 0 ? items[count - 1]! : null;
  const lastStepsLen = last?.steps?.length ?? 0;
  const lastStepTail = lastStepsLen > 0 ? last!.steps![lastStepsLen - 1]!.length : 0;
  return [
    count,
    last?.id ?? "",
    last?.text.length ?? 0,
    lastStepsLen,
    lastStepTail,
    last?.action?.state ?? "",
    last?.error ? 1 : 0,
    busy ? 1 : 0,
    busyLabel ?? "",
  ].join("|");
}

/**
 * Finds the most recent non-notice user/assistant turn plus the latest notice (if any),
 * so background fleet notices never overwrite the companion's reaction to the live chat.
 */
export function selectLatestConversationContext(items: readonly AssistantItem[]): {
  lastConversation: AssistantItem | null;
  lastNotice: AssistantItem | null;
  latestHasError: boolean;
} {
  let lastConversation: AssistantItem | null = null;
  let lastNotice: AssistantItem | null = null;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const it = items[i]!;
    if (it.role === "notice" || it.notice) {
      if (!lastNotice) lastNotice = it;
    } else if (!lastConversation) {
      lastConversation = it;
    }
    if (lastConversation && lastNotice) break;
  }
  // Only let errors from the real conversation (or from a notice when there is no conversation yet) override mood.
  const latestHasError = lastConversation
    ? Boolean(lastConversation.error)
    : Boolean(lastNotice?.error);
  return { lastConversation, lastNotice, latestHasError };
}
