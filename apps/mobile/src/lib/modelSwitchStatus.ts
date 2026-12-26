/**
 * Honest model-switch verification classification, friendly error mapping,
 * per-model remembered reasoning effort, and short-TTL catalog cache for Mobile.
 *
 * Reads top-level `agent.setModel` verification fields (`status`, `appliedModel`,
 * `appliedEffort`, `reason`, `fallbackFrom`) while remaining backwards-compatible
 * with legacy (`application`, `currentModel`, `currentThinking`, `note`) replies.
 */
import {
  formatEffortLabel, isModelSelectionCurrent, isModelSwitchConfirmed, modelErrorText,
  sanitizePlausibleModelId, stripModelEffortSuffix,
  type AgentModelsResult, type RpcResult,
} from "@herdr-pocket/protocol";

export type ModelSwitchVerificationStatus =
  | "confirmed" | "fallback" | "dispatched_unconfirmed" | "rejected" | "failed";
export type ModelVerificationTone = "confirmed" | "pending" | "warning" | "error";

export interface AgentSetModelResponseLike extends Omit<Partial<RpcResult<"agent.setModel">>, "ok"> {
  ok?: boolean;
  status?: ModelSwitchVerificationStatus;
  appliedModel?: string;
  appliedEffort?: string;
  reason?: string;
  fallbackFrom?: string;
  modelRoles?: AgentModelsResult["modelRoles"];
}

export interface ModelSwitchOutcome {
  status: ModelSwitchVerificationStatus;
  badgeLabel: string;
  tone: ModelVerificationTone;
  appliedModel?: string;
  appliedEffort?: string;
  fallbackFrom?: string;
  reason?: string;
  toastMessage: string;
  errorTitle?: string;
  errorDetail?: string;
  /** True ONLY when host reported an observed/confirmed or fallback model; never fake optimistic overwrite. */
  shouldOverwriteObservedModel: boolean;
}

const VALID_STATUSES = new Set<ModelSwitchVerificationStatus>([
  "confirmed", "fallback", "dispatched_unconfirmed", "rejected", "failed",
]);

export function getModelVerificationBadgeMeta(
  status: ModelSwitchVerificationStatus | null | undefined,
): { label: string; tone: ModelVerificationTone } {
  switch (status) {
    case "confirmed": return { label: "已确认", tone: "confirmed" };
    case "fallback": return { label: "已回退", tone: "warning" };
    case "dispatched_unconfirmed": return { label: "待终端确认", tone: "pending" };
    case "rejected": return { label: "切换被拒绝", tone: "error" };
    case "failed": return { label: "切换失败", tone: "error" };
    default: return { label: "已确认", tone: "confirmed" };
  }
}

const cleanText = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const normalizeEffort = (v: unknown): string | undefined => cleanText(v)?.toLowerCase();

function buildDescription(modelId?: string, effort?: string, fallback?: string): string {
  if (fallback?.trim()) return fallback.trim();
  const parts = [modelId ? stripModelEffortSuffix(modelId) : undefined, effort ? `思考 ${formatEffortLabel(effort)}` : undefined].filter(Boolean);
  return parts.join(" · ") || "模型";
}

export function classifyModelSwitchResponse(
  request: { modelId?: string; thinkingLevel?: string },
  response: AgentSetModelResponseLike | null | undefined,
  opts?: { desc?: string; isCodex?: boolean },
): ModelSwitchOutcome {
  const rawStatus = response?.status;
  const appliedModel = sanitizePlausibleModelId(response?.appliedModel ?? response?.currentModel);
  const appliedEffort = normalizeEffort(response?.appliedEffort ?? response?.currentThinking);
  const reason = cleanText(response?.reason ?? response?.note);
  const fallbackFrom = sanitizePlausibleModelId(response?.fallbackFrom) ?? cleanText(response?.fallbackFrom);
  const desc = buildDescription(request.modelId, request.thinkingLevel, opts?.desc);

  let status: ModelSwitchVerificationStatus;
  if (rawStatus && VALID_STATUSES.has(rawStatus)) {
    status = rawStatus;
  } else if (response && response.ok === false) {
    status = "failed";
  } else if (
    response &&
    isModelSwitchConfirmed(
      { modelId: request.modelId, thinkingLevel: request.thinkingLevel },
      { application: response.application ?? "submitted", currentModel: appliedModel, currentThinking: appliedEffort },
    )
  ) {
    status = "confirmed";
  } else if (
    response?.application === "observed" && appliedModel &&
    !isModelSelectionCurrent(request, { currentModel: appliedModel, currentThinking: appliedEffort })
  ) {
    status = "fallback";
  } else {
    status = "dispatched_unconfirmed";
  }

  const badge = getModelVerificationBadgeMeta(status);
  const common = {
    status,
    badgeLabel: badge.label,
    tone: badge.tone,
    ...(appliedModel ? { appliedModel } : {}),
    ...(appliedEffort ? { appliedEffort } : {}),
    ...(reason ? { reason } : {}),
  };

  if (status === "confirmed") {
    const toastMessage =
      opts?.isCodex && request.thinkingLevel && !request.modelId
        ? `已切换到${formatEffortLabel(request.thinkingLevel)}`
        : (!opts?.isCodex && cleanText(response?.note)) || `已切换：${desc}`;
    return { ...common, toastMessage, shouldOverwriteObservedModel: Boolean(appliedModel || appliedEffort) };
  }

  if (status === "fallback") {
    const targetName = appliedModel ? appliedModel.split("/").pop() || appliedModel : "默认模型";
    const errorTitle = fallbackFrom ? `原模型不可用，已回退至 ${targetName}` : `已回退至 ${targetName}`;
    return {
      ...common,
      ...(fallbackFrom ? { fallbackFrom } : {}),
      toastMessage: reason || `已回退至 ${targetName}`,
      errorTitle,
      ...(reason ? { errorDetail: reason } : {}),
      shouldOverwriteObservedModel: Boolean(appliedModel || appliedEffort),
    };
  }

  if (status === "dispatched_unconfirmed") {
    return { ...common, toastMessage: reason || "已提交，等待终端确认", shouldOverwriteObservedModel: false };
  }

  const friendly = reason ? modelErrorText(reason) : null;
  const fallbackTitle = status === "rejected" ? "终端拒绝了此次切换" : "模型切换失败";
  const errorTitle = friendly && friendly.title !== "没通" ? friendly.title : reason || fallbackTitle;
  const errorDetail = friendly && friendly.detail && friendly.detail !== errorTitle ? friendly.detail : undefined;
  return {
    ...common,
    toastMessage: errorTitle,
    errorTitle,
    ...(errorDetail ? { errorDetail } : {}),
    shouldOverwriteObservedModel: false,
  };
}

