import {
  isPlausibleModelId,
  normalizeSwitchHarness,
  resolveThinkingLevelsForModel,
  sameModelId,
  sanitizePlausibleModelId,
  stripModelEffortSuffix,
  type Agent,
  type AgentModelsResult,
} from "@herdr-pocket/protocol";

/** Bounded TTL so a stale post-switch override can never lock out genuine terminal model updates. */
export const MOBILE_MODEL_SWITCH_GUARD_TTL_MS = 45_000;

export interface MobileModelSwitchGuard {
  key: string;
  baseModel?: string;
  baseThinking?: string;
  requestedModel?: string;
  requestedThinking?: string;
  currentModel?: string;
  currentThinking?: string;
  createdAt?: number;
}

export function isMobileSwitchGuardExpired(
  guard: MobileModelSwitchGuard | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (!guard || typeof guard.createdAt !== "number" || !Number.isFinite(guard.createdAt)) return false;
  return nowMs - guard.createdAt > MOBILE_MODEL_SWITCH_GUARD_TTL_MS;
}

const MOBILE_CONTEXT_BRACKET_RE = /\s*\[[0-9.]+[km]\]/gi;
const MOBILE_HYPHEN_EFFORT_RE = /-(off|none|auto|minimal|low|medium|high|xhigh|max|ultra|persistent)$/i;

function extractMobileHyphenEffort(raw: string): string | undefined {
  const clean = stripModelEffortSuffix(raw.replace(MOBILE_CONTEXT_BRACKET_RE, "")).trim().replace(MOBILE_CONTEXT_BRACKET_RE, "");
  return MOBILE_HYPHEN_EFFORT_RE.exec(clean)?.[1]?.toLowerCase();
}

function normalizeComparableMobileModel(id: string): string {
  const clean = stripModelEffortSuffix(id.replace(MOBILE_CONTEXT_BRACKET_RE, ""))
    .trim()
    .replace(MOBILE_CONTEXT_BRACKET_RE, "")
    .replace(MOBILE_HYPHEN_EFFORT_RE, "")
    .replace(/(?<=\d)\.(?=\d)/g, "-")
    .toLowerCase();
  return clean;
}

