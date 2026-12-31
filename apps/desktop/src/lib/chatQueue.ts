import { useEffect, useMemo } from "react";
import {
  runQueuedHarnessSwitch,
  canonicalUnifloHarnessId,
  parseConvPos,
  sameMessage,
  isModelSelectionCurrent,
  mergeQueuedModelSwitch,
  codexSwitchTarget,
  matchesSwitchTarget,
  matchesSwitchRecipient,
  ownsSwitchReceipt,
  type ModelSwitchTarget,
  runQueuedCodexSwitch,
  type PendingSwitchState,
  restoreSwitchState,
  type ResolveThinkingLevelsInput,
  LEGACY_UNVERIFIED_QUEUE_PAUSE_REASON,
  hasVerifiableDeliveryIdentity,
  type Agent,
  type AgentDeliveryTargetFence,
  type SlashCommandEffect,
} from "@herdr-pocket/protocol";
import { buildDesktopRpcFenceParams, clearAllStashedUnsentDrafts, crossHostAttachmentSendError, findCrossHostWorkspaceAttachment, parsePersistedDeliveryTarget, registerDeliverySignOutCleanup, snapshotDesktopDeliveryTarget, verifyDesktopLiveTarget } from "./agentDeliveryGuard";
export { bindRestoredComposerDraftTarget, canRestoreStashedUnsentDraft, canStashUnsentDraftForEdit, clearRestoredComposerDraftTarget, clearStashedUnsentDraft, getRestoredComposerDraftTarget, getStashedUnsentDraft, getStashedUnsentDrafts, isStashedDraftIdentityPending, isStashedDraftSessionMismatch, popStashedUnsentDraftForEdit, stashUnsentDraftForEdit, subscribeStashedUnsentDrafts, type StashedUnsentDraft } from "./agentDeliveryGuard";
import { composeTextWithAttachments } from "./chatImages";
import {
  dedupeCapturedAgainstRows,
  filterTerminalQueuedItems,
  reconcileOutgoingGated,
  reconcileOutgoingSends,
  shouldAutoDrainQueue,
  type OutgoingSendLike,
} from "./chatQueueLogic";
import {
  hydrateAttachment,
  normalizePutFileMime,
  revokeAttachment,
  serializeAttachment,
  type SerializedAttachment,
  type StagedAttachment,
} from "./dropPreview";
import { logger } from "./log";
import { ensureLocalHostDeviceId, localHostIdStore } from "./fonts";
import { native } from "./native";
import { getDirectLink, isDirectConnected, readCoalescer, rpcCall } from "./relay";
import { adaptSetModelResponseForQueue } from "./modelSwitchStatus";
import { getCachedSessionEvents, listCachedSessionEvents } from "./sessionEventsCache";
import { allAgents, createStore, liveStore } from "./store";
import {
  DIRECT_BINARY_UPLOAD_THRESHOLD_BYTES,
  formatUploadProgressLabel,
  uploadRemoteFile,
} from "./uploadLargeFile";

/** WebRTC P2P binary DataChannel (`hp-put`) streaming threshold (64 KiB) avoiding Base64 JSON framing. */
const WEBRTC_BINARY_UPLOAD_THRESHOLD_BYTES = 64 * 1024;
/** Threshold (512 KiB) for streaming non-image attachments over Relay in Web/H5 mode. */
const RELAY_NON_IMAGE_UPLOAD_THRESHOLD_BYTES = 512 * 1024;
import { registerWorkspaceSection, scheduleWorkspacePersist } from "./workspacePersist";

export {
  dedupeCapturedAgainstRows,
  filterTerminalQueuedItems,
  reconcileOutgoingGated,
  reconcileOutgoingSends,
  shouldAutoDrainQueue,
  type OutgoingSendLike,
};

export interface SendPromptOptions {
  harness?: string;
  target?: AgentDeliveryTargetFence;
  seenUserRowIds?: readonly string[];
  baselineRowIds?: readonly string[];
  baselineEventId?: string;
  baselinePos?: number;
}

export type DeliveryMode = "auto" | "steer" | "interrupt";

export interface OutgoingSend extends OutgoingSendLike {
  agentKey: string;
  deviceId: string;
  attachments: StagedAttachment[];
  uploadedPaths?: string[];
  attachedNames: string[];
  progressText?: string;
  error?: string;
  /** True when composed inside an Agent ChatUI (prevents accidental shell execution if the CLI just exited). */
  requireAgent?: boolean;
  /** Immutable target instance fence captured when this message was created or queued. */
  target?: AgentDeliveryTargetFence;
}

export interface QueuedPrompt {
  switchTarget?: ModelSwitchTarget;
  target?: AgentDeliveryTargetFence;
  pausedReason?: string;
  id: string;
  agentKey: string;
  deviceId: string;
  text: string;
  attachments: StagedAttachment[];
  createdAt: number;
}

export interface PendingModelSwitch extends PendingSwitchState {
  agentKey: string;
  deviceId: string;
  harness: string;
  modelId?: string;
  thinkingLevel?: string;
  label: string;
  createdAt: number;
}

export interface CapturedCommandEntry {
  id: string;
  agentKey: string;
  command: string;
  output: string;
  isError: boolean;
  panelState: "none" | "closed" | "interactive_open";
  ts: number;
}

interface InjectedTerminalRecord {
  text: string;
  at: number;
}

/** Returns only terminal-injected entries still within the 15s TTL window (`CLI-P1-10`). */
export function getFreshInjectedTerminalTexts(
  records: readonly InjectedTerminalRecord[],
  now = Date.now(),
): Set<string> {
  const out = new Set<string>();
  for (const r of records) {
    if (now - r.at < INJECTED_TERMINAL_TTL_MS) {
      out.add(r.text);
    }
  }
  return out;
}

type CommandEffectListener = (agentKey: string, effect: SlashCommandEffect) => void;
const commandEffectListeners = new Set<CommandEffectListener>();
const cancelledSendIds = new Set<string>();
const injectedPruneTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function subscribeCommandEffect(fn: CommandEffectListener): () => void {
  commandEffectListeners.add(fn);
  return () => {
    commandEffectListeners.delete(fn);
  };
}

function emitCommandEffect(agentKey: string, effect: SlashCommandEffect): void {
  for (const fn of commandEffectListeners) {
    try {
      fn(agentKey, effect);
    } catch {
      // isolate listener errors
    }
  }
}

function isOutgoingStillActive(agentKey: string, sendId: string): boolean {
  if (cancelledSendIds.has(sendId)) return false;
  const list = chatQueueStore.get().outgoingByAgent[agentKey];
  return Boolean(list?.some((x) => x.id === sendId));
}

interface ChatQueueState {
  queuedByAgent: Record<string, QueuedPrompt[]>;
  outgoingByAgent: Record<string, OutgoingSend[]>;
  pendingSwitchByAgent: Record<string, PendingModelSwitch>;
  capturedByAgent: Record<string, CapturedCommandEntry[]>;
  injectedTerminalByAgent: Record<string, InjectedTerminalRecord[]>;
}

const EMPTY_QUEUED: QueuedPrompt[] = [];
const EMPTY_OUTGOING: OutgoingSend[] = [];
const EMPTY_CAPTURED: CapturedCommandEntry[] = [];
const EMPTY_INJECTED: InjectedTerminalRecord[] = [];
const DRAIN_COOLDOWN_MS = 3500;
const STEER_SETTLE_MS = 180;
const INTERRUPT_SETTLE_POLL_MS = 60;
const INTERRUPT_SETTLE_MAX_MS = 1_200;
const INJECTED_TERMINAL_TTL_MS = 15_000;
const INTERRUPTED_SEND_ERROR = "应用重启前发送中断，点击可重试";

let idSeq = 0;
const nextId = (prefix: string) => `${prefix}-${Date.now()}-${++idSeq}`;

export const chatQueueStore = createStore<ChatQueueState>({
  queuedByAgent: {},
  outgoingByAgent: {},
  pendingSwitchByAgent: {},
  capturedByAgent: {},
  injectedTerminalByAgent: {},
});

interface SerializedQueuedPrompt {
  id: string; agentKey: string; deviceId: string; text: string; attachments: SerializedAttachment[]; createdAt: number; target?: AgentDeliveryTargetFence; pausedReason?: string;
}

interface SerializedOutgoingSend {
  id: string; agentKey: string; deviceId: string; text: string; attachments: SerializedAttachment[];
  uploadedPaths?: string[]; attachmentPlaceholders?: Array<string | undefined>; deliveredText?: string;
  hostTs?: number; baselineEventId?: string; baselinePos?: number; sessionKey?: string;
  harness?: string; requireAgent?: boolean; target?: AgentDeliveryTargetFence; delivery?: DeliveryMode;
  attachedCount: number; attachedNames: string[]; ts: number; sentAt?: number; state: OutgoingSend["state"]; error?: string;
}

interface SerializedChatQueueState {
  queuedByAgent: Record<string, SerializedQueuedPrompt[]>;
  outgoingByAgent: Record<string, SerializedOutgoingSend[]>;
  pendingSwitchByAgent?: Record<string, PendingModelSwitch>;
}

function bumpIdSeq(id: string): void {
  const m = /^(?:q|out)-\d+-(\d+)$/.exec(id);
  if (m) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > idSeq) idSeq = n;
  }
}

function parseSerializedAttachments(raw: unknown): StagedAttachment[] {
  if (!Array.isArray(raw)) return [];
  const out: StagedAttachment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Partial<SerializedAttachment>;
    if (typeof rec.id !== "string" || typeof rec.name !== "string") continue;
    out.push(hydrateAttachment(rec as SerializedAttachment));
  }
  return out;
}

