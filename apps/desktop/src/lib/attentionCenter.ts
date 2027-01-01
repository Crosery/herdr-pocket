import { nextVisibleAttention } from "./interactionScope";
import { noticeIdentity, type Agent, type AgentStatus, type SpaceInfo } from "@herdr-pocket/protocol";
import {
  LONG_TASK_ALERT_THRESHOLD_MS,
  getCachedSoundCatalog,
  isSubagentLikeAgent,
  loadSoundCatalog,
  logNotifySound,
  notifyWithSelectedSound,
  resolveSoundIdForCategory,
  type AlertSoundCategory,
} from "./alertSound";
import {
  adjudicateAttentionAlertBatch,
  classifyAttentionAlertSuppression,
  forgetSubagentKey,
  rememberSubagentKey,
  resetSoundEventGateForTest,
  resolveCompletedWorkElapsedMs,
  updateAgentWorkSpan,
  type AgentWorkSpan,
} from "./soundEventGate";
export { classifyAttentionAlertSuppression, isSubagentLikeAgent };
import { visibleAgentKeys } from "./agentAlertContext";
import { hasPromptEvidence, promptIdentity } from "./agentPromptEvidence";
import { rpcCall } from "./relay";
import { agentSpace, allAgents, createStore, findAgent, liveStore, settingsStore, spacedTitle } from "./store";
import { currentWorkspace, whenWorkspaceReady } from "./workspaceAccess";
import type { ShellState } from "./workspaceModel";

export type AttentionCategory = "approval" | "question" | "error" | "completed";

export interface AttentionItem {
  id: string;
  agentKey: string;
  category: AttentionCategory;
  title: string;
  subtitle: string;
  ts: number;
  spaceName?: string;
  deviceId?: string;
  deviceLabel?: string;
  signature?: string;
}

export interface AttentionState {
  visibleFilter?: "all" | AttentionCategory;
  items: AttentionItem[];
  peek: AttentionItem | null;
  windowFocused: boolean;
  dismissSeq: number;
}

export const ATTENTION_CATEGORY_META: Record<
  AttentionCategory,
  { label: string; shortLabel: string; priority: number }
> = {
  approval: { label: "需要审批", shortLabel: "审批", priority: 0 },
  question: { label: "提问待答", shortLabel: "提问", priority: 1 },
  error: { label: "异常报错", shortLabel: "异常", priority: 2 },
  completed: { label: "任务完成", shortLabel: "完成", priority: 3 },
};

const APPROVAL_NOTE_RE = /\b(?:allow|permission|approve|auth|confirm|consent)\b|(?<!已|已经|未|不|无需|不必|不用|不要|完成|暂未|不需要)确认执行|(?<!已|已经|无需|不必|不用|不需要|完成)(?:授权|允许|审批)|权限/i;
const LONG_TASK_MS = LONG_TASK_ALERT_THRESHOLD_MS;
const PEEK_DURATION_MS = 5_600;
const DEMO_HOLD_MS = 12_000;
/** Hard upper bound on per-agent attention tracker Maps so 7x24h churn stays bounded. */
export const MAX_TRACKED_AGENTS = 2_000;
/** Persistent storage key storing dismissed/acknowledged incident signatures across app restarts and reloads. */
export const ATTENTION_DISMISSED_STORAGE_KEY = "pocket.attention.dismissed.v1";

type IncidentAttentionCategory = "approval" | "question" | "error";

function isIncidentCategory(category: AttentionCategory | null): category is IncidentAttentionCategory {
  return category === "approval" || category === "question" || category === "error";
}

/** Deterministic error notification identity independent of volatile `statusSince` ticks. */
export function stableErrorNotificationIdentity(
  agent: Pick<Agent, "key" | "sessionKey" | "programPid" | "errorKind" | "statusNote">,
): string {
  const scope = agent.sessionKey || (agent.programPid ? `pid:${agent.programPid}` : agent.key);
  const normNote = (agent.statusNote ?? "").trim().replace(/\s+/g, " ").slice(0, 160);
  const data = JSON.stringify(["err", scope, agent.errorKind ?? "", normNote]);
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < data.length; i += 1) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(data.charCodeAt(i))) * 0x100000001b3n);
  }
  return `err:${hash.toString(36)}`;
}

/** A change detector only. Never put a private prompt, option or session key in storage.
 * Use the full prompt identity even for older hosts without a PID or session key. */
export function attentionIncidentSignature(agent: Agent, category: AttentionCategory): string {
  const data = JSON.stringify(
    category === "error"
      ? [category, !!agent.errored, agent.errorKind ?? "", agent.statusNote, agent.sessionKey, agent.programPid, agent.turn]
      : [category, agent.status, !!agent.errored, agent.statusNote, promptIdentity(agent)],
  );
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < data.length; i++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(data.charCodeAt(i))) * 0x100000001b3n);
  }
  return "v2:" + hash.toString(36);
}

function sameIncident(item: AttentionItem, agent: Agent | undefined): agent is Agent {
  if (!agent || agent.key !== item.agentKey || (item.deviceId && item.deviceId !== agent.deviceId)) return false;
  if (agent.restoredQuiet) return false;
  if (!item.signature) return classifyAttentionCategory(agent) === item.category;
  return activeAttentionCategory(agent) === item.category &&
    item.signature === attentionIncidentSignature(agent, item.category);
}

