/**
 * Pure render-stability comparators, idle-tick short-circuits, and reference-counted
 * motion subscription controller for Mobile UI responsiveness.
 *
 * Zero React Native runtime imports so Hermes/Expo and Node unit tests share one source of truth.
 */
import type { Agent } from "@herdr-pocket/protocol";

type ExtendedAgent = Agent & {
  exitedToShell?: boolean;
  dormant?: boolean;
  lastTurnDone?: boolean;
};

function sameOptionalStringList(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function sameAgentInteraction(
  a: Agent["interaction"],
  b: Agent["interaction"],
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.kind !== b.kind ||
    a.prompt !== b.prompt ||
    a.multiSelect !== b.multiSelect ||
    a.source !== b.source
  ) {
    return false;
  }
  const ac = a.choices;
  const bc = b.choices;
  if (ac === bc) return true;
  if (!ac || !bc || ac.length !== bc.length) return false;
  for (let i = 0; i < ac.length; i += 1) {
    const x = ac[i]!;
    const y = bc[i]!;
    if (
      x.key !== y.key ||
      x.label !== y.label ||
      x.selected !== y.selected ||
      x.checked !== y.checked
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Lossless comparator for agent list rows (`AgentRow` and V3 `V3TaskRow`).
 * Ignores volatile unrendered telemetry (`runtime`, `costUsd`, `contextTokens`, `model`,
 * `interaction`, `updatedAt` when `statusSince` is set, and `preview` when `title` is set).
 */
export function sameAgentRowFields(a: Agent, b: Agent): boolean {
  if (a === b) return true;
  const ax = a as ExtendedAgent;
  const bx = b as ExtendedAgent;
  if (
    a.key !== b.key ||
    a.deviceId !== b.deviceId ||
    a.localId !== b.localId ||
    a.title !== b.title ||
    a.name !== b.name ||
    a.where !== b.where ||
    a.cwd !== b.cwd ||
    a.harness !== b.harness ||
    a.isShell !== b.isShell ||
    ax.exitedToShell !== bx.exitedToShell ||
    ax.dormant !== bx.dormant ||
    Boolean(ax.lastTurnDone) !== Boolean(bx.lastTurnDone) ||
    a.status !== b.status ||
    a.statusKind !== b.statusKind ||
    a.statusNote !== b.statusNote ||
    a.errored !== b.errored ||
    a.errorKind !== b.errorKind ||
    a.turn !== b.turn ||
    a.statusSince !== b.statusSince ||
    a.sessionKey !== b.sessionKey ||
    a.subagents !== b.subagents ||
    a.subagentsWorking !== b.subagentsWorking ||
    a.swarmWorkers !== b.swarmWorkers ||
    a.swarmWorkersWorking !== b.swarmWorkersWorking ||
    a.subagentsFailed !== b.subagentsFailed ||
    a.warningNote !== b.warningNote ||
    a.queued !== b.queued
  ) {
    return false;
  }
  // `relTime(agent.statusSince ?? agent.updatedAt)` ignores `updatedAt` when `statusSince` exists.
  if (a.statusSince === undefined && a.updatedAt !== b.updatedAt) {
    return false;
  }
  // `agentTitle(agent)` only falls back to `preview` when `title` is empty.
  const hasTitle = typeof a.title === "string" && a.title.trim().length > 0;
  if (!hasTitle && a.preview !== b.preview) {
    return false;
  }
  const ap = a.listeningPorts;
  const bp = b.listeningPorts;
  if ((ap?.length ?? 0) !== (bp?.length ?? 0)) return false;
  if (ap?.length && ap[0]?.port !== bp?.[0]?.port) return false;
  return true;
}

/**
 * Lossless comparator for `ChatView` / `SessionChatView` / `ShellChatView`.
 * Prevents volatile `runtime` CPU/RSS, `updatedAt`, `preview`, `costUsd`, `contextTokens`,
 * `model`, `listeningPorts`, and `subagents` heartbeats from re-rendering the FlashList tree.
 */
export function sameChatViewAgentFields(a: Agent, b: Agent): boolean {
  if (a === b) return true;
  const ax = a as ExtendedAgent;
  const bx = b as ExtendedAgent;
  return (
    a.key === b.key &&
    a.deviceId === b.deviceId &&
    a.harness === b.harness &&
    a.isShell === b.isShell &&
    ax.exitedToShell === bx.exitedToShell &&
    ax.dormant === bx.dormant &&
    a.programPid === b.programPid &&
    a.sessionKey === b.sessionKey &&
    a.sessionClearedAt === b.sessionClearedAt &&
    a.status === b.status &&
    a.statusSince === b.statusSince &&
    a.statusNote === b.statusNote &&
    a.errored === b.errored &&
    a.errorKind === b.errorKind &&
    a.subagentsFailed === b.subagentsFailed &&
    a.warningNote === b.warningNote &&
    a.queued === b.queued &&
    a.queuedText === b.queuedText &&
    sameOptionalStringList(a.queuedItems, b.queuedItems)
  );
}

/**
 * Lossless comparator for `Composer` (`detail.tsx`).
 * Shields the heavy composer from `runtime` CPU/RSS, `updatedAt`, `preview`, `costUsd`,
 * `contextTokens`, `listeningPorts`, and `subagents` heartbeat churn.
 */
export function sameComposerAgentFields(a: Agent, b: Agent): boolean {
  if (a === b) return true;
  const ax = a as ExtendedAgent;
  const bx = b as ExtendedAgent;
  return (
    a.key === b.key &&
    a.deviceId === b.deviceId &&
    a.harness === b.harness &&
    a.source === b.source &&
    a.localId === b.localId &&
    a.isShell === b.isShell &&
    ax.exitedToShell === bx.exitedToShell &&
    ax.dormant === bx.dormant &&
    a.programPid === b.programPid &&
    a.sessionKey === b.sessionKey &&
    a.sessionClearedAt === b.sessionClearedAt &&
    a.status === b.status &&
    a.statusKind === b.statusKind &&
    a.statusSince === b.statusSince &&
    a.statusNote === b.statusNote &&
    a.errored === b.errored &&
    a.errorKind === b.errorKind &&
    a.subagentsFailed === b.subagentsFailed &&
    a.warningNote === b.warningNote &&
    a.subscreen === b.subscreen &&
    a.turn === b.turn &&
    a.model === b.model &&
    a.thinkingLevel === b.thinkingLevel &&
    a.queued === b.queued &&
    a.queuedText === b.queuedText &&
    a.title === b.title &&
    a.name === b.name &&
    a.where === b.where &&
    a.cwd === b.cwd &&
    sameOptionalStringList(a.queuedItems, b.queuedItems) &&
    sameAgentInteraction(a.interaction, b.interaction)
  );
}

/**
 * Lossless comparator for `TerminalView` (`detail.tsx`).
 */
export function sameTerminalViewAgentFields(a: Agent, b: Agent): boolean {
  if (a === b) return true;
  const ax = a as ExtendedAgent;
  const bx = b as ExtendedAgent;
  return (
    a.key === b.key &&
    a.deviceId === b.deviceId &&
    a.source === b.source &&
    a.localId === b.localId &&
    a.harness === b.harness &&
    a.isShell === b.isShell &&
    ax.exitedToShell === bx.exitedToShell &&
    ax.dormant === bx.dormant &&
    a.programPid === b.programPid &&
    a.sessionKey === b.sessionKey &&
    a.status === b.status &&
    a.statusKind === b.statusKind &&
    a.statusNote === b.statusNote &&
    a.errored === b.errored &&
    a.errorKind === b.errorKind &&
    a.subagentsFailed === b.subagentsFailed &&
    a.warningNote === b.warningNote &&
    a.model === b.model &&
    a.where === b.where &&
    a.cwd === b.cwd &&
    sameAgentInteraction(a.interaction, b.interaction)
  );
}

/**
 * O(1) idle guard for `chatQueue.ts:runDrainTick()`.
 * Avoids `Object.values(live.agents).flat()` + `new Map(...)` allocation on every `useLive`
 * heartbeat and 1s interval when there are no queued prompts, pending switches, or active tracks.
 */
export function hasPendingMobileQueueWork(input: {
  dispatchStateSize: number;
  byAgent: Readonly<Record<string, readonly unknown[] | undefined>>;
  pendingSwitchByAgent: Readonly<Record<string, unknown>>;
}): boolean {
  if (input.dispatchStateSize > 0) return true;
  for (const key in input.pendingSwitchByAgent) {
    if (input.pendingSwitchByAgent[key] !== undefined) return true;
  }
  for (const key in input.byAgent) {
    const list = input.byAgent[key];
    if (Array.isArray(list) && list.length > 0) return true;
  }
  return false;
}

/** Returns true only when a non-empty search query requires building smart-search lookup Maps. */
export function shouldBuildSmartSearchIndex(query: string): boolean {
  return query.trim().length > 0;
}

export interface PlatformTextSelectableOptions {
  /**
   * True (default) for virtualized list / feed items where Android `TextView.setTextIsSelectable(true)`
   * causes focus & touch-dispatch jank; pass `false` only for standalone non-list detail surfaces.
   */
  readonly inList?: boolean;
}

/**
 * Disables native Android `TextView.setTextIsSelectable(true)` inside virtualized chat/feed lists
 * where per-paragraph selection editors stall touch/focus dispatch; iOS keeps native selection
 * while Android users still have `MobileTextSelectModal` (and standalone non-list views can opt in).
 */
export function resolvePlatformTextSelectable(
  selectable: boolean | undefined,
  platformOs: string,
  opts?: PlatformTextSelectableOptions,
): boolean | undefined {
  const inList = opts?.inList ?? true;
  if (inList && platformOs === "android" && selectable) return false;
  return selectable;
}

/**
 * Forces `pauseWhenIdle = true` on Android so Fresco stops decoding 600–712 KB 12 FPS
 * animated WebP clips continuously at quiet rest (`mood === "idle"`, `!busy`), while iOS
 * keeps its GPU-cached `PocketAnimatedImageView` living animation.
 */
export function resolveCompanionPauseWhenIdle(
  pauseWhenIdle: boolean,
  platformOs: string,
): boolean {
  return platformOs === "android" ? true : pauseWhenIdle;
}

export interface SharedMotionStateAdapter {
  getInitialAppActive: () => boolean;
  subscribeAppActive: (onChange: (active: boolean) => void) => () => void;
  readReduceMotion: () => Promise<boolean>;
  subscribeReduceMotion: (onChange: (reduced: boolean) => void) => () => void;
}

export interface SharedMotionStateController {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => boolean;
  getSubscriberCount: () => number;
}

/**
 * Reference-counted singleton motion state (`appActive && !reducedMotion`).
 * Collapses N per-row `AppState` + `AccessibilityInfo` native listeners & async bridge reads
 * down to 1 shared listener while >= 1 working glyph is mounted, detaching cleanly at 0.
 */
export function createSharedMotionStateController(
  adapter: SharedMotionStateAdapter,
): SharedMotionStateController {
  const listeners = new Set<() => void>();
  let appActive = false;
  let reducedMotion = false;
  let snapshot = false;
  let attached = false;
  let attachEpoch = 0;
  let detachApp: (() => void) | null = null;
  let detachMotion: (() => void) | null = null;

  const recomputeAndNotify = () => {
    const next = appActive && !reducedMotion;
    if (next === snapshot) return;
    snapshot = next;
    for (const fn of [...listeners]) {
      fn();
    }
  };

  const attach = () => {
    if (attached) return;
    attached = true;
    const epoch = ++attachEpoch;
    appActive = adapter.getInitialAppActive();
    snapshot = appActive && !reducedMotion;
    detachApp = adapter.subscribeAppActive((next) => {
      appActive = next;
      recomputeAndNotify();
    });
    let receivedChange = false;
    detachMotion = adapter.subscribeReduceMotion((next) => {
      receivedChange = true;
      reducedMotion = next;
      recomputeAndNotify();
    });
    void Promise.resolve(adapter.readReduceMotion())
      .then((val) => {
        if (!attached || epoch !== attachEpoch || receivedChange) return;
        reducedMotion = Boolean(val);
        recomputeAndNotify();
      })
      .catch(() => undefined);
  };

  const detach = () => {
    if (!attached) return;
    attached = false;
    attachEpoch += 1;
    detachApp?.();
    detachApp = null;
    detachMotion?.();
    detachMotion = null;
  };

  return {
    subscribe(listener: () => void): () => void {
      const wasEmpty = listeners.size === 0;
      listeners.add(listener);
      if (wasEmpty) attach();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) detach();
      };
    },
    getSnapshot(): boolean {
      if (!attached) {
        return adapter.getInitialAppActive() && !reducedMotion;
      }
      return snapshot;
    },
    getSubscriberCount(): number {
      return listeners.size;
    },
  };
}
