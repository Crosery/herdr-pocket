/**
 * Staged two-step Assistant Handoff Motion controller (`assistantHandoffMotion.ts`).
 *
 * Orchestrates calm, interrupt-safe assistant switching with ZERO full-screen shake:
 *   Step 1a (0..120ms, phase = "exiting"):
 *     - Outgoing top portrait gently signs off in-place (scale 1 -> 0.88, opacity 1 -> 0)
 *       while a subtle pink `handoff-ring` pulses at the locked 58px portrait anchor.
 *     - Middle ChatUI message column fades & lifts out (-6px, 110ms).
 *     - Outer stage frame, left quick-switch capsule (indicator glides immediately), top controls
 *       bar, right Dot card frame, and bottom composer shell stay 100% motionless (0px drift).
 *   Step 1b + Step 2 (120..390ms, phase = "entering"):
 *     - Presented assistant commits cleanly to `toId` in lockstep across top portrait, middle
 *       ChatUI viewport, and right Dot card (zero name/history mismatch).
 *     - Incoming portrait springs in-place onto the exact same locked 58px anchor (scale 0.90 -> 1,
 *       opacity 0 -> 1) and name/meta crossfades in-place.
 *     - 45ms later, the middle ChatUI message column glides smoothly into view with a delicate
 *       5-row micro-stagger (20ms/row), pure GPU `transform` + `opacity` ONLY.
 *
 * Rapid-click interruption safety:
 *   Every switch bumps a monotonic `seq` token and cancels any pending exit/enter timers.
 *   Clicking through 5 assistants rapidly keeps the outgoing view smoothly exiting and commits
 *   directly to the final target with zero queued animations, zero ghost portraits, and zero mismatch.
 */
import { prefersReducedMotion } from "./pipMotion";
import { createStore } from "./store";

export type AssistantHandoffPhase = "idle" | "exiting" | "entering";

/** Step 1a: outgoing portrait + chat fade-out duration (ms). */
export const HANDOFF_EXIT_MS = 120;
/** Shortened remaining exit window (ms) when a user rapid-clicks mid-exit so switching stays snappy. */
export const HANDOFF_RAPID_EXIT_MS = 65;
/** Step 2 delay (ms) after incoming avatar takeover before the middle ChatUI stream glides in. */
export const HANDOFF_CHAT_ENTER_DELAY_MS = 45;
/** Step 1b + Step 2 total enter settle window (ms) before returning to `"idle"`. */
export const HANDOFF_ENTER_SETTLE_MS = 270;
/** Micro-stagger per visible message row (ms) and maximum staggered rows. */
export const HANDOFF_CHAT_STAGGER_STEP_MS = 20;
export const HANDOFF_CHAT_STAGGER_MAX_ROWS = 5;

export interface AssistantHandoffState {
  readonly seq: number;
  readonly phase: AssistantHandoffPhase;
  readonly direction: -1 | 0 | 1;
  readonly fromId: string | null;
  readonly toId: string;
  readonly presentedId: string;
  readonly presentedTopicRoomId: string | null;
  readonly pendingTopicRoomId: string | null;
}

export const INITIAL_HANDOFF_STATE: AssistantHandoffState = {
  seq: 0,
  phase: "idle",
  direction: 0,
  fromId: null,
  toId: "main",
  presentedId: "main",
  presentedTopicRoomId: null,
  pendingTopicRoomId: null,
};

export interface HandoffTransitionInput {
  readonly fromId?: string | null;
  readonly toId: string;
  readonly topicRoomId?: string | null;
  readonly direction?: -1 | 0 | 1;
  readonly bypassMotion?: boolean;
}

export interface HandoffTransitionPlan {
  readonly nextState: AssistantHandoffState;
  readonly exitDelayMs: number | null;
}

/**
 * Pure deterministic transition solver for unit & property-based verification.
 * Guarantees:
 *   1. Rapid clicks while `"exiting"` replace `toId` without flashing intermediate targets.
 *   2. `bypassMotion` (reduced-motion / pause states) commits immediately with `phase === "idle"`.
 *   3. Switching back to the already-presented target settles cleanly to `phase === "idle"`.
 */
