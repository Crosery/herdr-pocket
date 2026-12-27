import { useCallback, useEffect, useState } from "react";
import {
  applyTerminalModelFallback,
  clampThinkingLevel,
  findModelOptionForModel,
  inferAgentModelAndThinking,
  isNonReasoningModelName,
  isPlausibleModelId,
  normalizeSwitchHarness,
  resolveEffectiveModelId,
  resolveThinkingLevelsForModel,
  sameModelId,
  sanitizePlausibleModelId,
  stripModelEffortSuffix,
  synthesizeFallbackAgentModels,
  type Agent,
  type AgentModelOption,
  type AgentModelsResult,
  type OmpModelRole,
} from "@herdr-pocket/protocol";
import { isTauri } from "./bridge";
import { ensureLocalHostDeviceId, localHostIdStore } from "./fonts";
import { areEquivalentModelIds } from "./modelSwitchStatus";
import { liveStore } from "./store";

const CACHE_TTL_MS = 60_000;
const TRANSIENT_FALLBACK_TTL_MS = 10_000;
const REMOTE_RACE_MS = 800;
/** Bounded TTL for optimistic post-switch model override so reverting B -> A in terminal never sticks forever. */
export const MODEL_OVERRIDE_TTL_MS = 12_000;

interface CacheEntry {
  at: number;
  ttl: number;
  binding: string;
  res: AgentModelsResult;
}

/** A pane key can survive a process restart, session replacement or /clear. */
export function modelCatalogBinding(agent: Agent): string {
  return JSON.stringify([agent.deviceId, agent.key, agent.harness, agent.source, agent.programPid,
    agent.sessionKey, agent.sessionClearedAt, agent.isShell, agent.exitedToShell, agent.model, agent.thinkingLevel]);
}

const modelsCache = new Map<string, CacheEntry>();
const inflightRequests = new Map<string, Promise<AgentModelsResult>>();

const MULTI_PROVIDER_HARNESSES = new Set(["omp", "pi", "opencode", "hermes", "aider", "goose"]);

export interface ModelCatalogDeps {
  rpcCall: (deviceId: string, agentKey: string, opts?: { force?: boolean }) => Promise<AgentModelsResult>;
  isTauri: () => boolean;
  getLocalHostId: () => Promise<string | null>;
  invokeLocalAgentModels: (params: {
    harness: string;
    currentModel: string | null;
    sessionKey: string | null;
  }) => Promise<AgentModelsResult>;
  readTerminal: (deviceId: string, agentKey: string) => Promise<string | null>;
}

const defaultDeps: ModelCatalogDeps = {
  rpcCall: async (deviceId, agentKey, opts) => {
    const { readCoalescer, rpcCall } = await import("./relay");
    if (opts?.force) readCoalescer.clearMethod(deviceId, "agent.models");
    return rpcCall(deviceId, "agent.models", { agent: agentKey });
  },
  isTauri,
  getLocalHostId: async () => localHostIdStore.get() ?? (await ensureLocalHostDeviceId()),
  invokeLocalAgentModels: async (params) => {
    const mod = await import("@tauri-apps/api/core");
    return mod.invoke<AgentModelsResult>("local_agent_models", params);
  },
  readTerminal: async (deviceId, agentKey) => {
    try {
      const { rpcCall } = await import("./relay");
      const res = await rpcCall(deviceId, "terminal.read", { agent: agentKey, lines: 24 });
      return res?.text || res?.ansi || "";
    } catch {
      return null;
    }
  },
};

/** Collects deduplicated peer models from `liveStore`, prioritizing same-harness peers. */
export function collectPeerModels(
  target: Pick<Agent, "key" | "harness" | "model">,
  agentsByHost: Record<string, Agent[]> = liveStore.get().agents,
): string[] {
  const targetHarness = normalizeSwitchHarness(target.harness);
  const allowCrossHarness = MULTI_PROVIDER_HARNESSES.has(targetHarness);
  const sameHarness: string[] = [];
  const otherHarness: string[] = [];
  const seen = new Set<string>();
  const targetClean = target.model ? stripModelEffortSuffix(target.model).toLowerCase() : "";

  for (const list of Object.values(agentsByHost)) {
    for (const a of list) {
      if (a.isShell || !a.model?.trim()) continue;
      const clean = stripModelEffortSuffix(a.model);
      if (!isPlausibleModelId(clean)) continue;
      const low = clean.toLowerCase();
      if (!low || low === targetClean || seen.has(low)) continue;
      seen.add(low);
      if (normalizeSwitchHarness(a.harness) === targetHarness) {
        sameHarness.push(clean);
      } else if (allowCrossHarness) {
        otherHarness.push(clean);
      }
    }
  }
  return [...sameHarness, ...otherHarness];
}

function getCachedEntry(agent: Agent): AgentModelsResult | null {
  const entry = modelsCache.get(agent.key);
  if (!entry) return null;
  if (
    entry.binding !== modelCatalogBinding(agent) ||
    Date.now() - entry.at >= entry.ttl
  ) {
    modelsCache.delete(agent.key);
    return null;
  }
  return entry.res;
}

/** Clears cached model discovery entries (for tests or forced reload). */
export function invalidateModelCatalogCache(agentKey?: string): void {
  if (agentKey) modelsCache.delete(agentKey);
  else modelsCache.clear();
}

