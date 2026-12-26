import { setTimeout as wait } from "node:timers/promises";
import {
  extractModelExplicitEffort,
  isModelSelectionCurrent,
  isPlausibleModelId,
  normalizeSwitchHarness,
  sameModelId,
  sanitizePlausibleModelId,
  stripModelEffortSuffix,
  type Agent, type AgentModelsResult,
} from "@herdr-pocket/protocol";

export const binding = (a: Agent) =>
  JSON.stringify([a.key, a.harness, a.programPid, a.sessionKey, a.sessionClearedAt, a.isShell, a.exitedToShell]);

type Selection = { currentModel?: string; currentThinking?: string };
/** Preserve historical metadata for display without upgrading it into queue
 * evidence. A provider qualifier or effort absent from this exact sample must
 * not be silently borrowed from the previous agent projection. */
export function projectModelReadback(result: AgentModelsResult, active: Agent, observed: Selection): AgentModelsResult {
  const isCodex = normalizeSwitchHarness(active.harness || result.harness) === "codex";
  const fresh = Boolean(
    observed.currentModel &&
      active.model &&
      (isCodex ? sameModelId(active.model, observed.currentModel) : isSameRawModel(active.model, observed.currentModel)),
  );
  const rest = result.models.filter(m => m.id !== active.model)
    .map(m => m.source === "current" ? { ...m, source: "catalog" as const } : m);
  const current = active.model ? result.models.find(m => m.id === active.model) ?? { id: active.model, label: active.model } : undefined;
  const resultMatchesActive = Boolean(
    !result.currentModel || !active.model || isSameRawModel(active.model, result.currentModel),
  );
  const currentThinking = isCodex
    ? (fresh ? observed.currentThinking : active.thinkingLevel)
    : fresh
      ? (observed.currentThinking ?? active.thinkingLevel ?? (resultMatchesActive ? result.currentThinking : undefined))
      : (active.thinkingLevel ?? (resultMatchesActive ? result.currentThinking : undefined));
  return {
    ...result, stale: !fresh, pending: !fresh && result.canSwitch,
    currentModel: active.model, currentThinking,
    models: current ? [{ ...current, source: "current" as const }, ...rest] : rest,
  };
}

type RecordEntry = {
  identity: string;
  rawModel?: string;
  rawThinking?: string;
  lastRawModel?: string;
  lastRawThinking?: string;
  rawModelAtObserve?: string;
  rawThinkingAtObserve?: string;
  screen: Selection;
  generation: symbol;
};

function normalizeVersionSeparators(id: string): string {
  return id.replace(/(?<=\d)\.(?=\d)/g, "-");
}

function modelLeafId(id: string): string {
  const clean = stripModelEffortSuffix(id);
  const idx = clean.lastIndexOf("/");
  return normalizeVersionSeparators(idx >= 0 ? clean.slice(idx + 1) : clean);
}

function modelProviderPrefix(id: string | undefined): string | undefined {
  if (!id) return undefined;
  const clean = stripModelEffortSuffix(id);
  const idx = clean.lastIndexOf("/");
  return idx > 0 ? clean.slice(0, idx).toLowerCase() : undefined;
}

export function isSameRawModel(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const ca = normalizeVersionSeparators(stripModelEffortSuffix(a).toLowerCase());
  const cb = normalizeVersionSeparators(stripModelEffortSuffix(b).toLowerCase());
  if (!ca || !cb) return false;
  if (ca === cb) return true;
  if (!sameModelLeaf(ca, cb)) return false;
  // Bare vs provider-qualified echoes refer to the same underlying model;
  // two distinct explicit providers (`provA/slug` vs `provB/slug`) do NOT.
  return !ca.includes("/") || !cb.includes("/");
}

export function sameModelLeaf(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const la = modelLeafId(a).toLowerCase();
  const lb = modelLeafId(b).toLowerCase();
  return Boolean(la) && la === lb;
}

