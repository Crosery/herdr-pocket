/**
 * Mobile chat pending prompt queue and fast-steer ("插队发送") controller.
 * Keeps parity with the desktop queue: when an agent is working, messages wait
 * in a visible local queue above the composer and auto-send once the turn finishes (or can
 * interrupt & steer immediately with one tap).
 */
import { AppState } from "react-native";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import {
  runQueuedHarnessSwitch,
  classifySlashAction,
  isStaleWorkingAfterTurnEnd,
  parseModelSwitchText,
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
  type ConvEvent,
} from "@herdr-pocket/protocol";
import { buildMobileRpcFenceParams, isMobilePendingSwitchStale as isPendingSwitchStaleForAgent, isMobileShellHarnessName as isShellHarnessName, isSameMobileHarness as isSameHarness, parseMobileDeliveryTarget, registerMobileDeliverySignOutCleanup, snapshotMobileDeliveryTarget, verifyMobileLiveTarget } from "./mobileDeliveryGuard.ts";
export { canStashMobileUnsentDraftForEdit, clearStashedMobileUnsentDraft, getStashedMobileUnsentDraft, getStashedMobileUnsentDrafts, isStashedMobileDraftSessionMismatch, popStashedMobileUnsentDraftForEdit, stashMobileUnsentDraftForEdit, subscribeStashedMobileUnsentDrafts } from "./mobileDeliveryGuard.ts";
import { fitPersistenceBudget } from "./persistenceBudget.ts";
import { hasPendingMobileQueueWork } from "./mobileRenderStability.ts";
import type { Attachment } from "./attach";
import { markMobilePendingDelivery } from "./mobileChatDedup";
import { forgetAllForAgent, sendOut, useCapturedCommands, type SendResult } from "./outbox";
import { call } from "./relay";
import {
  MAX_MOBILE_SESSION_EVENTS_AGENTS,
  clearAllMobileSessionEvents,
  getMobileSessionEvents,
  recordMobileSessionEvents,
  registerMobileSessionResetCleanup,
  subscribeMobileSessionEvents,
  triggerMobileSessionReset,
} from "./sessionReset";
import { safeAsyncStorage, useLive, usePending } from "./store";

export {
  MAX_MOBILE_SESSION_EVENTS_AGENTS,
  clearAllMobileSessionEvents,
  getMobileSessionEvents,
  recordMobileSessionEvents,
  subscribeMobileSessionEvents,
};

export interface MobileQueuedPrompt {
  switchTarget?: ModelSwitchTarget;
  target?: AgentDeliveryTargetFence;
  pausedReason?: string;
  id: string; agentKey: string; deviceId: string; text: string; pictures: Attachment[]; createdAt: number;
}

export interface MobilePendingSwitch extends PendingSwitchState {
  agentKey: string;
  deviceId: string;
  harness: string;
  modelId?: string;
  thinkingLevel?: string;
  label: string;
  createdAt: number;
}

interface MobileQueueState {
  byAgent: Record<string, MobileQueuedPrompt[]>;
  pendingSwitchByAgent: Record<string, MobilePendingSwitch>;
  steering: Record<string, boolean>;
  enqueue: (item: MobileQueuedPrompt) => void;
  setPendingSwitch: (item: MobilePendingSwitch) => void;
  clearPendingSwitch: (agentKey: string) => void;
  clearAgent: (agentKey: string) => void;
  remove: (agentKey: string, id: string) => void;
  moveToTop: (agentKey: string, id: string) => void;
  pop: (agentKey: string, id: string) => MobileQueuedPrompt | null;
  shiftNext: (agentKey: string) => MobileQueuedPrompt | null;
  markPaused: (agentKey: string, id: string, reason: string) => void;
  clearAll: () => void;
  setSteering: (agentKey: string, on: boolean) => void;
}

const DRAIN_COOLDOWN_MS = 2500;
const STEER_SETTLE_MS = 180;
/** Matches direct `agent.setModel` RPC timeout so queued switches never time out prematurely. */
const QUEUED_SET_MODEL_TIMEOUT_MS = 30_000;

let idSeq = 0;
const nextId = () => `mq-${Date.now()}-${++idSeq}`;

function bumpSeqFromId(id: string): void {
  const m = /^mq-\d+-(\d+)$/.exec(id);
  if (m) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > idSeq) idSeq = n;
  }
}