/** Seeds a cached catalog entry (for unit tests exercising `patchCachedAgentModelMeta` / `useAutoAgentModelMeta`). */
export function seedModelCatalogCacheForTest(agent: Agent, res: AgentModelsResult): void {
  modelsCache.set(agent.key, {
    at: Date.now(),
    ttl: CACHE_TTL_MS,
    binding: modelCatalogBinding(agent),
    res,
  });
}

/** Apply confirmed model/thinking/role metadata without carrying opt-in state between models. */
export function patchCachedAgentModelMeta(
  agentKey: string,
  patch: { currentModel?: string; currentThinking?: string; modelRoles?: Record<string, string> },
  binding?: string,
): void {
  const entry = modelsCache.get(agentKey);
  if (!entry || (binding && entry.binding !== binding)) return;
  const nextModel = patch.currentModel ? stripModelEffortSuffix(patch.currentModel) : entry.res.currentModel;
  const nextRoles = patch.modelRoles
    ? { ...(entry.res.modelRoles ?? {}), ...patch.modelRoles }
    : entry.res.modelRoles;
  const resolvedLevels = resolveThinkingLevelsForModel(
    {
      ...entry.res,
      models: Array.isArray(entry.res.models) ? entry.res.models : [],
      modelRoles: nextRoles,
    },
    nextModel,
  );
  const nextThinking = patch.currentThinking
    ? clampThinkingLevel(resolvedLevels, patch.currentThinking)
    : clampThinkingLevel(
        resolvedLevels,
        !sameModelId(nextModel, entry.res.currentModel) && entry.res.currentThinking === "persistent"
          ? undefined : entry.res.currentThinking,
        patch.currentModel,
      );
  entry.res = {
    ...entry.res,
    ...(nextModel ? { currentModel: nextModel } : {}),
    currentThinking: nextThinking,
    thinkingLevels: resolvedLevels.length ? resolvedLevels : undefined,
    canSwitchThinking: resolvedLevels.length > 0 ? entry.res.canSwitch : false,
    ...(resolvedLevels.length ? { thinkingLabel: entry.res.thinkingLabel || "思考等级" } : {}),
    ...(nextRoles ? { modelRoles: nextRoles } : {}),
  };
}

function isUnsupportedRpcError(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | undefined;
  const code = e?.code ?? "";
  const msg = e?.message ?? "";
  return (
    code === "unsupported" ||
    code === "not_found" ||
    /unknown\s+method|unsupported|not\s+implemented|不支持/i.test(msg)
  );
}

function normalizeAgentModelsResult(
  raw: AgentModelsResult,
  agent: Pick<Agent, "harness">,
): AgentModelsResult {
  const rawModels = Array.isArray(raw.models) ? raw.models : [];
  const models = rawModels.filter((m) => m && typeof m.id === "string" && isPlausibleModelId(m.id));
  const harness = typeof raw.harness === "string" && raw.harness.trim() ? raw.harness : agent.harness;
  const safeCurrentModel = sanitizePlausibleModelId(raw.currentModel);
  const changed =
    raw.harness !== harness ||
    models.length !== rawModels.length ||
    raw.models !== rawModels ||
    raw.currentModel !== safeCurrentModel;
  if (!changed) return raw;
  return {
    ...raw,
    harness,
    models,
    ...(safeCurrentModel ? { currentModel: safeCurrentModel } : { currentModel: undefined }),
  };
}

function applyReasoningEventsFallback(
  res: AgentModelsResult,
  agent: Pick<Agent, "harness" | "isShell" | "model" | "thinkingLevel">,
  hasReasoningEvents?: boolean,
): AgentModelsResult {
  const normalized = normalizeAgentModelsResult(res, agent);
  if (agent.isShell) return normalized;
  const levels = normalized.thinkingLevels?.length
    ? normalized.thinkingLevels
    : resolveThinkingLevelsForModel(
        { ...normalized, harness: normalized.harness || agent.harness, hasReasoningEvents },
        normalized.currentModel,
      );
  if (levels.length === 0) return normalized;
  const filledThinking =
    normalized.currentThinking ??
    (agent.thinkingLevel?.trim() && (normalizeSwitchHarness(agent.harness) !== "codex" || sameModelId(agent.model, normalized.currentModel))
      ? clampThinkingLevel(levels, agent.thinkingLevel) : undefined);
  if (normalized.thinkingLevels?.length) {
    return filledThinking && filledThinking !== normalized.currentThinking
      ? { ...normalized, currentThinking: filledThinking }
      : normalized;
  }
  return {
    ...normalized,
    ...(filledThinking ? { currentThinking: filledThinking } : {}),
    thinkingLevels: levels,
    canSwitchThinking: normalized.canSwitch,
    thinkingLabel: normalized.thinkingLabel || "思考等级",
  };
}