/** True when `item` still represents the live, undismissed incident on `agent` (for UI rendering & counts). */
export function isAttentionItemLiveForAgent(item: AttentionItem, agent: Agent | undefined): boolean {
  if (item.id.startsWith("demo-")) return true;
  if (item.signature) return sameIncident(item, agent) && !isRuntimeAgentAttentionDismissed(agent);
  if (!agent) return true;
  return !agent.restoredQuiet && classifyAttentionCategory(agent) === item.category && !isRuntimeAgentAttentionDismissed(agent);
}

/** Ensures distinct hosts sharing identical (case/whitespace-insensitive) display names always carry their deviceId. */
export function disambiguateDeviceLabels(rawLabels: ReadonlyMap<string, string>, deviceIds?: Iterable<string>): Map<string, string> {
  const base = new Map<string, string>();
  for (const [devId, name] of rawLabels) base.set(devId, name.trim() || devId);
  if (deviceIds) {
    for (const devId of deviceIds) {
      if (devId && !base.has(devId)) base.set(devId, devId);
    }
  }
  const byNorm = new Map<string, string[]>();
  for (const [devId, label] of base) {
    const norm = label.toLowerCase();
    const list = byNorm.get(norm);
    if (list) list.push(devId);
    else byNorm.set(norm, [devId]);
  }
  const resolved = new Map<string, string>();
  for (const [devId, label] of base) {
    const group = byNorm.get(label.toLowerCase());
    resolved.set(devId, group && group.length > 1 && label !== devId ? `${label} · ${devId}` : label);
  }
  return resolved;
}

export function classifyAttentionCategory(
  agent: Pick<Agent, "status" | "statusKind" | "statusNote" | "errored" | "interaction">,
): AttentionCategory | null {
  const interactionKind = agent.interaction?.kind;
  if (!interactionKind && agent.errored) return "error";
  if (interactionKind === "permission" || interactionKind === "auth") {
    return "approval";
  }
  if (agent.status === "blocked" && (agent.statusKind === "permission" || agent.statusKind === "auth")) {
    return "approval";
  }
  if (interactionKind === "question") {
    return "question";
  }
  if (agent.status === "blocked") {
    if (agent.statusNote ? APPROVAL_NOTE_RE.test(agent.statusNote) : false) {
      return "approval";
    }
    return "question";
  }
  if (agent.status === "done") return "completed";
  return null;
}

/** The label classifier also handles historical notes; live delivery needs an actual request. */
function activeAttentionCategory(agent: Pick<Agent, "status"> & Partial<Agent>): AttentionCategory | null {
  if (agent.errored) return "error";
  if (hasPromptEvidence(agent)) return classifyAttentionCategory(agent);
  return agent.status === "done" ? "completed" : null;
}

export function sortAttentionItems(items: AttentionItem[]): AttentionItem[] {
  return [...items].sort(
    (a, b) =>
      ATTENTION_CATEGORY_META[a.category].priority - ATTENTION_CATEGORY_META[b.category].priority ||
      b.ts - a.ts,
  );
}

export function collectFocusedAgentKeys(
  state: Pick<ShellState, "tabs" | "active" | "selectedSpace" | "activeBySpace">,
  byKey: Map<string, Agent>,
  spacesMap: Record<string, readonly SpaceInfo[]>,
): Set<string> {
  return visibleAgentKeys(state, byKey, spacesMap) ?? new Set();
}

export interface AttentionTracker {
  seeded: boolean;
  seededDevices?: Set<string>;
  prevStatus: Map<string, AgentStatus>;
  prevErrored: Map<string, boolean>;
  prevInteractionKind: Map<string, NonNullable<Agent["interaction"]>["kind"] | undefined>;
  workStartedAt: Map<string, number>;
  workSpans?: Map<string, AgentWorkSpan>;
  dismissedSigByKey: Map<string, string>;
  demoUntil: number;
}

export function createAttentionTracker(): AttentionTracker {
  return {
    seeded: false,
    seededDevices: new Set(),
    prevStatus: new Map(),
    prevErrored: new Map(),
    prevInteractionKind: new Map(),
    workStartedAt: new Map(),
    workSpans: new Map(),
    dismissedSigByKey: new Map(),
    demoUntil: 0,
  };
}

function ensureSeededDevices(tracker: AttentionTracker): Set<string> {
  if (!tracker.seededDevices) {
    tracker.seededDevices = new Set();
  }
  return tracker.seededDevices;
}

function ensureDismissedMap(tracker: AttentionTracker): Map<string, string> {
  if (!tracker.dismissedSigByKey) {
    tracker.dismissedSigByKey = new Map();
  }
  return tracker.dismissedSigByKey;
}

function getPersistentDismissalStorage(): Storage | null {
  if (typeof localStorage !== "undefined") return localStorage;
  if (typeof sessionStorage !== "undefined") return sessionStorage;
  return null;
}

function readDismissalMapFromStorage(storage: Storage | undefined, storageKey: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!storage) return map;
  try {
    const raw = storage.getItem(storageKey);
    if (!raw) return map;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return map;
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof k === "string" && k.length > 0 && typeof v === "string" && v.length > 0) {
        map.set(k, v);
        if (map.size >= MAX_TRACKED_AGENTS) break;
      }
    }
  } catch {
    // Ignore storage quota/security/corrupt JSON errors cleanly.
  }
  return map;
}