function serializeChatQueue(): SerializedChatQueueState | undefined {
  const state = chatQueueStore.get();
  const queuedByAgent: Record<string, SerializedQueuedPrompt[]> = {};
  for (const [key, list] of Object.entries(state.queuedByAgent)) {
    if (!list.length) continue;
    queuedByAgent[key] = list.map((item) => ({
      ...item,
      attachments: item.attachments.map(serializeAttachment),
    }));
  }
  const outgoingByAgent: Record<string, SerializedOutgoingSend[]> = {};
  for (const [key, list] of Object.entries(state.outgoingByAgent)) {
    const keep = list.filter((item) => item.state !== "sent" && item.state !== "queued_terminal");
    if (!keep.length) continue;
    outgoingByAgent[key] = keep.map((item) => ({
      ...item,
      attachments: item.attachments.map(serializeAttachment),
    }));
  }
  const pendingSwitchByAgent: Record<string, PendingModelSwitch> = {};
  for (const [key, sw] of Object.entries(state.pendingSwitchByAgent)) {
    if (sw && (sw.modelId || sw.thinkingLevel)) {
      pendingSwitchByAgent[key] = sw;
    }
  }
  if (!Object.keys(queuedByAgent).length && !Object.keys(outgoingByAgent).length && !Object.keys(pendingSwitchByAgent).length) {
    return undefined;
  }
  return {
    queuedByAgent,
    outgoingByAgent,
    ...(Object.keys(pendingSwitchByAgent).length ? { pendingSwitchByAgent } : {}),
  };
}