function mergeAgentModelsResults(primary: AgentModelsResult, secondary: AgentModelsResult): AgentModelsResult {
  const primaryModels = Array.isArray(primary.models) ? primary.models : [];
  const secondaryModels = Array.isArray(secondary.models) ? secondary.models : [];
  const seen = new Set(primaryModels.map((m) => m.id.toLowerCase()));
  const extra: AgentModelOption[] = [];
  for (const m of secondaryModels) {
    const key = m.id.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      extra.push(m);
    }
  }
  const models = [...primaryModels, ...extra];
  const harness = primary.harness || secondary.harness;
  const modelRoles = primary.modelRoles ?? secondary.modelRoles;
  const currentModel = primary.currentModel ?? secondary.currentModel;
  const matchedOpt = findModelOptionForModel(models, currentModel, {
    harness,
    modelRoles,
  });
  const thinkingLevels =
    matchedOpt?.reasoning === false ||
    (matchedOpt?.thinkingLevels !== undefined && matchedOpt.thinkingLevels.length === 0)
      ? []
      : matchedOpt?.thinkingLevels?.length
        ? [...matchedOpt.thinkingLevels]
        : primary.currentModel && primary.thinkingLevels?.length
          ? [...primary.thinkingLevels]
          : resolveThinkingLevelsForModel(
              {
                harness,
                models,
                currentModel,
                modelRoles,
                thinkingLevels: sameModelId(secondary.currentModel, currentModel) ? secondary.thinkingLevels : undefined,
              },
              currentModel,
            );
  const eqModel = normalizeSwitchHarness(harness) === "codex" ? sameModelId : areEquivalentModelIds;
  const currentThinking = clampThinkingLevel(
    thinkingLevels,
    primary.currentThinking ?? (eqModel(secondary.currentModel, currentModel) ? secondary.currentThinking : undefined),
  );
  return {
    ...primary,
    harness,
    ...(currentModel ? { currentModel } : {}),
    currentThinking,
    ...(thinkingLevels.length
      ? { thinkingLevels, canSwitchThinking: primary.canSwitchThinking || primary.canSwitch, thinkingLabel: primary.thinkingLabel || secondary.thinkingLabel || "思考等级" }
      : { thinkingLevels: undefined, canSwitchThinking: false }),
    ...(modelRoles ? { modelRoles } : {}),
    models,
  };
}

function normalizeLocalResultForAgent(
  raw: AgentModelsResult,
  agent: Agent,
  opts?: { isRemoteHost?: boolean },
): AgentModelsResult {
  const canSwitch = !agent.isShell && (agent.source === "hc" || agent.source === "herdr");
  const reason = agent.isShell
    ? "普通终端不支持切换模型"
    : agent.source === "uniflo"
      ? "历史只读会话无法直接切换模型"
      : raw.reason;
  const { modelRoles, models: rawModels, ...rest } = raw;
  const models = (Array.isArray(rawModels) ? rawModels : []).filter(
    (m) => m && typeof m.id === "string" && isPlausibleModelId(m.id),
  );
  const safeAgentModel = sanitizePlausibleModelId(agent.model);
  const safeRawCurrentModel = sanitizePlausibleModelId(raw.currentModel);
  const isRemote = Boolean(opts?.isRemoteHost);
  if (isRemote) {
    // Discard another computer's live state; only reuse its static model catalog.
    const targetClean = safeAgentModel ? stripModelEffortSuffix(safeAgentModel).toLowerCase() : "";
    const catalogOnlyModels = models.map((m) => {
      const item = m.source === "current" && (!targetClean || m.id.toLowerCase() !== targetClean)
        ? { ...m, source: "catalog" as const } : m;
      // The local provider cannot attest to a remote computer's long-task capability.
      return item.thinkingLevels?.includes("persistent")
        ? { ...item, thinkingLevels: item.thinkingLevels.filter(level => level !== "persistent") } : item;
    });
    const inferred =
      safeAgentModel
        ? inferAgentModelAndThinking(agent.harness, safeAgentModel)
        : undefined;
    const nextModel = inferred?.currentModel;
    const nextLevels = nextModel
      ? resolveThinkingLevelsForModel(
          {
            harness: agent.harness,
            models: catalogOnlyModels,
            currentModel: nextModel,
            currentThinking: inferred?.currentThinking,
          },
          nextModel,
        )
      : [];
    const nextThinking = clampThinkingLevel(
      nextLevels,
      inferred?.currentThinking,
      safeAgentModel,
    );
    return {
      harness: agent.harness,
      models: catalogOnlyModels,
      ...(nextModel ? { currentModel: nextModel } : {}),
      ...(nextThinking ? { currentThinking: nextThinking } : {}),
      ...(nextLevels.length
        ? { thinkingLevels: nextLevels, thinkingLabel: raw.thinkingLabel || "思考等级" }
        : {}),
      canSwitch,
      canSwitchThinking: canSwitch && nextLevels.length > 0,
      ...(reason ? { reason } : {}),
    };
  }

  const nextLevels = raw.thinkingLevels ?? [];
  const nextThinking = raw.currentThinking;
  return {
    ...rest,
    models,
    ...(modelRoles ? { modelRoles } : {}),
    ...(safeRawCurrentModel ? { currentModel: safeRawCurrentModel } : { currentModel: undefined }),
    ...(nextThinking ? { currentThinking: nextThinking } : { currentThinking: undefined }),
    ...(nextLevels.length ? { thinkingLevels: nextLevels } : { thinkingLevels: undefined }),
    harness: agent.harness,
    canSwitch,
    canSwitchThinking: canSwitch && nextLevels.length > 0,
    ...(reason ? { reason } : {}),
  };
}