function compactMobileQueue(byAgent: Record<string, MobileQueuedPrompt[]>): Record<string, MobileQueuedPrompt[]> {
  const out: Record<string, MobileQueuedPrompt[]> = {};
  if (!byAgent || typeof byAgent !== "object") return out;
  for (const [agentKey, list] of Object.entries(byAgent)) {
    if (!Array.isArray(list) || !list.length) continue;
    const cleanList: MobileQueuedPrompt[] = [];
    for (const item of list) {
      if (!item || typeof item !== "object" || typeof item.id !== "string") continue;
      cleanList.push({
        ...item,
        pictures: Array.isArray(item.pictures) ? item.pictures.map((p) => ({ ...p })) : [],
      });
    }
    if (cleanList.length) out[agentKey] = cleanList;
  }
  return fitPersistenceBudget(out, item => item.createdAt, item => {
    item.pictures = [];
    if (!item.text) {
      item.text = "（原附带图片体积过大未持久化，请补充后发送）";
    }
  });
}

export function sanitizeMobileQueueByAgent(raw: unknown): Record<string, MobileQueuedPrompt[]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, MobileQueuedPrompt[]> = {};
  for (const [agentKey, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    const clean: MobileQueuedPrompt[] = [];
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      const item = entry as Partial<MobileQueuedPrompt>;
      if (typeof item.id !== "string" || typeof item.agentKey !== "string" || typeof item.deviceId !== "string" || typeof item.text !== "string") {
        continue;
      }
      bumpSeqFromId(item.id);
      const parsedTarget = parseMobileDeliveryTarget((entry as Record<string, unknown>).target);
      const restoredPausedReason = typeof item.pausedReason === "string" && item.pausedReason ? item.pausedReason : !hasVerifiableDeliveryIdentity(parsedTarget) ? LEGACY_UNVERIFIED_QUEUE_PAUSE_REASON : undefined;
      clean.push({
        id: item.id, agentKey: item.agentKey, deviceId: item.deviceId, text: item.text,
        ...(item.switchTarget ? { switchTarget: item.switchTarget } : {}),
        ...(parsedTarget ? { target: parsedTarget } : {}),
        ...(restoredPausedReason ? { pausedReason: restoredPausedReason } : {}),
        pictures: Array.isArray(item.pictures) ? item.pictures.filter((p): p is Attachment => Boolean(p && typeof p === "object")) : [],
        createdAt: typeof item.createdAt === "number" && Number.isFinite(item.createdAt) ? item.createdAt : Date.now(),
      });
    }
    if (clean.length) out[agentKey] = clean;
  }
  return out;
}

function sanitizePendingSwitchByAgent(raw: unknown): Record<string, MobilePendingSwitch> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, MobilePendingSwitch> = {};
  for (const [agentKey, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object") continue;
    const sw = entry as Partial<MobilePendingSwitch>;
    if (typeof sw.agentKey !== "string" || typeof sw.deviceId !== "string" || typeof sw.harness !== "string" || typeof sw.label !== "string") {
      continue;
    }
    out[agentKey] = {
      agentKey: sw.agentKey,
      deviceId: sw.deviceId,
      harness: sw.harness,
      ...restoreSwitchState(sw),
      ...(typeof sw.modelId === "string" ? { modelId: sw.modelId } : {}),
      ...(typeof sw.thinkingLevel === "string" ? { thinkingLevel: sw.thinkingLevel } : {}),
      label: sw.label,
      createdAt: typeof sw.createdAt === "number" && Number.isFinite(sw.createdAt) ? sw.createdAt : Date.now(),
    };
  }
  return out;
}

function mergeMobileQueueByAgent(
  persisted: Record<string, MobileQueuedPrompt[]>,
  current: Record<string, MobileQueuedPrompt[]>,
): Record<string, MobileQueuedPrompt[]> {
  const out: Record<string, MobileQueuedPrompt[]> = {};
  const keys = new Set([...Object.keys(persisted), ...Object.keys(current)]);
  for (const key of keys) {
    const pList = persisted[key] ?? [];
    const cList = current[key] ?? [];
    if (!pList.length && !cList.length) continue;
    const byId = new Map<string, MobileQueuedPrompt>();
    for (const item of pList) byId.set(item.id, item);
    for (const item of cList) byId.set(item.id, item);
    const merged = [...byId.values()];
    if (merged.length) out[key] = merged;
  }
  return out;
}