function hydrateChatQueue(raw: unknown): void {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const obj = raw as Record<string, unknown>;
  const queuedByAgent: Record<string, QueuedPrompt[]> = {};
  if (obj.queuedByAgent && typeof obj.queuedByAgent === "object" && !Array.isArray(obj.queuedByAgent)) {
    for (const [agentKey, list] of Object.entries(obj.queuedByAgent as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      const restored: QueuedPrompt[] = [];
      for (const entry of list) {
        if (!entry || typeof entry !== "object") continue;
        const r = entry as Record<string, unknown>;
        if (typeof r.id !== "string" || typeof r.deviceId !== "string" || typeof r.text !== "string") continue;
        bumpIdSeq(r.id);
        const parsedTarget = parsePersistedDeliveryTarget(r.target);
        const restoredPausedReason = typeof r.pausedReason === "string" && r.pausedReason
          ? r.pausedReason
          : !hasVerifiableDeliveryIdentity(parsedTarget)
            ? LEGACY_UNVERIFIED_QUEUE_PAUSE_REASON
            : undefined;
        restored.push({
          id: r.id, agentKey: typeof r.agentKey === "string" ? r.agentKey : agentKey, deviceId: r.deviceId, text: r.text,
          ...(r.switchTarget ? { switchTarget: r.switchTarget as ModelSwitchTarget } : {}),
          ...(parsedTarget ? { target: parsedTarget } : {}),
          ...(restoredPausedReason ? { pausedReason: restoredPausedReason } : {}),
          attachments: parseSerializedAttachments(r.attachments),
          createdAt: typeof r.createdAt === "number" ? r.createdAt : Date.now(),
        });
      }
      if (restored.length) queuedByAgent[agentKey] = restored;
    }
  }

  const outgoingByAgent: Record<string, OutgoingSend[]> = {};
  if (obj.outgoingByAgent && typeof obj.outgoingByAgent === "object" && !Array.isArray(obj.outgoingByAgent)) {
    for (const [agentKey, list] of Object.entries(obj.outgoingByAgent as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      const restored: OutgoingSend[] = [];
      for (const entry of list) {
        if (!entry || typeof entry !== "object") continue;
        const r = entry as Record<string, unknown>;
        if (typeof r.id !== "string" || typeof r.deviceId !== "string" || typeof r.text !== "string") continue;
        if (r.state === "sent" || r.state === "queued_terminal") continue;
        bumpIdSeq(r.id);
        const attachments = parseSerializedAttachments(r.attachments);
        const uploadedPaths = Array.isArray(r.uploadedPaths)
          ? r.uploadedPaths.filter((p): p is string => typeof p === "string" && p.length > 0)
          : undefined;
        const attachmentPlaceholders = Array.isArray(r.attachmentPlaceholders)
          ? r.attachmentPlaceholders.map((p) => (typeof p === "string" && p.length > 0 ? p : undefined))
          : attachments.some((a) => a.placeholder)
            ? attachments.map((a) => a.placeholder)
            : undefined;
        const deliveredText = typeof r.deliveredText === "string" && r.deliveredText ? r.deliveredText : undefined;
        const wasSending = r.state === "sending";
        const attachedNames = Array.isArray(r.attachedNames)
          ? r.attachedNames.filter((n): n is string => typeof n === "string")
          : attachments.map((a) => a.name);
        const persistedTarget = parsePersistedDeliveryTarget(r.target);
        const restoredHarness = typeof r.harness === "string" && r.harness ? r.harness : persistedTarget?.harness;
        const restoredRequireAgent = r.requireAgent === true || persistedTarget?.requireAgent === true ? true : undefined;
        restored.push({
          id: r.id, agentKey: typeof r.agentKey === "string" ? r.agentKey : agentKey, deviceId: r.deviceId, text: r.text, attachments,
          ...(uploadedPaths?.length ? { uploadedPaths } : {}),
          ...(attachmentPlaceholders?.some(Boolean) ? { attachmentPlaceholders } : {}),
          ...(deliveredText ? { deliveredText } : {}),
          ...(typeof r.hostTs === "number" && Number.isFinite(r.hostTs) ? { hostTs: r.hostTs } : {}),
          ...(typeof r.baselineEventId === "string" && r.baselineEventId ? { baselineEventId: r.baselineEventId } : {}),
          ...(typeof r.baselinePos === "number" && Number.isFinite(r.baselinePos) ? { baselinePos: r.baselinePos } : {}),
          ...(typeof r.sessionKey === "string" && r.sessionKey ? { sessionKey: r.sessionKey } : {}),
          ...(restoredHarness ? { harness: restoredHarness } : {}),
          ...(restoredRequireAgent ? { requireAgent: true } : {}),
          ...(persistedTarget ? { target: persistedTarget } : {}),
          ...(r.delivery === "auto" || r.delivery === "steer" || r.delivery === "interrupt" ? { delivery: r.delivery } : {}),
          attachedCount: typeof r.attachedCount === "number" ? r.attachedCount : attachments.length, attachedNames,
          ts: typeof r.ts === "number" ? r.ts : Date.now(), state: "failed",
          error: wasSending ? INTERRUPTED_SEND_ERROR : typeof r.error === "string" && r.error ? r.error : "发送失败",
        });
      }
      if (restored.length) outgoingByAgent[agentKey] = restored;
    }
  }

  const pendingSwitchByAgent: Record<string, PendingModelSwitch> = {};
  if (obj.pendingSwitchByAgent && typeof obj.pendingSwitchByAgent === "object" && !Array.isArray(obj.pendingSwitchByAgent)) {
    for (const [agentKey, rawSw] of Object.entries(obj.pendingSwitchByAgent as Record<string, unknown>)) {
      if (!rawSw || typeof rawSw !== "object") continue;
      const r = rawSw as Record<string, unknown>;
      if (typeof r.deviceId !== "string") continue;
      const modelId = typeof r.modelId === "string" && r.modelId.trim() ? r.modelId.trim() : undefined;
      const thinkingLevel = typeof r.thinkingLevel === "string" && r.thinkingLevel.trim() ? r.thinkingLevel.trim() : undefined;
      if (!modelId && !thinkingLevel) continue;
      pendingSwitchByAgent[agentKey] = {
        agentKey: typeof r.agentKey === "string" ? r.agentKey : agentKey,
        deviceId: r.deviceId,
        harness: typeof r.harness === "string" ? r.harness : "",
        ...restoreSwitchState(r),
        ...(modelId ? { modelId } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        label: typeof r.label === "string" && r.label.trim() ? r.label : [modelId, thinkingLevel].filter(Boolean).join(" · "),
        createdAt: typeof r.createdAt === "number" ? r.createdAt : Date.now(),
      };
    }
  }

  const current = chatQueueStore.get();
  for (const [k, list] of Object.entries(current.queuedByAgent)) {
    if (!list.length) continue;
    const seen = new Set((queuedByAgent[k] ?? []).map((x) => x.id));
    queuedByAgent[k] = [...(queuedByAgent[k] ?? []), ...list.filter((x) => !seen.has(x.id))];
  }
  for (const [k, list] of Object.entries(current.outgoingByAgent)) {
    if (!list.length) continue;
    const seen = new Set((outgoingByAgent[k] ?? []).map((x) => x.id));
    outgoingByAgent[k] = [...(outgoingByAgent[k] ?? []), ...list.filter((x) => !seen.has(x.id))];
  }
  for (const [k, sw] of Object.entries(current.pendingSwitchByAgent)) {
    pendingSwitchByAgent[k] = sw;
  }

  chatQueueStore.set({
    queuedByAgent,
    outgoingByAgent,
    pendingSwitchByAgent,
    capturedByAgent: current.capturedByAgent,
    injectedTerminalByAgent: current.injectedTerminalByAgent,
  });
}

registerWorkspaceSection("chatQueue", {
  serialize: serializeChatQueue,
  hydrate: hydrateChatQueue,
});
registerDeliverySignOutCleanup(() => { resetChatQueueForTest(); scheduleWorkspacePersist(); });

export function resetChatQueueForTest(): void {
  const cur = chatQueueStore.get();
  for (const list of Object.values(cur.queuedByAgent)) {
    for (const item of list) {
      for (const a of item.attachments) revokeAttachment(a);
    }
  }
  for (const list of Object.values(cur.outgoingByAgent)) {
    for (const item of list) {
      for (const a of item.attachments) revokeAttachment(a);
    }
  }
  inFlightAgents.clear();
  agentSendTails.clear();
  dispatchState.clear();
  cancelledSendIds.clear();
  clearAllStashedUnsentDrafts();
  for (const t of injectedPruneTimers.values()) clearTimeout(t);
  injectedPruneTimers.clear();
  chatQueueStore.set({
    queuedByAgent: {},
    outgoingByAgent: {},
    pendingSwitchByAgent: {},
    capturedByAgent: {},
    injectedTerminalByAgent: {},
  });
}

/**
 * Clears transient per-agent queue, captured, pending-switch, injected, and (by default)
 * outgoing records on session reset/clear/exit. Pass `{ preserveOutgoing: true }` on implicit
 * session binds/rotations so optimistic user bubbles survive until Uniflo echoes `user_message`.
 */
export function clearAgentChatQueueState(
  agentKey: string,
  opts?: { preserveOutgoing?: boolean },
): void {
  const preserveOutgoing = opts?.preserveOutgoing === true;
  const cur = chatQueueStore.get();
  const prevOutgoing = cur.outgoingByAgent[agentKey];
  const prevQueued = cur.queuedByAgent[agentKey];
  const prevCaptured = cur.capturedByAgent[agentKey];
  const prevSwitch = cur.pendingSwitchByAgent[agentKey];
  const prevInjected = cur.injectedTerminalByAgent[agentKey];

  const hasOutgoingToClear = !preserveOutgoing && Boolean(prevOutgoing?.length);
  if (!hasOutgoingToClear && !prevQueued?.length && !prevCaptured?.length && !prevSwitch && !prevInjected?.length) {
    return;
  }
  if (hasOutgoingToClear && prevOutgoing) {
    for (const item of prevOutgoing) {
      cancelledSendIds.add(item.id);
      for (const a of item.attachments) revokeAttachment(a);
    }
  }
  if (prevQueued) {
    for (const item of prevQueued) {
      for (const a of item.attachments) revokeAttachment(a);
    }
  }
  const timer = injectedPruneTimers.get(agentKey);
  if (timer) {
    clearTimeout(timer);
    injectedPruneTimers.delete(agentKey);
  }
  dispatchState.delete(agentKey);
  chatQueueStore.set((state) => {
    const nextOutgoing = preserveOutgoing ? state.outgoingByAgent : { ...state.outgoingByAgent };
    const nextQueued = { ...state.queuedByAgent };
    const nextCaptured = { ...state.capturedByAgent };
    const nextSwitch = { ...state.pendingSwitchByAgent };
    const nextInjected = { ...state.injectedTerminalByAgent };
    if (!preserveOutgoing) {
      delete nextOutgoing[agentKey];
    }
    delete nextQueued[agentKey];
    delete nextCaptured[agentKey];
    delete nextSwitch[agentKey];
    delete nextInjected[agentKey];
    return {
      ...state,
      outgoingByAgent: nextOutgoing,
      queuedByAgent: nextQueued,
      capturedByAgent: nextCaptured,
      pendingSwitchByAgent: nextSwitch,
      injectedTerminalByAgent: nextInjected,
    };
  });
  scheduleWorkspacePersist();
}

export function dismissCapturedCommand(agentKey: string, id: string): void {
  chatQueueStore.set((state) => {
    const cur = state.capturedByAgent[agentKey];
    if (!cur?.some((c) => c.id === id)) return state;
    const nextList = cur.filter((c) => c.id !== id);
    const nextMap = { ...state.capturedByAgent };
    if (nextList.length) nextMap[agentKey] = nextList;
    else delete nextMap[agentKey];
    return { ...state, capturedByAgent: nextMap };
  });
}

export async function closeInteractiveCommandPanel(
  agent: Pick<Agent, "key" | "deviceId">,
  captureId?: string,
): Promise<void> {
  await rpcCall(agent.deviceId, "terminal.keys", { agent: agent.key, keys: ["esc"] }).catch(() => {});
  if (!captureId) return;
  chatQueueStore.set((state) => {
    const cur = state.capturedByAgent[agent.key];
    if (!cur?.some((c) => c.id === captureId)) return state;
    return {
      ...state,
      capturedByAgent: {
        ...state.capturedByAgent,
        [agent.key]: cur.map((c) => (c.id === captureId ? { ...c, panelState: "closed" as const } : c)),
      },
    };
  });
}

function updateOutgoing(
  agentKey: string,
  updater: (prev: OutgoingSend[]) => OutgoingSend[],
): void {
  let changed = false;
  chatQueueStore.set((state) => {
    const cur = state.outgoingByAgent[agentKey] ?? EMPTY_OUTGOING;
    const next = updater(cur);
    if (next === cur) return state;
    changed = true;
    const nextMap = { ...state.outgoingByAgent };
    if (next.length === 0) delete nextMap[agentKey];
    else nextMap[agentKey] = next;
    return { ...state, outgoingByAgent: nextMap };
  });
  if (changed) scheduleWorkspacePersist();
}

function updateQueued(
  agentKey: string,
  updater: (prev: QueuedPrompt[]) => QueuedPrompt[],
): void {
  let changed = false;
  chatQueueStore.set((state) => {
    const cur = state.queuedByAgent[agentKey] ?? EMPTY_QUEUED;
    const next = updater(cur);
    if (next === cur) return state;
    changed = true;
    const nextMap = { ...state.queuedByAgent };
    if (next.length === 0) delete nextMap[agentKey];
    else nextMap[agentKey] = next;
    return { ...state, queuedByAgent: nextMap };
  });
  if (changed) scheduleWorkspacePersist();
}

async function deliverOutgoing(send: OutgoingSend, delivery: DeliveryMode = "auto"): Promise<boolean> {
  try {
    if (!isOutgoingStillActive(send.agentKey, send.id)) return false;
    const crossHostAtt = findCrossHostWorkspaceAttachment(send.attachments, send.deviceId);
    if (crossHostAtt) throw new Error(crossHostAttachmentSendError(crossHostAtt.name));
    let body = send.text;
    let uploadedPaths = send.uploadedPaths;
    const composeWithPaths = (paths: string[]): string =>
      composeTextWithAttachments(
        send.text,
        paths.map((path, idx) => ({
          placeholder: send.attachments[idx]?.placeholder ?? send.attachmentPlaceholders?.[idx],
          path,
        })),
      );
    if (uploadedPaths?.length) {
      body = composeWithPaths(uploadedPaths);
    } else if (send.attachments.length > 0) {
      const localId = native.available() ? (localHostIdStore.get() ?? (await ensureLocalHostDeviceId())) : null;
      const isLocalTarget = Boolean(native.available() && localId && send.deviceId === localId);
      if (isLocalTarget) {
        // Local Mac fastpath: ZERO HTTP upload, ZERO P2P, ZERO relay, ZERO 8 MB / 256 MB cap.
        // Attachments with real OS paths pass straight through; raw pasted/hydrated blobs stage directly to local disk.
        const paths: string[] = [];
        for (const att of send.attachments) {
          if (!isOutgoingStillActive(send.agentKey, send.id)) return false;
          if (att.hostRef) {
            paths.push(att.hostRef);
            continue;
          }
          let bytes: Uint8Array | null = null;
          if (att.file) {
            bytes = new Uint8Array(await att.file.arrayBuffer());
          } else if (att.put?.data) {
            const bin = atob(att.put.data);
            bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
          }
          if (bytes) {
            const staged = await native.stageLocalAttachment({
              name: att.name || "attachment",
              mime: att.mime || att.put?.mime,
              bytes,
            });
            if (!isOutgoingStillActive(send.agentKey, send.id)) return false;
            if (staged?.path) {
              paths.push(staged.path);
              continue;
            }
          }
          // Fallback only if native staging unexpectedly returned null (e.g., older binary)
          if (att.put) {
            const uploaded = await rpcCall(
              send.deviceId,
              "terminal.put",
              { agent: send.agentKey, files: [normalizePutFileMime(att.put)] },
              30_000,
            );
            if (uploaded.paths[0]) paths.push(uploaded.paths[0]);
          } else if (att.file) {
            const uploadedPath = await uploadRemoteFile(
              send.deviceId,
              send.agentKey,
              att.file,
              (pct, _viaDirect, mode) => {
                if (!isOutgoingStillActive(send.agentKey, send.id)) return;
                const label = formatUploadProgressLabel(att.name, pct, mode);
                updateOutgoing(send.agentKey, (list) =>
                  list.map((x) => (x.id === send.id ? { ...x, progressText: label } : x)),
                );
              },
            );
            if (!isOutgoingStillActive(send.agentKey, send.id)) return false;
            paths.push(uploadedPath);
          }
        }
        uploadedPaths = paths;
        body = composeWithPaths(paths);
        updateOutgoing(send.agentKey, (list) =>
          list.map((x) =>
            x.id === send.id
              ? {
                  ...x,
                  ...(x.progressText ? { progressText: undefined } : {}),
                  ...(uploadedPaths?.length ? { uploadedPaths } : {}),
                  deliveredText: body,
                }
              : x,
          ),
        );
      } else {
        const direct = getDirectLink(send.deviceId);
        const isWebRtcDirect = Boolean(direct?.open && direct.transportKind === "webrtc");
        const isDirectActive = Boolean(direct?.open || isDirectConnected(send.deviceId));
        const preferStream = (att: StagedAttachment) =>
          Boolean(
            !att.hostRef &&
              att.file &&
              (!att.put ||
                (isWebRtcDirect && att.file.size > WEBRTC_BINARY_UPLOAD_THRESHOLD_BYTES) ||
                (isDirectActive && att.file.size > DIRECT_BINARY_UPLOAD_THRESHOLD_BYTES) ||
                (att.kind !== "image" &&
                  att.file.size > RELAY_NON_IMAGE_UPLOAD_THRESHOLD_BYTES &&
                  !native.available())),
          );
        const toUpload = send.attachments.filter((s) => !s.hostRef && s.put && !preferStream(s));
        const uploaded = toUpload.length
          ? await rpcCall(
              send.deviceId,
              "terminal.put",
              { agent: send.agentKey, files: toUpload.map((s) => normalizePutFileMime(s.put!)) },
              30_000,
            )
          : { paths: [] as string[] };
        if (!isOutgoingStillActive(send.agentKey, send.id)) return false;
        let uploadIdx = 0;
        const paths: string[] = [];
        for (const att of send.attachments) {
          if (!isOutgoingStillActive(send.agentKey, send.id)) return false;
          if (att.hostRef) {
            paths.push(att.hostRef);
          } else if (att.put && !preferStream(att)) {
            if (uploadIdx < uploaded.paths.length) {
              paths.push(uploaded.paths[uploadIdx++]!);
            }
          } else if (att.file) {
            const uploadedPath = await uploadRemoteFile(
              send.deviceId,
              send.agentKey,
              att.file,
              (pct, _viaDirect, mode) => {
                if (!isOutgoingStillActive(send.agentKey, send.id)) return;
                const label = formatUploadProgressLabel(att.name, pct, mode);
                updateOutgoing(send.agentKey, (list) =>
                  list.map((x) => (x.id === send.id ? { ...x, progressText: label } : x)),
                );
              },
            );
            if (!isOutgoingStillActive(send.agentKey, send.id)) return false;
            paths.push(uploadedPath);
          }
        }
        uploadedPaths = paths;
        body = composeWithPaths(paths);
        updateOutgoing(send.agentKey, (list) =>
          list.map((x) =>
            x.id === send.id
              ? {
                  ...x,
                  ...(x.progressText ? { progressText: undefined } : {}),
                  ...(uploadedPaths?.length ? { uploadedPaths } : {}),
                  deliveredText: body,
                }
              : x,
          ),
        );
      }
    }
    if (!isOutgoingStillActive(send.agentKey, send.id)) return false;
    const sendRes = await rpcCall(send.deviceId, "terminal.send", {
      agent: send.agentKey,
      text: body,
      enter: true,
      ...(delivery === "steer" ? { delivery: "steer" } : {}),
      ...buildDesktopRpcFenceParams(send.target, send.requireAgent),
    });
    if (sendRes?.deviceId && sendRes.deviceId !== send.deviceId) throw new Error("目标设备回执不匹配，已终止确认");
    const effect = sendRes?.commandEffect;
    if (effect) {
      if (
        effect.kind === "session_cleared" ||
        effect.kind === "session_rotated" ||
        effect.kind === "exited"
      ) {
        for (const a of send.attachments) revokeAttachment(a);
        updateOutgoing(send.agentKey, (list) => list.filter((x) => x.id !== send.id));
        emitCommandEffect(send.agentKey, effect);
        return true;
      }
      emitCommandEffect(send.agentKey, effect);
    }
    const cap = sendRes?.commandCapture;
    if (cap && (cap.output || cap.panelState === "interactive_open")) {
      for (const a of send.attachments) revokeAttachment(a);
      const capEntry: CapturedCommandEntry = {
        id: nextId("cap"),
        agentKey: send.agentKey,
        command: cap.command || send.text.trim(),
        output: cap.output ?? "",
        isError: Boolean(cap.isError),
        panelState: cap.panelState ?? "none",
        ts: Date.now(),
      };
      chatQueueStore.set((state) => {
        const nextOutgoingList = (state.outgoingByAgent[send.agentKey] ?? EMPTY_OUTGOING).filter((x) => x.id !== send.id);
        const nextOutgoingMap = { ...state.outgoingByAgent };
        if (nextOutgoingList.length) nextOutgoingMap[send.agentKey] = nextOutgoingList;
        else delete nextOutgoingMap[send.agentKey];
        const prevCaps = state.capturedByAgent[send.agentKey] ?? EMPTY_CAPTURED;
        return {
          ...state,
          outgoingByAgent: nextOutgoingMap,
          capturedByAgent: {
            ...state.capturedByAgent,
            [send.agentKey]: [...prevCaps, capEntry].slice(-12),
          },
        };
      });
      scheduleWorkspacePersist();
      return true;
    }
    const watermarkPatch: Partial<OutgoingSend> = {
      ...(typeof sendRes?.hostTs === "number" && Number.isFinite(sendRes.hostTs) ? { hostTs: sendRes.hostTs } : {}),
      ...(typeof sendRes?.baselineEventId === "string" && sendRes.baselineEventId
        ? { baselineEventId: sendRes.baselineEventId }
        : {}),
      ...(typeof sendRes?.baselinePos === "number" && Number.isFinite(sendRes.baselinePos)
        ? { baselinePos: sendRes.baselinePos }
        : {}),
      ...(typeof sendRes?.sessionKey === "string" && sendRes.sessionKey ? { sessionKey: sendRes.sessionKey } : {}),
    };
    // Keep attachment thumbnails/paths alive on the optimistic bubble until Uniflo echoes or prunes it.
    // Explicit steer / interrupt / inject sends stay inline (`sent`), never falling back to `queued_terminal`.
    const nextState: OutgoingSend["state"] = delivery === "auto" && sendRes?.waiting ? "queued_terminal" : "sent";
    logger.info("chat", `deliver.${nextState}`, {
      delivery,
      chars: send.text.length,
      files: send.attachments.length,
      waiting: Boolean(sendRes?.waiting),
    });
    const sentAt = Date.now();
    updateOutgoing(send.agentKey, (list) =>
      list.map((x) =>
        x.id === send.id
          ? {
              ...x,
              ...watermarkPatch,
              state: nextState,
              sentAt,
              ...(uploadedPaths?.length ? { uploadedPaths } : {}),
              deliveredText: body,
              error: undefined,
            }
          : x,
      ),
    );
    return true;
  } catch (e) {
    if (!isOutgoingStillActive(send.agentKey, send.id)) return false;
    const message = (e as Error).message || "发送失败";
    logger.error("chat", `deliver.failed: ${message}`, {
      delivery,
      chars: send.text.length,
      files: send.attachments.length,
    });
    updateOutgoing(send.agentKey, (list) =>
      list.map((x) => (x.id === send.id ? { ...x, state: "failed", error: message } : x)),
    );
    return false;
  } finally {
    cancelledSendIds.delete(send.id);
  }
}

const SHELL_HARNESS_NAMES = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ksh",
  "csh",
  "tcsh",
  "ash",
  "pwsh",
  "powershell",
  "cmd",
  "shell",
]);

function normalizeHarnessKey(harness?: string): string {
  const raw = harness?.trim();
  if (!raw) return "";
  return canonicalUnifloHarnessId(raw) ?? raw.toLowerCase();
}

function isShellHarnessName(harness?: string): boolean {
  const norm = normalizeHarnessKey(harness);
  return Boolean(norm && SHELL_HARNESS_NAMES.has(norm));
}

function isSameHarness(a?: string, b?: string): boolean {
  const na = normalizeHarnessKey(a);
  const nb = normalizeHarnessKey(b);
  if (!na || !nb) return true;
  return na === nb;
}

function isPendingSwitchStaleForAgent(
  sw: Pick<PendingModelSwitch, "harness">,
  agent: Partial<Pick<Agent, "harness" | "isShell" | "exitedToShell">> | undefined,
): boolean {
  if (isShellHarnessName(sw.harness)) return true;
  if (!agent) return false;
  if (agent.isShell || agent.exitedToShell || isShellHarnessName(agent.harness)) return true;
  const swH = normalizeHarnessKey(sw.harness);
  const agH = normalizeHarnessKey(agent.harness);
  if (swH && agH && swH !== agH) return true;
  return false;
}

function resolveBaselineSendOptions(
  agent: Pick<Agent, "key"> & Partial<Pick<Agent, "harness" | "sessionKey">>,
  opts?: SendPromptOptions,
): SendPromptOptions | undefined {
  const liveAgent = allAgents(liveStore.get().agents).find((a) => a.key === agent.key);
  const harness = opts?.harness ?? agent.harness ?? liveAgent?.harness;
  const hasBaseline = opts?.baselineRowIds !== undefined;
  const hasSeenUsers = opts?.seenUserRowIds !== undefined;
  if (hasBaseline && hasSeenUsers) {
    return harness && !opts?.harness ? { ...opts, harness } : opts;
  }
  const sessionKey = agent.sessionKey ?? liveAgent?.sessionKey;
  let cached = sessionKey ? getCachedSessionEvents(agent.key, sessionKey) : null;
  if (!cached && !sessionKey) {
    let best: ReturnType<typeof getCachedSessionEvents> = null;
    for (const entry of listCachedSessionEvents()) {
      if (entry.agentKey === agent.key && entry.events.length > 0) {
        if (!best || entry.updatedAt > best.updatedAt) best = entry;
      }
    }
    cached = best;
  }
  if (!cached || cached.events.length === 0) {
    if (opts) return harness && !opts.harness ? { ...opts, harness } : opts;
    return harness ? { harness } : undefined;
  }
  const baselineRowIds = hasBaseline ? opts!.baselineRowIds : cached.events.map((e) => e.id);
  const seenUserRowIds = hasSeenUsers
    ? opts!.seenUserRowIds
    : cached.events.filter((e) => e.kind === "user_message").map((e) => e.id);
  let baselineEventId = opts?.baselineEventId;
  let baselinePos = opts?.baselinePos;
  if (!baselineEventId || baselinePos === undefined) {
    for (let i = cached.events.length - 1; i >= 0; i -= 1) {
      const ev = cached.events[i]!;
      if (ev.partial) continue;
      if (!baselineEventId && ev.id) baselineEventId = ev.id;
      if (baselinePos === undefined) {
        const parsedPos = parseConvPos(ev.pos);
        if (parsedPos !== null) baselinePos = parsedPos;
      }
      if (baselineEventId && baselinePos !== undefined) break;
    }
  }
  return {
    ...opts,
    ...(harness ? { harness } : {}),
    ...(baselineRowIds !== undefined ? { baselineRowIds } : {}),
    ...(seenUserRowIds?.length ? { seenUserRowIds } : {}),
    ...(baselineEventId ? { baselineEventId } : {}),
    ...(baselinePos !== undefined ? { baselinePos } : {}),
  };
}

function enqueueAgentSerialTask<T>(agentKey: string, task: () => Promise<T>): Promise<T> {
  const prev = agentSendTails.get(agentKey);
  let run: Promise<T>;
  if (prev) {
    run = prev.then(
      () => task(),
      () => task(),
    );
  } else {
    try {
      run = Promise.resolve(task());
    } catch (err) {
      run = Promise.reject(err);
    }
  }
  agentSendTails.set(agentKey, run);
  void run.then(
    () => {
      if (agentSendTails.get(agentKey) === run) agentSendTails.delete(agentKey);
    },
    () => {
      if (agentSendTails.get(agentKey) === run) agentSendTails.delete(agentKey);
    },
  );
  return run;
}

function isAgentInFlight(agentKey: string): boolean {
  return inFlightAgents.has(agentKey) || agentSendTails.has(agentKey);
}

function createOutgoingEntry(
  agent: Pick<Agent, "key" | "deviceId"> & Partial<Pick<Agent, "harness" | "sessionKey" | "programPid" | "isShell">> & { exitedToShell?: boolean },
  cleanText: string,
  attachments: StagedAttachment[],
  state: OutgoingSend["state"] = "sending",
  opts?: SendPromptOptions,
  delivery?: DeliveryMode,
): OutgoingSend {
  const resolvedOpts = resolveBaselineSendOptions(agent, opts);
  const placeholders = attachments.some((a) => a.placeholder) ? attachments.map((a) => a.placeholder) : undefined;
  const harness = opts?.target?.harness ?? resolvedOpts?.harness ?? agent.harness;
  const requireAgent = opts?.target?.requireAgent !== undefined
    ? Boolean(opts.target.requireAgent)
    : Boolean(harness && !isShellHarnessName(harness) && !agent.isShell && !agent.exitedToShell);
  const target: AgentDeliveryTargetFence = opts?.target ?? snapshotDesktopDeliveryTarget({ ...agent, harness }, { requireAgent });
  return {
    id: nextId("out"), agentKey: agent.key, deviceId: agent.deviceId, text: cleanText, attachments,
    ...(placeholders ? { attachmentPlaceholders: placeholders } : {}),
    ...(harness ? { harness } : {}),
    ...(requireAgent ? { requireAgent: true } : {}),
    target,
    ...(resolvedOpts?.seenUserRowIds?.length ? { seenUserRowIds: resolvedOpts.seenUserRowIds } : {}),
    ...(resolvedOpts?.baselineRowIds !== undefined ? { baselineRowIds: resolvedOpts.baselineRowIds } : {}),
    ...(resolvedOpts?.baselineEventId ? { baselineEventId: resolvedOpts.baselineEventId } : {}),
    ...(resolvedOpts?.baselinePos !== undefined ? { baselinePos: resolvedOpts.baselinePos } : {}),
    ...(delivery && delivery !== "auto" ? { delivery } : {}),
    attachedCount: attachments.length, attachedNames: attachments.map((a) => a.name), ts: Date.now(), state,
  };
}

export async function sendPromptNow(
  agent: Pick<Agent, "key" | "deviceId"> & Partial<Pick<Agent, "harness" | "sessionKey">>,
  rawText: string,
  attachments: StagedAttachment[],
  delivery: DeliveryMode = "auto",
  opts?: SendPromptOptions,
): Promise<boolean> {
  const clean = rawText.trim();
  if (!clean && attachments.length === 0) return false;
  // Guard against rapid duplicate Enter / IME double-submit creating twin optimistic bubbles.
  const now = Date.now();
  const existing = chatQueueStore.get().outgoingByAgent[agent.key] ?? EMPTY_OUTGOING;
  const dupRecent = existing.find(
    (x) =>
      x.state !== "failed" &&
      now - x.ts < 800 &&
      x.attachedCount === attachments.length &&
      sameMessage(x.text, clean, attachments.length > 0),
  );
  if (dupRecent) return true;
  const entry = createOutgoingEntry(agent, clean, attachments, "sending", opts, delivery);
  updateOutgoing(agent.key, (list) => [...list, entry]);
  return enqueueAgentSerialTask(agent.key, () => deliverOutgoing(entry, delivery));
}

export async function retryFailedSend(sendId: string, agentKey: string): Promise<boolean> {
  const target = (chatQueueStore.get().outgoingByAgent[agentKey] ?? EMPTY_OUTGOING).find((s) => s.id === sendId && s.state === "failed");
  if (!target) return false;
  const live = liveStore.get();
  const liveAgent = allAgents(live.agents).find((a) => a.key === agentKey);
  const expectedFence: AgentDeliveryTargetFence = target.target ?? {
    deviceId: target.deviceId,
    ...(target.sessionKey ? { sessionKey: target.sessionKey } : {}),
    ...(target.harness ? { harness: target.harness } : {}),
    ...(target.requireAgent ? { requireAgent: true } : {}),
  };
  if (liveAgent || Object.keys(live.agents).length > 0 || Object.keys(live.devices).length > 0) {
    const online = Boolean(liveAgent && live.devices[liveAgent.deviceId]?.online);
    const check = verifyDesktopLiveTarget(expectedFence, liveAgent, online);
    if (!check.ok) {
      updateOutgoing(agentKey, (list) => list.map((s) => (s.id === sendId ? { ...s, state: "failed", error: check.reason } : s)));
      return false;
    }
  }
  cancelledSendIds.delete(sendId);
  const refreshedBaseline = resolveBaselineSendOptions({ key: agentKey, harness: target.harness, sessionKey: target.sessionKey }, undefined);
  const refreshed: OutgoingSend = {
    ...target, ts: Date.now(), sentAt: undefined, state: "sending", error: undefined, hostTs: undefined, baselineEventId: undefined, baselinePos: undefined,
    target: expectedFence,
    ...(refreshedBaseline?.baselineRowIds !== undefined ? { baselineRowIds: refreshedBaseline.baselineRowIds } : {}),
    ...(refreshedBaseline?.seenUserRowIds?.length ? { seenUserRowIds: refreshedBaseline.seenUserRowIds } : {}),
  };
  updateOutgoing(agentKey, (list) => list.map((s) => (s.id === sendId ? refreshed : s)));
  return enqueueAgentSerialTask(agentKey, () => deliverOutgoing(refreshed, refreshed.delivery ?? "auto"));
}

export function dismissOutgoingSend(agentKey: string, sendId: string): void {
  cancelledSendIds.add(sendId);
  const cur = chatQueueStore.get().outgoingByAgent[agentKey] ?? EMPTY_OUTGOING;
  const target = cur.find((s) => s.id === sendId);
  if (!target) return;
  for (const a of target.attachments) revokeAttachment(a);
  updateOutgoing(agentKey, (list) => list.filter((s) => s.id !== sendId));
}

export function pruneOutgoingSends(
  agentKey: string,
  dropIds: string[],
  claimedRowIds?: readonly string[],
): void {
  if (!dropIds.length) return;
  const drop = new Set(dropIds);
  const claimed = claimedRowIds?.filter(Boolean) ?? [];
  const cur = chatQueueStore.get().outgoingByAgent[agentKey] ?? EMPTY_OUTGOING;
  let hasDrop = false;
  for (const item of cur) {
    if (drop.has(item.id)) {
      hasDrop = true;
      for (const a of item.attachments) revokeAttachment(a);
    }
  }
  if (!hasDrop) return;
  updateOutgoing(agentKey, (list) =>
    list
      .filter((s) => !drop.has(s.id))
      .map((s) => {
        if (!claimed.length) return s;
        // Record claimed user row IDs in `seenUserRowIds` (echo exclusion ONLY) without mutating
        // `baselineRowIds` (causal ordering snapshot at send creation time).
        const nextSeen = Array.from(new Set([...(s.seenUserRowIds ?? []), ...claimed]));
        return { ...s, seenUserRowIds: nextSeen };
      }),
  );
}

export function enqueuePrompt(
  agent: Pick<Agent, "key" | "deviceId"> & Partial<Pick<Agent, "harness" | "sessionKey" | "programPid" | "isShell">> & { exitedToShell?: boolean },
  rawText: string,
  attachments: StagedAttachment[],
): QueuedPrompt {
  const switchTarget = chatQueueStore.get().pendingSwitchByAgent[agent.key]?.target;
  const target = snapshotDesktopDeliveryTarget(agent);
  const item: QueuedPrompt = { ...(switchTarget ? { switchTarget } : {}), target, id: nextId("q"), agentKey: agent.key, deviceId: agent.deviceId, text: rawText.trim(), attachments, createdAt: Date.now() };
  updateQueued(agent.key, (list) => [...list, item]);
  return item;
}

export function removeQueuedPrompt(agentKey: string, id: string): void {
  const target = (chatQueueStore.get().queuedByAgent[agentKey] ?? EMPTY_QUEUED).find((q) => q.id === id);
  if (!target) return;
  for (const a of target.attachments) revokeAttachment(a);
  updateQueued(agentKey, (list) => list.filter((q) => q.id !== id));
}

export function popQueuedPromptForEdit(agentKey: string, id: string): QueuedPrompt | null {
  const target = (chatQueueStore.get().queuedByAgent[agentKey] ?? EMPTY_QUEUED).find((q) => q.id === id) ?? null;
  if (!target) return null;
  updateQueued(agentKey, (list) => list.filter((q) => q.id !== id));
  return target;
}

export function moveQueuedPromptToTop(agentKey: string, id: string): void {
  updateQueued(agentKey, (list) => {
    const idx = list.findIndex((q) => q.id === id);
    return idx <= 0 ? list : [list[idx]!, ...list.slice(0, idx), ...list.slice(idx + 1)];
  });
}

const waitMs = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

function checkQueuedItemTargetBeforeDispatch(agent: Pick<Agent, "key" | "deviceId"> & Partial<Pick<Agent, "harness" | "sessionKey" | "programPid" | "isShell">> & { exitedToShell?: boolean }, id: string): { ok: true; item: QueuedPrompt } | { ok: false; reason: string } {
  const item = (chatQueueStore.get().queuedByAgent[agent.key] ?? EMPTY_QUEUED).find((q) => q.id === id);
  if (!item) return { ok: false, reason: "这条排队消息已不存在" };
  if (item.pausedReason) return { ok: false, reason: item.pausedReason };
  const live = liveStore.get(), hasFleet = Object.keys(live.agents).length > 0 || Object.keys(live.devices).length > 0;
  const liveAgent = allAgents(live.agents).find((a) => a.key === agent.key) ?? (hasFleet ? undefined : agent);
  const online = live.devices[agent.deviceId] ? Boolean(live.devices[agent.deviceId]?.online) : true;
  const check = !online ? { ok: false as const, code: "offline" as const, reason: "目标电脑已离线，已暂停投递并保留原内容" } : verifyDesktopLiveTarget(item.target, liveAgent, online);
  if (!check.ok) {
    if (check.code !== "offline" && check.code !== "identity_pending" && check.code !== "missing") updateQueued(agent.key, (list) => list.map((q) => (q.id === item.id ? { ...q, pausedReason: check.reason } : q)));
    return { ok: false, reason: check.reason };
  }
  return { ok: true, item };
}

/** Non-destructive soft steer ("插队发送"): submits without killing the active turn. */
export async function steerQueuedPromptNow(agent: Pick<Agent, "key" | "deviceId" | "status"> & Partial<Pick<Agent, "harness" | "sessionKey" | "programPid" | "isShell">> & { exitedToShell?: boolean }, id: string, opts?: SendPromptOptions): Promise<boolean> {
  if (!checkQueuedItemTargetBeforeDispatch(agent, id).ok) return false;
  const popped = popQueuedPromptForEdit(agent.key, id);
  if (!popped) return false;
  dispatchState.delete(agent.key);
  return sendPromptNow(agent, popped.text, popped.attachments, "steer", { ...opts, ...(popped.target ? { target: popped.target } : {}) });
}

/** Explicit destructive interrupt-and-send ("打断当前轮并发送"). */
async function fastInterruptAgent(agent: Pick<Agent, "key" | "deviceId"> & Partial<Pick<Agent, "source" | "localId" | "sessionKey" | "programPid">>, target?: AgentDeliveryTargetFence): Promise<void> {
  if (native.available() && localHostIdStore.get() === agent.deviceId && agent.source === "hc" && agent.localId) {
    try { await native.localTermInterrupt(agent.localId); return; } catch { /* fall through */ }
  }
  const fence = buildDesktopRpcFenceParams(target ?? snapshotDesktopDeliveryTarget(agent), false);
  await rpcCall(agent.deviceId, "terminal.interrupt", { agent: agent.key, ...(fence.expectedSessionKey ? { expectedSessionKey: fence.expectedSessionKey } : {}), ...(fence.expectedProgramPid ? { expectedProgramPid: fence.expectedProgramPid } : {}) }).catch(() => {});
}

async function awaitInterruptSettle(agentKey: string, expectedTarget?: AgentDeliveryTargetFence): Promise<{ ok: true } | { ok: false; reason: string }> {
  const findLive = () => { const s = liveStore.get(); const a = allAgents(s.agents).find((x) => x.key === agentKey); return { a, online: Boolean(a && s.devices[a.deviceId]?.online), hasFleet: Object.keys(s.agents).length > 0 || Object.keys(s.devices).length > 0 }; };
  const initial = findLive();
  if (!initial.a) {
    if (initial.hasFleet) return { ok: false, reason: "打断期间目标会话已断开或不存在，已中止发送并保留原内容" };
    await waitMs(STEER_SETTLE_MS);
    return { ok: true };
  }
  const deadline = Date.now() + INTERRUPT_SETTLE_MAX_MS;
  while (Date.now() < deadline) {
    const cur = findLive();
    const check = verifyDesktopLiveTarget(expectedTarget, cur.a, cur.online);
    if (!check.ok) return { ok: false, reason: check.reason };
    if (cur.a!.status !== "working") return { ok: true };
    await waitMs(INTERRUPT_SETTLE_POLL_MS);
  }
  const finalCur = findLive();
  const finalCheck = verifyDesktopLiveTarget(expectedTarget, finalCur.a, finalCur.online);
  return finalCheck.ok ? { ok: true } : { ok: false, reason: finalCheck.reason };
}

export async function interruptAndSendQueuedPrompt(agent: Pick<Agent, "key" | "deviceId" | "status"> & Partial<Pick<Agent, "source" | "localId" | "harness" | "sessionKey" | "programPid" | "isShell">> & { exitedToShell?: boolean }, id: string, opts?: SendPromptOptions): Promise<boolean> {
  if (!checkQueuedItemTargetBeforeDispatch(agent, id).ok) return false;
  const popped = popQueuedPromptForEdit(agent.key, id);
  if (!popped) return false;
  dispatchState.delete(agent.key);
  const effectiveTarget = popped.target ?? snapshotDesktopDeliveryTarget(agent);
  const entry = createOutgoingEntry(agent, popped.text.trim(), popped.attachments, "sending", { ...opts, target: effectiveTarget }, "interrupt");
  updateOutgoing(agent.key, (list) => [...list, entry]);
  return enqueueAgentSerialTask(agent.key, async () => {
    if (!isOutgoingStillActive(entry.agentKey, entry.id)) return false;
    const liveStatus = allAgents(liveStore.get().agents).find((a) => a.key === agent.key)?.status ?? agent.status;
    if (liveStatus === "working") {
      await fastInterruptAgent(agent, effectiveTarget);
      const settled = await awaitInterruptSettle(agent.key, effectiveTarget);
      if (!settled.ok) { updateOutgoing(agent.key, (list) => list.map((x) => (x.id === entry.id ? { ...x, state: "failed", error: settled.reason } : x))); return false; }
    }
    return deliverOutgoing(entry, "interrupt");
  });
}

/** Interrupt the running turn from the composer and immediately insert/send the prompt once. */
export async function interruptComposerNow(agent: Pick<Agent, "key" | "deviceId" | "status"> & Partial<Pick<Agent, "source" | "localId" | "harness" | "sessionKey" | "programPid" | "isShell">> & { exitedToShell?: boolean }, rawText: string, attachments: StagedAttachment[], opts?: SendPromptOptions): Promise<boolean> {
  const clean = rawText.trim();
  if (!clean && attachments.length === 0) return false;
  logger.info("chat", "composer.interrupt", { chars: clean.length, files: attachments.length, status: agent.status });
  dispatchState.delete(agent.key);
  const effectiveTarget = opts?.target ?? snapshotDesktopDeliveryTarget(agent);
  const entry = createOutgoingEntry(agent, clean, attachments, "sending", { ...opts, target: effectiveTarget }, "interrupt");
  updateOutgoing(agent.key, (list) => [...list, entry]);
  return enqueueAgentSerialTask(agent.key, async () => {
    if (!isOutgoingStillActive(entry.agentKey, entry.id)) return false;
    const liveStatus = allAgents(liveStore.get().agents).find((a) => a.key === agent.key)?.status ?? agent.status;
    if (liveStatus === "working") {
      await fastInterruptAgent(agent, effectiveTarget);
      const settled = await awaitInterruptSettle(agent.key, effectiveTarget);
      if (!settled.ok) { updateOutgoing(agent.key, (list) => list.map((x) => (x.id === entry.id ? { ...x, state: "failed", error: settled.reason } : x))); return false; }
    }
    return deliverOutgoing(entry, "interrupt");
  });
}

function scheduleInjectedPrune(agentKey: string): void {
  const existing = injectedPruneTimers.get(agentKey);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    injectedPruneTimers.delete(agentKey);
    const now = Date.now();
    chatQueueStore.set((state) => {
      const cur = state.injectedTerminalByAgent[agentKey];
      if (!cur?.length) return state;
      const fresh = cur.filter((x) => now - x.at < INJECTED_TERMINAL_TTL_MS);
      if (fresh.length === cur.length) return state;
      const nextMap = { ...state.injectedTerminalByAgent };
      if (fresh.length) nextMap[agentKey] = fresh;
      else delete nextMap[agentKey];
      return { ...state, injectedTerminalByAgent: nextMap };
    });
  }, INJECTED_TERMINAL_TTL_MS + 50);
  if (typeof (timer as { unref?: () => void }).unref === "function") {
    (timer as { unref: () => void }).unref();
  }
  injectedPruneTimers.set(agentKey, timer);
}