/**
 * Synchronously seeds model dropdown state on open from cache or client-side synthesis
 * so the picker never appears stuck empty on `"正在读取可用模型…"`.
 */
export function getInitialAgentModelsSeed(
  agent: Agent,
  peerModels: readonly string[] = collectPeerModels(agent),
  opts?: { hasReasoningEvents?: boolean },
): AgentModelsResult {
  if (agent.isShell) {
    return synthesizeFallbackAgentModels(agent, [], opts);
  }
  const cached = getCachedEntry(agent);
  if (cached) {
    return applyReasoningEventsFallback(cached, agent, opts?.hasReasoningEvents);
  }
  return synthesizeFallbackAgentModels(agent, peerModels, {
    ...opts,
    thinkingLevel: agent.thinkingLevel,
  });
}

/**
 * Updates an OMP role slot (`default`, `smol`, `slow`, `plan`, `commit`) via host RPC,
 * falling back to local Tauri command when running against this computer on an older hostd.
 */
export async function updateAgentRoleModel(
  agent: Agent,
  roleSlot: OmpModelRole,
  modelId: string,
  opts: {
    thinkingLevel?: string;
    deps?: {
      rpcCall?: (
        deviceId: string,
        params: { agent: string; roleSlot: OmpModelRole; modelId: string; thinkingLevel?: string },
      ) => Promise<{ ok: true; modelRoles?: Record<string, string>; note?: string }>;
      isTauri?: () => boolean;
      getLocalHostId?: () => Promise<string | null>;
      invokeLocalSetRole?: (
        roleSlot: OmpModelRole,
        modelId: string,
      ) => Promise<{ ok?: boolean; modelRoles?: Record<string, string> }>;
    };
  } = {},
): Promise<{ ok: true; modelRoles?: Record<string, string>; note?: string }> {
  const cleanModel = modelId.trim();
  const thinkingLevel = opts.thinkingLevel?.trim().toLowerCase() || undefined;
  const rpcFn =
    opts.deps?.rpcCall ??
    (async (deviceId, params) => {
      const { rpcCall } = await import("./relay");
      return rpcCall(deviceId, "agent.setModel", params);
    });
  const tauriCheck = opts.deps?.isTauri ?? isTauri;
  const getLocalId = opts.deps?.getLocalHostId ?? defaultDeps.getLocalHostId;
  const invokeRole =
    opts.deps?.invokeLocalSetRole ??
    (async (slot, id) => {
      const mod = await import("@tauri-apps/api/core");
      return mod.invoke<{ ok?: boolean; modelRoles?: Record<string, string> }>("local_set_omp_role_model", {
        roleSlot: slot,
        modelId: id,
      });
    });

  try {
    const res = await rpcFn(agent.deviceId, {
      agent: agent.key,
      roleSlot,
      modelId: cleanModel,
      ...(thinkingLevel ? { thinkingLevel } : {}),
    });
    const selector = thinkingLevel ? `${stripModelEffortSuffix(cleanModel)}:${thinkingLevel}` : cleanModel;
    patchCachedAgentModelMeta(agent.key, {
      modelRoles: res.modelRoles ?? { [roleSlot]: selector },
    });
    return res;
  } catch (err) {
    if (isUnsupportedRpcError(err) && tauriCheck()) {
      const localId = await getLocalId().catch(() => null);
      if (localId && localId === agent.deviceId) {
        const selector = thinkingLevel ? `${stripModelEffortSuffix(cleanModel)}:${thinkingLevel}` : cleanModel;
        const localRes = await invokeRole(roleSlot, selector);
        const roles = localRes?.modelRoles ?? { [roleSlot]: selector };
        patchCachedAgentModelMeta(agent.key, { modelRoles: roles });
        return { ok: true, modelRoles: roles, note: `已更新 OMP 角色 ${roleSlot} -> ${selector}` };
      }
    }
    throw err;
  }
}

async function enrichResultFromTerminalTail(
  res: AgentModelsResult,
  agent: Agent,
  deps: ModelCatalogDeps,
  hasReasoningEvents?: boolean,
): Promise<AgentModelsResult> {
  if (agent.isShell || (agent.source !== "hc" && agent.source !== "herdr")) {
    return res;
  }
  const models = Array.isArray(res.models) ? res.models : [];
  const harness = res.harness || agent.harness;
  const curModel = res.currentModel?.trim() || "";
  const matchedCur = curModel
    ? findModelOptionForModel(models, curModel, { harness, modelRoles: res.modelRoles })
    : undefined;
  const curNonReasoning =
    matchedCur?.reasoning === false ||
    (matchedCur?.thinkingLevels !== undefined && matchedCur.thinkingLevels.length === 0) ||
    (curModel ? isNonReasoningModelName(curModel) : false);
  const curThinking = res.currentThinking?.trim().toLowerCase() || "";
  if (curModel && (curThinking || curNonReasoning)) {
    return res;
  }

  const screenText = await deps.readTerminal(agent.deviceId, agent.key).catch(() => null);
  if (!screenText?.trim()) {
    return res;
  }
  return applyTerminalModelFallback(res, harness, screenText, {
    model: agent.model,
    thinkingLevel: agent.thinkingLevel,
    hasReasoningEvents,
  });
}