/**
 * Keeps an already-known provider-qualified model ID (`provider/slug`) when a catalog-less
 * terminal status scan observes only the bare leaf slug (`slug`), preventing background
 * scans from stripping the provider prefix, clearing `currentThinking`, or triggering a
 * `provider/slug <-> slug` publish loop.
 */
export function preserveProviderQualifiedModel(
  incoming: string | undefined,
  existing: string | undefined,
): string | undefined {
  if (!incoming) return existing;
  if (!existing) return incoming;
  if (!incoming.includes("/") && existing.includes("/") && sameModelLeaf(incoming, existing)) {
    return existing;
  }
  return incoming;
}

/**
 * Reconciles an immediate post-switch terminal footer observation right after `agent.setModel`
 * submits a switch command:
 * 1. Retains an already established provider, never inventing one from a requested switch.
 * 2. Drops a stale observation that still echoes the pre-switch model/thinking before the TUI
 *    finishes repainting so `agent.setModel` does not flash back to the previous model.
 */
export function reconcilePostSwitchObservedModel(opts: {
  observed: Selection;
  requestedModel?: string;
  requestedThinking?: string;
  previousModel?: string;
  previousThinking?: string;
  exactProvider?: boolean;
}): Selection {
  const { observed, requestedModel, requestedThinking, previousModel, previousThinking } = opts;
  const observedWasBare = Boolean(observed.currentModel && !observed.currentModel.includes("/"));
  if (observedWasBare && requestedModel?.includes("/") && !sameModelId(requestedModel, previousModel)) return {};
  if (opts.exactProvider && (!observed.currentModel ||
      (observedWasBare && requestedModel && requestedModel !== previousModel && sameModelLeaf(previousModel, requestedModel)))) {
    return {};
  }
  let currentModel = observed.currentModel && preserveProviderQualifiedModel(observed.currentModel, requestedModel ?? previousModel);
  let currentThinking = observed.currentThinking;

  const reqClean = requestedModel ? stripModelEffortSuffix(requestedModel).toLowerCase() : "";
  const prevClean = previousModel ? stripModelEffortSuffix(previousModel).toLowerCase() : "";
  const curClean = currentModel ? stripModelEffortSuffix(currentModel).toLowerCase() : "";
  const reqProv = modelProviderPrefix(requestedModel);
  const prevProv = modelProviderPrefix(previousModel);

  const requestedDifferentLeaf = Boolean(
    requestedModel && previousModel && reqClean !== prevClean && !sameModelLeaf(requestedModel, previousModel),
  );
  const isPureProviderSwitch = Boolean(
    reqProv && prevProv && reqProv !== prevProv && sameModelLeaf(requestedModel, previousModel),
  );
  const requestedDifferentModel = requestedDifferentLeaf || isPureProviderSwitch;

  const observedStillPreviousModel =
    Boolean(currentModel) &&
    ((requestedDifferentLeaf && (curClean === prevClean || sameModelLeaf(currentModel, previousModel))) ||
      (isPureProviderSwitch && curClean === prevClean));

  const stalePreviousThinking =
    Boolean(requestedThinking) &&
    Boolean(previousThinking) &&
    requestedThinking!.toLowerCase() !== previousThinking!.toLowerCase() &&
    currentThinking?.toLowerCase() === previousThinking!.toLowerCase();

  if (observedStillPreviousModel) {
    currentModel = undefined;
    if (stalePreviousThinking) {
      currentThinking = undefined;
    }
  } else if ((!requestedDifferentModel || (isPureProviderSwitch && observedWasBare)) && stalePreviousThinking) {
    currentThinking = undefined;
  }

  return {
    ...(currentModel ? { currentModel } : {}),
    ...(currentThinking ? { currentThinking } : {}),
  };
}