export function resolveHandoffTransitionPlan(
  prev: AssistantHandoffState,
  input: HandoffTransitionInput,
): HandoffTransitionPlan {
  const cleanTo = input.toId.trim() || "main";
  const nextTopic = cleanTo === "main" ? null : (input.topicRoomId?.trim() || null);
  const dir: -1 | 0 | 1 = input.direction ?? (cleanTo === "main" ? -1 : prev.presentedId === "main" ? 1 : 1);

  if (cleanTo === prev.presentedId && nextTopic === prev.presentedTopicRoomId) {
    return {
      nextState: {
        ...prev,
        seq: prev.phase === "idle" && prev.toId === cleanTo ? prev.seq : prev.seq + 1,
        phase: "idle",
        direction: 0,
        fromId: null,
        toId: cleanTo,
        pendingTopicRoomId: nextTopic,
      },
      exitDelayMs: null,
    };
  }

  if (input.bypassMotion) {
    return {
      nextState: {
        seq: prev.seq + 1,
        phase: "idle",
        direction: 0,
        fromId: null,
        toId: cleanTo,
        presentedId: cleanTo,
        presentedTopicRoomId: nextTopic,
        pendingTopicRoomId: nextTopic,
      },
      exitDelayMs: null,
    };
  }

  if (prev.phase === "exiting") {
    return {
      nextState: {
        ...prev,
        seq: prev.seq + 1,
        direction: dir,
        toId: cleanTo,
        pendingTopicRoomId: nextTopic,
      },
      exitDelayMs: HANDOFF_RAPID_EXIT_MS,
    };
  }

  return {
    nextState: {
      seq: prev.seq + 1,
      phase: "exiting",
      direction: dir,
      fromId: prev.presentedId,
      toId: cleanTo,
      presentedId: prev.presentedId,
      presentedTopicRoomId: prev.presentedTopicRoomId,
      pendingTopicRoomId: nextTopic,
    },
    exitDelayMs: HANDOFF_EXIT_MS,
  };
}

/** Pure solver for committing `exiting -> entering` at the exit boundary. */
export function resolveHandoffCommitState(prev: AssistantHandoffState): AssistantHandoffState {
  return {
    ...prev,
    phase: "entering",
    presentedId: prev.toId,
    presentedTopicRoomId: prev.pendingTopicRoomId,
  };
}

/** Pure solver for settling `entering -> idle` after enter animations complete. */
export function resolveHandoffSettleState(prev: AssistantHandoffState): AssistantHandoffState {
  return {
    ...prev,
    phase: "idle",
    direction: 0,
    fromId: null,
    presentedId: prev.toId,
    presentedTopicRoomId: prev.pendingTopicRoomId,
  };
}

/** True when reduced-motion or any window pause/idle/unfocused state is active. */
export function shouldBypassHandoffMotion(): boolean {
  if (prefersReducedMotion()) return true;
  if (typeof document === "undefined") return false;
  const html = document.documentElement;
  if (!html) return false;
  return (
    html.getAttribute("data-app-focused") === "false" ||
    html.dataset.windowInactive === "true" ||
    html.hasAttribute("data-calm") ||
    html.hasAttribute("data-idle") ||
    html.hasAttribute("data-blurred") ||
    html.hasAttribute("data-user-idle")
  );
}

export const assistantHandoffStore = createStore<AssistantHandoffState>({ ...INITIAL_HANDOFF_STATE });

let exitTimer: ReturnType<typeof setTimeout> | null = null;
let enterTimer: ReturnType<typeof setTimeout> | null = null;

function clearHandoffTimers(): void {
  if (exitTimer !== null) {
    clearTimeout(exitTimer);
    exitTimer = null;
  }
  if (enterTimer !== null) {
    clearTimeout(enterTimer);
    enterTimer = null;
  }
}

export function resetAssistantHandoff(): void {
  clearHandoffTimers();
  assistantHandoffStore.set({ ...INITIAL_HANDOFF_STATE });
}

/** Synchronously commits stage presentation without running exit/enter timers (e.g. roster modal sync). */
export function commitAssistantHandoffImmediate(targetId: string, topicRoomId?: string | null): void {
  clearHandoffTimers();
  const cleanTo = targetId.trim() || "main";
  const nextTopic = cleanTo === "main" ? null : (topicRoomId?.trim() || null);
  assistantHandoffStore.set((prev) => {
    if (
      prev.phase === "idle" &&
      prev.toId === cleanTo &&
      prev.presentedId === cleanTo &&
      prev.presentedTopicRoomId === nextTopic
    ) {
      return prev;
    }
    return {
      seq: prev.seq + 1,
      phase: "idle",
      direction: 0,
      fromId: null,
      toId: cleanTo,
      presentedId: cleanTo,
      presentedTopicRoomId: nextTopic,
      pendingTopicRoomId: nextTopic,
    };
  });
}

/**
 * Initiates or cleanly interrupts a staged two-step assistant handoff.
 * Guarantees rapid clicks never queue up, never show ghost overlays, and always settle to `toId`.
 */
export function beginAssistantHandoff(input: HandoffTransitionInput): AssistantHandoffState {
  clearHandoffTimers();
  const bypassMotion = input.bypassMotion ?? shouldBypassHandoffMotion();
  const prev = assistantHandoffStore.get();
  const plan = resolveHandoffTransitionPlan(prev, { ...input, bypassMotion });
  assistantHandoffStore.set(plan.nextState);

  if (plan.exitDelayMs !== null) {
    const token = plan.nextState.seq;
    exitTimer = setTimeout(() => {
      exitTimer = null;
      const cur = assistantHandoffStore.get();
      if (cur.seq !== token || cur.phase !== "exiting") return;
      const entering = resolveHandoffCommitState(cur);
      assistantHandoffStore.set(entering);
      enterTimer = setTimeout(() => {
        enterTimer = null;
        const latest = assistantHandoffStore.get();
        if (latest.seq !== token || latest.phase !== "entering") return;
        assistantHandoffStore.set(resolveHandoffSettleState(latest));
      }, HANDOFF_ENTER_SETTLE_MS);
    }, plan.exitDelayMs);
  }
  return plan.nextState;
}

