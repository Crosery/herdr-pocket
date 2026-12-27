import { clampThinkingLevel, isModelSelectionCurrent, stripModelEffortSuffix } from "@herdr-pocket/protocol";
import { modelErrorText } from "./modelErrors";

export type ModelSwitchStatusCode = "confirmed" | "fallback" | "dispatched_unconfirmed" | "rejected" | "failed";

export interface ModelSwitchRpcResponse {
  ok?: boolean;
  status?: ModelSwitchStatusCode;
  appliedModel?: string;
  appliedEffort?: string;
  reason?: string;
  fallbackFrom?: string;
  application?: "observed" | "submitted" | "configured";
  currentModel?: string;
  currentThinking?: string;
  modelRoles?: Record<string, string>;
  note?: string;
}

export interface ModelSwitchOutcome {
  status: ModelSwitchStatusCode;
  badgeLabel: string;
  toastText: string;
  isError: boolean;
  appliedModel?: string;
  appliedEffort?: string;
  fallbackFrom?: string;
  reason?: string;
  shouldScheduleRefresh: boolean;
  shouldApplyOverride: boolean;
}

export const MODEL_SWITCH_STATUS_BADGES: Readonly<Record<ModelSwitchStatusCode, string>> = Object.freeze({
  confirmed: "已确认",
  dispatched_unconfirmed: "已发送 · 待终端确认",
  fallback: "已回退",
  rejected: "切换被拒绝",
  failed: "切换失败",
});

const KNOWN_STATUSES = new Set<string>(["confirmed", "fallback", "dispatched_unconfirmed", "rejected", "failed"]);
const CJK_RE = /[\u3400-\u9fff]/;
const RAW_STACK_OR_HTTP_RE = /(?:^\s*at\s+\S+|Error:|TypeError:|HTTP\s+\d{3}\b|ECONN|ENOTFOUND|ETIMEDOUT|status\s*code\s*\d{3})/im;

/** Translates raw RPC/provider error text into a concise user-facing Chinese reason. */
export function formatModelSwitchReason(raw?: string | null): string {
  const clean = (raw ?? "").trim();
  if (!clean) return "";
  const parsed = modelErrorText(clean);
  if (parsed.title !== "没通") return parsed.title;
  if (CJK_RE.test(clean) && !RAW_STACK_OR_HTTP_RE.test(clean)) {
    const firstLine = clean.split(/\r?\n/, 1)[0]?.trim() ?? clean;
    return firstLine.length > 90 ? `${firstLine.slice(0, 89)}…` : firstLine;
  }
  return "请求未能完成，请稍后重试";
}

function normalizeStatusCode(raw: unknown): ModelSwitchStatusCode | null {
  return typeof raw === "string" && KNOWN_STATUSES.has(raw) ? (raw as ModelSwitchStatusCode) : null;
}

/**
 * Resolves honest verification state for an `agent.setModel` RPC response.
 * Reads top-level `status`, `appliedModel`, `appliedEffort`, `reason`, `fallbackFrom`,
 * and cleanly falls back to legacy `application`, `currentModel`, `currentThinking`, `note`.
 */
