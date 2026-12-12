import {
  normalizeSwitchHarness,
  resolveThinkingLevelsForModel,
  sameModelId,
  stripModelEffortSuffix,
  type Agent,
  type AgentModelsResult,
} from "@herdr-pocket/protocol";

export interface MobileModelSwitchGuard {
  key: string;
  baseModel?: string;
  baseThinking?: string;
  requestedModel?: string;
  requestedThinking?: string;
  currentModel?: string;
  currentThinking?: string;
}

function mobileModelLeafId(id: string): string {
  const clean = stripModelEffortSuffix(id);
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function mobileModelProviderPrefix(id: string | undefined): string | undefined {
  if (!id) return undefined;
  const clean = stripModelEffortSuffix(id);
  const idx = clean.lastIndexOf("/");
  return idx > 0 ? clean.slice(0, idx).toLowerCase() : undefined;
}

function isSameMobileModelLeaf(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const la = mobileModelLeafId(a).toLowerCase();
  const lb = mobileModelLeafId(b).toLowerCase();
  return Boolean(la) && la === lb;
}

export function isEquivalentMobileModel(a: string | undefined, b: string | undefined, exact = false): boolean {
  if (!a || !b) return false;
  if (exact) return sameModelId(a, b);
  const ca = stripModelEffortSuffix(a).toLowerCase();
  const cb = stripModelEffortSuffix(b).toLowerCase();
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
): MobileModelSwitchGuard | null {
  if (!prev || prev.key !== agent.key) return null;

  let nextBaseModel = prev.baseModel;
  let nextRequestedModel = prev.requestedModel;
  let nextCurrentModel = prev.currentModel;
  let nextBaseThinking = prev.baseThinking;
  let nextRequestedThinking = prev.requestedThinking;
  let nextCurrentThinking = prev.currentThinking;
  let modelExternallyChanged = false;

  const exact = normalizeSwitchHarness(agent.harness) === "codex";
  const incomingModel = agent.model?.trim() || undefined;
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
        // while advancing baseModel so a subsequent genuine terminal switch back is never ignored.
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
  };
}

export function mergeFetchedModelDataWithGuard(
  cur: AgentModelsResult | null,
  res: AgentModelsResult,
  guard: MobileModelSwitchGuard | null,
  harness: string,
  hasReasoningEvents: boolean,
): AgentModelsResult {
  // Codex catalogs may include both a bare model and its qualified sibling.
  // Keep an observed switch only while the old snapshot is being replayed.
  if (normalizeSwitchHarness(harness) === "codex") {
    if (!guard) return res;
    const staleModel =
      guard.currentModel &&
      !sameModelId(res.currentModel, guard.currentModel) &&
      (!res.currentModel || sameModelId(res.currentModel, guard.baseModel));
    if (staleModel && cur && sameModelId(cur.currentModel, guard.currentModel)) return cur;
    if (
      guard.currentThinking &&
      sameModelId(res.currentModel, guard.currentModel ?? guard.baseModel) &&
      (!res.currentThinking || res.currentThinking === guard.baseThinking)
    ) {
      return { ...res, currentThinking: guard.currentThinking };
    }
    return res;
  }
  const prevModel = cur?.currentModel;
  let nextModel: string | undefined;
  let nextThinking: string | undefined = res.currentThinking;

  if (guard) {
    const targetModel = guard.requestedModel ?? guard.currentModel;
    const targetThinking = guard.requestedThinking ?? guard.currentThinking;
    const reconciled = reconcileMobilePostSwitchModel({
      observedModel: res.currentModel,
      observedThinking: res.currentThinking,
      requestedModel: targetModel,
      requestedThinking: targetThinking,
      previousModel: guard.baseModel,
      previousThinking: guard.baseThinking,
    });
    nextModel = reconciled.isStaleModel
      ? (guard.currentModel ?? prevModel)
      : preserveMobileProviderQualifiedModel(reconciled.currentModel, guard.currentModel ?? prevModel);
    if (reconciled.isStaleThinking) {
      nextThinking = guard.currentThinking;
    } else if (!reconciled.currentThinking && guard.currentThinking) {
      nextThinking = guard.currentThinking;
    } else {
      nextThinking = reconciled.currentThinking;
    }
  } else {
    nextModel = preserveMobileProviderQualifiedModel(res.currentModel, prevModel);
  }

  if (nextModel === res.currentModel && nextThinking === res.currentThinking) {
    return res;
  }

  const nextLevels =
    nextModel && nextModel !== res.currentModel
      ? resolveThinkingLevelsForModel(
          {
            ...res,
            harness: res.harness || harness,
            models: Array.isArray(res.models) ? res.models : [],
            hasReasoningEvents,
          },
          nextModel,
        )
      : res.thinkingLevels;

  return {
    ...res,
    ...(nextModel ? { currentModel: nextModel } : {}),
    ...(nextThinking !== undefined ? { currentThinking: nextThinking } : { currentThinking: undefined }),
    ...(nextLevels !== res.thinkingLevels
      ? {
          thinkingLevels: nextLevels && nextLevels.length > 0 ? nextLevels : undefined,
          canSwitchThinking: Boolean(nextLevels && nextLevels.length > 0) ? res.canSwitch : false,
        }
      : {}),
  };
}