function loadPersistedDismissedSigs(
  storageKey = ATTENTION_DISMISSED_STORAGE_KEY,
): Map<string, string> {
  const map = new Map<string, string>();
  // Merge legacy sessionStorage entries first, then let persistent localStorage win on overlap.
  const legacySession = typeof sessionStorage !== "undefined" ? readDismissalMapFromStorage(sessionStorage, storageKey) : new Map<string, string>();
  const persistentLocal = typeof localStorage !== "undefined" ? readDismissalMapFromStorage(localStorage, storageKey) : new Map<string, string>();
  for (const [k, v] of legacySession) map.set(k, v);
  for (const [k, v] of persistentLocal) map.set(k, v);
  capTrackedMap(map);
  if (legacySession.size > 0 && typeof localStorage !== "undefined") {
    savePersistedDismissedSigs(map, storageKey);
    try {
      sessionStorage.removeItem(storageKey);
    } catch {
      // ignore
    }
  }
  return map;
}

function savePersistedDismissedSigs(
  map: Map<string, string> | undefined,
  storageKey = ATTENTION_DISMISSED_STORAGE_KEY,
): void {
  const storage = getPersistentDismissalStorage();
  if (!storage) return;
  try {
    if (!map || map.size === 0) {
      storage.removeItem(storageKey);
      return;
    }
    capTrackedMap(map);
    const obj: Record<string, string> = {};
    for (const [k, v] of map.entries()) {
      obj[k] = v;
    }
    storage.setItem(storageKey, JSON.stringify(obj));
  } catch {
    // Ignore storage quota/security errors cleanly.
  }
}

export function isAgentAttentionDismissed(
  tracker: AttentionTracker,
  agent: Agent,
): boolean {
  const category = activeAttentionCategory(agent);
  if (!isIncidentCategory(category)) return false;
  const sig = attentionIncidentSignature(agent, category);
  return tracker.dismissedSigByKey?.get(agent.key) === sig;
}

export function dismissAttentionInTracker(
  tracker: AttentionTracker,
  items: readonly AttentionItem[],
  id: string,
  agents?: readonly Agent[],
): AttentionItem[] {
  const target = items.find(i => i.id === id);
  if (!target) return [...items];
  if (agents) clearAllAttentionInTracker(tracker, [target], agents);
  return items.filter(i => i.id !== id);
}

export function clearAllAttentionInTracker(
  tracker: AttentionTracker,
  items: readonly AttentionItem[],
  agents: readonly Agent[],
): AttentionItem[] {
  const dismissed = ensureDismissedMap(tracker);
  const byKey = new Map(agents.map(a => [a.key, a]));
  for (const item of items) {
    const agent = byKey.get(item.agentKey);
    if (!sameIncident(item, agent) || !isIncidentCategory(item.category)) continue;
    dismissed.delete(agent.key);
    dismissed.set(agent.key, item.signature ?? attentionIncidentSignature(agent, item.category));
  }
  capTrackedMap(dismissed);
  return [];
}

export interface AttentionSystemAlert {
  item: AttentionItem;
  category: AttentionCategory;
  elapsedMs: number;
  durationKnown?: boolean; isSubagent?: true;
  targetIdentity?: string;
  workStartedAt?: number;
}

export interface FocusedAttentionTransition {
  agentKey: string;
  category: AttentionCategory;
  targetIdentity?: string;
  workStartedAt?: number;
}

export interface ReconcileResult {
  items: AttentionItem[];
  newPeek: AttentionItem | null;
  chimes: Array<{ kind: "blocked" | "done"; elapsedMs: number }>;
  systemAlerts: AttentionSystemAlert[];
  focusedTransitions?: FocusedAttentionTransition[];
}

function defaultSubtitleFor(
  agent: Pick<Agent, "statusNote" | "interaction">,
  category: AttentionCategory,
  elapsedMs: number,
): string {
  if (category === "error") {
    return agent.statusNote?.trim() || "运行出现异常报错";
  }
  if (category === "approval") {
    return agent.interaction?.prompt?.trim() || agent.statusNote?.trim() || "请求操作授权确认";
  }
  if (category === "question") {
    return agent.interaction?.prompt?.trim() || agent.statusNote?.trim() || "等待你的进一步指示或输入";
  }
  if (elapsedMs >= 1000) {
    return `已完成（耗时 ${Math.max(1, Math.round(elapsedMs / 1000))} 秒）`;
  }
  return agent.statusNote?.trim() || "本轮任务已完成";
}

function pruneExitedKeys<V>(map: Map<string, V> | undefined, liveByKey: ReadonlyMap<string, Agent>): void {
  if (!map || map.size === 0) return;
  for (const key of map.keys()) {
    if (!liveByKey.has(key)) {
      map.delete(key);
    }
  }
}

