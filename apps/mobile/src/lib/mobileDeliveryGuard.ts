import {
  captureAgentDeliveryTarget,
  checkAgentDeliveryTarget,
  isShellHarnessTag,
  canonicalUnifloHarnessId,
  type Agent,
  type AgentDeliveryTargetCheck,
  type AgentDeliveryTargetFence,
} from "@herdr-pocket/protocol";

export function normalizeMobileHarnessKey(harness?: string): string {
  const raw = harness?.trim();
  if (!raw) return "";
  return canonicalUnifloHarnessId(raw) ?? raw.toLowerCase();
}

export function isMobileShellHarnessName(harness?: string): boolean {
  return isShellHarnessTag(normalizeMobileHarnessKey(harness));
}

export function isSameMobileHarness(a?: string, b?: string): boolean {
  const na = normalizeMobileHarnessKey(a);
  const nb = normalizeMobileHarnessKey(b);
  if (!na || !nb) return true;
  return na === nb;
}

export function isMobilePendingSwitchStale(
  sw: { harness?: string },
  agent: Partial<Pick<Agent, "harness" | "isShell" | "exitedToShell">> | undefined,
): boolean {
  if (isMobileShellHarnessName(sw.harness)) return true;
  if (!agent) return false;
  if (agent.isShell || agent.exitedToShell || isMobileShellHarnessName(agent.harness)) return true;
  const swH = normalizeMobileHarnessKey(sw.harness);
  const agH = normalizeMobileHarnessKey(agent.harness);
  return Boolean(swH && agH && swH !== agH);
}

export function snapshotMobileDeliveryTarget(
  agent: Pick<Agent, "deviceId"> &
    Partial<Pick<Agent, "harness" | "sessionKey" | "programPid" | "isShell">> & { exitedToShell?: boolean },
  opts?: { requireAgent?: boolean },
): AgentDeliveryTargetFence {
  return captureAgentDeliveryTarget(agent, opts);
}

