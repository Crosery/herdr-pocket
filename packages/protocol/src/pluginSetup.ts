import { ACTION_CHAIN_PLUGIN_ID } from "./actionChainPlugin.ts";
import { ALL_ASSISTANT_PLUGIN_IDS, getOfficialAssistantPluginMeta } from "./pluginSdk.ts";

/** Setup is a typed settings flow, not a general-purpose patch. */
export type PluginVerificationLevel = "unverified" | "static_config" | "local_ready" | "live_verified";

export interface PluginOptionalEnhancement {
  dependencyId: string;
  label: string;
  mayIncurCost?: boolean;
}

/** Safe UI metadata only. The relay resolves inherited credentials at call time. */
export interface AssistantPluginInheritanceView {
  inheritedFromAssistant?: boolean;
  effectiveProviderLabel?: string;
}

/** Optional on legacy health replies. An absent level is never proof of a live check. */
export interface PluginVerification {
  verificationLevel?: PluginVerificationLevel;
  optionalEnhancement?: PluginOptionalEnhancement;
  evidence?: "model_catalog";
  checkedAt?: number;
}

export interface PluginSetupDiagnosis {
  pluginId: string;
  readiness: "ready" | "needs_config" | "error";
  verificationLevel: PluginVerificationLevel;
  /** A catalog read proves model listing, not an actual generation or a billing entitlement. */
  evidence?: "model_catalog";
  checkedAt: number;
  enabled: boolean;
  installed?: boolean;
  deviceId?: string;
  configSource: "assistant" | "manual" | "local_runtime" | "defaults";
  missingRequired: string[];
  optionalEnhancements: PluginOptionalEnhancement[];
  canReuseAssistant: boolean;
  needsHumanSecret: boolean;
  needsLocalRuntime: boolean;
  summary: string;
}

export type PluginSetupGoal = "configure" | "configure_and_enable";

/** Navigation metadata only. Never carry a secret, a plan id, a URL or permission to execute. */
export type PluginSetupCard = {
  kind: "plugin_setup";
  pluginId: string;
  title: string;
  summary: string;
  mayIncurCost: boolean;
  verificationLevel: PluginVerificationLevel;
  goal: PluginSetupGoal;
} & (
  | { action: "sealed_secret"; requiresSealedSecret: true }
  | { action: "review" | "local_runtime" | "open_details"; requiresSealedSecret: false }
);

export const PLUGIN_SETUP_LOCAL_RUNTIME_IDS = ["computer-use", "ai-browser"] as const;
export const PLUGIN_SETUP_CARD_IDS = [...ALL_ASSISTANT_PLUGIN_IDS, ...PLUGIN_SETUP_LOCAL_RUNTIME_IDS, ACTION_CHAIN_PLUGIN_ID] as const;
const CARD_FIELDS = [
  "kind", "pluginId", "title", "summary", "verificationLevel", "goal", "action", "requiresSealedSecret", "mayIncurCost",
] as const satisfies readonly (keyof PluginSetupCard)[];

/** Validate on receipt, including local snapshots. Never retain arbitrary payload or permission
 * fields from a card. Model output, even valid-looking JSON in message text, is not a card. */
export function readPluginSetupCard(item: { role?: unknown; setupCard?: unknown } | null | undefined): PluginSetupCard | undefined {
  if (item?.role !== "assistant") return;
  const raw = item.setupCard;
  if (!objectWithKeys(raw, CARD_FIELDS) || Object.keys(raw).length !== CARD_FIELDS.length) return;
  const { kind, pluginId, title, summary, verificationLevel, goal, action, requiresSealedSecret, mayIncurCost } = raw;
  if (kind !== "plugin_setup" || typeof pluginId !== "string" || !PLUGIN_SETUP_CARD_IDS.some(id => id === pluginId) ||
      typeof title !== "string" || !title.trim() || typeof summary !== "string" || !summary.trim() ||
      /[\u0000-\u001f\u007f]|:\/\//.test(title + summary) || typeof mayIncurCost !== "boolean" ||
      (goal !== "configure" && goal !== "configure_and_enable") ||
      (verificationLevel !== "unverified" && verificationLevel !== "static_config" &&
        verificationLevel !== "local_ready" && verificationLevel !== "live_verified")) return;
  const safe = { kind, pluginId, title, summary, verificationLevel, goal, mayIncurCost } as const;
  if (action === "sealed_secret" && requiresSealedSecret === true &&
      getOfficialAssistantPluginMeta(pluginId)?.configFields?.some(field => field.type === "secret")) {
    return { ...safe, action, requiresSealedSecret };
  }
  if (requiresSealedSecret === false && (action === "review" || action === "open_details" ||
      (action === "local_runtime" && PLUGIN_SETUP_LOCAL_RUNTIME_IDS.some(id => id === pluginId)))) {
    return { ...safe, action, requiresSealedSecret };
  }
}

