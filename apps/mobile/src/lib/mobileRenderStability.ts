/**
 * Pure render-stability comparators, idle-tick short-circuits, and reference-counted
 * motion subscription controller for Mobile UI responsiveness.
 *
 * Zero React Native runtime imports so Hermes/Expo and Node unit tests share one source of truth.
 */
import type { Agent, AssistantItem, Device, ProjectBotOverviewSnapshot } from "@herdr-pocket/protocol";

type ExtendedAgent = Agent & {
  exitedToShell?: boolean;
  dormant?: boolean;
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
    a.status !== b.status ||
    a.statusKind !== b.statusKind ||
    a.statusNote !== b.statusNote ||
    a.errored !== b.errored ||
    a.turn !== b.turn ||
    a.statusSince !== b.statusSince ||
    a.sessionKey !== b.sessionKey ||
    a.subagents !== b.subagents ||
    a.subagentsWorking !== b.subagentsWorking ||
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
    a.errored === b.errored &&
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

export interface LiveAgentTitleLike {
  readonly key: string;
  readonly name?: string;
  readonly title?: string;
}

export interface AnchorTargetLike {
  readonly targetKind?: string;
  readonly targetId?: string;
}

const EMPTY_STRING_ARRAY: readonly string[] = Object.freeze([]);
const liveAgentSnapshotIndex = new WeakMap<object, Map<string, LiveAgentTitleLike>>();

/** Stable no-op selector for Zustand subscriptions when no keys or fallback are active. */
export const NOOP_EMPTY_STRING_SELECTOR = (): string => "";

/** Stable zero selector for Zustand subscriptions disabled by UI mode. */
export const NOOP_ZERO_SELECTOR = (): number => 0;

/**
 * Deduplicates agent target keys referenced by inline notice anchors + optional fallback key.
 * Returns a shared frozen empty array when no agent keys are referenced.
 */
export function collectAnchorAgentKeys(
  anchors?: readonly AnchorTargetLike[],
  fallbackAgentKey?: string,
): readonly string[] {
  let first: string | null = fallbackAgentKey || null;
  let seen: Set<string> | null = null;
  if (anchors) {
    for (let i = 0; i < anchors.length; i += 1) {
      const a = anchors[i]!;
      if (a.targetKind !== "agent" || !a.targetId) continue;
      if (first === null) {
        first = a.targetId;
      } else if (seen) {
        seen.add(a.targetId);
      } else if (a.targetId !== first) {
        seen = new Set<string>([first, a.targetId]);
      }
    }
  }
  if (seen) return [...seen];
  if (first !== null) return [first];
  return EMPTY_STRING_ARRAY;
}

function getOrBuildLiveAgentSnapshotIndex(
  agentsByHost: Readonly<Record<string, readonly LiveAgentTitleLike[] | undefined>>,
): Map<string, LiveAgentTitleLike> {
  const cached = liveAgentSnapshotIndex.get(agentsByHost);
  if (cached) return cached;
  const index = new Map<string, LiveAgentTitleLike>();
  for (const hostId in agentsByHost) {
    if (!Object.hasOwn(agentsByHost, hostId)) continue;
    const list = agentsByHost[hostId];
    if (!list) continue;
    for (let i = 0; i < list.length; i += 1) {
      const agent = list[i]!;
      if (agent && agent.key) index.set(agent.key, agent);
    }
  }
  liveAgentSnapshotIndex.set(agentsByHost, index);
  return index;
}

/**
 * O(1)-amortized WeakMap-indexed live agent title signature selector for inline notices.
 * Builds a single `Map<key, agent>` per `agentsByHost` snapshot reference across all mounted
 * bubbles, then resolves only `targetKeys` into the exact `"${key}=${title}|"` signature.
 */
export function selectLiveAgentTitleSig(
  agentsByHost: Readonly<Record<string, readonly LiveAgentTitleLike[] | undefined>> | null | undefined,
  targetKeys: readonly string[],
  extractTitle?: (agent: LiveAgentTitleLike) => string | undefined,
): string {
  if (!agentsByHost || targetKeys.length === 0) return "";
  const index = getOrBuildLiveAgentSnapshotIndex(agentsByHost);
  let sig = "";
  for (let i = 0; i < targetKeys.length; i += 1) {
    const key = targetKeys[i]!;
    const agent = index.get(key);
    if (!agent) continue;
    const title = extractTitle ? extractTitle(agent) : (agent.name || agent.title || undefined);
    if (title) sig += `${agent.key}=${title}|`;
  }
  return sig;
}

function isEffectivelyWorkingAgent(a: Agent): boolean {
  return a.status !== "blocked" && (a.status === "working" || (a.subagentsWorking ?? 0) > 0);
}

function defaultCompactAgentTitle(a: Agent): string {
  const title = typeof a.title === "string" ? a.title.trim() : "";
  if (title) return title;
  const preview = typeof a.preview === "string" ? a.preview.trim() : "";
  if (preview) return preview;
  return a.localId;
}

/** Zero-allocation count of online hosts (`kind === "host" && online`). */
export function selectOnlineHostsCount(
  devices: Readonly<Record<string, Device | undefined>>,
): number {
  let count = 0;
  for (const id in devices) {
    if (!Object.hasOwn(devices, id)) continue;
    const d = devices[id];
    if (d && d.kind === "host" && d.online) count += 1;
  }
  return count;
}

/** Zero-allocation count of online non-shell agents currently working (or with working subagents). */
export function selectWorkingAgentsCount(
  agentsByHost: Readonly<Record<string, readonly Agent[] | undefined>>,
  devices: Readonly<Record<string, Device | undefined>>,
): number {
  let count = 0;
  for (const hostId in agentsByHost) {
    if (!Object.hasOwn(agentsByHost, hostId)) continue;
    const list = agentsByHost[hostId];
    if (!list) continue;
    for (let i = 0; i < list.length; i += 1) {
      const a = list[i]!;
      if (!a.isShell && devices[a.deviceId]?.online && isEffectivelyWorkingAgent(a)) {
        count += 1;
      }
    }
  }
  return count;
}

/** Zero-allocation count of unique online non-shell blocked agents (matches `buildLocalNeedsYouFallback`). */
export function selectOnlineBlockedAgentsCount(
  agentsByHost: Readonly<Record<string, readonly Agent[] | undefined>>,
  devices: Readonly<Record<string, Device | undefined>>,
): number {
  let count = 0;
  let firstKey: string | null = null;
  let seen: Set<string> | null = null;
  for (const hostId in agentsByHost) {
    if (!Object.hasOwn(agentsByHost, hostId)) continue;
    const list = agentsByHost[hostId];
    if (!list) continue;
    for (let i = 0; i < list.length; i += 1) {
      const a = list[i]!;
      if (a.isShell || a.status !== "blocked" || !devices[a.deviceId]?.online) continue;
      if (firstKey === null) {
        firstKey = a.key;
        count = 1;
      } else if (seen) {
        if (!seen.has(a.key)) {
          seen.add(a.key);
          count += 1;
        }
      } else if (a.key !== firstKey) {
        seen = new Set<string>([firstKey, a.key]);
        count = 2;
      }
    }
  }
  return count;
}

/** Zero-allocation count of unique pending assistant approval actions (matches `buildLocalNeedsYouFallback`). */
export function selectPendingAssistantActionsCount(items: readonly AssistantItem[]): number {
  let count = 0;
  let firstId: string | null = null;
  let seen: Set<string> | null = null;
  for (let i = 0; i < items.length; i += 1) {
    const act = items[i]!.action;
    if (!act || act.state !== "pending") continue;
    if (firstId === null) {
      firstId = act.id;
      count = 1;
    } else if (seen) {
      if (!seen.has(act.id)) {
        seen.add(act.id);
        count += 1;
      }
    } else if (act.id !== firstId) {
      seen = new Set<string>([firstId, act.id]);
      count = 2;
    }
  }
  return count;
}

/** Zero-allocation summary string of the first pending assistant action (`null` when none). */
export function selectFirstPendingActionSummary(items: readonly AssistantItem[]): string | null {
  for (let i = 0; i < items.length; i += 1) {
    const act = items[i]!.action;
    if (act && act.state === "pending") {
      return act.summary ?? null;
    }
  }
  return null;
}

/**
 * Primitive signature of pending assistant approval items so `ExperimentalSessionsHub`
 * ignores streaming chat deltas and only recomputes fallback needs-you when pending approvals change.
 */
export function selectPendingApprovalItemsSignature(items: readonly AssistantItem[]): string {
  let sig = "";
  for (let i = 0; i < items.length; i += 1) {
    const it = items[i]!;
    const act = it.action;
    if (!act || act.state !== "pending") continue;
    sig += `${it.id}\u0001${act.id}\u0001${act.summary ?? ""}\u0001${act.createdAt ?? it.ts ?? 0}\u0001${it.text ?? ""}\u0001${act.agent ?? ""}\u0001${act.device ?? ""}\u0002`;
  }
  return sig;
}

/** Zero-allocation count of unique project bot `needs_you` items (matches `buildLocalNeedsYouFallback`). */
export function selectProjectBotNeedsYouCount(
  overview: ProjectBotOverviewSnapshot | null | undefined,
): number {
  const projects = overview?.projects;
  if (!projects || projects.length === 0) return 0;
  let count = 0;
  let firstId: string | null = null;
  let seen: Set<string> | null = null;
  for (let i = 0; i < projects.length; i += 1) {
    const latest = projects[i]!.latestNeedsYouItem;
    if (!latest || latest.status !== "needs_you") continue;
    if (firstId === null) {
      firstId = latest.itemId;
      count = 1;
    } else if (seen) {
      if (!seen.has(latest.itemId)) {
        seen.add(latest.itemId);
        count += 1;
      }
    } else if (latest.itemId !== firstId) {
      seen = new Set<string>([firstId, latest.itemId]);
      count = 2;
    }
  }
  return count;
}

/** Pure zero-allocation aggregate matching `computeNeedsYouBadgeCount` / `computeExperimentalNeedsYouBadge`. */
export function countExperimentalNeedsYouFromStore(input: {
  agentsByHost: Readonly<Record<string, readonly Agent[] | undefined>>;
  devices: Readonly<Record<string, Device | undefined>>;
  assistantItems: readonly AssistantItem[];
  projectOverview: ProjectBotOverviewSnapshot | null | undefined;
  remoteTotal?: number | null;
}): number {
  const local =
    selectOnlineBlockedAgentsCount(input.agentsByHost, input.devices) +
    selectPendingAssistantActionsCount(input.assistantItems) +
    selectProjectBotNeedsYouCount(input.projectOverview);
  return typeof input.remoteTotal === "number" &&
    Number.isFinite(input.remoteTotal) &&
    input.remoteTotal > local
    ? Math.trunc(input.remoteTotal)
    : local;
}

/** Combines primitive store counts with optional remote total without allocating arrays/objects. */
export function combineExperimentalNeedsYouCount(input: {
  blockedAgentsCount: number;
  pendingActionsCount: number;
  projectNeedsYouCount: number;
  remoteTotal?: number | null;
}): number {
  const local = input.blockedAgentsCount + input.pendingActionsCount + input.projectNeedsYouCount;
  return typeof input.remoteTotal === "number" &&
    Number.isFinite(input.remoteTotal) &&
    input.remoteTotal > local
    ? Math.trunc(input.remoteTotal)
    : local;
}

/**
 * Zero-allocation title of the first online non-shell blocked agent (`null` when none).
 * Matches `ExperimentalAssistantHub`'s original `blockedAgents[0]` selection order.
 */
export function selectFirstBlockedAgentTitle(
  agentsByHost: Readonly<Record<string, readonly Agent[] | undefined>>,
  devices: Readonly<Record<string, Device | undefined>>,
  formatTitle: (agent: Agent) => string = defaultCompactAgentTitle,
): string | null {
  for (const hostId in agentsByHost) {
    if (!Object.hasOwn(agentsByHost, hostId)) continue;
    const list = agentsByHost[hostId];
    if (!list) continue;
    for (let i = 0; i < list.length; i += 1) {
      const a = list[i]!;
      if (!a.isShell && a.status === "blocked" && devices[a.deviceId]?.online) {
        return formatTitle(a);
      }
    }
  }
  return null;
}

const NEXT_REPLY_DELIM = "\u0000";

/**
 * Zero-allocation primitive selector for `ExperimentalSessionChrome`'s `新回复` pill.
 * Picks the highest-priority sibling online non-shell agent (`blocked` > `done`, latest
 * `statusSince ?? updatedAt`) and encodes `"${key}\0${title}"` (or `""` when none) so Zustand's
 * `Object.is` skips re-renders across unrelated heartbeats.
 */
export function selectNextReplySummary(
  agentsByHost: Readonly<Record<string, readonly Agent[] | undefined>>,
  devices: Readonly<Record<string, Device | undefined>>,
  currentKey: string,
  formatTitle: (agent: Agent) => string = defaultCompactAgentTitle,
): string {
  let bestBlocked: Agent | null = null;
  let bestBlockedTs = -Infinity;
  let bestDone: Agent | null = null;
  let bestDoneTs = -Infinity;
  for (const hostId in agentsByHost) {
    if (!Object.hasOwn(agentsByHost, hostId)) continue;
    const list = agentsByHost[hostId];
    if (!list) continue;
    for (let i = 0; i < list.length; i += 1) {
      const a = list[i]!;
      if (a.isShell || a.key === currentKey) continue;
      if (!devices[a.deviceId]?.online) continue;
      const ts = a.statusSince ?? a.updatedAt ?? 0;
      if (a.status === "blocked") {
        if (!bestBlocked || ts > bestBlockedTs) {
          bestBlocked = a;
          bestBlockedTs = ts;
        }
      } else if (a.status === "done" && (a.subagentsWorking ?? 0) <= 0) {
        if (!bestDone || ts > bestDoneTs) {
          bestDone = a;
          bestDoneTs = ts;
        }
      }
    }
  }
  const best = bestBlocked ?? bestDone;
  if (!best) return "";
  return `${best.key}${NEXT_REPLY_DELIM}${formatTitle(best)}`;
}

/** Decodes a non-empty `selectNextReplySummary` string back into `{ key, title }`. */
export function parseNextReplySummary(encoded: string): { key: string; title: string } | null {
  if (!encoded) return null;
  const sep = encoded.indexOf(NEXT_REPLY_DELIM);
  if (sep <= 0) return null;
  return { key: encoded.slice(0, sep), title: encoded.slice(sep + 1) };
}

export interface ExperimentalSessionRowComparableProps {
  readonly agent: Agent;
  readonly online: boolean;
  readonly hostName?: string | null;
  readonly showDivider?: boolean;
  readonly selected?: boolean;
  readonly minuteBucket?: number;
  readonly onOpen?: (agent: Agent) => void;
}

/**
 * Lossless comparator for `ExperimentalSessionRow`.
 * Checks `agent.preview` unconditionally (because Experimental session rows display `preview`
 * in the subtitle even when `title` is present) plus `selected`, while ignoring volatile
 * telemetry (`runtime`, `costUsd`, `contextTokens`, `model`, `interaction`, and `updatedAt`
 * when `statusSince` is set).
 */
export function sameExperimentalSessionRowProps(
  a: ExperimentalSessionRowComparableProps,
  b: ExperimentalSessionRowComparableProps,
): boolean {
  return (
    a.online === b.online &&
    (a.hostName ?? null) === (b.hostName ?? null) &&
    Boolean(a.showDivider) === Boolean(b.showDivider) &&
    Boolean(a.selected) === Boolean(b.selected) &&
    a.minuteBucket === b.minuteBucket &&
    a.onOpen === b.onOpen &&
    a.agent.preview === b.agent.preview &&
    sameAgentRowFields(a.agent, b.agent)
  );
}