// A submit can precede several terminal paints. Bound retries independently of the
// request clock and never combine partial fields from different observations.
const MODEL_REPAINT_ATTEMPTS = 5;
const MODEL_REPAINT_MS = 40; // Match the Codex footer sampling cadence.
export async function readSwitchReceipt(
  request: { modelId?: string; thinkingLevel?: string },
  read: () => Promise<Selection>,
  pause: () => Promise<void> = () => wait(MODEL_REPAINT_MS),
): Promise<Selection | undefined> {
  for (let attempt = 0; attempt < MODEL_REPAINT_ATTEMPTS; attempt++) {
    if (attempt) await pause();
    const sample = await read();
    if (isModelSelectionCurrent(request, sample)) return sample;
  }
  return undefined;
}

/** Raw session metadata is the baseline. Only observations, never requested commands, override it. */
export class ObservedModels {
  private records = new Map<string, RecordEntry>();

  prune(keys: Set<string>) {
    for (const k of this.records.keys()) if (!keys.has(k)) this.records.delete(k);
  }

  private record(a: Agent) {
    const r = this.records.get(a.key);
    return r?.identity === binding(a) ? r : undefined;
  }

  version(a: Agent) {
    return this.record(a)?.generation;
  }
  selection(a: Agent) {
    return this.record(a)?.screen;
  }
  invalidate(a: Agent) {
    const r = this.record(a);
    if (r) r.generation = Symbol();
  }

  observe(a: Agent, value: Selection, expected = this.version(a)): boolean {
    const r = this.record(a);
    if (!r || r.generation !== expected) return false;
    if (value.currentModel !== undefined && !isPlausibleModelId(value.currentModel)) {
      return false;
    }
    const prevModel = sanitizePlausibleModelId(r.screen.currentModel);
    const prevThinking = r.screen.currentThinking;
    const safeBaseline = sanitizePlausibleModelId(r.rawModel) ?? sanitizePlausibleModelId(r.lastRawModel);
    const incomingModel = value.currentModel
      ? preserveProviderQualifiedModel(
          preserveProviderQualifiedModel(value.currentModel.trim(), prevModel),
          safeBaseline,
        )
      : undefined;
    const model = incomingModel ?? prevModel;
    const modelChanged = Boolean(incomingModel && (!prevModel || !isSameRawModel(incomingModel, prevModel)));
    const thinking = value.currentThinking ?? (modelChanged ? undefined : prevThinking);
    if (model === prevModel && thinking === prevThinking) return false;
    r.screen = { currentModel: model, currentThinking: thinking };
    if (model !== prevModel) r.rawModelAtObserve = r.lastRawModel;
    if (thinking !== prevThinking) r.rawThinkingAtObserve = r.lastRawThinking;
    r.generation = Symbol();
    return true;
  }

  /**
   * Reconciles a latched screen observation against an authoritative finalized assistant turn
   * model (e.g., transcript `PLANNER_RESPONSE` / `assistant_message.model`), clearing stale or
   * misaligned terminal scrapes while preserving provider-qualified prefixes when the leaf matches.
   */
  reconcileTurnModel(a: Agent, turnModel: string | undefined): boolean {
    const safeTurn = sanitizePlausibleModelId(turnModel);
    if (!safeTurn) return false;
    const r = this.record(a);
    if (!r) return false;
    const screenModel = r.screen.currentModel;
    const rawSafe = sanitizePlausibleModelId(a.model);
    if (screenModel) {
      if (isSameRawModel(safeTurn, screenModel)) return false;
      r.screen = {};
      r.rawModelAtObserve = undefined;
      r.rawThinkingAtObserve = undefined;
      if (!rawSafe || !isSameRawModel(safeTurn, rawSafe)) {
        const explicitEff = extractModelExplicitEffort(safeTurn);
        r.screen = {
          currentModel: safeTurn,
          ...(explicitEff ? { currentThinking: explicitEff } : {}),
        };
        r.rawModelAtObserve = r.lastRawModel;
        if (explicitEff) r.rawThinkingAtObserve = r.lastRawThinking;
      }
      r.generation = Symbol();
      return true;
    }
    if (a.model && !rawSafe) {
      const explicitEff = extractModelExplicitEffort(safeTurn);
      r.screen = {
        currentModel: safeTurn,
        ...(explicitEff ? { currentThinking: explicitEff } : {}),
      };
      r.rawModelAtObserve = r.lastRawModel;
      if (explicitEff) r.rawThinkingAtObserve = r.lastRawThinking;
      r.generation = Symbol();
      return true;
    }
    return false;
  }

