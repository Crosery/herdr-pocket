import {
  captureAgentDeliveryTarget,
  checkAgentDeliveryTarget,
  extractHostIdFromAgentKey,
  isSameHostWorkspaceTarget,
  type Agent,
  type AgentDeliveryTargetCheck,
  type AgentDeliveryTargetFence,
} from "@herdr-pocket/protocol";
import { clearAllComposerDrafts } from "./composerDrafts";
import { revokeAttachment, type StagedAttachment } from "./dropPreview";
import type { WorkspaceDragItem } from "./fileDrag";

export const CROSS_HOST_WORKSPACE_DROP_ERROR =
  "该文件来自另一台电脑，不能直接引用为目标电脑的本地路径；请下载后再附加或从目标电脑文件树拖入";

export function crossHostAttachmentSendError(name: string): string {
  return `附件「${name || "文件"}」来自另一台电脑，已阻止作为目标电脑本地路径发送；请重新上传该文件`;
}

/** Returns a local path ONLY when the dragged workspace file belongs to `targetHostId`. */
export function resolveSameHostWorkspaceDropPath(
  item: WorkspaceDragItem,
  targetHostId: string,
): string | null {
  if (!isSameHostWorkspaceTarget(item.hostId, targetHostId)) return null;
  if (item.absPath) return item.absPath;
  if (!item.relPath) return ".";
  return item.relPath.startsWith("./") || item.relPath.startsWith("/") ? item.relPath : `./${item.relPath}`;
}

/**
 * Detects any attachment whose `hostRef` points at a workspace file from a DIFFERENT host
 * without carrying transferable file/put bytes, preventing silent same-name-directory substitution.
 */
export function findCrossHostWorkspaceAttachment(
  attachments: readonly StagedAttachment[],
  targetDeviceId: string,
): StagedAttachment | null {
  const target = targetDeviceId.trim();
  if (!target) return null;
  for (const att of attachments) {
    if (!att.hostRef || att.file || att.put) continue;
    const sourceHost = att.sourceHostId?.trim() || extractHostIdFromAgentKey(att.openAgentKey) || "";
    if (sourceHost && sourceHost !== target) return att;
  }
  return null;
}

/** Captures immutable instance identity for Desktop queued prompts / outgoing sends / interrupts. */
export function snapshotDesktopDeliveryTarget(
  agent: Pick<Agent, "deviceId"> &
    Partial<Pick<Agent, "harness" | "sessionKey" | "programPid" | "isShell">> & { exitedToShell?: boolean },
  opts?: { requireAgent?: boolean },
): AgentDeliveryTargetFence {
  return captureAgentDeliveryTarget(agent, opts);
}

/** Validates that a live Desktop agent snapshot still matches the originally targeted instance. */
export function verifyDesktopLiveTarget(
  expected: AgentDeliveryTargetFence | undefined,
  live:
    | (Pick<Agent, "deviceId"> &
        Partial<Pick<Agent, "harness" | "sessionKey" | "programPid" | "isShell">> & { exitedToShell?: boolean })
    | null
    | undefined,
  online: boolean,
  opts?: { requireOnline?: boolean },
): AgentDeliveryTargetCheck {
  if (!live) return checkAgentDeliveryTarget(expected, null, opts);
  return checkAgentDeliveryTarget(
    expected,
    {
      deviceId: live.deviceId,
      sessionKey: live.sessionKey,
      programPid: live.programPid,
      harness: live.harness,
      isShell: live.isShell,
      exitedToShell: live.exitedToShell,
      online,
    },
    opts,
  );
}

/** Projects optional wire-level fence params (`expectedSessionKey`, `expectedProgramPid`, `requireAgent`). */
export function buildDesktopRpcFenceParams(
  target: AgentDeliveryTargetFence | undefined,
  requireAgent?: boolean,
): { requireAgent?: true; expectedSessionKey?: string; expectedProgramPid?: number } {
  const needAgent = Boolean(requireAgent ?? target?.requireAgent);
  return {
    ...(needAgent ? { requireAgent: true as const } : {}),
    ...(target?.sessionKey ? { expectedSessionKey: target.sessionKey } : {}),
    ...(typeof target?.programPid === "number" && target.programPid > 0
      ? { expectedProgramPid: target.programPid }
      : {}),
  };
}

