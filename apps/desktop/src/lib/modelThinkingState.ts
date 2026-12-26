/**
 * Cohesive pure state helpers for desktop model & thinking-effort synchronization.
 * Keeps UI components and `modelCatalogClient` honest about unset/default effort,
 * model-ID equivalence, override preservation on background refresh, and dropdown priority.
 */
import {
  clampThinkingLevel,
  formatEffortLabel,
  inferAgentModelAndThinking,
  normalizeSwitchHarness,
  sameModelId,
  sanitizePlausibleModelId,
  stripModelEffortSuffix,
  type AgentModelsResult,
} from "@herdr-pocket/protocol";
import { areEquivalentModelIds } from "./modelSwitchStatus";

export const UNSET_EFFORT_TITLE = "默认（未指定）";

/**
 * Harness-aware model equivalence: Codex keeps strict `sameModelId` semantics
 * (bare vs provider-qualified are distinct), while non-Codex harnesses equate
 * `provider/leaf` <-> `leaf` and numeric dot/hyphen versions (`5.6` <-> `5-6`).
 */
export function areEquivalentModelIdsForHarness(
  a: string | null | undefined,
  b: string | null | undefined,
  isCodex: boolean,
): boolean {
  if (!a?.trim() || !b?.trim()) return false;
  return isCodex ? sameModelId(a, b) : areEquivalentModelIds(a, b);
}

export interface EffortSliderPresentation {
  stepLevels: string[];
  hasPersistent: boolean;
  normCurrent: string;
  isPersistent: boolean;
  isUnset: boolean;
  rawActiveIdx: number;
  displayIdx: number;
  activeLvl: string;
  titleText: string;
  ariaValuenow: number | undefined;
  showFill: boolean;
  showThumb: boolean;
  insetPx: number;
  thumbLeftCss: string;
  fillWidthCss: string;
}

/**
 * Computes honest presentation state for `EffortSliderControl`.
 * When `currentLevel` is empty/unknown (not matching any stop and not `persistent`),
 * NEVER fabricates the middle stop as active: hides fill/thumb/active-stop and labels it unset.
 */
export function resolveEffortSliderPresentation(opts: {
  levels: readonly string[];
  currentLevel?: string;
  draggingIdx: number | null;
  compact?: boolean;
}): EffortSliderPresentation {
  const stepLevels = opts.levels.filter((l) => l.toLowerCase() !== "persistent");
  const hasPersistent = opts.levels.some((l) => l.toLowerCase() === "persistent");
  const normCurrent = (opts.currentLevel || "").trim().toLowerCase();
  const isPersistent = hasPersistent && normCurrent === "persistent" && opts.draggingIdx === null;
  const rawActiveIdx = stepLevels.findIndex((l) => l.toLowerCase() === normCurrent);
  const isUnset = !isPersistent && rawActiveIdx === -1 && opts.draggingIdx === null;
  const displayIdx = opts.draggingIdx !== null ? opts.draggingIdx : rawActiveIdx;
  const activeLvl = isPersistent
    ? "persistent"
    : displayIdx >= 0
      ? (stepLevels[displayIdx] ?? "")
      : "";
  const titleText = isUnset
    ? UNSET_EFFORT_TITLE
    : activeLvl
      ? formatEffortLabel(activeLvl, true)
      : UNSET_EFFORT_TITLE;

  const stepCount = stepLevels.length;
  const insetPx = opts.compact ? 14 : 16;
  const showFill = !isPersistent && displayIdx >= 0 && stepCount > 0;
  const showThumb = showFill;
  const thumbRatio =
    displayIdx < 0 ? 0 : stepCount <= 1 ? 0.5 : displayIdx / (stepCount - 1);
  const thumbLeftCss = `calc(${insetPx}px + (100% - ${insetPx * 2}px) * ${thumbRatio})`;
  const fillWidthCss = showFill
    ? `min(100%, calc(${insetPx}px + (100% - ${insetPx * 2}px) * ${thumbRatio} + ${insetPx}px))`
    : "0%";

  return {
    stepLevels,
    hasPersistent,
    normCurrent,
    isPersistent,
    isUnset,
    rawActiveIdx,
    displayIdx,
    activeLvl,
    titleText,
    ariaValuenow: displayIdx >= 0 ? displayIdx : undefined,
    showFill,
    showThumb,
    insetPx,
    thumbLeftCss,
    fillWidthCss,
  };
}

/**
 * Never suppresses an explicit effort click when the current thinking level is
 * unknown/unset (`normCurrent === ""`) or when `allowReselect` is enabled to re-sync.
 */
export function shouldSuppressEffortClick(
  chosen: string | undefined,
  normCurrent: string,
  allowReselect = false,
): boolean {
  const clean = (chosen ?? "").trim().toLowerCase();
  if (!clean) return true;
  if (allowReselect || !normCurrent.trim()) return false;
  return clean === normCurrent.trim().toLowerCase();
}

export function resolveDropdownThinkingLevelsInputThinking(opts: {
  dataLoaded: boolean;
  data: AgentModelsResult;
  currentModel?: string;
  currentThinkingHint?: string;
  isCodex: boolean;
}): string | undefined {
  if (!areEquivalentModelIdsForHarness(opts.currentModel, opts.data.currentModel, opts.isCodex)) {
    return opts.data.currentThinking;
  }
  return opts.dataLoaded
    ? opts.data.currentThinking || opts.currentThinkingHint
    : opts.currentThinkingHint || opts.data.currentThinking;
}

/**
 * Resolves the honest live thinking level displayed inside `ModelSwitchDropdown`.
 * Freshly loaded `data.currentThinking` matching `currentModel` takes precedence over
 * stale `currentThinkingHint`, and remembered effort preferences are NEVER injected as live state.
 */