export interface PluginSetupDiagnoseRequest { deviceId?: string }
export interface PluginSetupPrepareRequest extends PluginSetupDiagnoseRequest {
  goal: PluginSetupGoal;
  /** Even when requested here, the probe needs a separate step confirmation at apply. */
  includeLiveProbe?: boolean;
}

interface StepInfo {
  id: string;
  title: string;
  mayIncurCost?: boolean;
}

export type PluginSetupStep = StepInfo & (
  | { kind: "inherit_assistant"; safeAuto: true; requiresHuman?: false }
  | { kind: "enable_plugin" | "live_probe" | "request_secret" | "local_runtime"; safeAuto: false; requiresHuman: true }
);

export interface PluginSetupPlan {
  planId: string;
  planRev: number;
  expiresAt: number;
  steps: PluginSetupStep[];
  canAutoApply: boolean;
  diagnosis: PluginSetupDiagnosis;
}

export interface PluginSetupApplyRequest extends PluginSetupDiagnoseRequest {
  planId: string;
  planRev: number;
  requestId: string;
  confirmStepIds: string[];
}

export interface PluginSetupApplyResult {
  ok: boolean;
  changed: boolean;
  pluginId: string;
  enabled: boolean;
  appliedStepIds: string[];
  diagnosis: PluginSetupDiagnosis;
  summary: string;
}

/** Allow a short, interactive review; a stale prompt must not grant lasting authority. */
export const PLUGIN_SETUP_REVIEW_MS = 5 * 60 * 1000;
/** Device and idempotency references are opaque ASCII tokens, not free-form messages. */
export const PLUGIN_SETUP_MAX_ID_CHARS = 128;
// A plan has at most one inheritance, one verification and one enable action.
const MAX_CONFIRMED_ACTIONS = 3;

function token(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= PLUGIN_SETUP_MAX_ID_CHARS
    && /^[A-Za-z0-9][A-Za-z0-9:._-]*$/.test(value);
}

function objectWithKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value).every(key => keys.includes(key));
}

export function parsePluginSetupDiagnoseRequest(value: unknown): PluginSetupDiagnoseRequest | null {
  if (!objectWithKeys(value, ["deviceId"])) return null;
  if (!Object.hasOwn(value, "deviceId")) return {};
  return token(value.deviceId) ? { deviceId: value.deviceId } : null;
}

function targetOf(input: Record<string, unknown>) {
  return Object.hasOwn(input, "deviceId") ? parsePluginSetupDiagnoseRequest({ deviceId: input.deviceId }) : {};
}

export function parsePluginSetupPrepareRequest(value: unknown): PluginSetupPrepareRequest | null {
  if (!objectWithKeys(value, ["goal", "deviceId", "includeLiveProbe"])) return null;
  const { goal, includeLiveProbe } = value;
  const target = targetOf(value);
  if (!target || (goal !== "configure" && goal !== "configure_and_enable")) return null;
  if (includeLiveProbe !== undefined && typeof includeLiveProbe !== "boolean") return null;
  return { goal, ...target, ...(includeLiveProbe !== undefined ? { includeLiveProbe } : {}) };
}

export function parsePluginSetupApplyRequest(value: unknown): PluginSetupApplyRequest | null {
  if (!objectWithKeys(value, ["planId", "planRev", "requestId", "confirmStepIds", "deviceId"])) return null;
  const { planId, planRev, requestId, confirmStepIds } = value;
  const target = targetOf(value);
  if (!target || !token(planId) || !token(requestId) ||
      typeof planRev !== "number" || !Number.isSafeInteger(planRev) || planRev < 1 ||
      !Array.isArray(confirmStepIds) || confirmStepIds.length > MAX_CONFIRMED_ACTIONS ||
      !confirmStepIds.every(token) || new Set(confirmStepIds).size !== confirmStepIds.length) return null;
  return { planId, planRev, requestId, confirmStepIds: [...confirmStepIds], ...target };
}