/** Injects a terminal-queued message immediately into the active turn without creating duplicate bubbles. */
export async function injectTerminalQueuedNow(
  agent: Pick<Agent, "key" | "deviceId"> & Partial<Pick<Agent, "harness" | "sessionKey">>,
  rawText: string,
  opts?: SendPromptOptions,
): Promise<void> {
  const clean = rawText.trim();
  const resolvedOpts = resolveBaselineSendOptions(agent, opts);
  logger.info("chat", "terminal_queued.inject", { chars: clean.length });
  await enqueueAgentSerialTask(agent.key, async () => {
    // Only commit injected state after the RPC succeeds so failed `alt+m` never corrupts queue visibility.
    await rpcCall(agent.deviceId, "terminal.keys", { agent: agent.key, keys: ["alt+m"] });
    const now = Date.now();
    chatQueueStore.set((state) => {
      const nextInjectedMap = { ...state.injectedTerminalByAgent };
      if (clean) {
        const fresh = (nextInjectedMap[agent.key] ?? EMPTY_INJECTED).filter(
          (x) => now - x.at < INJECTED_TERMINAL_TTL_MS && !sameMessage(x.text, clean),
        );
        fresh.push({ text: clean, at: now });
        nextInjectedMap[agent.key] = fresh;
      }

      const curOutgoing = state.outgoingByAgent[agent.key] ?? EMPTY_OUTGOING;
      let promoted = false;
      let nextOutgoing = curOutgoing.map((item) => {
        if (!promoted && clean && item.state === "queued_terminal" && sameMessage(item.text, clean)) {
          promoted = true;
          return {
            ...item,
            state: "sent" as const,
            delivery: "steer" as const,
            ts: now, sentAt: now,
            error: undefined,
            ...(item.baselineRowIds === undefined && resolvedOpts?.baselineRowIds !== undefined
              ? { baselineRowIds: resolvedOpts.baselineRowIds }
              : {}),
            ...(!item.seenUserRowIds?.length && resolvedOpts?.seenUserRowIds?.length
              ? { seenUserRowIds: resolvedOpts.seenUserRowIds }
              : {}),
            ...(!item.baselineEventId && resolvedOpts?.baselineEventId
              ? { baselineEventId: resolvedOpts.baselineEventId }
              : {}),
            ...(item.baselinePos === undefined && resolvedOpts?.baselinePos !== undefined
              ? { baselinePos: resolvedOpts.baselinePos }
              : {}),
          };
        }
        return item;
      });
      if (!promoted && clean && !nextOutgoing.some((item) => sameMessage(item.text, clean))) {
        nextOutgoing = [...nextOutgoing, createOutgoingEntry(agent, clean, [], "sent", resolvedOpts, "steer")];
      }

      const nextOutgoingMap = { ...state.outgoingByAgent };
      if (nextOutgoing.length) nextOutgoingMap[agent.key] = nextOutgoing;
      else delete nextOutgoingMap[agent.key];

      return {
        ...state,
        injectedTerminalByAgent: nextInjectedMap,
        outgoingByAgent: nextOutgoingMap,
      };
    });
    if (clean) scheduleInjectedPrune(agent.key);
  });
}