/** Safely restores a persisted `AgentDeliveryTargetFence` during workspace hydration. */
export function parsePersistedDeliveryTarget(raw: unknown): AgentDeliveryTargetFence | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const deviceId = typeof r.deviceId === "string" && r.deviceId.trim() ? r.deviceId.trim() : undefined;
  const sessionKey = typeof r.sessionKey === "string" && r.sessionKey.trim() ? r.sessionKey.trim() : undefined;
  const programPid =
    typeof r.programPid === "number" && Number.isFinite(r.programPid) && r.programPid > 0
      ? Math.trunc(r.programPid)
      : undefined;
  const harness = typeof r.harness === "string" && r.harness.trim() ? r.harness.trim() : undefined;
  const requireAgent = r.requireAgent === true ? true : undefined;
  if (!deviceId && !sessionKey && programPid === undefined && !harness && !requireAgent) return undefined;
  return {
    ...(deviceId ? { deviceId } : {}),
    ...(sessionKey ? { sessionKey } : {}),
    ...(programPid !== undefined ? { programPid } : {}),
    ...(harness ? { harness } : {}),
    ...(requireAgent ? { requireAgent } : {}),
  };
}

// ---------------------------------------------------------------------------
// Scoped Subagent Composer Draft Store (prevents A->B draft leaks & late clears)
// ---------------------------------------------------------------------------

const MAX_SUBAGENT_DRAFTS = 128;
const subagentDrafts = new Map<string, string>();

export function subagentDraftScopeKey(agentKey: string, subKey: string): string {
  return `${agentKey}\0${subKey}`;
}

export function getSubagentDraft(scopeKey: string): string {
  return subagentDrafts.get(scopeKey) ?? "";
}

export function setSubagentDraft(scopeKey: string, text: string): void {
  if (!scopeKey) return;
  subagentDrafts.delete(scopeKey);
  if (text) {
    subagentDrafts.set(scopeKey, text);
    while (subagentDrafts.size > MAX_SUBAGENT_DRAFTS) {
      const oldest = subagentDrafts.keys().next().value;
      if (oldest === undefined) break;
      subagentDrafts.delete(oldest);
    }
  }
}

export function clearAllSubagentDrafts(): void {
  subagentDrafts.clear();
}

// ---------------------------------------------------------------------------
// Stashed Unsent Composer Draft Store (for editing queued items without auto-sending)
// ---------------------------------------------------------------------------

export interface StashedUnsentDraft {
  id: string;
  text: string;
  attachments: StagedAttachment[];
  savedAt: number;
  sessionKey?: string;
  programPid?: number;
}

export const MAX_STASHED_UNSENT_DRAFTS_PER_AGENT = 10;
const MAX_STASHED_UNSENT_AGENTS = 64;
const EMPTY_STASHED_DRAFTS: readonly StashedUnsentDraft[] = [];
const stashedUnsentDrafts = new Map<string, StashedUnsentDraft[]>();
const stashedDraftViewCache = new Map<string, readonly StashedUnsentDraft[]>();
const stashedDraftListeners = new Set<() => void>();
const restoredDraftOriginTargets = new Map<string, AgentDeliveryTargetFence>();
let stashedDraftSeq = 0;

export function bindRestoredComposerDraftTarget(agentKey: string, target: AgentDeliveryTargetFence | null | undefined): void {
  if (!agentKey) return;
  if (!target) {
    restoredDraftOriginTargets.delete(agentKey);
    return;
  }
  restoredDraftOriginTargets.set(agentKey, target);
}

export function getRestoredComposerDraftTarget(agentKey: string): AgentDeliveryTargetFence | undefined {
  return agentKey ? restoredDraftOriginTargets.get(agentKey) : undefined;
}

export function clearRestoredComposerDraftTarget(agentKey: string): void {
  if (agentKey) restoredDraftOriginTargets.delete(agentKey);
}

function notifyStashedDraftListeners(): void {
  stashedDraftViewCache.clear();
  for (const fn of stashedDraftListeners) {
    try { fn(); } catch { /* ignore subscriber error */ }
  }
}

export function subscribeStashedUnsentDrafts(fn: () => void): () => void {
  stashedDraftListeners.add(fn);
  return () => { stashedDraftListeners.delete(fn); };
}