export function verifyMobileLiveTarget(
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

export function buildMobileRpcFenceParams(
  target: AgentDeliveryTargetFence | undefined,
  agentFallback?: Partial<Pick<Agent, "harness" | "sessionKey" | "programPid" | "isShell">> & { exitedToShell?: boolean },
  opts?: { includeRequireAgent?: boolean },
): { requireAgent?: true; expectedSessionKey?: string; expectedProgramPid?: number } {
  const effective = target ?? (agentFallback ? captureAgentDeliveryTarget(agentFallback) : undefined);
  const needAgent = opts?.includeRequireAgent !== false && Boolean(effective?.requireAgent);
  return {
    ...(needAgent ? { requireAgent: true as const } : {}),
    ...(effective?.sessionKey ? { expectedSessionKey: effective.sessionKey } : {}),
    ...(typeof effective?.programPid === "number" && effective.programPid > 0
      ? { expectedProgramPid: effective.programPid }
      : {}),
  };
}

export function parseMobileDeliveryTarget(raw: unknown): AgentDeliveryTargetFence | undefined {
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

const mobileSignOutCleanups = new Set<() => void>();

export interface StashedMobileUnsentDraft {
  id: string;
  text: string;
  pictures: unknown[];
  savedAt: number;
  sessionKey?: string;
  programPid?: number;
}

export const MAX_STASHED_MOBILE_DRAFTS_PER_AGENT = 10;
const MAX_STASHED_MOBILE_AGENTS = 64;
const EMPTY_STASHED_MOBILE_DRAFTS: readonly StashedMobileUnsentDraft[] = [];
const stashedMobileDrafts = new Map<string, StashedMobileUnsentDraft[]>();
const stashedMobileViewCache = new Map<string, readonly StashedMobileUnsentDraft[]>();
const stashedMobileDraftListeners = new Set<() => void>();
const restoredMobileOriginTargets = new Map<string, AgentDeliveryTargetFence>();
let stashedMobileSeq = 0;

export function bindRestoredMobileDraftTarget(agentKey: string, target: AgentDeliveryTargetFence | null | undefined): void {
  if (!agentKey) return;
  if (!target) {
    restoredMobileOriginTargets.delete(agentKey);
    return;
  }
  restoredMobileOriginTargets.set(agentKey, target);
}

export function getRestoredMobileDraftTarget(agentKey: string): AgentDeliveryTargetFence | undefined {
  return agentKey ? restoredMobileOriginTargets.get(agentKey) : undefined;
}

export function clearRestoredMobileDraftTarget(agentKey: string): void {
  if (agentKey) restoredMobileOriginTargets.delete(agentKey);
}

function notifyStashedMobileDrafts(): void {
  stashedMobileViewCache.clear();
  for (const fn of stashedMobileDraftListeners) {
    try { fn(); } catch { /* isolate subscriber error */ }
  }
}

export function subscribeStashedMobileUnsentDrafts(fn: () => void): () => void {
  stashedMobileDraftListeners.add(fn);
  return () => { stashedMobileDraftListeners.delete(fn); };
}

export function getStashedMobileUnsentDrafts(
  agentKey: string,
  sessionKey?: string,
  exitedToShell?: boolean,
  programPid?: number,
): readonly StashedMobileUnsentDraft[] {
  const list = stashedMobileDrafts.get(agentKey);
  if (!list || list.length === 0) return EMPTY_STASHED_MOBILE_DRAFTS;
  const cleanSession = sessionKey?.trim();
  const cleanPid = typeof programPid === "number" && programPid > 0 ? Math.trunc(programPid) : undefined;
  if (sessionKey === undefined && exitedToShell === undefined && cleanPid === undefined) return list;
  const cacheKey = `${agentKey}\0${cleanSession ?? ""}\0${exitedToShell ? "1" : "0"}\0${cleanPid ?? ""}`;
  const cached = stashedMobileViewCache.get(cacheKey);
  if (cached) return cached;
  const filtered = list.filter((d) => !isStashedMobileDraftSessionMismatch(d, { sessionKey: cleanSession, exitedToShell, programPid: cleanPid }));
  const stable = filtered.length === 0 ? EMPTY_STASHED_MOBILE_DRAFTS : filtered;
  stashedMobileViewCache.set(cacheKey, stable);
  return stable;
}

export function getStashedMobileUnsentDraft(
  agentKey: string,
  sessionKey?: string,
  exitedToShell?: boolean,
  programPid?: number,
): StashedMobileUnsentDraft | null {
  const list = getStashedMobileUnsentDrafts(agentKey, sessionKey, exitedToShell, programPid);
  return list.length > 0 ? list[0]! : null;
}

export function canStashMobileUnsentDraftForEdit(agentKey: string): boolean {
  if (!agentKey) return false;
  return (stashedMobileDrafts.get(agentKey)?.length ?? 0) < MAX_STASHED_MOBILE_DRAFTS_PER_AGENT;
}

export function isStashedMobileDraftSessionMismatch(
  draft: Pick<StashedMobileUnsentDraft, "sessionKey" | "programPid"> | null | undefined,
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

export function isStashedMobileDraftIdentityPending(
  draft: Pick<StashedMobileUnsentDraft, "sessionKey" | "programPid"> | null | undefined,
  live: { sessionKey?: string; programPid?: number; isShell?: boolean; exitedToShell?: boolean } | null | undefined,
): boolean {
  const origin = draft?.sessionKey?.trim();
  if (!origin) return false;
  if (!live || live.exitedToShell || live.isShell) return false;
  return !live.sessionKey?.trim();
}

export function canRestoreStashedMobileUnsentDraft(
  draft: Pick<StashedMobileUnsentDraft, "sessionKey" | "programPid"> | null | undefined,
  live: { sessionKey?: string; programPid?: number; isShell?: boolean; exitedToShell?: boolean } | null | undefined,
): boolean {
  return !isStashedMobileDraftSessionMismatch(draft, live) && !isStashedMobileDraftIdentityPending(draft, live);
}

export function stashMobileUnsentDraftForEdit<T>(
  agentKey: string,
  text: string,
  pictures: readonly T[],
  sessionKey?: string,
  programPid?: number,
): StashedMobileUnsentDraft | null {
  if (!agentKey || (!text.trim() && pictures.length === 0)) return null;
  const prev = stashedMobileDrafts.get(agentKey) ?? [];
  if (prev.length >= MAX_STASHED_MOBILE_DRAFTS_PER_AGENT) return null;
  const cleanSession = sessionKey?.trim();
  const cleanPid = typeof programPid === "number" && Number.isFinite(programPid) && programPid > 0 ? Math.trunc(programPid) : undefined;
  const entry: StashedMobileUnsentDraft = {
    id: `mstash-${++stashedMobileSeq}`,
    text,
    pictures: [...pictures],
    savedAt: Date.now(),
    ...(cleanSession ? { sessionKey: cleanSession } : {}),
    ...(cleanPid !== undefined ? { programPid: cleanPid } : {}),
  };
  stashedMobileDrafts.delete(agentKey);
  stashedMobileDrafts.set(agentKey, [...prev, entry]);
  while (stashedMobileDrafts.size > MAX_STASHED_MOBILE_AGENTS) {
    const oldest = stashedMobileDrafts.keys().next().value;
    if (oldest === undefined) break;
    stashedMobileDrafts.delete(oldest);
  }
  notifyStashedMobileDrafts();
  return entry;
}

export interface PopStashedMobileDraftOptions {
  id?: string;
  expectedSessionKey?: string;
  expectedProgramPid?: number;
  exitedToShell?: boolean;
  allowCrossSession?: boolean;
}

export function popStashedMobileUnsentDraftForEdit<T>(
  agentKey: string,
  opts?: PopStashedMobileDraftOptions,
): { id: string; text: string; pictures: T[]; savedAt: number; sessionKey?: string; programPid?: number } | null {
  const list = stashedMobileDrafts.get(agentKey);
  if (!list || list.length === 0) return null;
  const liveFence = opts
    ? { sessionKey: opts.expectedSessionKey, programPid: opts.expectedProgramPid, exitedToShell: opts.exitedToShell }
    : undefined;
  const idx = opts?.id
    ? list.findIndex((item) => item.id === opts.id)
    : opts && !opts.allowCrossSession
      ? list.findIndex((item) => canRestoreStashedMobileUnsentDraft(item, liveFence))
      : 0;
  if (idx < 0) return null;
  const entry = list[idx]!;
  if (opts && !opts.allowCrossSession && !canRestoreStashedMobileUnsentDraft(entry, liveFence)) {
    return null;
  }
  const next = [...list.slice(0, idx), ...list.slice(idx + 1)];
  if (next.length === 0) stashedMobileDrafts.delete(agentKey);
  else stashedMobileDrafts.set(agentKey, next);
  notifyStashedMobileDrafts();
  return entry as { id: string; text: string; pictures: T[]; savedAt: number; sessionKey?: string; programPid?: number };
}

export function clearStashedMobileUnsentDraft(agentKey: string, id?: string): void {
  const prev = stashedMobileDrafts.get(agentKey);
  if (!prev || prev.length === 0) return;
  if (id) {
    const idx = prev.findIndex((item) => item.id === id);
    if (idx < 0) return;
    const next = [...prev.slice(0, idx), ...prev.slice(idx + 1)];
    if (next.length === 0) stashedMobileDrafts.delete(agentKey);
    else stashedMobileDrafts.set(agentKey, next);
    notifyStashedMobileDrafts();
    return;
  }
  stashedMobileDrafts.delete(agentKey);
  notifyStashedMobileDrafts();
}

export function clearAllStashedMobileUnsentDrafts(): void {
  restoredMobileOriginTargets.clear();
  if (stashedMobileDrafts.size === 0) return;
  stashedMobileDrafts.clear();
  notifyStashedMobileDrafts();
}

export function registerMobileDeliverySignOutCleanup(fn: () => void): () => void {
  mobileSignOutCleanups.add(fn);
  return () => {
    mobileSignOutCleanups.delete(fn);
  };
}

export function runMobileDeliverySignOutCleanups(): void {
  clearAllStashedMobileUnsentDrafts();
  for (const fn of mobileSignOutCleanups) {
    try {
      fn();
    } catch {
      /* isolate cleanup failure */
    }
  }
}