/** Non-destructive soft steer from the composer ("插队发送"): submits without interrupting the running turn. */
export async function steerComposerNow(
  agent: Pick<Agent, "key" | "deviceId" | "status"> & Partial<Pick<Agent, "harness" | "sessionKey">>,
  rawText: string,
  attachments: StagedAttachment[],
  opts?: SendPromptOptions,
): Promise<void> {
  const clean = rawText.trim();
  if (!clean && attachments.length === 0) return;
  logger.info("chat", "composer.steer", { chars: clean.length, files: attachments.length });
  dispatchState.delete(agent.key);
  await sendPromptNow(agent, clean, attachments, "steer", opts);
}

export function schedulePendingModelSwitch(
  agent: Pick<Agent, "key" | "deviceId" | "harness"> & Partial<Pick<Agent, "model" | "thinkingLevel" | "isShell" | "exitedToShell" | "programPid" | "sessionKey" | "sessionClearedAt">>,
  patch: { modelId?: string; thinkingLevel?: string; label?: string },
  catalog?: ResolveThinkingLevelsInput,
): PendingModelSwitch | null {
  if (agent.isShell || agent.exitedToShell || isShellHarnessName(agent.harness)) {
    cancelPendingModelSwitch(agent.key);
    return null;
  }
  const modelId = patch.modelId?.trim() || undefined;
  const thinkingLevel = patch.thinkingLevel?.trim().toLowerCase() || undefined;
  if (!modelId && !thinkingLevel) return null;

  const pending = chatQueueStore.get().pendingSwitchByAgent[agent.key];
  if (!pending && isModelSelectionCurrent({ modelId, thinkingLevel }, {
    currentModel: catalog?.currentModel ?? agent.model, currentThinking: catalog?.currentThinking ?? agent.thinkingLevel,
  })) return null;
  if (pending && !pending.failure && pending.deviceId === agent.deviceId && isSameHarness(pending.harness, agent.harness) &&
      (!pending.target || matchesSwitchTarget(pending.target, agent)) &&
      isModelSelectionCurrent({ modelId, thinkingLevel }, { currentModel: pending.modelId, currentThinking: pending.thinkingLevel })) return pending;
  let saved: PendingModelSwitch | null = null;
  chatQueueStore.set((state) => {
    const rawPrev = state.pendingSwitchByAgent[agent.key];
    const prev = rawPrev && isSameHarness(rawPrev.harness, agent.harness) &&
      (!rawPrev.target || matchesSwitchTarget(rawPrev.target, agent)) ? rawPrev : undefined;
    const merged = mergeQueuedModelSwitch(prev, { modelId, thinkingLevel, label: patch.label }, {
      ...catalog, harness: agent.harness, currentModel: catalog?.currentModel ?? agent.model,
    });
    if (!merged) return state;
    const { modelId: nextModel, thinkingLevel: nextThinking, label } = merged;
    saved = {
      agentKey: agent.key,
      deviceId: agent.deviceId,
      harness: agent.harness,
      target: codexSwitchTarget(agent),
      ...(nextModel ? { modelId: nextModel } : {}),
      ...(nextThinking ? { thinkingLevel: nextThinking } : {}),
      label,
      createdAt: Date.now(),
    };
    return {
      ...state,
      pendingSwitchByAgent: {
        ...state.pendingSwitchByAgent,
        [agent.key]: saved,
      },
    };
  });
  if (saved) scheduleWorkspacePersist();
  return saved;
}