export function getStashedUnsentDrafts(
  agentKey: string,
  sessionKey?: string,
  exitedToShell?: boolean,
  programPid?: number,
): readonly StashedUnsentDraft[] {
  const list = stashedUnsentDrafts.get(agentKey);
  if (!list || list.length === 0) return EMPTY_STASHED_DRAFTS;
  const cleanSession = sessionKey?.trim();
  const cleanPid = typeof programPid === "number" && programPid > 0 ? Math.trunc(programPid) : undefined;
  if (sessionKey === undefined && exitedToShell === undefined && cleanPid === undefined) return list;
  const cacheKey = `${agentKey}\0${cleanSession ?? ""}\0${exitedToShell ? "1" : "0"}\0${cleanPid ?? ""}`;
  const cached = stashedDraftViewCache.get(cacheKey);
  if (cached) return cached;
  const filtered = list.filter((d) => !isStashedDraftSessionMismatch(d, { sessionKey: cleanSession, exitedToShell, programPid: cleanPid }));
  const stable = filtered.length === 0 ? EMPTY_STASHED_DRAFTS : filtered;
  stashedDraftViewCache.set(cacheKey, stable);
  return stable;
}

export function getStashedUnsentDraft(
  agentKey: string,
  sessionKey?: string,
  exitedToShell?: boolean,
  programPid?: number,
): StashedUnsentDraft | null {
  const list = getStashedUnsentDrafts(agentKey, sessionKey, exitedToShell, programPid);
  return list.length > 0 ? list[0]! : null;
}

export function canStashUnsentDraftForEdit(agentKey: string): boolean {
  if (!agentKey) return false;
  return (stashedUnsentDrafts.get(agentKey)?.length ?? 0) < MAX_STASHED_UNSENT_DRAFTS_PER_AGENT;
}

export function isStashedDraftSessionMismatch(
  draft: Pick<StashedUnsentDraft, "sessionKey" | "programPid"> | null | undefined,
  live: { sessionKey?: string; programPid?: number; isShell?: boolean; exitedToShell?: boolean } | null | undefined,
): boolean {
  const origin = draft?.sessionKey?.trim();
  const originPid = typeof draft?.programPid === "number" && draft.programPid > 0 ? draft.programPid : undefined;
  if ((!origin && !originPid) || !live) return false;
  if (live.exitedToShell || live.isShell) return true;
  const current = live.sessionKey?.trim();
  if (origin && current && current !== origin) return true;
  const currentPid = typeof live.programPid === "number" && live.programPid > 0 ? live.programPid : undefined;
  if (originPid && currentPid && currentPid !== originPid && (!origin || !current)) return true;
  return false;
}

export function isStashedDraftIdentityPending(
  draft: Pick<StashedUnsentDraft, "sessionKey" | "programPid"> | null | undefined,
  live: { sessionKey?: string; programPid?: number; isShell?: boolean; exitedToShell?: boolean } | null | undefined,
): boolean {
  const origin = draft?.sessionKey?.trim();
  if (!origin) return false;
  if (!live || live.exitedToShell || live.isShell) return false;
  return !live.sessionKey?.trim();
}

export function canRestoreStashedUnsentDraft(
  draft: Pick<StashedUnsentDraft, "sessionKey" | "programPid"> | null | undefined,
  live: { sessionKey?: string; programPid?: number; isShell?: boolean; exitedToShell?: boolean } | null | undefined,
): boolean {
  return !isStashedDraftSessionMismatch(draft, live) && !isStashedDraftIdentityPending(draft, live);
}

/**
 * Parks an unsent composer draft in a bounded per-agent FIFO ring outside `queuedByAgent` when
 * the user edits a queued item. Never auto-drains or sends on idle, never silently overwrites or
 * revokes earlier stashed drafts, and returns `null` when the per-agent stash cap is reached.
 */