export const useMobileQueue = create<MobileQueueState>()(
  persist(
    (set, get) => ({
      byAgent: {},
      pendingSwitchByAgent: {},
      steering: {},
      enqueue: (item) =>
        set((s) => ({
          byAgent: {
            ...s.byAgent,
            [item.agentKey]: [...(s.byAgent[item.agentKey] ?? []), item],
          },
        })),
      setPendingSwitch: (item) =>
        set((s) => ({
          pendingSwitchByAgent: {
            ...s.pendingSwitchByAgent,
            [item.agentKey]: item,
          },
        })),
      clearPendingSwitch: (agentKey) =>
        set((s) => {
          if (!s.pendingSwitchByAgent[agentKey]) return s;
          const next = { ...s.pendingSwitchByAgent };
          delete next[agentKey];
          return { pendingSwitchByAgent: next };
        }),
      clearAgent: (agentKey) =>
        set((s) => {
          if (!s.byAgent[agentKey] && !s.pendingSwitchByAgent[agentKey]) return s;
          const nextBy = { ...s.byAgent };
          const nextSw = { ...s.pendingSwitchByAgent };
          delete nextBy[agentKey];
          delete nextSw[agentKey];
          return { byAgent: nextBy, pendingSwitchByAgent: nextSw };
        }),
      remove: (agentKey, id) =>
        set((s) => {
          const prev = s.byAgent[agentKey];
          if (!prev) return s;
          const next = prev.filter((x) => x.id !== id);
          const map = { ...s.byAgent };
          if (next.length) map[agentKey] = next;
          else delete map[agentKey];
          return { byAgent: map };
        }),
      moveToTop: (agentKey, id) =>
        set((s) => {
          const prev = s.byAgent[agentKey];
          if (!prev) return s;
          const idx = prev.findIndex((x) => x.id === id);
          if (idx <= 0) return s;
          const next = [prev[idx]!, ...prev.slice(0, idx), ...prev.slice(idx + 1)];
          return { byAgent: { ...s.byAgent, [agentKey]: next } };
        }),
      pop: (agentKey, id) => {
        const prev = get().byAgent[agentKey];
        const target = prev?.find((x) => x.id === id) ?? null;
        if (!target) return null;
        get().remove(agentKey, id);
        return target;
      },
      shiftNext: (agentKey) => {
        const prev = get().byAgent[agentKey];
        if (!prev?.length) return null;
        const [head, ...rest] = prev;
        set((s) => { const map = { ...s.byAgent }; if (rest.length) map[agentKey] = rest; else delete map[agentKey]; return { byAgent: map }; });
        return head!;
      },
      markPaused: (agentKey, id, reason) =>
        set((s) => {
          const prev = s.byAgent[agentKey];
          if (!prev?.length) return s;
          return { byAgent: { ...s.byAgent, [agentKey]: prev.map((x) => (x.id === id ? { ...x, pausedReason: reason } : x)) } };
        }),
      clearAll: () => set({ byAgent: {}, pendingSwitchByAgent: {}, steering: {} }),
      setSteering: (agentKey, on) =>
        set((s) => {
          const next = { ...s.steering };
          if (on) next[agentKey] = true;
          else delete next[agentKey];
          return { steering: next };
        }),
    }),
    {
      name: "hp.mobile.queue.v1",
      storage: createJSONStorage(() => safeAsyncStorage),
      partialize: (s) => ({
        byAgent: compactMobileQueue(s.byAgent),
        pendingSwitchByAgent: s.pendingSwitchByAgent,
      }),
      merge: (persistedState, currentState) => {
        const raw =
          persistedState && typeof persistedState === "object" && !Array.isArray(persistedState)
            ? (persistedState as { byAgent?: unknown; pendingSwitchByAgent?: unknown })
            : undefined;
        const safeByAgent = sanitizeMobileQueueByAgent(raw?.byAgent);
        const safePendingSwitch = sanitizePendingSwitchByAgent(raw?.pendingSwitchByAgent);
        return {
          ...currentState,
          byAgent: mergeMobileQueueByAgent(safeByAgent, currentState.byAgent),
          pendingSwitchByAgent: { ...safePendingSwitch, ...currentState.pendingSwitchByAgent },
        };
      },
      onRehydrateStorage: () => (state) => {
        if (!state || !state.byAgent || typeof state.byAgent !== "object") return;
        for (const list of Object.values(state.byAgent)) {
          if (!Array.isArray(list)) continue;
          for (const item of list) {
            if (item && typeof item.id === "string") bumpSeqFromId(item.id);
          }
        }
        if (watcherInstalled) {
          setTimeout(runDrainTick, 0);
        }
      },
    },
  ),
);

const inFlight = new Set<string>();
const dispatchState = new Map<string, { lastDispatchedAt: number; sawWorking: boolean; idleSince?: number }>();
let watcherInstalled = false;
const IDLE_DEBOUNCE_MS = 600;
const RECENT_OUTGOING_MS = 15_000;