async function finalizeModelsResult(
  base: AgentModelsResult,
  agent: Agent,
  deps: ModelCatalogDeps,
  hasReasoningEvents?: boolean,
): Promise<AgentModelsResult> {
  const enriched = await enrichResultFromTerminalTail(base, agent, deps, hasReasoningEvents);
  return applyReasoningEventsFallback(enriched, agent, hasReasoningEvents);
}

/**
 * Fetches an agent's model catalog & live thinking state with full multi-layer fallback:
 * 1. Remote/host `agent.models` RPC
 * 2. Native desktop Tauri `local_agent_models` race/merge (~800ms for omp/pi or on failure)
 * 3. Live `terminal.read` footer parsing (`parseTerminalModelAndThinking`) when model/thinking is still missing
 * 4. Client-side `synthesizeFallbackAgentModels` using peer models & harness presets
 * Never surfaces `unknown method agent.models` errors.
 */
export async function fetchAgentModelsWithFallback(
  agent: Agent,
  peerModels: readonly string[] = collectPeerModels(agent),
  opts: {
    force?: boolean;
    hasReasoningEvents?: boolean;
    remoteRaceMs?: number;
    onUpdate?: (res: AgentModelsResult) => void;
    onRpcError?: (err: unknown) => void;
    deps?: Partial<ModelCatalogDeps>;
  } = {},
): Promise<AgentModelsResult> {
  if (agent.isShell) {
    return synthesizeFallbackAgentModels(agent, []);
  }

  const useDefaultDeps = !opts.deps;
  if (!opts.force && useDefaultDeps) {
    const cached = getCachedEntry(agent);
    if (cached) return applyReasoningEventsFallback(cached, agent, opts.hasReasoningEvents);
  }

  const reqKey = modelCatalogBinding(agent);
  if (!opts.force && useDefaultDeps) {
    const existing = inflightRequests.get(reqKey);
    if (existing) {
      return existing.then((res) => applyReasoningEventsFallback(res, agent, opts.hasReasoningEvents));
    }
  }

  const deps: ModelCatalogDeps = {
    ...defaultDeps,
    ...(opts.deps ? { readTerminal: async () => null } : {}),
    ...opts.deps,
  };
  const hNorm = normalizeSwitchHarness(agent.harness);
  const canRaceLocal = deps.isTauri() && (hNorm === "omp" || hNorm === "pi");
  const raceMs = Math.max(0, opts.remoteRaceMs ?? REMOTE_RACE_MS);

  let usedTransientLocal = false;

  const task = (async (): Promise<AgentModelsResult> => {
    const synth = synthesizeFallbackAgentModels({ ...agent, thinkingLevel: undefined }, peerModels, {
      hasReasoningEvents: opts.hasReasoningEvents,
    });
    const rpcPromise = deps.rpcCall(agent.deviceId, agent.key, { force: opts.force });

    if (!deps.isTauri()) {
      let base: AgentModelsResult;
      try {
        const rpcRes = normalizeAgentModelsResult(await rpcPromise, agent);
        base = rpcRes.models.length === 0 ? mergeAgentModelsResults(rpcRes, synth) : rpcRes;
      } catch (err) {
        if (!isUnsupportedRpcError(err)) {
          usedTransientLocal = true;
          opts.onRpcError?.(err);
        }
        base = synth;
      }
      return finalizeModelsResult(base, agent, deps, opts.hasReasoningEvents);
    }

    const localId = await deps.getLocalHostId().catch(() => null);
    const isRemoteHost = !localId || localId !== agent.deviceId;

    const loadLocalNormalized = async (): Promise<AgentModelsResult | null> => {
      try {
        const localRes = await deps.invokeLocalAgentModels({
          harness: agent.harness,
          currentModel: agent.model ?? null,
          sessionKey: isRemoteHost ? null : (agent.sessionKey ?? null),
        });
        if (localRes && Array.isArray(localRes.models) && (localRes.models.length > 0 || localRes.thinkingLevels?.length)) {
          return normalizeLocalResultForAgent(localRes, agent, { isRemoteHost });
        }
      } catch {
        /* ignore local invoke error */
      }
      return null;
    };

    if (!canRaceLocal) {
      let rpcRes: AgentModelsResult | null = null;
      try {
        rpcRes = normalizeAgentModelsResult(await rpcPromise, agent);
      } catch (err) {
        if (!isUnsupportedRpcError(err)) {
          usedTransientLocal = true;
          opts.onRpcError?.(err);
        }
      }

      if (rpcRes && rpcRes.models.length > 0) {
        return finalizeModelsResult(rpcRes, agent, deps, opts.hasReasoningEvents);
      }

      const localNorm = await loadLocalNormalized();
      const base = rpcRes
        ? localNorm
          ? mergeAgentModelsResults(mergeAgentModelsResults(rpcRes, localNorm), synth)
          : mergeAgentModelsResults(rpcRes, synth)
        : localNorm
          ? mergeAgentModelsResults(localNorm, synth)
          : synth;
      return finalizeModelsResult(base, agent, deps, opts.hasReasoningEvents);
    }

    type RpcOutcome = { kind: "ok"; res: AgentModelsResult } | { kind: "err"; err: unknown } | { kind: "timeout" };
    const rpcSettled: Promise<RpcOutcome> = rpcPromise.then(
      (res) => ({ kind: "ok", res: normalizeAgentModelsResult(res, agent) }),
      (err) => ({ kind: "err", err }),
    );

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<RpcOutcome>((resolve) => {
      timer = setTimeout(() => resolve({ kind: "timeout" }), raceMs);
    });
    const outcome = await Promise.race([rpcSettled, timeoutPromise]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });

    if (outcome.kind === "ok" && outcome.res.models.length > 0) {
      return finalizeModelsResult(outcome.res, agent, deps, opts.hasReasoningEvents);
    }

    if (outcome.kind === "err" && !isUnsupportedRpcError(outcome.err)) {
      usedTransientLocal = true;
      opts.onRpcError?.(outcome.err);
    }

    if (outcome.kind === "timeout") {
      usedTransientLocal = true;
      const localPromise = loadLocalNormalized().then((localNorm) => ({ kind: "local" as const, localNorm }));
      const winner = await Promise.race([rpcSettled, localPromise]);

      if (winner.kind === "ok" && winner.res.models.length > 0) {
        return finalizeModelsResult(winner.res, agent, deps, opts.hasReasoningEvents);
      }

      const localNorm = winner.kind === "local" ? winner.localNorm : await loadLocalNormalized();
      const rawTimeoutBase = localNorm ? mergeAgentModelsResults(localNorm, synth) : synth;
      const baseResult = await finalizeModelsResult(rawTimeoutBase, agent, deps, opts.hasReasoningEvents);

      void rpcSettled.then(async (late) => {
        if (late.kind !== "ok") return;
        const finalLate = await finalizeModelsResult(mergeAgentModelsResults(late.res, baseResult), agent, deps, opts.hasReasoningEvents);
        if (useDefaultDeps) {
          modelsCache.set(agent.key, {
            at: Date.now(),
            ttl: finalLate.models.length > 0 ? CACHE_TTL_MS : TRANSIENT_FALLBACK_TTL_MS,
            binding: modelCatalogBinding(agent),
            res: finalLate,
          });
        }
        opts.onUpdate?.(finalLate);
      });

      return baseResult;
    }

    const localNorm = await loadLocalNormalized();
    const base = localNorm
      ? outcome.kind === "ok"
        ? mergeAgentModelsResults(mergeAgentModelsResults(outcome.res, localNorm), synth)
        : mergeAgentModelsResults(localNorm, synth)
      : outcome.kind === "ok"
        ? mergeAgentModelsResults(outcome.res, synth)
        : synth;

    return finalizeModelsResult(base, agent, deps, opts.hasReasoningEvents);
  })();

  if (useDefaultDeps) {
    inflightRequests.set(reqKey, task);
  }
  try {
    const result = await task;
    if (useDefaultDeps && inflightRequests.get(reqKey) === task) {
      modelsCache.set(agent.key, {
        at: Date.now(),
        ttl: !usedTransientLocal && result.models.length > 0 ? CACHE_TTL_MS : TRANSIENT_FALLBACK_TTL_MS,
        binding: modelCatalogBinding(agent),
        res: result,
      });
    }
    return result;
  } finally {
    if (useDefaultDeps && inflightRequests.get(reqKey) === task) {
      inflightRequests.delete(reqKey);
    }
  }
}