/** Reactive hook consumed by `AssistantView` and right Dot card to apply declarative handoff attributes. */
export function useAssistantStageHandoff(active: boolean): AssistantHandoffState {
  const state = assistantHandoffStore.use((s) => s);
  if (!active) return INITIAL_HANDOFF_STATE;
  return state;
}

export interface H5RoomHandoffDeps {
  readonly getCurrentRoomId: () => string | null;
  readonly commitRoomId: (roomId: string | null) => void;
  readonly onPhaseChange: (phase: AssistantHandoffPhase) => void;
  readonly shouldBypass?: () => boolean;
  readonly schedule?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly cancel?: (id: ReturnType<typeof setTimeout>) => void;
}

export interface H5RoomHandoffController {
  readonly getSeq: () => number;
  readonly getPhase: () => AssistantHandoffPhase;
  readonly commitImmediate: (targetRoomId: string | null) => void;
  readonly transitionTo: (targetRoomId: string | null) => void;
  readonly transitionAsync: (
    openRoom: () => Promise<string | null | undefined>,
    onError?: () => void,
  ) => Promise<void>;
  readonly dispose: () => void;
}

/**
 * Interrupt-safe, seq-guarded handoff controller for the H5 experimental assistant shell.
 * Enforces parity with Desktop:
 *   1. Same-target taps short-circuit immediately with zero flash and cancel any stale async RPC.
 *   2. Rapid taps mid-exit use `HANDOFF_RAPID_EXIT_MS` (65ms) and skip intermediate rooms.
 *   3. Async `openDirectBotRoom` calls bind a monotonic `seq` before awaiting so stale resolutions
 *      or rejections after the user switches away are silently discarded.
 */
export function createH5RoomHandoffController(deps: H5RoomHandoffDeps): H5RoomHandoffController {
  const schedule = deps.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  const cancel = deps.cancel ?? ((id) => clearTimeout(id));
  const shouldBypass = deps.shouldBypass ?? shouldBypassHandoffMotion;

  let seq = 0;
  let phase: AssistantHandoffPhase = "idle";
  let exitTimer: ReturnType<typeof setTimeout> | null = null;
  let enterTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const clearTimers = () => {
    if (exitTimer !== null) {
      cancel(exitTimer);
      exitTimer = null;
    }
    if (enterTimer !== null) {
      cancel(enterTimer);
      enterTimer = null;
    }
  };

  const setPhase = (next: AssistantHandoffPhase) => {
    if (phase === next) return;
    phase = next;
    if (!disposed) deps.onPhaseChange(next);
  };

  const normalize = (id: string | null | undefined): string | null => {
    const trimmed = id?.trim();
    return trimmed ? trimmed : null;
  };

  const commitImmediate = (targetRoomId: string | null) => {
    if (disposed) return;
    clearTimers();
    seq += 1;
    setPhase("idle");
    deps.commitRoomId(normalize(targetRoomId));
  };

  const transitionTo = (targetRoomId: string | null) => {
    if (disposed) return;
    const target = normalize(targetRoomId);
    const current = normalize(deps.getCurrentRoomId());
    const wasExiting = phase === "exiting";
    clearTimers();
    const token = ++seq;

    // Short-circuit same-target clicks (including reverting mid-exit back to current room).
    if (target === current) {
      setPhase("idle");
      return;
    }

    if (shouldBypass()) {
      setPhase("idle");
      deps.commitRoomId(target);
      return;
    }

    setPhase("exiting");
    const delayMs = wasExiting ? HANDOFF_RAPID_EXIT_MS : HANDOFF_EXIT_MS;
    exitTimer = schedule(() => {
      exitTimer = null;
      if (disposed || seq !== token) return;
      deps.commitRoomId(target);
      setPhase("entering");
      enterTimer = schedule(() => {
        enterTimer = null;
        if (disposed || seq !== token) return;
        setPhase("idle");
      }, HANDOFF_ENTER_SETTLE_MS);
    }, delayMs);
  };

  const transitionAsync = async (
    openRoom: () => Promise<string | null | undefined>,
    onError?: () => void,
  ): Promise<void> => {
    if (disposed) return;
    clearTimers();
    const reqSeq = ++seq;
    // Keep current view visible rather than frozen translucent while the network RPC runs.
    setPhase("idle");
    try {
      const openedRoomId = normalize(await openRoom());
      if (disposed || seq !== reqSeq) return;
      if (openedRoomId) transitionTo(openedRoomId);
    } catch {
      if (disposed || seq !== reqSeq) return;
      onError?.();
    }
  };

  const dispose = () => {
    disposed = true;
    seq += 1;
    clearTimers();
  };

  return {
    getSeq: () => seq,
    getPhase: () => phase,
    commitImmediate,
    transitionTo,
    transitionAsync,
    dispose,
  };
}