export function resolveModelSwitchOutcome(
  request: { modelId?: string; thinkingLevel?: string },
  res: ModelSwitchRpcResponse | null | undefined,
  labelDesc?: string,
): ModelSwitchOutcome {
  const appliedModel = (res?.appliedModel ?? res?.currentModel)?.trim() || undefined;
  const appliedEffort = (res?.appliedEffort ?? res?.currentThinking)?.trim().toLowerCase() || undefined;
  const fallbackFrom = res?.fallbackFrom?.trim() || undefined;
  const rawReason = res?.reason?.trim() || undefined;
  const friendlyReason = formatModelSwitchReason(rawReason);

  let status = normalizeStatusCode(res?.status);
  if (!status) {
    if (res?.ok === false) status = "failed";
    else if (res?.application === "configured") status = "confirmed";
    else if (res?.application === "observed") {
      status = isModelSelectionCurrent(request, { currentModel: appliedModel, currentThinking: appliedEffort })
        ? "confirmed"
        : "dispatched_unconfirmed";
    } else status = "dispatched_unconfirmed";
  }

  const badgeLabel = MODEL_SWITCH_STATUS_BADGES[status];
  const note = res?.note?.trim() || "";
  const reason = friendlyReason || rawReason;

  switch (status) {
    case "confirmed":
      return {
        status, badgeLabel, isError: false, appliedModel, appliedEffort,
        toastText: note || (labelDesc ? `已确认切换：${labelDesc}` : "已确认"),
        shouldScheduleRefresh: false, shouldApplyOverride: true,
      };
    case "fallback": {
      const fromPart = fallbackFrom ? `（原请求 ${fallbackFrom}）` : "";
      const toPart = appliedModel ? `：${appliedModel}` : "";
      const reasonPart = friendlyReason ? ` · ${friendlyReason}` : "";
      return {
        status, badgeLabel, isError: true, appliedModel, appliedEffort, fallbackFrom, reason,
        toastText: `已回退${fromPart}${toPart}${reasonPart}`,
        shouldScheduleRefresh: false, shouldApplyOverride: Boolean(appliedModel || appliedEffort),
      };
    }
    case "dispatched_unconfirmed":
      return {
        status, badgeLabel, isError: false, appliedModel, appliedEffort, reason,
        toastText: friendlyReason ? `已发送 · 待终端确认（${friendlyReason}）` : "已发送 · 待终端确认",
        shouldScheduleRefresh: true, shouldApplyOverride: false,
      };
    case "rejected":
      return {
        status, badgeLabel, isError: true, appliedModel, appliedEffort, reason,
        toastText: friendlyReason ? `切换被拒绝：${friendlyReason}` : "切换被拒绝",
        shouldScheduleRefresh: false, shouldApplyOverride: false,
      };
    case "failed":
      return {
        status, badgeLabel, isError: true, appliedModel, appliedEffort, reason,
        toastText: friendlyReason ? `切换失败：${friendlyReason}` : "切换失败",
        shouldScheduleRefresh: false, shouldApplyOverride: false,
      };
  }
}

const CONTEXT_BRACKET_RE = /\s*\[[0-9.]+[km]\]/gi;
const HYPHEN_EFFORT_SUFFIX_RE = /-(?:off|none|auto|minimal|low|medium|high|xhigh|max|ultra|persistent)$/i;

function normalizeStorageModelKey(raw?: string | null): string {
  const noBrackets = (raw ?? "").replace(CONTEXT_BRACKET_RE, "");
  return stripModelEffortSuffix(noBrackets).trim().replace(CONTEXT_BRACKET_RE, "").replace(HYPHEN_EFFORT_SUFFIX_RE, "").toLowerCase();
}

function canonicalBaseModelId(raw?: string | null): string {
  return normalizeStorageModelKey(raw).replace(/(?<=\d)\.(?=\d)/g, "-");
}

/**
 * Canonical model ID equivalence: ignores case and `:effort` / `-effort` suffixes, matches `provider/model`
 * against bare `model` when only one side is provider-qualified, and rejects distinct providers.
 */
export function areEquivalentModelIds(a?: string | null, b?: string | null): boolean {
  const left = canonicalBaseModelId(a);
  const right = canonicalBaseModelId(b);
  if (!left || !right) return false;
  if (left === right) return true;
  const leftSlash = left.lastIndexOf("/");
  const rightSlash = right.lastIndexOf("/");
  if (leftSlash >= 0 && rightSlash >= 0) return false;
  const leftLeaf = leftSlash >= 0 ? left.slice(leftSlash + 1) : left;
  const rightLeaf = rightSlash >= 0 ? right.slice(rightSlash + 1) : right;
  return Boolean(leftLeaf && leftLeaf === rightLeaf);
}

// Per-model remembered reasoning effort persistence (`valuesByModel`)
export const REMEMBERED_MODEL_EFFORT_STORAGE_KEY = "herdr-pocket-effort-by-model-v1";
const MAX_REMEMBERED_MODELS = 128;
let memoryValuesByModel: Record<string, string> | null = null;

function normalizeEffortModelKey(modelId?: string | null): string {
  return normalizeStorageModelKey(modelId);
}