function mobileModelLeafId(id: string): string {
  const clean = normalizeComparableMobileModel(id);
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function mobileModelProviderPrefix(id: string | undefined): string | undefined {
  if (!id) return undefined;
  const clean = stripModelEffortSuffix(id.replace(MOBILE_CONTEXT_BRACKET_RE, "")).trim();
  const idx = clean.lastIndexOf("/");
  return idx > 0 ? clean.slice(0, idx).toLowerCase() : undefined;
}

function isSameMobileModelLeaf(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const la = mobileModelLeafId(a);
  const lb = mobileModelLeafId(b);
  return Boolean(la) && la === lb;
}

export function isEquivalentMobileModel(a: string | undefined, b: string | undefined, exact = false): boolean {
  if (!a || !b) return false;
  if (exact) return sameModelId(a, b);
  const effA = extractMobileHyphenEffort(a);
  const effB = extractMobileHyphenEffort(b);
  if (effA && effB && effA !== effB) return false;
  const ca = normalizeComparableMobileModel(a);
  const cb = normalizeComparableMobileModel(b);
  if (!ca || !cb) return false;
  if (ca === cb) return true;
  if (!isSameMobileModelLeaf(ca, cb)) return false;
  // Bare vs provider-qualified echoes refer to the same underlying model;
  // two distinct explicit providers (`provA/slug` vs `provB/slug`) do NOT.
  return !ca.includes("/") || !cb.includes("/");
}

export function preserveMobileProviderQualifiedModel(
  incoming: string | undefined,
  existing: string | undefined,
): string | undefined {
  if (!incoming) return existing;
  if (!existing) return incoming;
  if (!incoming.includes("/") && existing.includes("/") && isSameMobileModelLeaf(incoming, existing)) {
    return existing;
  }
  return incoming;
}

export function reconcileMobilePostSwitchModel(opts: {
  observedModel?: string;
  observedThinking?: string;
  requestedModel?: string;
  requestedThinking?: string;
  previousModel?: string;
  previousThinking?: string;
}): {
  currentModel?: string;
  currentThinking?: string;
  isStaleModel: boolean;
  isStaleThinking: boolean;
} {
  const { observedModel, observedThinking, requestedModel, requestedThinking, previousModel, previousThinking } =
    opts;
  const observedWasBare = Boolean(observedModel && !observedModel.includes("/"));
  let currentModel = preserveMobileProviderQualifiedModel(observedModel, requestedModel);
  let currentThinking = observedThinking?.trim() || undefined;
  let isStaleModel = false;
  let isStaleThinking = false;

  const reqClean = requestedModel ? stripModelEffortSuffix(requestedModel).toLowerCase() : "";
  const prevClean = previousModel ? stripModelEffortSuffix(previousModel).toLowerCase() : "";
  const curClean = currentModel ? stripModelEffortSuffix(currentModel).toLowerCase() : "";
  const reqProv = mobileModelProviderPrefix(requestedModel);
  const prevProv = mobileModelProviderPrefix(previousModel);

  const requestedDifferentLeaf = Boolean(
    requestedModel &&
      previousModel &&
      reqClean !== prevClean &&
      !isSameMobileModelLeaf(requestedModel, previousModel),
  );
  const isPureProviderSwitch = Boolean(
    reqProv && prevProv && reqProv !== prevProv && isSameMobileModelLeaf(requestedModel, previousModel),
  );
  const requestedDifferentModel = requestedDifferentLeaf || isPureProviderSwitch;

  const observedStillPreviousModel =
    Boolean(currentModel) &&
    ((requestedDifferentLeaf && (curClean === prevClean || isSameMobileModelLeaf(currentModel, previousModel))) ||
      (isPureProviderSwitch && curClean === prevClean));

  const stalePreviousThinking =
    Boolean(requestedThinking) &&
    Boolean(previousThinking) &&
    requestedThinking!.toLowerCase() !== previousThinking!.toLowerCase() &&
    currentThinking?.toLowerCase() === previousThinking!.toLowerCase();

  if (observedStillPreviousModel) {
    currentModel = undefined;
    isStaleModel = true;
    if (stalePreviousThinking) {
      currentThinking = undefined;
      isStaleThinking = true;
    }
  } else if ((!requestedDifferentModel || (isPureProviderSwitch && observedWasBare)) && stalePreviousThinking) {
    currentThinking = undefined;
    isStaleThinking = true;
  }

  return {
    ...(currentModel ? { currentModel } : {}),
    ...(currentThinking ? { currentThinking } : {}),
    isStaleModel,
    isStaleThinking,
  };
}

export function reconcileMobileGuardOnAgentUpdate(
  prev: MobileModelSwitchGuard | null,
  agent: Pick<Agent, "key" | "model" | "thinkingLevel" | "harness">,
  nowMs = Date.now(),
): MobileModelSwitchGuard | null {
  if (!prev || prev.key !== agent.key || isMobileSwitchGuardExpired(prev, nowMs)) return null;

  let nextBaseModel = prev.baseModel;
  let nextRequestedModel = prev.requestedModel;
  let nextCurrentModel = prev.currentModel;
  let nextBaseThinking = prev.baseThinking;
  let nextRequestedThinking = prev.requestedThinking;
  let nextCurrentThinking = prev.currentThinking;
  let modelExternallyChanged = false;

  const exact = normalizeSwitchHarness(agent.harness) === "codex";
  const incomingModel = sanitizePlausibleModelId(agent.model);
  if (incomingModel && prev.currentModel) {
    const reqProv = mobileModelProviderPrefix(prev.requestedModel ?? prev.currentModel);
    const baseProv = mobileModelProviderPrefix(prev.baseModel);
    const isPureProviderSwitch = Boolean(
      reqProv &&
        baseProv &&
        reqProv !== baseProv &&
        isSameMobileModelLeaf(prev.requestedModel ?? prev.currentModel, prev.baseModel),
    );
    const incomingStillBase = Boolean(
      prev.baseModel &&
        (isPureProviderSwitch
          ? stripModelEffortSuffix(incomingModel).toLowerCase() ===
            stripModelEffortSuffix(prev.baseModel).toLowerCase()
          : isEquivalentMobileModel(incomingModel, prev.baseModel, exact)),
    );
    if (!incomingStillBase) {
      const bareMatchesQualifiedTarget =
        !exact &&
        !incomingModel.includes("/") &&
        prev.currentModel.includes("/") &&
        isSameMobileModelLeaf(incomingModel, prev.currentModel);
      if (bareMatchesQualifiedTarget) {
        // Host confirmed the leaf model without provider prefix: preserve provider-qualified override
        // while advancing baseModel and keeping the original createdAt TTL so it cannot lock forever.
        nextBaseModel = incomingModel;
        nextRequestedModel = undefined;
      } else {
        const matchesTarget = isEquivalentMobileModel(incomingModel, prev.currentModel, exact);
        if (!matchesTarget) modelExternallyChanged = true;
        nextCurrentModel = undefined;
        nextRequestedModel = undefined;
      }
    }
  } else if (
    incomingModel &&
    !prev.currentModel &&
    prev.baseModel &&
    !isEquivalentMobileModel(incomingModel, prev.baseModel, exact)
  ) {
    modelExternallyChanged = true;
  }

  const incomingThinking = agent.thinkingLevel?.trim().toLowerCase() || undefined;
  const baseThinkingLow = prev.baseThinking?.trim().toLowerCase() || undefined;
  const reqThinkingLow = prev.requestedThinking?.trim().toLowerCase() || undefined;
  if (modelExternallyChanged) {
    nextCurrentThinking = undefined;
    nextRequestedThinking = undefined;
  } else if (incomingThinking && prev.currentThinking) {
    if (reqThinkingLow && incomingThinking === reqThinkingLow) {
      nextCurrentThinking = undefined;
      nextRequestedThinking = undefined;
      nextBaseThinking = agent.thinkingLevel;
    } else if (!baseThinkingLow || incomingThinking !== baseThinkingLow) {
      nextCurrentThinking = undefined;
      nextRequestedThinking = undefined;
    }
  }

  if (!nextCurrentModel && !nextCurrentThinking) return null;
  if (
    nextBaseModel === prev.baseModel &&
    nextRequestedModel === prev.requestedModel &&
    nextCurrentModel === prev.currentModel &&
    nextBaseThinking === prev.baseThinking &&
    nextRequestedThinking === prev.requestedThinking &&
    nextCurrentThinking === prev.currentThinking
  ) {
    return prev;
  }
  return {
    key: prev.key,
    baseModel: nextBaseModel,
    baseThinking: nextBaseThinking,
    requestedModel: nextRequestedModel,
    requestedThinking: nextRequestedThinking,
    currentModel: nextCurrentModel,
    currentThinking: nextCurrentThinking,
    ...(prev.createdAt !== undefined ? { createdAt: prev.createdAt } : {}),
  };
}

export function mergeFetchedModelDataWithGuard(
  cur: AgentModelsResult | null,
  res: AgentModelsResult,
  guard: MobileModelSwitchGuard | null,
  harness: string,
  hasReasoningEvents: boolean,
  nowMs = Date.now(),
): AgentModelsResult {
  const activeGuard = isMobileSwitchGuardExpired(guard, nowMs) ? null : guard;
  const rawModels = Array.isArray(res.models) ? res.models : [];
  const safeModels = rawModels.filter((m) => m && typeof m.id === "string" && isPlausibleModelId(m.id));
  const safeIncomingModel = sanitizePlausibleModelId(res.currentModel);
  const safeCurModel = sanitizePlausibleModelId(cur?.currentModel);
  const sanitizedRes: AgentModelsResult =
    safeModels.length !== rawModels.length || safeIncomingModel !== res.currentModel
      ? {
          ...res,
          models: safeModels,
          ...(safeIncomingModel ? { currentModel: safeIncomingModel } : { currentModel: undefined }),
        }
      : res;

  // Codex catalogs may include both a bare model and its qualified sibling.
  // Keep an observed switch only while the old snapshot is being replayed.
  if (normalizeSwitchHarness(harness) === "codex") {
    if (!sanitizedRes.currentModel && safeCurModel) {
      return {
        ...sanitizedRes,
        currentModel: safeCurModel,
        ...(sanitizedRes.currentThinking ? {} : cur?.currentThinking ? { currentThinking: cur.currentThinking } : {}),
      };
    }
    if (!activeGuard) return sanitizedRes;
    const staleModel =
      activeGuard.currentModel &&
      !sameModelId(sanitizedRes.currentModel, activeGuard.currentModel) &&
      (!sanitizedRes.currentModel || sameModelId(sanitizedRes.currentModel, activeGuard.baseModel));
    if (staleModel && cur && sameModelId(cur.currentModel, activeGuard.currentModel)) return cur;
    if (
      activeGuard.currentThinking &&
      sameModelId(sanitizedRes.currentModel, activeGuard.currentModel ?? activeGuard.baseModel) &&
      (!sanitizedRes.currentThinking || sanitizedRes.currentThinking === activeGuard.baseThinking)
    ) {
      return { ...sanitizedRes, currentThinking: activeGuard.currentThinking };
    }
    return sanitizedRes;
  }
  const prevModel = safeCurModel;
  let nextModel: string | undefined;
  let nextThinking: string | undefined = sanitizedRes.currentThinking;

  if (activeGuard) {
    const targetModel = activeGuard.requestedModel ?? activeGuard.currentModel;
    const targetThinking = activeGuard.requestedThinking ?? activeGuard.currentThinking;
    const reconciled = reconcileMobilePostSwitchModel({
      observedModel: sanitizedRes.currentModel,
      observedThinking: sanitizedRes.currentThinking,
      requestedModel: targetModel,
      requestedThinking: targetThinking,
      previousModel: activeGuard.baseModel,
      previousThinking: activeGuard.baseThinking,
    });
    nextModel = reconciled.isStaleModel
      ? (activeGuard.currentModel ?? prevModel)
      : preserveMobileProviderQualifiedModel(reconciled.currentModel, activeGuard.currentModel ?? prevModel);
    if (reconciled.isStaleThinking) {
      nextThinking = activeGuard.currentThinking;
    } else if (!reconciled.currentThinking && activeGuard.currentThinking) {
      nextThinking = activeGuard.currentThinking;
    } else {
      nextThinking = reconciled.currentThinking;
    }
  } else {
    nextModel = preserveMobileProviderQualifiedModel(sanitizedRes.currentModel, prevModel);
  }

  if (nextModel === sanitizedRes.currentModel && nextThinking === sanitizedRes.currentThinking) {
    return sanitizedRes;
  }

  const nextLevels =
    nextModel && nextModel !== sanitizedRes.currentModel
      ? resolveThinkingLevelsForModel(
          {
            ...sanitizedRes,
            harness: sanitizedRes.harness || harness,
            models: safeModels,
            hasReasoningEvents,
          },
          nextModel,
        )
      : sanitizedRes.thinkingLevels;

  return {
    ...sanitizedRes,
    ...(nextModel ? { currentModel: nextModel } : {}),
    ...(nextThinking !== undefined ? { currentThinking: nextThinking } : { currentThinking: undefined }),
    ...(nextLevels !== sanitizedRes.thinkingLevels
      ? {
          thinkingLevels: nextLevels && nextLevels.length > 0 ? nextLevels : undefined,
          canSwitchThinking: Boolean(nextLevels && nextLevels.length > 0) ? sanitizedRes.canSwitch : false,
        }
      : {}),
  };
}