export function cancelPendingModelSwitch(agentKey: string): void {
  let removed = false;
  chatQueueStore.set((state) => {
    if (!state.pendingSwitchByAgent[agentKey]) return state;
    removed = true;
    const next = { ...state.pendingSwitchByAgent };
    delete next[agentKey];
    return { ...state, pendingSwitchByAgent: next };
  });
  if (removed) scheduleWorkspacePersist();
}

function notifyModelRefresh(agentKey: string): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("pocket:model-refresh", { detail: { agentKey } }));
  }
}

async function deliverPendingModelSwitch(
  sw: PendingModelSwitch,
  agentHint?: Partial<Agent>,
): Promise<void> {
  const resolveLiveAgent = () =>
    allAgents(liveStore.get().agents).find((a) => a.key === sw.agentKey) ?? (sw.target ? undefined : agentHint);
  if (sw.target) {
    const key = sw.agentKey;
    const update = (item: PendingModelSwitch) => {
      chatQueueStore.set(state => ({...state, pendingSwitchByAgent: {...state.pendingSwitchByAgent, [key]:item}}));
      scheduleWorkspacePersist();
    };
    if (chatQueueStore.get().pendingSwitchByAgent[key] !== sw) return;
    const active = { ...sw, applying:true };
    update(active);
    const live = resolveLiveAgent();
    const failure = !live || !matchesSwitchRecipient(sw.target, live) || !matchesSwitchTarget(sw.target, live) || live.deviceId !== sw.deviceId ? "会话已更换" :
      await runQueuedCodexSwitch(sw,
        async params => adaptSetModelResponseForQueue(await rpcCall(sw.deviceId, "agent.setModel", params, 30_000)),
        () => { readCoalescer.clearMethod(sw.deviceId, "agent.models"); return rpcCall(sw.deviceId, "agent.models", { agent: key }); });
    if (chatQueueStore.get().pendingSwitchByAgent[key] !== active) return;
    if (!ownsSwitchReceipt(sw, resolveLiveAgent())) update({ ...sw, failure: "会话已更换" });
    else if (failure) update({ ...sw, failure });
    else cancelPendingModelSwitch(key);
    notifyModelRefresh(key);
    return;
  }
  const key = sw.agentKey;
  if (chatQueueStore.get().pendingSwitchByAgent[key] !== sw || isPendingSwitchStaleForAgent(sw, resolveLiveAgent())) return;
  const update = (item: PendingModelSwitch) => {
    chatQueueStore.set(state => ({ ...state, pendingSwitchByAgent: { ...state.pendingSwitchByAgent, [key]: item } }));
    scheduleWorkspacePersist();
  };
  const active = { ...sw, applying: true };
  update(active);
  const recipient = resolveLiveAgent();
  const checkRecipient = () => {
    const live = resolveLiveAgent();
    if (!live || live.deviceId !== sw.deviceId || isPendingSwitchStaleForAgent(sw, live) ||
        live.sessionKey !== recipient?.sessionKey || live.programPid !== recipient?.programPid ||
        live.sessionClearedAt !== recipient?.sessionClearedAt || chatQueueStore.get().pendingSwitchByAgent[key] !== active) {
      throw new Error("会话已更换");
    }
  };
  let failure: string | undefined;
  try {
    checkRecipient();
    failure = await runQueuedHarnessSwitch(sw,
      async params => adaptSetModelResponseForQueue(await rpcCall(sw.deviceId, "agent.setModel", params, 30_000)),
      async text => { checkRecipient(); await rpcCall(sw.deviceId, "terminal.send", { agent: key, text, enter: true, requireAgent: true }); },
      async () => { checkRecipient(); readCoalescer.clearMethod(sw.deviceId, "agent.models"); return rpcCall(sw.deviceId, "agent.models", { agent: key }); });
    checkRecipient();
  } catch (error) { failure = (error as Error)?.message || "切换失败"; }
  if (chatQueueStore.get().pendingSwitchByAgent[key] === active) {
    if (failure) update({ ...sw, failure });
    else cancelPendingModelSwitch(key);
  }
  notifyModelRefresh(key);
}