export function resolveDropdownCurrentThinking(opts: {
  dataLoaded: boolean;
  data?: AgentModelsResult | null;
  currentModel?: string;
  currentThinkingHint?: string;
  thinkingLevels: readonly string[];
  inferredThinking?: string;
  isCodex: boolean;
}): string {
  if (opts.thinkingLevels.length === 0) return "";
  const fetchedThinking =
    opts.data && areEquivalentModelIdsForHarness(opts.data.currentModel, opts.currentModel, opts.isCodex)
      ? opts.data.currentThinking
      : undefined;
  const candidate = opts.dataLoaded
    ? fetchedThinking || opts.currentThinkingHint || opts.inferredThinking
    : opts.currentThinkingHint || fetchedThinking || opts.inferredThinking;
  return (clampThinkingLevel(opts.thinkingLevels, candidate) ?? "").toLowerCase();
}

export interface ModelMetaOverrideState {
  key: string;
  baseModel?: string;
  baseThinking?: string;
  currentModel?: string;
  currentThinking?: string;
  fallbackThinkingCandidate?: string;
  modelRoles?: Record<string, string>;
  expiresAt?: number;
}

export interface ModelMetaOverridePatch {
  currentModel?: string;
  currentThinking?: string;
  modelRoles?: Record<string, string>;
}

/**
 * Extracts a safe override patch from a freshly loaded `AgentModelsResult`
 * so `ModelSwitchDropdown`'s `onLoaded` forwards `currentModel`, `currentThinking`, and `modelRoles`.
 */
export function buildLoadedModelMetaPatch(res: AgentModelsResult): ModelMetaOverridePatch | null {
  const currentModel = sanitizePlausibleModelId(res.currentModel);
  const currentThinking = res.currentThinking?.trim().toLowerCase() || undefined;
  const modelRoles = res.modelRoles;
  if (!currentModel && !currentThinking && !modelRoles) return null;
  return {
    ...(currentModel ? { currentModel } : {}),
    ...(currentThinking ? { currentThinking } : {}),
    ...(modelRoles ? { modelRoles } : {}),
  };
}

/**
 * Merges a confirmed/loaded patch into the active `useAutoAgentModelMeta` override
 * without wiping a confirmed `currentThinking` when a subsequent patch reports the same model
 * without an explicit effort field.
 */
export function mergeModelMetaOverride(
  prev: ModelMetaOverrideState | null,
  patch: ModelMetaOverridePatch,
  ctx: {
    binding: string;
    harness?: string;
    baseModel?: string;
    baseThinking?: string;
    expiresAt: number;
  },
): ModelMetaOverrideState {
  const sameKey = prev?.key === ctx.binding;
  const isCodex = normalizeSwitchHarness(ctx.harness) === "codex";
  const nextModel = patch.currentModel
    ? stripModelEffortSuffix(patch.currentModel)
    : sameKey
      ? prev.currentModel
      : undefined;
  const explicitThinking = patch.currentThinking?.trim().toLowerCase() || undefined;
  const sameOverrideModel = Boolean(
    sameKey &&
      patch.currentModel &&
      prev.currentModel &&
      areEquivalentModelIdsForHarness(patch.currentModel, prev.currentModel, isCodex),
  );
  const nextThinking = explicitThinking
    ? explicitThinking
    : patch.currentModel && !sameOverrideModel
      ? undefined
      : sameKey
        ? prev.currentThinking
        : undefined;
  const nextFallbackCandidate = explicitThinking
    ? undefined
    : patch.currentModel && !sameOverrideModel
      ? sameKey
        ? prev.currentThinking ?? prev.fallbackThinkingCandidate
        : undefined
      : sameKey
        ? prev.fallbackThinkingCandidate
        : undefined;
  return {
    key: ctx.binding,
    baseModel: ctx.baseModel,
    baseThinking: ctx.baseThinking,
    currentModel: nextModel,
    currentThinking: nextThinking,
    fallbackThinkingCandidate: nextFallbackCandidate === "persistent" ? undefined : nextFallbackCandidate,
    modelRoles: patch.modelRoles
      ? { ...(sameKey ? prev.modelRoles : undefined), ...patch.modelRoles }
      : sameKey
        ? prev.modelRoles
        : undefined,
    expiresAt: ctx.expiresAt,
  };
}

/**
 * Resolves the Assistant composer's active thinking effort without fabricating `"medium"`.
 * Returns `""` when unset so the UI honestly displays `"默认"` / `"当前：跟随模型默认"`.
 */
export function resolveAssistantCurrentThinking(opts: {
  targetKind: "http" | "acp" | "none";
  thinkingLevels: readonly string[];
  httpEffort?: string;
  acpEffort?: string;
  acpHarnessId?: string;
  acpModelId?: string;
}): string {
  if (opts.thinkingLevels.length === 0 || opts.targetKind === "none") return "";
  if (opts.targetKind === "http") {
    const rawHttpEffort = opts.httpEffort?.trim();
    if (!rawHttpEffort) return "";
    return clampThinkingLevel(opts.thinkingLevels, rawHttpEffort) || rawHttpEffort;
  }
  const rawEffort = opts.acpEffort?.trim();
  const inferred =
    !rawEffort && opts.acpModelId
      ? inferAgentModelAndThinking(opts.acpHarnessId || "", opts.acpModelId).currentThinking
      : undefined;
  const candidate = rawEffort || inferred;
  if (!candidate) return "";
  return clampThinkingLevel(opts.thinkingLevels, candidate) || candidate;
}
