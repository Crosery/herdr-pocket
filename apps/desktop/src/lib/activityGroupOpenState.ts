/**
 * Hysteresis & open-state transition helpers for `ActivityGroupItem` and `CompactTraceViewport`.
 *
 * Bridges the 100-500ms gap between `tool_result` and the next `tool_call`/`thinking` event
 * while a turn is still actively working (`turnActive && isLiveTail && !hasFollowingAssistant`),
 * eliminating repeated expand/collapse strobe flicker (T-029).
 */

export interface ActivityGroupActiveInput {
  turnActive: boolean;
  isLiveTail: boolean;
  rowRunning: boolean;
  groupStreamingThinking: boolean;
  hasFollowingAssistant: boolean;
}

export interface ActivityGroupOpenInput {
  prevOpen: boolean;
  userToggled: boolean;
  groupActive: boolean;
  turnActive: boolean;
  isWorking: boolean;
  defaultOpen: boolean;
  hasFollowingAssistant: boolean;
}

export interface CompactTraceOpenInput {
  mode: "deepseek" | "t3";
  prevOpen: boolean;
  userToggled: boolean;
  groupActive: boolean;
  turnWorking: boolean;
  defaultOpen: boolean;
  hasFollowingAssistant: boolean;
}

export interface SingleThinkingDetailOpenInput {
  prevOpen: boolean;
  userToggled: boolean;
  groupActive: boolean;
  turnWorking: boolean;
  defaultOpen: boolean;
  hasFollowingAssistant: boolean;
}

/** True when an activity group is the live tail of an unsettled, still-working turn. */
export function isActivityGroupTurnWorking(input: {
  turnActive: boolean;
  isLiveTail: boolean;
  hasFollowingAssistant: boolean;
}): boolean {
  return Boolean(input.turnActive && input.isLiveTail && !input.hasFollowingAssistant);
}

/** Effective live activity flag for `ActivityGroupItem`, smooth across inter-tool gaps. */
export function resolveActivityGroupActive(input: ActivityGroupActiveInput): boolean {
  if (!input.turnActive) return false;
  if (input.rowRunning || input.groupStreamingThinking) return true;
  return isActivityGroupTurnWorking(input);
}

/** Initial open state for `ActivityGroupItem` on mount. */
export function resolveActivityGroupInitialOpen(input: {
  groupActive: boolean;
  turnActive: boolean;
  isWorking: boolean;
  defaultOpen: boolean;
  hasFollowingAssistant: boolean;
  hasPromotedOpenThought?: boolean;
  persistedOpen?: boolean;
}): boolean {
  if (input.persistedOpen !== undefined) return input.persistedOpen;
  return Boolean(
    input.groupActive || input.defaultOpen || input.hasPromotedOpenThought ||
    isActivityGroupTurnWorking({ turnActive: input.turnActive, isLiveTail: input.isWorking, hasFollowingAssistant: input.hasFollowingAssistant }),
  );
}

/** Initial open state for `CompactTraceViewport` (`deepseek` and `t3` modes) on mount/remount. */
export function resolveCompactTraceInitialOpen(input: {
  mode: "deepseek" | "t3";
  groupActive: boolean;
  turnWorking: boolean;
  defaultOpen: boolean;
  hasFollowingAssistant: boolean;
  persistedOpen?: boolean;
}): boolean {
  if (input.persistedOpen !== undefined) return input.persistedOpen;
  return input.mode === "deepseek"
    ? Boolean(input.groupActive || input.turnWorking || input.defaultOpen || !input.hasFollowingAssistant)
    : Boolean(input.defaultOpen);
}

/** Initial open state for single pure-thinking detail drawer in `CompactTraceViewport`. */
export function resolveSingleThinkingDetailInitialOpen(input: {
  groupActive: boolean;
  turnWorking: boolean;
  defaultOpen: boolean;
  hasFollowingAssistant: boolean;
  persistedOpen?: boolean;
}): boolean {
  if (input.persistedOpen !== undefined) return input.persistedOpen;
  return Boolean(!input.groupActive && !input.turnWorking && input.defaultOpen && !input.hasFollowingAssistant);
}

/**
 * Monotonic hysteresis rule for `ActivityGroupItem`:
 * manual `userToggled` always wins; once open during an unsettled working turn, inter-tool gaps
 * never auto-collapse it; collapses only when a following assistant reply arrives or the turn ends.
 */
export function resolveNextActivityGroupOpen(input: ActivityGroupOpenInput): boolean {
  if (input.userToggled) return input.prevOpen;
  if (input.groupActive || input.defaultOpen) return true;
  if (input.prevOpen && isActivityGroupTurnWorking({ turnActive: input.turnActive, isLiveTail: input.isWorking, hasFollowingAssistant: input.hasFollowingAssistant })) {
    return true;
  }
  return false;
}

/** Hysteresis-safe open transition for `CompactTraceViewport` (`deepseek` and `t3` modes). */
export function resolveNextCompactTraceOpen(input: CompactTraceOpenInput): boolean {
  if (input.userToggled) return input.prevOpen;
  if (input.mode === "deepseek") {
    if (input.groupActive || input.defaultOpen) return true;
    if (input.turnWorking && !input.hasFollowingAssistant) return input.prevOpen;
    if (input.hasFollowingAssistant) return false;
    return input.prevOpen;
  }
  return Boolean(input.defaultOpen);
}

/** Prevents single-pure-thinking detail drawer from flashing open during brief turn gaps. */
export function resolveNextSingleThinkingDetailOpen(input: SingleThinkingDetailOpenInput): boolean {
  if (input.userToggled) return input.prevOpen;
  if (input.groupActive || input.turnWorking) return false;
  if (input.hasFollowingAssistant) return false;
  return Boolean(input.defaultOpen);
}