const IDLE_DEBOUNCE_MS = 600;
const inFlightAgents = new Set<string>();
const agentSendTails = new Map<string, Promise<unknown>>();
const dispatchState = new Map<string, { lastDispatchedAt: number; sawWorking: boolean; idleSince?: number }>();
let watcherInstalled = false;

function runQueueDrainTick(): void {
  const now = Date.now();
  const state = chatQueueStore.get();
  const live = liveStore.get();
  const agents = allAgents(live.agents);
  const byKey = new Map(agents.map((a) => [a.key, a]));

  for (const [key, track] of dispatchState) {
    const agent = byKey.get(key);
    const hasQueue = (state.queuedByAgent[key]?.length ?? 0) > 0 || Boolean(state.pendingSwitchByAgent[key]);
    if (!agent) {
      dispatchState.delete(key);
      continue;
    }
    if (agent.status === "working") {
      track.sawWorking = true;
      track.idleSince = undefined;
    } else if (track.sawWorking && (agent.status === "done" || agent.status === "idle")) {
      // Require continuous idle/done >= 600ms so a 1-frame tool flicker never prematurely drains the queue.
      if (!track.idleSince) track.idleSince = now;
      if (now - track.idleSince >= IDLE_DEBOUNCE_MS) {
        track.lastDispatchedAt = 0;
        track.sawWorking = false;
        track.idleSince = undefined;
      }
    } else if (!hasQueue) {
      dispatchState.delete(key);
    } else {
      track.idleSince = undefined;
    }
  }

  for (const [key, sw] of Object.entries(state.pendingSwitchByAgent)) {
    const agent = byKey.get(key);
    if (!agent) continue;
    if (sw.failure || sw.applying) continue;
    if (!sw.target && isPendingSwitchStaleForAgent(sw, agent)) {
      cancelPendingModelSwitch(key);
      continue;
    }
    const online = Boolean(live.devices[agent.deviceId]?.online);
    const track = dispatchState.get(key);
    if (track?.idleSince && now - track.idleSince < IDLE_DEBOUNCE_MS) continue;
    if (!shouldAutoDrainQueue(agent.status, online, track?.lastDispatchedAt ?? 0, isAgentInFlight(key), now)) {
      continue;
    }
    inFlightAgents.add(key);
    dispatchState.set(key, { lastDispatchedAt: now, sawWorking: false });
    void enqueueAgentSerialTask(key, () => deliverPendingModelSwitch(sw, agent)).finally(() => {
      inFlightAgents.delete(key);
      if (sw.target) dispatchState.delete(key);
      else if ((chatQueueStore.get().queuedByAgent[key]?.length ?? 0) > 0) {
        dispatchState.set(key, { lastDispatchedAt: Date.now() - DRAIN_COOLDOWN_MS + 300, sawWorking: false });
      }
    });
  }

  const afterSwitchState = chatQueueStore.get();
  for (const [key, queue] of Object.entries(afterSwitchState.queuedByAgent)) {
    if (!queue.length || afterSwitchState.pendingSwitchByAgent[key]) continue;
    const agent = byKey.get(key);
    if (!agent) continue;
    const nextItem = queue[0]!;
    if (nextItem.pausedReason) continue;
    const target = nextItem.switchTarget;
    if (target && !matchesSwitchRecipient(target, agent)) continue;
    const online = Boolean(live.devices[agent.deviceId]?.online);
    const fenceCheck = verifyDesktopLiveTarget(nextItem.target, agent, online);
    if (!fenceCheck.ok) {
      if (fenceCheck.code !== "offline" && fenceCheck.code !== "identity_pending") updateQueued(key, (list) => list.map((q) => (q.id === nextItem.id ? { ...q, pausedReason: fenceCheck.reason } : q)));
      continue;
    }
    const track = dispatchState.get(key);
    if (track?.idleSince && now - track.idleSince < IDLE_DEBOUNCE_MS) continue;
    if (!shouldAutoDrainQueue(agent.status, online, track?.lastDispatchedAt ?? 0, isAgentInFlight(key), now)) continue;
    updateQueued(key, (list) => list.slice(1));
    inFlightAgents.add(key);
    dispatchState.set(key, { lastDispatchedAt: now, sawWorking: false });
    void sendPromptNow(agent, nextItem.text, nextItem.attachments, "auto", nextItem.target ? { target: nextItem.target } : undefined).finally(() => {
      inFlightAgents.delete(key);
    });
  }
}