export function stashUnsentDraftForEdit(
  agentKey: string,
  text: string,
  attachments: readonly StagedAttachment[],
  sessionKey?: string,
  programPid?: number,
): StashedUnsentDraft | null {
  if (!agentKey || (!text.trim() && attachments.length === 0)) return null;
  const prev = stashedUnsentDrafts.get(agentKey) ?? [];
  if (prev.length >= MAX_STASHED_UNSENT_DRAFTS_PER_AGENT) return null;
  const cleanSession = sessionKey?.trim();
  const cleanPid = typeof programPid === "number" && Number.isFinite(programPid) && programPid > 0 ? Math.trunc(programPid) : undefined;
  const entry: StashedUnsentDraft = {
    id: `stash-${++stashedDraftSeq}`,
    text,
    attachments: [...attachments],
    savedAt: Date.now(),
    ...(cleanSession ? { sessionKey: cleanSession } : {}),
    ...(cleanPid !== undefined ? { programPid: cleanPid } : {}),
  };
  const next = [...prev, entry];
  stashedUnsentDrafts.delete(agentKey);
  stashedUnsentDrafts.set(agentKey, next);
  while (stashedUnsentDrafts.size > MAX_STASHED_UNSENT_AGENTS) {
    const oldest = stashedUnsentDrafts.keys().next().value;
    if (oldest === undefined) break;
    const dropped = stashedUnsentDrafts.get(oldest);
    stashedUnsentDrafts.delete(oldest);
    if (dropped) {
      for (const item of dropped) {
        for (const att of item.attachments) revokeAttachment(att);
      }
    }
  }
  notifyStashedDraftListeners();
  return entry;
}

export interface PopStashedDraftOptions {
  id?: string;
  expectedSessionKey?: string;
  expectedProgramPid?: number;
  exitedToShell?: boolean;
  allowCrossSession?: boolean;
}

export function popStashedUnsentDraftForEdit(
  agentKey: string,
  opts?: PopStashedDraftOptions,
): StashedUnsentDraft | null {
  const list = stashedUnsentDrafts.get(agentKey);
  if (!list || list.length === 0) return null;
  const liveFence = opts
    ? { sessionKey: opts.expectedSessionKey, programPid: opts.expectedProgramPid, exitedToShell: opts.exitedToShell }
    : undefined;
  const idx = opts?.id
    ? list.findIndex((item) => item.id === opts.id)
    : opts && !opts.allowCrossSession
      ? list.findIndex((item) => canRestoreStashedUnsentDraft(item, liveFence))
      : 0;
  if (idx < 0) return null;
  const entry = list[idx]!;
  if (opts && !opts.allowCrossSession && !canRestoreStashedUnsentDraft(entry, liveFence)) {
    return null;
  }
  const next = [...list.slice(0, idx), ...list.slice(idx + 1)];
  if (next.length === 0) stashedUnsentDrafts.delete(agentKey);
  else stashedUnsentDrafts.set(agentKey, next);
  notifyStashedDraftListeners();
  return entry;
}

export function clearStashedUnsentDraft(
  agentKey: string,
  opts: { id?: string; revoke?: boolean } = {},
): void {
  const prev = stashedUnsentDrafts.get(agentKey);
  if (!prev || prev.length === 0) return;
  if (opts.id) {
    const idx = prev.findIndex((item) => item.id === opts.id);
    if (idx < 0) return;
    const removed = prev[idx]!;
    const next = [...prev.slice(0, idx), ...prev.slice(idx + 1)];
    if (next.length === 0) stashedUnsentDrafts.delete(agentKey);
    else stashedUnsentDrafts.set(agentKey, next);
    if (opts.revoke) {
      const keptIds = new Set(next.flatMap((d) => d.attachments.map((a) => a.id)));
      for (const att of removed.attachments) {
        if (!keptIds.has(att.id)) revokeAttachment(att);
      }
    }
    notifyStashedDraftListeners();
    return;
  }
  stashedUnsentDrafts.delete(agentKey);
  if (opts.revoke) {
    for (const item of prev) {
      for (const att of item.attachments) revokeAttachment(att);
    }
  }
  notifyStashedDraftListeners();
}

export function clearAllStashedUnsentDrafts(): void {
  restoredDraftOriginTargets.clear();
  if (stashedUnsentDrafts.size === 0) return;
  for (const list of stashedUnsentDrafts.values()) {
    for (const item of list) {
      for (const att of item.attachments) revokeAttachment(att);
    }
  }
  stashedUnsentDrafts.clear();
  notifyStashedDraftListeners();
}

const signOutCleanups = new Set<() => void>();

export function registerDeliverySignOutCleanup(fn: () => void): () => void {
  signOutCleanups.add(fn);
  return () => {
    signOutCleanups.delete(fn);
  };
}

export function runDeliverySignOutCleanups(): void {
  clearAllComposerDrafts();
  clearAllSubagentDrafts();
  clearAllStashedUnsentDrafts();
  for (const fn of signOutCleanups) {
    try {
      fn();
    } catch {
      /* isolate cleanup failure */
    }
  }
}