function readValuesByModel(): Record<string, string> {
  if (memoryValuesByModel !== null) return memoryValuesByModel;
  const out: Record<string, string> = {};
  if (typeof localStorage !== "undefined") {
    try {
      const raw = localStorage.getItem(REMEMBERED_MODEL_EFFORT_STORAGE_KEY);
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        const src = parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? ((parsed as Record<string, unknown>).valuesByModel ?? parsed) : null;
        if (src && typeof src === "object" && !Array.isArray(src)) {
          for (const [k, v] of Object.entries(src as Record<string, unknown>)) {
            if (typeof v === "string" && k.trim() && v.trim()) out[k.trim().toLowerCase()] = v.trim().toLowerCase();
          }
        }
      }
    } catch { /* ignore storage read failures */ }
  }
  memoryValuesByModel = out;
  return out;
}

function writeValuesByModel(map: Record<string, string>): void {
  const keys = Object.keys(map);
  if (keys.length > MAX_REMEMBERED_MODELS) {
    const trimmed: Record<string, string> = {};
    for (const k of keys.slice(keys.length - MAX_REMEMBERED_MODELS)) trimmed[k] = map[k]!;
    memoryValuesByModel = trimmed;
  } else {
    memoryValuesByModel = map;
  }
  if (typeof localStorage !== "undefined") {
    try { localStorage.setItem(REMEMBERED_MODEL_EFFORT_STORAGE_KEY, JSON.stringify({ valuesByModel: memoryValuesByModel })); }
    catch { /* ignore quota/private mode errors */ }
  }
}

export function rememberModelEffort(modelId?: string | null, effort?: string | null): void {
  const key = normalizeEffortModelKey(modelId);
  const val = (effort ?? "").trim().toLowerCase();
  if (!key || !val) return;
  const canonical = canonicalBaseModelId(key);
  const cur: Record<string, string> = {};
  for (const [k, v] of Object.entries(readValuesByModel())) {
    if (canonicalBaseModelId(k) === canonical && k !== key) continue;
    cur[k] = v;
  }
  cur[key] = val;
  writeValuesByModel(cur);
}

export function getRememberedModelEffort(modelId?: string | null, allowedLevels?: readonly string[]): string | undefined {
  const key = normalizeEffortModelKey(modelId);
  if (!key) return undefined;
  const map = readValuesByModel();
  let stored = map[key];
  if (!stored) {
    const entries = Object.entries(map);
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const [k, v] = entries[i]!;
      if (areEquivalentModelIds(k, key)) { stored = v; break; }
    }
  }
  if (!stored) return undefined;
  return allowedLevels && allowedLevels.length > 0 ? clampThinkingLevel(allowedLevels, stored) : stored;
}

export function getRememberedEffortValuesByModel(): Record<string, string> {
  return { ...readValuesByModel() };
}

export function resetRememberedModelEffortsForTest(): void {
  memoryValuesByModel = {};
  if (typeof localStorage !== "undefined") {
    try { localStorage.removeItem(REMEMBERED_MODEL_EFFORT_STORAGE_KEY); } catch { /* ignore */ }
  }
}

/** Adapts a top-level `status`/`appliedModel`/`appliedEffort` `agent.setModel` response for queue helpers. */
export function adaptSetModelResponseForQueue<T extends ModelSwitchRpcResponse>(res: T): T {
  const status = normalizeStatusCode(res?.status);
  if (status === "rejected" || status === "failed") {
    const reason = formatModelSwitchReason(res.reason);
    const prefix = status === "rejected" ? "切换被拒绝" : "切换失败";
    throw Object.assign(new Error(reason ? `${prefix}：${reason}` : prefix), { code: "bad_request" });
  }
  const currentModel = res.appliedModel ?? res.currentModel;
  const currentThinking = res.appliedEffort ?? res.currentThinking;
  const application = res.application ??
    (status === "confirmed" || status === "fallback" ? "observed" : status === "dispatched_unconfirmed" ? "submitted" : undefined);
  return { ...res, ...(application ? { application } : {}), ...(currentModel ? { currentModel } : {}), ...(currentThinking ? { currentThinking } : {}) };
}