/**
 * Drains the next queued prompt for `agent` when the chat transcript proves the agent's
 * turn has already ended (`!isTurnBusy`) even if an older `hostd` is still reporting stale `"working"`.
 */
export function drainAgentQueueIfReady(
  agent: Pick<Agent, "key" | "deviceId" | "status"> & Partial<Pick<Agent, "harness" | "isShell" | "exitedToShell" | "sessionKey">>,
  opts?: SendPromptOptions,
): void {
  const now = Date.now();
  if (isAgentInFlight(agent.key)) return;
  const live = liveStore.get();
  if (!live.devices[agent.deviceId]?.online) return;
  const state = chatQueueStore.get();
  const track = dispatchState.get(agent.key);
  if (track && now - track.lastDispatchedAt < DRAIN_COOLDOWN_MS) return;

  const liveAgent = allAgents(live.agents).find((a) => a.key === agent.key);
  const checkAgent = liveAgent ?? agent;

  // Always deliver any pending model/thinking switch BEFORE draining queued prompts (`CLI-P1-10`).
  const pendingSw = state.pendingSwitchByAgent[agent.key];
  if (pendingSw) {
    if (pendingSw.failure || pendingSw.applying) return;
    if (!pendingSw.target && isPendingSwitchStaleForAgent(pendingSw, checkAgent)) {
      cancelPendingModelSwitch(agent.key);
      if (checkAgent.isShell || checkAgent.exitedToShell) return;
    } else {
      inFlightAgents.add(agent.key);
      dispatchState.set(agent.key, { lastDispatchedAt: now, sawWorking: false });
      void enqueueAgentSerialTask(agent.key, () => deliverPendingModelSwitch(pendingSw, checkAgent)).finally(() => {
        inFlightAgents.delete(agent.key);
        if (pendingSw.target) dispatchState.delete(agent.key);
        else if ((chatQueueStore.get().queuedByAgent[agent.key]?.length ?? 0) > 0) {
          dispatchState.set(agent.key, { lastDispatchedAt: Date.now() - DRAIN_COOLDOWN_MS + 300, sawWorking: false });
        }
      });
      return;
    }
  }

  const queue = state.queuedByAgent[agent.key] ?? EMPTY_QUEUED;
  if (!queue.length) return;
  const nextItem = queue[0]!;
  if (nextItem.pausedReason) return;
  if (nextItem.switchTarget && !matchesSwitchRecipient(nextItem.switchTarget, liveAgent)) return;
  const fenceCheck = verifyDesktopLiveTarget(nextItem.target, checkAgent, true);
  if (!fenceCheck.ok) {
    if (fenceCheck.code !== "offline" && fenceCheck.code !== "identity_pending") {
      updateQueued(agent.key, (list) => list.map((q) => (q.id === nextItem.id ? { ...q, pausedReason: fenceCheck.reason } : q)));
    }
    return;
  }
  updateQueued(agent.key, (list) => list.slice(1));
  inFlightAgents.add(agent.key);
  dispatchState.set(agent.key, { lastDispatchedAt: now, sawWorking: false });
  void sendPromptNow(agent, nextItem.text, nextItem.attachments, "auto", { ...opts, ...(nextItem.target ? { target: nextItem.target } : {}) }).finally(() => {
    inFlightAgents.delete(agent.key);
  });
}

export function ensureChatQueueWatcher(): void {
  if (watcherInstalled || typeof window === "undefined") return;
  watcherInstalled = true;
  // Keep the existing retry cadence only while a queue needs progress. With no work,
  // neither periodic wakeups nor rebuilding a map of the whole fleet is necessary.
  const retryMs = 1_000;
  let timer: number | undefined;
  const sync = () => {
    const state = chatQueueStore.get();
    const needed = Object.values(state.queuedByAgent).some(queue => queue.length > 0) ||
      Object.values(state.pendingSwitchByAgent).some(sw => !sw.failure && !sw.applying);
    if (needed) {
      timer ??= window.setInterval(runQueueDrainTick, retryMs);
    } else if (timer !== undefined) {
      window.clearInterval(timer);
      timer = undefined;
    }
  };
  liveStore.subscribe(() => {
    if (timer !== undefined || dispatchState.size) runQueueDrainTick();
  });
  chatQueueStore.subscribe(sync);
  sync();
}

export function useAgentChatQueue(agentKey: string): {
  queued: QueuedPrompt[];
  outgoing: OutgoingSend[];
  pendingSwitch: PendingModelSwitch | null;
  captured: CapturedCommandEntry[];
  injectedTerminalTexts: Set<string>;
} {
  useEffect(() => { ensureChatQueueWatcher(); }, []);
  const queued = chatQueueStore.use((s) => s.queuedByAgent[agentKey] ?? EMPTY_QUEUED);
  const outgoing = chatQueueStore.use((s) => s.outgoingByAgent[agentKey] ?? EMPTY_OUTGOING);
  const pendingSwitch = chatQueueStore.use((s) => s.pendingSwitchByAgent[agentKey] ?? null);
  const captured = chatQueueStore.use((s) => s.capturedByAgent[agentKey] ?? EMPTY_CAPTURED);
  const injectedRecords = chatQueueStore.use((s) => s.injectedTerminalByAgent[agentKey] ?? EMPTY_INJECTED);
  const injectedTerminalTexts = useMemo(() => getFreshInjectedTerminalTexts(injectedRecords), [injectedRecords]);
  return { queued, outgoing, pendingSwitch, captured, injectedTerminalTexts };
}