export interface AutoAgentModelMeta {
  currentModel?: string;
  currentThinking?: string;
  thinkingLevels?: string[];
  models?: AgentModelOption[];
  activeModelOption?: AgentModelOption;
  modelRoles?: Record<string, string>;
  canSwitch?: boolean;
  canSwitchThinking?: boolean;
  loaded: boolean;
  refresh: (opts?: { keepOverride?: boolean }) => void;
  applyOverride: (patch: { currentModel?: string; currentThinking?: string; modelRoles?: Record<string, string> }) => void;
  clearOverride: () => void;
  syncFetched: (res: AgentModelsResult) => void;
}

const noopMeta = () => {};

/** Pure computation backing `useAutoAgentModelMeta`, safe against partial/legacy host catalogs missing `.harness`. */
export function computeAutoAgentModelMeta(
  agent: Agent,
  opts: {
    fetched?: AgentModelsResult | null;
    override?: {
      currentModel?: string;
      currentThinking?: string;
      fallbackThinkingCandidate?: string;
      modelRoles?: Record<string, string>;
      expiresAt?: number;
    } | null;
    now?: number;
    hasReasoningEvents?: boolean;
    thinkingLevel?: string;
    transcriptTurnModel?: string;
    refresh?: AutoAgentModelMeta["refresh"];
    applyOverride?: AutoAgentModelMeta["applyOverride"];
    clearOverride?: AutoAgentModelMeta["clearOverride"];
    syncFetched?: AutoAgentModelMeta["syncFetched"];
  } = {},
): AutoAgentModelMeta {
  const refresh = opts.refresh ?? noopMeta;
  const applyOverride = opts.applyOverride ?? noopMeta;
  const clearOverride = opts.clearOverride ?? noopMeta;
  const syncFetched = opts.syncFetched ?? noopMeta;

  if (agent.isShell) {
    return {
      currentModel: agent.model,
      canSwitch: false,
      canSwitchThinking: false,
      loaded: true,
      refresh,
      applyOverride,
      clearOverride,
      syncFetched,
    };
  }

  const activeFetched = opts.fetched ? normalizeAgentModelsResult(opts.fetched, agent) : null;
  const nowMs = opts.now ?? Date.now();
  const activeOverride =
    opts.override && (opts.override.expiresAt === undefined || nowMs < opts.override.expiresAt)
      ? opts.override
      : null;
  const hasReasoningEvents = opts.hasReasoningEvents;
  const explicitThinkingLevel = opts.thinkingLevel?.trim() || agent.thinkingLevel?.trim() || undefined;
  const safeAgentModel = sanitizePlausibleModelId(agent.model);
  const safeOverrideModel = sanitizePlausibleModelId(activeOverride?.currentModel);
  const safeTranscriptModel = sanitizePlausibleModelId(opts.transcriptTurnModel);
  const inferSeedModel =
    (!activeFetched && safeOverrideModel ? safeOverrideModel : safeAgentModel) ?? safeTranscriptModel;
  const inferred = inferAgentModelAndThinking(
    agent.harness,
    inferSeedModel,
    {
      hasReasoningEvents,
      thinkingLevel:
        safeOverrideModel && safeAgentModel && !sameModelId(safeAgentModel, safeOverrideModel)
          ? activeOverride?.currentThinking
          : explicitThinkingLevel,
    },
  );

  const currentModel = resolveEffectiveModelId({
    overrideModel: safeOverrideModel,
    fetchedModel: activeFetched?.currentModel,
    agentModel: inferred.currentModel || safeAgentModel,
    transcriptTurnModel: safeTranscriptModel,
  });

  const modelRoles =
    activeFetched?.modelRoles || activeOverride?.modelRoles
      ? { ...(activeFetched?.modelRoles ?? {}), ...(activeOverride?.modelRoles ?? {}) }
      : undefined;

  const activeModelOption = findModelOptionForModel(activeFetched?.models, currentModel, {
    harness: activeFetched?.harness || agent.harness,
    modelRoles,
  });

  const eqModel = normalizeSwitchHarness(agent.harness) === "codex" ? sameModelId : areEquivalentModelIds;
  const sameModel = safeAgentModel
    ? eqModel(safeAgentModel, currentModel)
    : Boolean(currentModel && safeTranscriptModel && eqModel(safeTranscriptModel, currentModel));
  const activeThinking = activeOverride?.currentThinking ||
    (eqModel(currentModel, activeFetched?.currentModel) ? activeFetched?.currentThinking : undefined) ||
    (sameModel ? explicitThinkingLevel : undefined);
  const thinkingLevels = activeFetched
    ? resolveThinkingLevelsForModel(
        {
          ...activeFetched,
          currentThinking: activeThinking,
          harness: activeFetched.harness || agent.harness,
          models: activeFetched.models,
          modelRoles,
          hasReasoningEvents,
        },
        currentModel,
      )
    : (inferred.thinkingLevels ?? []);

  const currentThinking =
    thinkingLevels.length === 0
      ? undefined
      : activeOverride?.currentThinking
        ? clampThinkingLevel(thinkingLevels, activeOverride.currentThinking)
        : clampThinkingLevel(
            thinkingLevels,
            activeThinking ||
              activeOverride?.fallbackThinkingCandidate ||
              (sameModel ? inferred.currentThinking : undefined),
            activeOverride?.currentModel,
          );

  const canSwitch = activeFetched?.canSwitch;
  const canSwitchThinking = activeFetched
    ? Boolean(activeFetched.canSwitch) && thinkingLevels.length > 0
    : undefined;

  return {
    ...(currentModel ? { currentModel } : {}),
    ...(currentThinking ? { currentThinking } : {}),
    ...(thinkingLevels.length ? { thinkingLevels } : {}),
    ...(activeModelOption ? { activeModelOption } : {}),
    ...(modelRoles ? { modelRoles } : {}),
    ...(activeFetched ? { models: activeFetched.models, canSwitch, canSwitchThinking } : {}),
    loaded: Boolean(activeFetched),
    refresh,
    applyOverride,
    clearOverride,
    syncFetched,
  };
}