function capTrackedMap<V>(map: Map<string, V> | undefined, maxSize = MAX_TRACKED_AGENTS): void {
  if (!map || map.size <= maxSize) return;
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function pruneDismissedKeys(
  map: Map<string, string> | undefined,
  liveByKey: ReadonlyMap<string, Agent>,
  loadedDeviceIds?: ReadonlySet<string>,
): void {
  if (!map || map.size === 0) return;
  for (const key of map.keys()) {
    if (liveByKey.has(key)) continue;
    if (loadedDeviceIds) {
      const slash = key.indexOf("/");
      const deviceId = slash > 0 ? key.slice(0, slash) : "";
      if (!deviceId || !loadedDeviceIds.has(deviceId)) continue;
    }
    map.delete(key);
  }
}

export interface ReconcileAttentionOptions {
  deviceLabels?: ReadonlyMap<string, string>;
  /** Hosts whose live agent lists have actually loaded (prevents pruning unloaded/offline host dismissals). */
  loadedDeviceIds?: ReadonlySet<string>;
  /** Hosts currently reported offline (evicted from `seededDevices` so reconnects re-seed silently). */
  offlineDeviceIds?: ReadonlySet<string>;
}

/**
 * Pure attention state reconciler computing categorized queue items, alert chimes,
 * and transient popup peeks without firing noisy alerts while focused on that agent.
 */
export function reconcileAttentionSnapshot(
  tracker: AttentionTracker,
  prevItems: AttentionItem[],
  agents: Agent[],
  focusedKeys: Set<string>,
  windowFocused: boolean,
  now = Date.now(),
  opts?: ReconcileAttentionOptions,
): ReconcileResult {
  const byKey = new Map<string, Agent>();
  for (const a of agents) byKey.set(a.key, a);

  const seededDevices = ensureSeededDevices(tracker);
  if (opts?.offlineDeviceIds) {
    for (const devId of opts.offlineDeviceIds) {
      seededDevices.delete(devId);
    }
  }

  // Never consume initial seed or prune persisted dismissals on a cold-boot empty snapshot.
  if (!tracker.seeded && agents.length === 0) {
    return {
      items: prevItems.filter((item) => item.id.startsWith("demo-") && now < tracker.demoUntil),
      newPeek: null,
      chimes: [],
      systemAlerts: [],
    };
  }

  // Evict exited agents from per-agent tracker Maps on every snapshot so memory stays O(live).
  pruneExitedKeys(tracker.prevStatus, byKey);
  pruneExitedKeys(tracker.prevErrored, byKey);
  pruneExitedKeys(tracker.prevInteractionKind, byKey);
  pruneExitedKeys(tracker.workStartedAt, byKey);
  pruneExitedKeys(tracker.workSpans, byKey);
  pruneDismissedKeys(tracker.dismissedSigByKey, byKey, opts?.loadedDeviceIds);

  const effectiveDeviceLabels = disambiguateDeviceLabels(
    opts?.deviceLabels ?? new Map(),
    agents.map((a) => a.deviceId),
  );
  const itemMap = new Map<string, AttentionItem>();
  for (const item of prevItems) {
    if (item.id.startsWith("demo-") && now < tracker.demoUntil) {
      itemMap.set(item.agentKey, item);
      continue;
    }
    const agent = byKey.get(item.agentKey);
    if (!agent) continue;
    if ((item.category === "approval" || item.category === "question") && !hasPromptEvidence(agent)) continue;
    if (item.category === "error" && !agent.errored) continue;
    if (item.category === "completed") {
      if (agent.status !== "done" || !sameIncident(item, agent) || (windowFocused && focusedKeys.has(agent.key))) continue;
    }
    const freshLabel = effectiveDeviceLabels.get(agent.deviceId) || agent.deviceId;
    itemMap.set(item.agentKey, item.deviceLabel === freshLabel ? item : { ...item, deviceLabel: freshLabel });
  }

  const chimes: Array<{ kind: "blocked" | "done"; elapsedMs: number }> = [];
  const systemAlerts: AttentionSystemAlert[] = [];
  const focusedTransitions: FocusedAttentionTransition[] = [];
  let newPeek: AttentionItem | null = null;
  const firstSeed = !tracker.seeded;
  tracker.seeded = true;
  const newlySeededDevices = new Set<string>();

  for (const a of agents) {
    const prevSt = tracker.prevStatus.get(a.key);
    const prevErr = tracker.prevErrored.get(a.key) ?? false;
    const prevInteraction = tracker.prevInteractionKind?.get(a.key);
    tracker.prevStatus.set(a.key, a.status);
    tracker.prevErrored.set(a.key, Boolean(a.errored));
    const category = activeAttentionCategory(a);
    const interactive = category === "approval" || category === "question";
    tracker.prevInteractionKind?.set(a.key, interactive ? a.interaction?.kind : undefined);

    const isHostFirstSeed = firstSeed || !seededDevices.has(a.deviceId);
    if (isHostFirstSeed && a.deviceId) {
      newlySeededDevices.add(a.deviceId);
    }

    const workSpans = (tracker.workSpans ??= new Map());
    const priorSpan = updateAgentWorkSpan(workSpans, tracker.workStartedAt, a.key, a, now);
    const workStart = priorSpan?.hostStartMs ?? priorSpan?.localStartMs;

    let supersededDismissal = false;
    const sig = category ? attentionIncidentSignature(a, category) : undefined;
    if (isIncidentCategory(category)) {
      const dismissedSig = tracker.dismissedSigByKey?.get(a.key);
      if (dismissedSig !== undefined) {
        if (dismissedSig === sig) {
          itemMap.delete(a.key);
          continue;
        }
        tracker.dismissedSigByKey?.delete(a.key);
        itemMap.delete(a.key);
        supersededDismissal = true;
      }
    } else if (a.status === "working" || a.status === "done") {
      // Clear dismissal only on a genuine forward transition, not on transient idle/unknown flaps.
      tracker.dismissedSigByKey?.delete(a.key);
    }

    if (a.isShell && !a.errored) continue;
    if (a.restoredQuiet) {
      itemMap.delete(a.key);
      continue;
    }

    const viewingNow = windowFocused && focusedKeys.has(a.key);
    if (!category || !sig) continue;
    const previous = itemMap.get(a.key);
    const card = (ts: number, elapsedMs = 0): AttentionItem => ({
      id: `${a.key}:${category}:${sig}`, agentKey: a.key, category, signature: sig,
      title: spacedTitle(a), subtitle: defaultSubtitleFor(a, category, elapsedMs), ts,
      spaceName: agentSpace(a), deviceId: a.deviceId, deviceLabel: effectiveDeviceLabels.get(a.deviceId) || a.deviceId,
    });
    if (isHostFirstSeed) {
      if (isIncidentCategory(category)) itemMap.set(a.key, card(a.statusSince ?? a.updatedAt ?? now));
      continue;
    }

    const frozenIdentity = category === "error" ? stableErrorNotificationIdentity(a) : noticeIdentity(a);
    if (isIncidentCategory(category)) {
      const item = card(previous?.signature === sig ? previous.ts : now);
      itemMap.set(a.key, item);
      const entering = interactive ? !prevInteraction : !prevErr;
      if (entering || supersededDismissal) {
        if (!viewingNow) {
          chimes.push({ kind: "blocked", elapsedMs: 0 });
          systemAlerts.push({ item, category, elapsedMs: 0, targetIdentity: frozenIdentity });
          if (interactive || !newPeek) newPeek = item;
        } else {
          focusedTransitions.push({ agentKey: a.key, category, targetIdentity: frozenIdentity });
        }
      }
      continue;
    }

    const finishedWork = a.status === "done" && prevSt === "working";
    if (category === "completed" && finishedWork) {
      const spanTiming = resolveCompletedWorkElapsedMs(priorSpan, a, now);
      if (viewingNow) {
        focusedTransitions.push({
          agentKey: a.key,
          category: "completed",
          targetIdentity: frozenIdentity,
          workStartedAt: spanTiming.workStartedAt ?? workStart,
        });
      } else {
        const { elapsedMs, durationKnown, isSubagent } = spanTiming;
        const item = card(now, elapsedMs);
        itemMap.set(a.key, item);
        systemAlerts.push({ item, category: "completed", elapsedMs, durationKnown, ...(isSubagent ? { isSubagent } : {}), targetIdentity: frozenIdentity, workStartedAt: spanTiming.workStartedAt });
        if (durationKnown && elapsedMs >= LONG_TASK_MS && !isSubagent) {
          chimes.push({ kind: "done", elapsedMs });
          if (!newPeek) newPeek = item;
        }
      }
    }
  }

  for (const devId of newlySeededDevices) {
    seededDevices.add(devId);
  }

  // Enforce hard upper bound on every tracker Map even under extreme >MAX_TRACKED_AGENTS snapshots.
  capTrackedMap(tracker.prevStatus);
  capTrackedMap(tracker.prevErrored);
  capTrackedMap(tracker.prevInteractionKind);
  capTrackedMap(tracker.workStartedAt);
  capTrackedMap(tracker.workSpans);
  capTrackedMap(tracker.dismissedSigByKey);

  return {
    items: sortAttentionItems([...itemMap.values()]),
    newPeek,
    chimes,
    systemAlerts,
    ...(focusedTransitions.length > 0 ? { focusedTransitions } : {}),
  };
}

export const attentionStore = createStore<AttentionState>({
  items: [],
  peek: null,
  windowFocused: typeof document === "undefined" ? true : document.hasFocus(),
  dismissSeq: 0,
});

const runtimeTracker = createAttentionTracker();
for (const [k, v] of loadPersistedDismissedSigs()) {
  runtimeTracker.dismissedSigByKey.set(k, v);
}
let peekTimer: number | null = null;

export function isRuntimeAgentAttentionDismissed(
  agent: Agent,
): boolean {
  return isAgentAttentionDismissed(runtimeTracker, agent);
}

export function resetAttentionRuntimeForTest(opts?: { keepStorage?: boolean }): void {
  cancelDeferredJump?.();
  clearPeekTimer();
  runtimeTracker.seeded = false;
  runtimeTracker.seededDevices?.clear();
  runtimeTracker.prevStatus.clear();
  runtimeTracker.prevErrored.clear();
  runtimeTracker.prevInteractionKind.clear();
  runtimeTracker.workStartedAt.clear(); runtimeTracker.workSpans?.clear();
  runtimeTracker.dismissedSigByKey.clear();
  runtimeTracker.demoUntil = 0;
  if (opts?.keepStorage) {
    for (const [k, v] of loadPersistedDismissedSigs()) {
      runtimeTracker.dismissedSigByKey.set(k, v);
    }
  } else {
    for (const storage of [
      typeof localStorage !== "undefined" ? localStorage : null,
      typeof sessionStorage !== "undefined" ? sessionStorage : null,
    ]) {
      if (!storage) continue;
      try {
        storage.removeItem(ATTENTION_DISMISSED_STORAGE_KEY);
      } catch {
        // Ignore storage errors cleanly.
      }
    }
  }
  attentionStore.set({
    items: [],
    peek: null,
    windowFocused: typeof document === "undefined" ? true : document.hasFocus(),
    dismissSeq: 0,
  });
  resetSoundEventGateForTest({ keepStorage: opts?.keepStorage });
}

function clearPeekTimer(): void {
  if (peekTimer !== null && typeof window !== "undefined") {
    window.clearTimeout(peekTimer);
    peekTimer = null;
  }
}

function showTransientPeek(item: AttentionItem | null, durationMs = PEEK_DURATION_MS): void {
  clearPeekTimer();
  attentionStore.set({ peek: item });
  if (item && typeof window !== "undefined") {
    peekTimer = window.setTimeout(() => {
      peekTimer = null;
      attentionStore.set((prev) => (prev.peek?.id === item.id ? { ...prev, peek: null } : prev));
    }, durationMs);
  }
}

function soundCategoryFor(category: AttentionCategory): AlertSoundCategory {
  if (category === "error") return "error";
  if (category === "completed") return "done";
  return "blocked";
}

function syncAttentionFromRuntime(): void {
  const live = liveStore.get();
  const all = allAgents(live.agents);
  if (!live.hasSnapshot || (!runtimeTracker.seeded && all.length === 0)) return;
  const byKey = new Map(all.map((a) => [a.key, a] as const));
  for (const a of all) {
    if (isSubagentLikeAgent(a)) rememberSubagentKey(a.key);
    else forgetSubagentKey(a.key);
  }
  const focused = visibleAgentKeys(currentWorkspace()?.store.get(), byKey, live.spaces);
  const prevState = attentionStore.get();
  const settings = settingsStore.get();
  const notifOn = settings.notifications;
  const prevDismissedSize = runtimeTracker.dismissedSigByKey.size;
  const now = Date.now();

  const loadedDeviceIds = new Set<string>();
  const rawDeviceLabels = new Map<string, string>();
  const offlineDeviceIds = new Set<string>();
  for (const [devId, dev] of Object.entries(live.devices)) {
    if (dev.kind !== "host") continue;
    if (dev.online === false) offlineDeviceIds.add(devId);
    rawDeviceLabels.set(devId, dev.name?.trim() || devId);
  }
  const deviceLabels = disambiguateDeviceLabels(rawDeviceLabels, Object.keys(live.agents));
  for (const devId of Object.keys(live.agents)) {
    if (!offlineDeviceIds.has(devId)) loadedDeviceIds.add(devId);
  }

  const result = reconcileAttentionSnapshot(
    runtimeTracker,
    prevState.items,
    all,
    focused ?? new Set(),
    prevState.windowFocused,
    now,
    { loadedDeviceIds, offlineDeviceIds, deviceLabels },
  );
  if (runtimeTracker.dismissedSigByKey.size !== prevDismissedSize) {
    savePersistedDismissedSigs(runtimeTracker.dismissedSigByKey);
  }

  const batch = adjudicateAttentionAlertBatch(result.systemAlerts, {
    byKey,
    focusedTransitions: result.focusedTransitions,
    visible: focused,
    priorityOf: (c) => ATTENTION_CATEGORY_META[c].priority,
    settings,
    windowFocused: prevState.windowFocused,
    now,
  });
  for (const s of batch.suppressed) {
    logNotifySound({
      source: "attention",
      category: s.soundCat,
      soundId: resolveSoundIdForCategory(s.soundCat, getCachedSoundCatalog(), settings),
      suppressedReason: s.reason,
      elapsedMs: s.alert.elapsedMs,
      agentKey: s.alert.item.agentKey,
    });
  }

  if (batch.eligible.length > 0 && batch.reservation) {
    const primary = batch.eligible[0]!;
    const primaryCat = soundCategoryFor(primary.category);
    const burstContainsError = batch.eligible.some((a) => a.category === "error");
    const primaryTag = ATTENTION_CATEGORY_META[primary.category].label;
    const isBurst = batch.eligible.length > 1;
    const ownerPrefix = primary.item.deviceLabel ? `${primary.item.deviceLabel} · ` : "";
    const title = isBurst
      ? `${ownerPrefix}${primary.item.title} 等 ${batch.eligible.length} 项 · ${primaryTag}`
      : `${ownerPrefix}${primary.item.title} · ${primaryTag}`;
    const body = isBurst
      ? `${primary.item.subtitle}（另有 ${batch.eligible.length - 1} 个任务同步提醒）`
      : primary.item.subtitle;
    void notifyWithSelectedSound(title, body, {
      subtitle: primary.item.spaceName,
      category: primaryCat,
      playSound: settings.alertSound,
      forceForeground: !settings.notifySuppressWhenFocused,
      dedupKey: isBurst ? `${primary.item.id}:burst:${batch.eligible.length}` : primary.item.id,
      source: "attention",
      windowFocused: prevState.windowFocused,
      urgent: burstContainsError,
      elapsedMs: primary.elapsedMs,
      agentKey: primary.item.agentKey,
      targetIdentity: primary.targetIdentity,
      eventReservation: batch.reservation,
      verifiedEligible: primaryCat === "done",
      now,
    });
    for (let i = 1; i < batch.eligible.length; i += 1) {
      const absorbed = batch.eligible[i]!;
      const absorbedCat = soundCategoryFor(absorbed.category);
      logNotifySound({
        source: "attention",
        category: absorbedCat,
        soundId: resolveSoundIdForCategory(absorbedCat, getCachedSoundCatalog(), settings),
        suppressedReason: "cooldown",
        elapsedMs: absorbed.elapsedMs,
        agentKey: absorbed.item.agentKey,
        coalescedCount: i,
      });
    }
  }

  let nextPeek = prevState.peek;
  if (nextPeek && !nextPeek.id.startsWith("demo-")) {
    nextPeek = result.items.find(i => i.id === nextPeek!.id) ?? null;
  }
  if (notifOn && result.newPeek) {
    nextPeek = result.newPeek;
  } else if (!notifOn) {
    nextPeek = null;
  }

  const changedItems =
    prevState.items.length !== result.items.length ||
    prevState.items.some(
      (it, idx) =>
        it.id !== result.items[idx]?.id ||
        it.subtitle !== result.items[idx]?.subtitle || it.title !== result.items[idx]?.title ||
        it.deviceLabel !== result.items[idx]?.deviceLabel ||
        it.category !== result.items[idx]?.category,
    );
  const changedPeek = prevState.peek?.id !== nextPeek?.id || prevState.peek?.subtitle !== nextPeek?.subtitle;

  if (changedItems || changedPeek) {
    attentionStore.set({
      items: result.items,
      peek: nextPeek,
    });
    if (result.newPeek && notifOn) {
      showTransientPeek(result.newPeek);
    }
  }
}

/**
 * Marks `agentKey`'s current incident (`approval` / `question` / `error`) as acknowledged/viewed,
 * persisting its exact signature in `localStorage` so it never resurrects on subsequent snapshots
 * or app restarts until a genuinely new incident arrives.
 */
export function acknowledgeAgentAttention(agentKey: string, expected?: Agent): boolean {
  if (!agentKey || agentKey.startsWith("demo/")) return false;
  const agent = findAgent(agentKey);
  if (!agent) return false;
  const category = activeAttentionCategory(agent);
  if (!isIncidentCategory(category)) return false;

  const sig = attentionIncidentSignature(agent, category);
  if (expected && (expected.key !== agent.key || activeAttentionCategory(expected) !== category ||
    attentionIncidentSignature(expected, category) !== sig)) return false;
  const matches = (i: AttentionItem) => i.agentKey === agent.key && (!i.signature || i.signature === sig);
  const dismissed = ensureDismissedMap(runtimeTracker);
  const alreadyRecorded = dismissed.get(agent.key) === sig;
  dismissed.delete(agent.key);
  dismissed.set(agent.key, sig);
  capTrackedMap(dismissed);

  const prev = attentionStore.get();
  const hasQueued = prev.items.some(matches);
  const matchesPeek = prev.peek && matches(prev.peek);
  if (matchesPeek) clearPeekTimer();

  if (!alreadyRecorded || hasQueued || matchesPeek) {
    attentionStore.set((cur) => ({
      ...cur,
      items: cur.items.filter(i => !matches(i)),
      peek: cur.peek && matches(cur.peek) ? null : cur.peek,
      dismissSeq: cur.dismissSeq + 1,
    }));
    savePersistedDismissedSigs(runtimeTracker.dismissedSigByKey);
    return true;
  }
  return false;
}

export function dismissAttentionPeek(expected?: AttentionItem): void {
  const peek = attentionStore.get().peek;
  if (!peek || (expected && expected.id !== peek.id)) return;
  if (!peek.id.startsWith("demo-")) return dismissAttentionItem(peek.id);
  clearPeekTimer();
  attentionStore.set({ peek: null });
}

export function dismissAttentionItem(id: string): void {
  const state = attentionStore.get();
  const target = state.items.find(i => i.id === id) ?? (state.peek?.id === id ? state.peek : null);
  if (target) clearAllAttentionItems([target]);
}

/** Only acknowledge the rendered rows. A new card may already occupy the same slot. */
export function clearAllAttentionItems(rendered?: readonly AttentionItem[]): void {
  const { items, peek } = attentionStore.get();
  const ids = new Set((rendered ?? items).map(i => i.id));
  const targets = items.filter(i => ids.has(i.id));
  if (peek && ids.has(peek.id) && !targets.includes(peek)) targets.push(peek);
  if (!targets.length) return;
  if (!rendered || !items.some(i => i.id.startsWith("demo-") && !ids.has(i.id))) runtimeTracker.demoUntil = 0;
  if (peek && ids.has(peek.id)) clearPeekTimer();
  clearAllAttentionInTracker(runtimeTracker, targets, allAgents(liveStore.get().agents));
  attentionStore.set(prev => ({
    ...prev, items: prev.items.filter(i => !ids.has(i.id)),
    peek: prev.peek && ids.has(prev.peek.id) ? null : prev.peek,
    dismissSeq: prev.dismissSeq + 1,
  }));
  savePersistedDismissedSigs(runtimeTracker.dismissedSigByKey);
}

let cancelDeferredJump: (() => void) | undefined;
function sendAttentionReceipt(agent: Agent): void {
  void rpcCall(agent.deviceId, "agent.seen", {
    agent: agent.key, ...(typeof agent.turn === "number" ? { turn: agent.turn } : {}),
  }).catch(() => {});
}

/** Re-read both the actual card and the live agent before navigation, and again
 * after the synchronous shell listeners run, before sending a seen receipt. */
export function jumpToAttentionAgent(agentKey: string, expected?: AttentionItem): boolean {
  if (!agentKey) return false;
  const { items, peek } = attentionStore.get();
  const target = expected ?? items.find(i => i.agentKey === agentKey) ?? (peek?.agentKey === agentKey ? peek : undefined);
  if (expected && (expected.agentKey !== agentKey ||
    (!items.some(i => i.id === expected.id) && peek?.id !== expected.id))) return false;
  if (!agentKey.startsWith("demo/")) {
    const agent = findAgent(agentKey);
    if (!agent || (target && !sameIncident(target, agent))) return false;
    cancelDeferredJump?.();
    const view = currentWorkspace();
    if (view) view.revealAttentionAgent(agentKey);
    else {
      // Record the click locally right away, but never post a seen receipt
      // until the actual workspace has opened the same, still-current agent.
      cancelDeferredJump = whenWorkspaceReady(ready => {
        if (findAgent(agentKey) !== agent || (target && !sameIncident(target, agent))) return;
        ready.revealAttentionAgent(agentKey);
        if (findAgent(agentKey) === agent && (!target || sameIncident(target, agent))) sendAttentionReceipt(agent);
      });
    }
    if (target && !sameIncident(target, findAgent(agentKey))) return false;
    acknowledgeAgentAttention(agent.key, agent);
    if (target && !sameIncident(target, findAgent(agentKey))) return false;
    if (view) sendAttentionReceipt(agent);
  }
  if (target) {
    if (attentionStore.get().peek?.id === target.id) clearPeekTimer();
    attentionStore.set(prev => ({
      ...prev, items: prev.items.filter(i => i.id !== target.id),
      peek: prev.peek?.id === target.id ? null : prev.peek,
    }));
  }
  return true;
}

export function jumpToNextAttentionItem(rendered?: readonly AttentionItem[]): boolean {
  const { items, visibleFilter, peek } = attentionStore.get();
  if (rendered) {
    for (const candidate of rendered) {
      if (jumpToAttentionAgent(candidate.agentKey, candidate)) return true;
    }
    return false;
  }
  const first = nextVisibleAttention(items, visibleFilter, peek);
  if (first && jumpToAttentionAgent(first.agentKey, first)) return true;
  const pool = !visibleFilter
    ? [...items, ...(peek ? [peek] : [])]
    : visibleFilter === "all"
      ? items
      : items.filter((item) => item.category === visibleFilter);
  for (const candidate of pool) {
    if (candidate === first) continue;
    if (jumpToAttentionAgent(candidate.agentKey, candidate)) return true;
  }
  return false;
}

export function triggerDemoAttentionPreview(): void {
  const now = Date.now();
  runtimeTracker.demoUntil = now + DEMO_HOLD_MS;
  const demoItems: AttentionItem[] = [
    {
      id: `demo-approval-${now}`,
      agentKey: "demo/hc:approval",
      category: "approval",
      title: "atmamis · 主干发布",
      subtitle: "请求允许运行 cargo test --release",
      ts: now,
    },
    {
      id: `demo-question-${now}`,
      agentKey: "demo/hc:question",
      category: "question",
      title: "web-app · 媒体优化",
      subtitle: "是否确认将视频资源切换为 CDN 直链",
      ts: now - 15_000,
    },
    {
      id: `demo-completed-${now}`,
      agentKey: "demo/hc:completed",
      category: "completed",
      title: "demo-api · 类型校验",
      subtitle: "已完成（耗时 68 秒）",
      ts: now - 42_000,
    },
  ];
  attentionStore.set((prev) => ({
    ...prev,
    items: sortAttentionItems([
      ...demoItems,
      ...prev.items.filter((i) => !i.id.startsWith("demo-")),
    ]),
  }));
  showTransientPeek(demoItems[0]!, 6_500);
}

export function startAttentionCenter(): () => void {
  void loadSoundCatalog();
  if (runtimeTracker.dismissedSigByKey.size === 0) {
    for (const [k, v] of loadPersistedDismissedSigs()) {
      runtimeTracker.dismissedSigByKey.set(k, v);
    }
  }
  if (!currentWorkspace()) syncAttentionFromRuntime();
  const unsubLive = liveStore.subscribe(syncAttentionFromRuntime);
  let unsubShell: (() => void) | undefined;
  const cancelAttach = whenWorkspaceReady(view => {
    unsubShell = view.store.subscribe(syncAttentionFromRuntime);
    syncAttentionFromRuntime();
  });

  const onFocus = () => {
    attentionStore.set({ windowFocused: true });
    syncAttentionFromRuntime();
  };
  const onBlur = () => {
    attentionStore.set({ windowFocused: false });
  };
  const onVisibility = () => {
    const focused = !document.hidden && document.hasFocus();
    attentionStore.set({ windowFocused: focused });
    if (focused) syncAttentionFromRuntime();
  };

  if (typeof window !== "undefined") {
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibility);
  }

  return () => {
    unsubLive();
    cancelAttach();
    unsubShell?.();
    cancelDeferredJump?.();
    clearPeekTimer();
    if (typeof window !== "undefined") {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
    }
  };
}
