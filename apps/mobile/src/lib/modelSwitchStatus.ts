/**
 * Honest model-switch verification classification, friendly error mapping,
 * per-model remembered reasoning effort, and short-TTL catalog cache for Mobile.
 *
 * Reads top-level `agent.setModel` verification fields (`status`, `appliedModel`,
 * `appliedEffort`, `reason`, `fallbackFrom`) while remaining backwards-compatible
 * with legacy (`application`, `currentModel`, `currentThinking`, `note`) replies.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  formatEffortLabel, isModelSwitchConfirmed, modelErrorText,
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

// Per-model remembered effort (`valuesByModel`) with AsyncStorage persistence
export const REMEMBERED_MODEL_EFFORT_STORAGE_KEY = "herdr-pocket-mobile-effort-by-model-v1";
const MAX_REMEMBERED_MODELS = 64;
const HYPHEN_EFFORT_SUFFIX_RE = /-(?:minimal|low|medium|high|xhigh|max|ultra|persistent)$/i;
const VERSION_DOT_RE = /(?<=\d)\.(?=\d)/g;

const valuesByModel = new Map<string, string>();
const touchedBeforeHydrate = new Set<string>();
let hydrated = false;
let dirtyBeforeHydrate = false;
let hydrateEpoch = 0;
let hydratePromise: Promise<void> | null = null;

function normalizeRememberedModelKey(id: string | undefined): string {
  if (!id) return "";
  return stripModelEffortSuffix(id)
    .trim()
    .replace(HYPHEN_EFFORT_SUFFIX_RE, "")
    .replace(VERSION_DOT_RE, "-")
    .toLowerCase();
}

function rememberedModelLeaf(key: string): string {
  const slash = key.lastIndexOf("/");
  return slash >= 0 ? key.slice(slash + 1) : key;
}

function persistValuesByModel(): Promise<void> {
  const payload = JSON.stringify({ valuesByModel: Object.fromEntries(valuesByModel) });
  return Promise.resolve(AsyncStorage.setItem(REMEMBERED_MODEL_EFFORT_STORAGE_KEY, payload)).catch(() => {});
}

export function hydrateRememberedModelEfforts(): Promise<void> {
  if (hydrated) return Promise.resolve();
  if (hydratePromise) return hydratePromise;
  const epoch = hydrateEpoch;
  hydratePromise = Promise.resolve(AsyncStorage.getItem(REMEMBERED_MODEL_EFFORT_STORAGE_KEY))
    .then((raw) => {
      if (epoch !== hydrateEpoch || !raw) return;
      const parsed: unknown = JSON.parse(raw);
      const src =
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? ((parsed as Record<string, unknown>).valuesByModel ?? parsed)
          : null;
      if (!src || typeof src !== "object" || Array.isArray(src)) return;
      const merged = new Map<string, string>();
      for (const [rawKey, rawVal] of Object.entries(src as Record<string, unknown>)) {
        if (typeof rawVal !== "string") continue;
        const k = normalizeRememberedModelKey(rawKey);
        const v = normalizeEffort(rawVal);
        if (!k || !v || touchedBeforeHydrate.has(k) || valuesByModel.has(k)) continue;
        merged.set(k, v);
      }
      for (const [k, v] of valuesByModel) merged.set(k, v);
      valuesByModel.clear();
      const entries = [...merged.entries()].slice(-MAX_REMEMBERED_MODELS);
      for (const [k, v] of entries) valuesByModel.set(k, v);
    })
    .catch(() => {})
    .then(async () => {
      if (epoch !== hydrateEpoch) return;
      hydrated = true;
      touchedBeforeHydrate.clear();
      const needsFlush = dirtyBeforeHydrate;
      dirtyBeforeHydrate = false;
      if (needsFlush) await persistValuesByModel();
    });
  return hydratePromise;
}

// Lazy hydrate on boot without blocking startup.
void hydrateRememberedModelEfforts();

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
  if (!hydrated) {
    touchedBeforeHydrate.add(key);
    dirtyBeforeHydrate = true;
    void hydrateRememberedModelEfforts();
  } else {
    void persistValuesByModel();
  }
}

export function getRememberedModelEffort(
  modelId: string | undefined,
  supportedLevels?: readonly string[],
): string | undefined {
  if (!hydrated) void hydrateRememberedModelEfforts();
  const key = normalizeRememberedModelKey(modelId);
  if (!key) return undefined;
  let remembered = valuesByModel.get(key);
  if (!remembered) {
    const slash = key.lastIndexOf("/");
    if (slash >= 0) {
      remembered = valuesByModel.get(key.slice(slash + 1));
    } else {
      const entries = [...valuesByModel.entries()];
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const [k, v] = entries[i]!;
        if (rememberedModelLeaf(k) === key) {
          remembered = v;
          break;
        }
      }
    }
  }
  if (!remembered) return undefined;
  if (supportedLevels && supportedLevels.length > 0 && !supportedLevels.some((l) => l.trim().toLowerCase() === remembered)) {
    return undefined;
  }
  return remembered;
}

export function resetRememberedModelEffortsMemoryForTest(): void {
  hydrateEpoch += 1;
  valuesByModel.clear();
  touchedBeforeHydrate.clear();
  hydrated = false;
  dirtyBeforeHydrate = false;
  hydratePromise = null;
}

export function clearRememberedModelEffortsForTest(): void {
  resetRememberedModelEffortsMemoryForTest();
  void Promise.resolve(AsyncStorage.removeItem(REMEMBERED_MODEL_EFFORT_STORAGE_KEY)).catch(() => {});
}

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