/**
 * React hook that synchronously provides inferred model/thinking metadata on mount (0ms wait)
 * and refreshes in the background via `fetchAgentModelsWithFallback` with 60s caching.
 */
export function useAutoAgentModelMeta(
  agent: Agent,
  opts?: { hasReasoningEvents?: boolean; thinkingLevel?: string; transcriptTurnModel?: string; enabled?: boolean },
): AutoAgentModelMeta {
  const hasReasoningEvents = opts?.hasReasoningEvents;
  const thinkingLevel = opts?.thinkingLevel ?? agent.thinkingLevel;
  const transcriptTurnModel = opts?.transcriptTurnModel;
  const enabled = opts?.enabled !== false;
  const binding = modelCatalogBinding(agent);

  const [fetched, setFetched] = useState<{
    key: string;
    res: AgentModelsResult;
  } | null>(() => {
    if (agent.isShell) return null;
    const hit = getCachedEntry(agent);
    return hit ? { key: binding, res: hit } : null;
  });

  const [override, setOverride] = useState<{
    key: string;
    baseModel?: string;
    baseThinking?: string;
    currentModel?: string;
    currentThinking?: string;
    fallbackThinkingCandidate?: string;
    modelRoles?: Record<string, string>;
    expiresAt?: number;
  } | null>(null);

  const [rev, setRev] = useState(0);

  useEffect(() => {
    setOverride((prev) => {
      if (!prev || prev.key !== binding) return null;
      if (prev.expiresAt !== undefined && Date.now() >= prev.expiresAt) return null;
      const modelChanged = Boolean(agent.model) && agent.model !== prev.baseModel;
      const thinkingChanged = Boolean(agent.thinkingLevel) && agent.thinkingLevel !== prev.baseThinking;
      return modelChanged || thinkingChanged ? null : prev;
    });
  }, [binding, agent.key, agent.model, agent.thinkingLevel]);

  useEffect(() => {
    if (!override?.expiresAt) return;
    const remain = override.expiresAt - Date.now();
    if (remain <= 0) { setOverride(null); return; }
    const timer = setTimeout(() => { setOverride((prev) => (prev === override ? null : prev)); }, remain);
    return () => clearTimeout(timer);
  }, [override]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onRefresh = (e: Event) => {
      const targetKey = (e as CustomEvent<{ agentKey?: string }>).detail?.agentKey;
      if (!targetKey || targetKey === agent.key) {
        invalidateModelCatalogCache(agent.key);
        setOverride((prev) => (prev?.key === binding ? null : prev));
        setRev((n) => n + 1);
      }
    };
    window.addEventListener("pocket:model-refresh", onRefresh);
    return () => window.removeEventListener("pocket:model-refresh", onRefresh);
  }, [agent.key, binding]);

  useEffect(() => {
    if (agent.isShell || !enabled) return;
    let alive = true;
    const force = rev > 0;
    const peers = collectPeerModels(agent);
    void fetchAgentModelsWithFallback(agent, peers, {
      force,
      hasReasoningEvents,
      onUpdate: (res) => { if (alive) setFetched({ key: binding, res }); },
    }).then((res) => { if (alive) setFetched({ key: binding, res }); });
    return () => { alive = false; };
  }, [binding, agent.key, agent.deviceId, agent.harness, agent.model, agent.thinkingLevel, agent.sessionKey, agent.source, agent.isShell, enabled, hasReasoningEvents, rev]);

  const refresh = useCallback((refreshOpts?: { keepOverride?: boolean }) => {
    invalidateModelCatalogCache(agent.key);
    if (!refreshOpts?.keepOverride) setOverride((prev) => (prev?.key === binding ? null : prev));
    setRev((n) => n + 1);
  }, [agent.key, binding]);

  const syncFetched = useCallback((res: AgentModelsResult) => {
    const normalized = normalizeAgentModelsResult(res, agent);
    setFetched({ key: binding, res: normalized });
    modelsCache.set(agent.key, {
      at: Date.now(),
      ttl: normalized.models.length > 0 ? CACHE_TTL_MS : TRANSIENT_FALLBACK_TTL_MS,
      binding,
      res: normalized,
    });
  }, [binding, agent]);

  const applyOverride = useCallback(
    (patch: { currentModel?: string; currentThinking?: string; modelRoles?: Record<string, string> }) => {
      patchCachedAgentModelMeta(agent.key, patch, binding);
      setOverride((prev) => {
        const sameKey = prev?.key === binding;
        const nextModel = patch.currentModel ? stripModelEffortSuffix(patch.currentModel) : sameKey ? prev.currentModel : undefined;
        const explicitThinking = patch.currentThinking?.trim().toLowerCase() || undefined;
        const nextThinking = explicitThinking ? explicitThinking : patch.currentModel ? undefined : sameKey ? prev.currentThinking : undefined;
        const nextFallbackCandidate = explicitThinking ? undefined : patch.currentModel
          ? sameKey ? (prev.currentThinking ?? prev.fallbackThinkingCandidate) : undefined
          : sameKey ? prev.fallbackThinkingCandidate : undefined;
        return {
          key: binding,
          baseModel: agent.model,
          baseThinking: agent.thinkingLevel,
          currentModel: nextModel,
          currentThinking: nextThinking,
          fallbackThinkingCandidate: nextFallbackCandidate === "persistent" ? undefined : nextFallbackCandidate,
          modelRoles: patch.modelRoles ? { ...(sameKey ? prev.modelRoles : undefined), ...patch.modelRoles } : sameKey ? prev.modelRoles : undefined,
          expiresAt: Date.now() + MODEL_OVERRIDE_TTL_MS,
        };
      });
    },
    [binding, agent.key, agent.model, agent.thinkingLevel],
  );

  const clearOverride = useCallback(() => {
    invalidateModelCatalogCache(agent.key);
    setOverride((prev) => (prev?.key === binding ? null : prev));
    setRev((n) => n + 1);
  }, [agent.key, binding]);

  const activeFetched = fetched?.key === binding ? fetched.res : null;
  const activeOverride = override?.key === binding ? override : null;

  return computeAutoAgentModelMeta(agent, {
    fetched: activeFetched,
    override: activeOverride,
    hasReasoningEvents,
    thinkingLevel,
    transcriptTurnModel,
    refresh,
    applyOverride,
    clearOverride,
    syncFetched,
  });
}