export function clearMobileQueueForAgent(agentKey: string): void {
  dispatchState.delete(agentKey);
  useMobileQueue.getState().clearAgent(agentKey);
}

registerMobileSessionResetCleanup((agentKey) => {
  clearMobileQueueForAgent(agentKey);
});

/**
 * True when an agent is genuinely busy executing a turn. Guards against older `hostd` / `hc`
 * instances stuck on `status: "working"` long after `turn_end` was recorded in the transcript.
 */
export function isMobileAgentEffectivelyWorking(
  agent: Pick<Agent, "key" | "status" | "statusSince" | "errored">,
  eventsOverride?: readonly ConvEvent[],
  now = Date.now(),
): boolean {
  if (agent.errored) return false;
  if (agent.status !== "working") return false;
  const events = eventsOverride ?? getMobileSessionEvents(agent.key);
  if (!events || !events.length) return true;
  const track = dispatchState.get(agent.key);
  const pendingList = usePending.getState().byAgent[agent.key] ?? [];
  const hasRecentOutgoing =
    (track ? now - track.lastDispatchedAt < RECENT_OUTGOING_MS : false) ||
    pendingList.some((p) => p.state !== "failed" && now - p.ts < RECENT_OUTGOING_MS);
  return !isStaleWorkingAfterTurnEnd({
    status: agent.status,
    errored: agent.errored,
    statusSince: agent.statusSince,
    events,
    now,
    hasRecentOutgoing,
  });
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function enqueueMobilePrompt(
  agent: Pick<Agent, "key" | "deviceId"> & Partial<Pick<Agent, "harness" | "sessionKey" | "programPid" | "isShell">> & { exitedToShell?: boolean },
  rawText: string,
  pictures: Attachment[] = [],
): MobileQueuedPrompt {
  const switchTarget = useMobileQueue.getState().pendingSwitchByAgent[agent.key]?.target;
  const target = snapshotMobileDeliveryTarget(agent);
  const item: MobileQueuedPrompt = { ...(switchTarget ? { switchTarget } : {}), target, id: nextId(), agentKey: agent.key, deviceId: agent.deviceId, text: rawText.trim(), pictures, createdAt: Date.now() };
  useMobileQueue.getState().enqueue(item);
  return item;
}

export function scheduleMobilePendingSwitch(
  agent: Pick<Agent, "key" | "deviceId" | "harness"> & Partial<Pick<Agent, "model" | "thinkingLevel" | "isShell" | "exitedToShell" | "programPid" | "sessionKey" | "sessionClearedAt">>,
  patch: { modelId?: string; thinkingLevel?: string; label?: string },
  catalog?: ResolveThinkingLevelsInput,
): MobilePendingSwitch | null {
  if (agent.isShell || agent.exitedToShell || isShellHarnessName(agent.harness)) {
    useMobileQueue.getState().clearPendingSwitch(agent.key);
    return null;
  }
  const modelId = patch.modelId?.trim() || undefined;
  const thinkingLevel = patch.thinkingLevel?.trim().toLowerCase() || undefined;
  if (!modelId && !thinkingLevel) return null;
  const store = useMobileQueue.getState();
  const rawPrev = store.pendingSwitchByAgent[agent.key];
  const prev = rawPrev && isSameHarness(rawPrev.harness, agent.harness) &&
      (!rawPrev.target || matchesSwitchTarget(rawPrev.target, agent)) ? rawPrev : undefined;
  if (!prev && isModelSelectionCurrent({ modelId, thinkingLevel }, {
    currentModel: catalog?.currentModel ?? agent.model, currentThinking: catalog?.currentThinking ?? agent.thinkingLevel,
  })) return null;
  if (prev && !prev.failure && prev.deviceId === agent.deviceId &&
      isModelSelectionCurrent({ modelId, thinkingLevel }, { currentModel: prev.modelId, currentThinking: prev.thinkingLevel })) return prev;
  const merged = mergeQueuedModelSwitch(prev, { modelId, thinkingLevel, label: patch.label }, {
    ...catalog, harness: agent.harness, currentModel: catalog?.currentModel ?? agent.model,
  });
  if (!merged) return null;
  const { modelId: nextModel, thinkingLevel: nextThinking, label } = merged;
  const next: MobilePendingSwitch = {
    agentKey: agent.key,
    deviceId: agent.deviceId,
    harness: agent.harness,
    target: codexSwitchTarget(agent),
    ...(nextModel ? { modelId: nextModel } : {}),
    ...(nextThinking ? { thinkingLevel: nextThinking } : {}),
    label,
    createdAt: Date.now(),
  };
  store.setPendingSwitch(next);
  return next;
}

export function cancelMobilePendingSwitch(agentKey: string): void {
  useMobileQueue.getState().clearPendingSwitch(agentKey);
}

async function deliverMobilePendingSwitch(
  sw: MobilePendingSwitch,
  agentHint?: Partial<Agent>,
): Promise<void> {
  const resolveLiveAgent = () =>
    Object.values(useLive.getState().agents)
      .flat()
      .find((a) => a.key === sw.agentKey) ?? (sw.target ? undefined : agentHint);
  if (sw.target) {
    const store = useMobileQueue.getState();
    if (store.pendingSwitchByAgent[sw.agentKey] !== sw) return;
    const active = { ...sw, applying: true };
    store.setPendingSwitch(active);
    const live = resolveLiveAgent();
    const failure = !live || !matchesSwitchRecipient(sw.target, live) || !matchesSwitchTarget(sw.target, live) || live.deviceId !== sw.deviceId ? "会话已更换" :
      await runQueuedCodexSwitch(sw, params => call(sw.deviceId, "agent.setModel", params, QUEUED_SET_MODEL_TIMEOUT_MS),
        () => call(sw.deviceId, "agent.models", { agent: sw.agentKey }));
    if (useMobileQueue.getState().pendingSwitchByAgent[sw.agentKey] !== active) return;
    if (!ownsSwitchReceipt(sw, resolveLiveAgent())) store.setPendingSwitch({ ...sw, failure: "会话已更换" });
    else if (failure) store.setPendingSwitch({ ...sw, failure });
    else store.clearPendingSwitch(sw.agentKey);
    return;
  }
  const key = sw.agentKey;
  const store = useMobileQueue.getState();
  const tracked = store.pendingSwitchByAgent[key] === sw;
  if (!tracked && store.pendingSwitchByAgent[key]) return;
  const active = { ...sw, applying: true };
  if (tracked) store.setPendingSwitch(active);
  const recipient = resolveLiveAgent();
  const checkRecipient = () => {
    const live = resolveLiveAgent();
    if (!live || live.deviceId !== sw.deviceId || isPendingSwitchStaleForAgent(sw, live) ||
        live.sessionKey !== recipient?.sessionKey || live.programPid !== recipient?.programPid ||
        live.sessionClearedAt !== recipient?.sessionClearedAt || (tracked && useMobileQueue.getState().pendingSwitchByAgent[key] !== active)) {
      throw new Error("会话已更换");
    }
  };
  let failure: string | undefined;
  try {
    checkRecipient();
    failure = await runQueuedHarnessSwitch(sw,
      params => call(sw.deviceId, "agent.setModel", params, QUEUED_SET_MODEL_TIMEOUT_MS),
      async text => { checkRecipient(); await call(sw.deviceId, "terminal.send", { agent: key, text, enter: true }); },
      async () => { checkRecipient(); return call(sw.deviceId, "agent.models", { agent: key }); });
    checkRecipient();
  } catch (error) { failure = (error as Error)?.message || "切换失败"; }
  if (tracked && useMobileQueue.getState().pendingSwitchByAgent[key] === active) {
    if (failure) store.setPendingSwitch({ ...sw, failure });
    else store.clearPendingSwitch(key);
  }
}

/** Sends a non-optimistic control slash command (`session_reset` / `mode_toggle` / `lifecycle_exit`) cleanly. */
async function deliverControlSlashCommand(agent: Agent, raw: string, actionKind: string): Promise<SendResult> {
  if (actionKind === "session_reset") {
    triggerMobileSessionReset(agent.key, {
      command: raw.split(/\s+/)[0] || "/clear",
      boundaryTs: Date.now(),
      notice: "已开启新对话",
    });
  }
  try {
    const res = await call(agent.deviceId, "terminal.send", { agent: agent.key, text: raw, enter: true });
    const effect = res.commandEffect;
    if (effect && (effect.kind === "session_cleared" || effect.kind === "session_rotated")) {
      triggerMobileSessionReset(agent.key, {
        command: effect.command || raw.split(/\s+/)[0] || "/clear",
        boundaryTs: effect.boundaryTs || Date.now(),
        notice: effect.notice || "已开启新对话",
        nextSessionKey: effect.nextSessionKey,
      });
    } else if (effect && effect.kind === "exited") {
      forgetAllForAgent(agent.key);
      useCapturedCommands.getState().clearAgent(agent.key);
    }
    const cap = res.commandCapture;
    if (cap && (cap.output || cap.panelState === "interactive_open")) {
      useCapturedCommands.getState().add({
        id: `cap-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        agentKey: agent.key,
        command: cap.command || raw.trim(),
        output: cap.output ?? "",
        isError: Boolean(cap.isError),
        panelState: cap.panelState ?? "none",
        ts: Date.now(),
      });
    }
    return { ok: true };
  } catch (e: unknown) {
    return { ok: false, message: (e as Error)?.message || "命令发送失败" };
  }
}

async function deliverQueuedItem(agent: Agent, text: string, pictures: Attachment[], target?: AgentDeliveryTargetFence): Promise<SendResult> {
  const parsed =
    !agent.isShell && !agent.exitedToShell && !isShellHarnessName(agent.harness)
      ? classifySlashAction(text, agent.harness, {
          hasAttachments: pictures.length > 0,
          normalizeBackslash: true,
        })
      : null;
  if (parsed) {
    if (parsed.actionKind === "model_switch") {
      const sw = parseModelSwitchText(parsed.raw);
      if (sw && (sw.model || sw.thinking)) {
        await deliverMobilePendingSwitch(
          {
            agentKey: agent.key,
            deviceId: agent.deviceId,
            harness: agent.harness,
            ...(sw.model ? { modelId: sw.model } : {}),
            ...(sw.thinking ? { thinkingLevel: sw.thinking } : {}),
            label: sw.model || sw.thinking || parsed.raw,
            createdAt: Date.now(),
          },
          agent,
        );
        return { ok: true };
      }
    }
    if (parsed.actionKind === "session_reset" || parsed.actionKind === "mode_toggle" || parsed.actionKind === "lifecycle_exit") {
      return deliverControlSlashCommand(agent, parsed.raw, parsed.actionKind);
    }
  }
  return sendOut(agent, parsed ? parsed.raw : text, pictures, "auto", target ? { target } : undefined);
}

export function removeMobileQueuedPrompt(agentKey: string, id: string): void {
  useMobileQueue.getState().remove(agentKey, id);
}

export function moveMobileQueuedPromptToTop(agentKey: string, id: string): void {
  useMobileQueue.getState().moveToTop(agentKey, id);
}

export function popMobileQueuedPromptForEdit(agentKey: string, id: string): MobileQueuedPrompt | null {
  return useMobileQueue.getState().pop(agentKey, id);
}

function checkMobileQueuedItemTarget(agent: Agent, id: string): { ok: true; item: MobileQueuedPrompt } | { ok: false; message: string } {
  const store = useMobileQueue.getState();
  const target = store.byAgent[agent.key]?.find((x) => x.id === id);
  if (!target) return { ok: false, message: "这条排队消息已不存在" };
  if (target.pausedReason) return { ok: false, message: target.pausedReason };
  const live = useLive.getState(), hasFleet = Object.keys(live.agents).length > 0 || Object.keys(live.devices).length > 0;
  const liveAgent = Object.values(live.agents).flat().find((a) => a.key === agent.key) ?? (hasFleet ? undefined : agent);
  const online = live.devices[agent.deviceId] ? Boolean(live.devices[agent.deviceId]?.online) : true;
  const check = !online ? { ok: false as const, code: "offline" as const, reason: "目标电脑已离线，已暂停投递并保留原内容" } : verifyMobileLiveTarget(target.target, liveAgent, online);
  if (!check.ok) {
    if (check.code !== "offline" && check.code !== "identity_pending" && check.code !== "missing") store.markPaused(agent.key, target.id, check.reason);
    return { ok: false, message: check.reason };
  }
  return { ok: true, item: target };
}

/** Non-destructive soft steer ("插队发送") from the mobile queue shelf. Never steers with a slash command! */
export async function steerMobileQueuedPromptNow(agent: Agent, id: string): Promise<SendResult> {
  const store = useMobileQueue.getState();
  if (store.steering[agent.key] || inFlight.has(agent.key)) return { ok: false, message: "正在插队发送，请稍候" };
  const guard = checkMobileQueuedItemTarget(agent, id);
  if (!guard.ok) return guard;
  const target = guard.item;
  const parsed = !agent.isShell ? classifySlashAction(target.text, agent.harness, { hasAttachments: target.pictures.length > 0, normalizeBackslash: true }) : null;
  if (parsed?.blocksSteer && isMobileAgentEffectivelyWorking(agent)) { store.moveToTop(agent.key, id); return { ok: false, message: "斜杠命令不支持插队，已置顶等待本轮结束后执行" }; }
  const popped = store.pop(agent.key, id);
  if (!popped) return { ok: false, message: "这条排队消息已不存在" };
  if (parsed && (parsed.actionKind === "session_reset" || parsed.actionKind === "mode_toggle" || parsed.actionKind === "lifecycle_exit")) return deliverControlSlashCommand(agent, parsed.raw, parsed.actionKind);
  return softSteerSend(agent, popped.text, popped.pictures, popped.target);
}

/** Explicit interrupt-and-send ("打断当前轮并发送") from the mobile queue shelf. */
export async function interruptAndSendMobileQueuedPrompt(agent: Agent, id: string): Promise<SendResult> {
  const store = useMobileQueue.getState();
  if (store.steering[agent.key] || inFlight.has(agent.key)) return { ok: false, message: "正在操作，请稍候" };
  const guard = checkMobileQueuedItemTarget(agent, id);
  if (!guard.ok) return guard;
  const popped = store.pop(agent.key, id);
  if (!popped) return { ok: false, message: "这条排队消息已不存在" };
  return interruptAndSend(agent, popped.text, popped.pictures, popped.target);
}

/** Non-destructive soft steer from the mobile composer. Downgrades slash commands to queue while busy. */
export async function steerMobileComposerNow(
  agent: Agent,
  rawText: string,
  pictures: Attachment[] = [],
): Promise<SendResult> {
  const clean = rawText.trim();
  if (!clean && !pictures.length) return { ok: false, message: "内容为空" };
  if (useMobileQueue.getState().steering[agent.key] || inFlight.has(agent.key)) {
    return { ok: false, message: "正在插队发送，请稍候" };
  }
  const parsed = !agent.isShell
    ? classifySlashAction(clean, agent.harness, {
        hasAttachments: pictures.length > 0,
        normalizeBackslash: true,
      })
    : null;
  if (parsed?.blocksSteer) {
    if (isMobileAgentEffectivelyWorking(agent)) {
      enqueueMobilePrompt(agent, parsed.raw, pictures);
      return { ok: true };
    }
    return deliverQueuedItem(agent, parsed.raw, pictures);
  }
  return softSteerSend(agent, clean, pictures);
}

async function softSteerSend(agent: Agent, text: string, pictures: Attachment[], target?: AgentDeliveryTargetFence): Promise<SendResult> {
  const store = useMobileQueue.getState();
  dispatchState.delete(agent.key);
  inFlight.add(agent.key);
  store.setSteering(agent.key, true);
  try {
    const beforeIds = new Set((usePending.getState().byAgent[agent.key] ?? []).map((x) => x.id));
    const promise = sendOut(agent, text, pictures, "steer", target ? { target } : undefined);
    for (const item of usePending.getState().byAgent[agent.key] ?? []) {
      if (!beforeIds.has(item.id)) {
        markMobilePendingDelivery(item.id, "steer");
      }
    }
    return await promise;
  } finally {
    inFlight.delete(agent.key);
    store.setSteering(agent.key, false);
  }
}

async function interruptAndSend(agent: Agent, text: string, pictures: Attachment[], targetOverride?: AgentDeliveryTargetFence): Promise<SendResult> {
  const store = useMobileQueue.getState();
  dispatchState.delete(agent.key);
  inFlight.add(agent.key);
  store.setSteering(agent.key, true);
  const expectedTarget = targetOverride ?? snapshotMobileDeliveryTarget(agent);
  try {
    const fence = buildMobileRpcFenceParams(expectedTarget, agent, { includeRequireAgent: false });
    if (agent.status === "working") {
      await call(agent.deviceId, "terminal.interrupt", { agent: agent.key, ...(fence.expectedSessionKey ? { expectedSessionKey: fence.expectedSessionKey } : {}), ...(fence.expectedProgramPid ? { expectedProgramPid: fence.expectedProgramPid } : {}) }).catch(() => undefined);
      await sleep(STEER_SETTLE_MS);
    }
    const live = useLive.getState();
    const liveAgent = Object.values(live.agents).flat().find((a) => a.key === agent.key);
    const check = verifyMobileLiveTarget(expectedTarget, liveAgent, Boolean(liveAgent && live.devices[liveAgent.deviceId]?.online));
    if (!check.ok) return { ok: false, message: check.reason };
    return await deliverQueuedItem(liveAgent ?? agent, text, pictures, expectedTarget);
  } finally {
    inFlight.delete(agent.key);
    store.setSteering(agent.key, false);
  }
}

export function runDrainTick(): void {
  const now = Date.now();
  const qState = useMobileQueue.getState();
  const live = useLive.getState();
  if (live.link === "idle" && Object.keys(live.agents).length === 0) clearAllMobileSessionEvents();
  if (!hasPendingMobileQueueWork({ dispatchStateSize: dispatchState.size, byAgent: qState.byAgent, pendingSwitchByAgent: qState.pendingSwitchByAgent })) return;
  const all = Object.values(live.agents).flat();
  const byKey = new Map(all.map((a) => [a.key, a]));

  for (const [key, track] of dispatchState) {
    const a = byKey.get(key);
    const hasQueue = (qState.byAgent[key]?.length ?? 0) > 0 || Boolean(qState.pendingSwitchByAgent[key]);
    if (!a) {
      dispatchState.delete(key);
      continue;
    }
    if (a.status === "working") {
      track.sawWorking = true;
      track.idleSince = undefined;
    } else if (track.sawWorking && (a.status === "done" || a.status === "idle")) {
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

  for (const [key, sw] of Object.entries(qState.pendingSwitchByAgent)) {
    const agent = byKey.get(key);
    if (!agent) continue;
    if (sw.failure || sw.applying) continue;
    if (!sw.target && isPendingSwitchStaleForAgent(sw, agent)) {
      useMobileQueue.getState().clearPendingSwitch(key);
      continue;
    }
    const online = Boolean(live.devices[agent.deviceId]?.online);
    if (!online || inFlight.has(key) || qState.steering[key]) continue;
    const staleWorking = agent.status === "working" && !isMobileAgentEffectivelyWorking(agent, undefined, now);
    if (agent.status !== "idle" && agent.status !== "done" && !staleWorking) continue;
    const track = dispatchState.get(key);
    if (track?.idleSince && now - track.idleSince < IDLE_DEBOUNCE_MS) continue;
    if (now - (track?.lastDispatchedAt ?? 0) < DRAIN_COOLDOWN_MS) continue;

    inFlight.add(key);
    dispatchState.set(key, { lastDispatchedAt: now, sawWorking: false });
    void deliverMobilePendingSwitch(sw, agent).finally(() => {
      inFlight.delete(key);
      if (sw.target) dispatchState.delete(key);
      else if ((useMobileQueue.getState().byAgent[key]?.length ?? 0) > 0) {
        dispatchState.set(key, { lastDispatchedAt: Date.now() - DRAIN_COOLDOWN_MS + 300, sawWorking: false });
      }
    });
  }

  const nextQueueState = useMobileQueue.getState();
  for (const [key, queue] of Object.entries(nextQueueState.byAgent)) {
    if (!Array.isArray(queue) || !queue.length || nextQueueState.pendingSwitchByAgent[key]) continue;
    const head = queue[0]!;
    if (head.pausedReason) continue;
    const agent = byKey.get(key);
    if (!agent) continue;
    const target = head.switchTarget;
    if (target && !matchesSwitchRecipient(target, agent)) continue;
    const online = Boolean(live.devices[agent.deviceId]?.online);
    const fenceCheck = verifyMobileLiveTarget(head.target, agent, online);
    if (!fenceCheck.ok) {
      if (fenceCheck.code !== "offline" && fenceCheck.code !== "identity_pending") nextQueueState.markPaused(key, head.id, fenceCheck.reason);
      continue;
    }
    if (!online || inFlight.has(key) || nextQueueState.steering[key]) continue;
    const staleWorking = agent.status === "working" && !isMobileAgentEffectivelyWorking(agent, undefined, now);
    if (agent.status !== "idle" && agent.status !== "done" && !staleWorking) continue;
    const track = dispatchState.get(key);
    if (track?.idleSince && now - track.idleSince < IDLE_DEBOUNCE_MS) continue;
    if (now - (track?.lastDispatchedAt ?? 0) < DRAIN_COOLDOWN_MS) continue;

    const next = nextQueueState.shiftNext(key);
    if (!next) continue;
    inFlight.add(key);
    dispatchState.set(key, { lastDispatchedAt: now, sawWorking: false });
    void deliverQueuedItem(agent, next.text, next.pictures, next.target).finally(() => {
      inFlight.delete(key);
    });
  }
}

registerMobileDeliverySignOutCleanup(() => {
  dispatchState.clear();
  inFlight.clear();
  useMobileQueue.getState().clearAll();
  clearAllMobileSessionEvents();
});

export function ensureMobileQueueWatcher(): void {
  if (watcherInstalled) return;
  watcherInstalled = true;
  useLive.subscribe(runDrainTick);
  AppState.addEventListener("change", (st) => {
    if (st === "active") runDrainTick();
  });
  setInterval(runDrainTick, 1000);
  runDrainTick();
}