  project(a: Agent): Agent {
    const identity = binding(a);
    let r = this.record(a);
    if (!r) {
      r = { identity, screen: {}, generation: Symbol() };
      this.records.set(a.key, r);
    }
    if (r.screen.currentModel && !isPlausibleModelId(r.screen.currentModel)) {
      r.screen = {};
      r.rawModelAtObserve = undefined;
      r.rawThinkingAtObserve = undefined;
    }
    const rawModel = sanitizePlausibleModelId(a.model);
    const rawModelChanged = r.rawModel !== rawModel;
    const rawThinkingChanged = r.rawThinking !== a.thinkingLevel;
    if (rawModelChanged || rawThinkingChanged) r.generation = Symbol();
    if (rawModel) {
      const screenModel = r.screen.currentModel;
      if (screenModel) {
        if (rawModel === screenModel) {
          r.rawModelAtObserve = undefined;
        } else {
          const sameBareToQualified =
            !rawModel.includes("/") && screenModel.includes("/") && sameModelLeaf(rawModel, screenModel);
          const sameQualifiedToBare =
            rawModel.includes("/") && !screenModel.includes("/") && sameModelLeaf(rawModel, screenModel);
          const sameNormalizedModel =
            normalizeVersionSeparators(stripModelEffortSuffix(rawModel).toLowerCase()) ===
            normalizeVersionSeparators(stripModelEffortSuffix(screenModel).toLowerCase());
          if (sameBareToQualified || sameNormalizedModel) {
            // Keep provider-qualified screen model when raw metadata reports bare leaf or :effort variant.
            r.rawModelAtObserve = undefined;
          } else if (sameQualifiedToBare) {
            r.screen = { ...r.screen, currentModel: rawModel };
            r.rawModelAtObserve = undefined;
          } else if (
            rawModelChanged &&
            r.lastRawModel !== undefined &&
            !isSameRawModel(rawModel, r.lastRawModel) &&
            !isSameRawModel(rawModel, r.rawModelAtObserve)
          ) {
            // Genuine new raw model replaces prior screen observation; initial undefined -> rawModel catch-up
            // and late echoes of prior rawModel do not wipe an already-observed screen model.
            r.screen = {};
            r.rawModelAtObserve = undefined;
            r.rawThinkingAtObserve = undefined;
          }
        }
      }
    }
    if (
      rawThinkingChanged &&
      a.thinkingLevel &&
      a.thinkingLevel.toLowerCase() !== r.lastRawThinking?.toLowerCase() &&
      a.thinkingLevel.toLowerCase() !== r.rawThinkingAtObserve?.toLowerCase()
    ) {
      delete r.screen.currentThinking;
      r.rawThinkingAtObserve = undefined;
    }
    r.rawModel = rawModel;
    r.rawThinking = a.thinkingLevel;
    if (rawModel) r.lastRawModel = rawModel;
    if (a.thinkingLevel) r.lastRawThinking = a.thinkingLevel;
    const changedCodexModel = r.screen.currentModel && normalizeSwitchHarness(a.harness) === "codex" &&
      !sameModelId(r.screen.currentModel, rawModel);
    const effectiveModel = r.screen.currentModel ?? rawModel;
    return {
      ...a,
      model: effectiveModel,
      ...(r.screen.currentThinking || changedCodexModel ? { thinkingLevel: r.screen.currentThinking } : {}),
    };
  }
}