export function classifyModelSwitchError(error: unknown, fallbackLabel = "模型切换失败"): ModelSwitchOutcome {
  const raw =
    typeof error === "string"
      ? error
      : error && typeof error === "object" && "message" in error
        ? String((error as { message?: unknown }).message ?? "")
        : "";
  const clean = raw.trim();
  const friendly = clean ? modelErrorText(clean) : null;
  const errorTitle = friendly && friendly.title !== "没通" ? friendly.title : clean || fallbackLabel;
  const errorDetail = friendly && friendly.detail && friendly.detail !== errorTitle ? friendly.detail : undefined;
  const badge = getModelVerificationBadgeMeta("failed");
  return {
    status: "failed",
    badgeLabel: badge.label,
    tone: badge.tone,
    ...(clean ? { reason: clean } : {}),
    toastMessage: errorTitle,
    errorTitle,
    ...(errorDetail ? { errorDetail } : {}),
    shouldOverwriteObservedModel: false,
  };
}

// Per-model remembered effort (`valuesByModel`)
const MAX_REMEMBERED_MODELS = 64;
const valuesByModel = new Map<string, string>();
const normalizeRememberedModelKey = (id: string | undefined): string =>
  id ? stripModelEffortSuffix(id).trim().toLowerCase() : "";

export function rememberModelEffort(modelId: string | undefined, effort: string | undefined): void {
  const key = normalizeRememberedModelKey(modelId);
  const cleanEffort = normalizeEffort(effort);
  if (!key || !cleanEffort) return;
  valuesByModel.delete(key);
  valuesByModel.set(key, cleanEffort);
  if (valuesByModel.size > MAX_REMEMBERED_MODELS) {
    const oldest = valuesByModel.keys().next().value;
    if (oldest !== undefined) valuesByModel.delete(oldest);
  }
}

export function getRememberedModelEffort(
  modelId: string | undefined,
  supportedLevels?: readonly string[],
): string | undefined {
  const key = normalizeRememberedModelKey(modelId);
  if (!key) return undefined;
  const remembered = valuesByModel.get(key);
  if (!remembered) return undefined;
  if (supportedLevels && supportedLevels.length > 0 && !supportedLevels.some((l) => l.trim().toLowerCase() === remembered)) {
    return undefined;
  }
  return remembered;
}

export function clearRememberedModelEffortsForTest(): void { valuesByModel.clear(); }

// Short-TTL module cache for `agent.models` (eliminates cold fetch on reopen)
/** 30s TTL keeps repeated picker opens instant while still picking up terminal changes quickly. */
export const MODEL_CATALOG_CACHE_TTL_MS = 30_000;
const MAX_CATALOG_CACHE_ENTRIES = 32;
const catalogCache = new Map<string, { data: AgentModelsResult; cachedAt: number }>();

export function buildModelCatalogCacheKey(agentKey: string, sessionKey?: string | null, programPid?: number | null): string {
  return `${agentKey}\u0000${sessionKey ?? ""}\u0000${programPid ?? ""}`;
}

export function getCachedAgentModels(cacheKey: string, nowMs = Date.now()): AgentModelsResult | null {
  const hit = catalogCache.get(cacheKey);
  if (!hit) return null;
  if (nowMs - hit.cachedAt > MODEL_CATALOG_CACHE_TTL_MS) {
    catalogCache.delete(cacheKey);
    return null;
  }
  catalogCache.delete(cacheKey);
  catalogCache.set(cacheKey, hit);
  return hit.data;
}

export function setCachedAgentModels(cacheKey: string, data: AgentModelsResult, nowMs = Date.now()): void {
  catalogCache.delete(cacheKey);
  catalogCache.set(cacheKey, { data, cachedAt: nowMs });
  if (catalogCache.size > MAX_CATALOG_CACHE_ENTRIES) {
    const oldest = catalogCache.keys().next().value;
    if (oldest !== undefined) catalogCache.delete(oldest);
  }
}

export function invalidateCachedAgentModels(agentKey?: string): void {
  if (!agentKey) { catalogCache.clear(); return; }
  const prefix = `${agentKey}\u0000`;
  for (const key of [...catalogCache.keys()]) {
    if (key.startsWith(prefix)) catalogCache.delete(key);
  }
}
