/**
 * Pure zero-burden plugin helpers for Mobile (Android & iOS) Plugin Center & Settings.
 * Delegates model-inheritance & 5-state readiness strictly to the shared protocol SSOT
 * (`resolvePluginReadinessModel`) so Mobile never fabricates model reuse when unconfigured,
 * invalidates stale verification on edits via `PluginProbeEpochFence`, and keeps optional
 * enhancements cleanly separated from hard blockers.
 */
import type { AssistantPluginConfigView, AssistantPluginHealth } from "@herdr-pocket/protocol";
import {
  PluginConfigOperationFence,
  PluginProbeEpochFence,
  computePluginConfigFingerprint,
  detectCompatibleAssistantModel,
  isPluginEngineeringField,
  resolvePluginReadinessModel,
  type AssistantModelContextLike,
  type CompatibleAssistantModelMatch,
  type PluginModelReadinessState,
  type PluginProbeTicket,
  type PluginReadinessModelSnapshot,
  type PluginReadinessVisualTone,
  type PluginSaveOutcome,
  type PluginSaveTicket,
} from "./mobilePluginReadinessModel.ts";

export {
  PluginConfigOperationFence,
  PluginProbeEpochFence,
  computePluginConfigFingerprint,
  detectCompatibleAssistantModel,
  resolvePluginReadinessModel,
  type AssistantModelContextLike,
  type CompatibleAssistantModelMatch,
  type PluginModelReadinessState,
  type PluginProbeTicket,
  type PluginReadinessModelSnapshot,
  type PluginReadinessVisualTone,
  type PluginSaveOutcome,
  type PluginSaveTicket,
};

export type MobilePluginRepairAction =
  | "configure_plugin"
  | "enable_dependency"
  | "enable_opencu"
  | "install_opencu";

export type MobilePluginVerificationLevel =
  | "unverified"
  | "static_config"
  | "local_ready"
  | "live_verified";

export interface MobilePluginOptionalEnhancement {
  dependencyId: string;
  label: string;
  mayIncurCost?: boolean;
}

export interface MobilePluginHealthWithReuse extends AssistantPluginHealth {
  inheritedFromAssistant?: boolean;
  effectiveProviderLabel?: string;
  repairAction?: MobilePluginRepairAction;
  dependencyId?: string;
  verificationLevel?: MobilePluginVerificationLevel;
  optionalEnhancement?: MobilePluginOptionalEnhancement;
}

export interface MobilePluginConfigWithReuse extends AssistantPluginConfigView {
  inheritedFromAssistant?: boolean;
  effectiveProviderLabel?: string;
  health?: MobilePluginHealthWithReuse;
}

export interface MobilePluginAutoReuseFieldLike {
  key: string;
  type?: string;
  label?: string;
  required?: boolean;
  defaultValue?: string | number | boolean;
  dynamicModels?: unknown;
}

export interface MobilePluginAutoReuseStateInput {
  values?: Record<string, string | number | boolean | undefined | null>;
  secrets?: Record<string, { set?: boolean; hint?: string | null } | string | undefined | null>;
  draftValues?: Record<string, string | number | boolean | undefined | null>;
  draftSecrets?: Record<string, string | undefined | null>;
  health?: Partial<MobilePluginHealthWithReuse> | null;
  inheritedFromAssistant?: boolean;
  effectiveProviderLabel?: string | null;
  hasApiKey?: boolean;
  baseUrl?: string | null;
  apiKeyEnv?: string | null;
  dirtySinceVerification?: boolean;
  assistantContext?: AssistantModelContextLike | null;
}

export interface MobilePluginAutoReuseResolution {
  autoReusing: boolean;
  badgeLabel: string;
  hasCustomOverride: boolean;
  advancedFieldKeys: string[];
  expanded: boolean;
  effectiveProviderLabel: string | null;
  verificationLevel?: MobilePluginVerificationLevel;
  readinessState: PluginModelReadinessState | null;
  readinessLabel: string;
  nextStep: string;
  readinessTone: PluginReadinessVisualTone;
  missingFieldLabels: string[];
  compatibleAssistantModel: CompatibleAssistantModelMatch | null;
}

export interface MobilePluginRepairActionCta {
  action: MobilePluginRepairAction;
  label: string;
  dependencyId?: string;
}

export interface MobilePluginVerificationStatus {
  level: MobilePluginVerificationLevel;
  label: string;
  tone: "mint" | "sky" | "neutral";
  isLiveVerified: boolean;
}

export interface MobilePluginOptionalEnhancementCallout {
  dependencyId: string;
  label: string;
  statusLabel: string;
  calloutText: string;
  mayIncurCost: boolean;
  costNotice?: string;
  fromLegacyRepairAction: boolean;
}

export const MOBILE_PLUGIN_AUTO_REUSE_BADGE_BASE = "已复用主模型 · 待测试";
export const MOBILE_PLUGIN_AUTO_REUSE_UNVERIFIED_LABEL = "已自动复用小羊模型 · 待联网测试";
export const MOBILE_PLUGIN_VERIFIED_LIVE_LABEL = "已联网验证";
export const MOBILE_PLUGIN_LOCAL_READY_LABEL = "本地可用";
export const MOBILE_PLUGIN_STATIC_UNVERIFIED_LABEL = "参数已填 · 未联网验证";
export const MOBILE_PLUGIN_CUSTOM_SECTION_TITLE = "自定义模型与密钥（可选）";
export const MOBILE_PLUGIN_DEFAULT_MODEL_HINT = "默认复用小羊当前模型";

const trimmedString = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

export function isMobileAdvancedEngineeringField(field: MobilePluginAutoReuseFieldLike): boolean {
  return isPluginEngineeringField(field);
}

export function formatPluginAutoReuseBadge(
  effectiveProviderLabel?: string | null,
  verificationLevel?: MobilePluginVerificationLevel,
): string {
  const provider = trimmedString(effectiveProviderLabel);
  if (verificationLevel === "live_verified") {
    return provider ? `已复用（${provider}）· 已验证` : "已复用主模型 · 已验证";
  }
  return provider ? `已复用（${provider}）· 待测试` : MOBILE_PLUGIN_AUTO_REUSE_BADGE_BASE;
}

export function resolvePluginAutoReuseState(
  pluginState?: (MobilePluginAutoReuseStateInput & Partial<Omit<MobilePluginConfigWithReuse, "health">>) | null,
  settingsFields?: readonly MobilePluginAutoReuseFieldLike[],
): MobilePluginAutoReuseResolution {
  const model = resolvePluginReadinessModel(pluginState, settingsFields);
  const autoReusing = model.isInheriting;
  const badgeLabel =
    model.isInheriting || model.state === "inheritable"
      ? model.label
      : "";
  return {
    autoReusing,
    badgeLabel,
    hasCustomOverride: model.hasCustomOverride,
    advancedFieldKeys: model.advancedFieldKeys,
    expanded: model.shouldExpandCustom,
    effectiveProviderLabel: model.effectiveProviderLabel,
    ...(model.verificationLevel ? { verificationLevel: model.verificationLevel } : {}),
    readinessState: model.state,
    readinessLabel: model.label,
    nextStep: model.nextStep,
    readinessTone: model.tone,
    missingFieldLabels: model.missingFieldLabels,
    compatibleAssistantModel: model.compatibleAssistantModel,
  };
}

/**
 * Resolves the honest verification label from server health evidence + local state.
 * Never claims live network verification unless `verificationLevel === "live_verified"`
 * and never claims assistant inheritance when no real inheritance is active.
 */
export function resolvePluginVerificationStatus(input: {
  health?: Partial<MobilePluginHealthWithReuse> | null;
  inheritedFromAssistant?: boolean;
  autoReusing?: boolean;
  hasExplicitConfig?: boolean;
  dirtySinceVerification?: boolean;
}): MobilePluginVerificationStatus | null {
  const level = input.dirtySinceVerification ? "unverified" : input.health?.verificationLevel;
  const isHardError = input.health?.ok === false || input.health?.state === "error" || input.health?.state === "needs_config";
  if (level === "live_verified" && !isHardError) {
    return { level: "live_verified", label: MOBILE_PLUGIN_VERIFIED_LIVE_LABEL, tone: "mint", isLiveVerified: true };
  }
  if (level === "local_ready" && !isHardError) {
    return { level: "local_ready", label: MOBILE_PLUGIN_LOCAL_READY_LABEL, tone: "sky", isLiveVerified: false };
  }
  if (isHardError) return null;
  const inherited = Boolean(input.inheritedFromAssistant || input.health?.inheritedFromAssistant || input.autoReusing);
  if (inherited) {
    return {
      level: level ?? "static_config",
      label: MOBILE_PLUGIN_AUTO_REUSE_UNVERIFIED_LABEL,
      tone: "sky",
      isLiveVerified: false,
    };
  }
  if (input.hasExplicitConfig || level === "static_config" || level === "unverified") {
    return {
      level: level ?? "static_config",
      label: MOBILE_PLUGIN_STATIC_UNVERIFIED_LABEL,
      tone: "neutral",
      isLiveVerified: false,
    };
  }
  return null;
}

/**
 * Separates an optional enhancement (when the plugin is already locally ready) from hard blockers.
 * Paid or cloud enhancements are surfaced only as soft opt-in callouts and are NEVER auto-enabled.
 */
export function resolvePluginOptionalEnhancement(
  health?: Partial<MobilePluginHealthWithReuse> | null,
  resolveDependencyName?: (depId: string) => string | undefined,
): MobilePluginOptionalEnhancementCallout | null {
  if (!health || health.ok !== true || health.state !== "ready") return null;
  if (health.optionalEnhancement) {
    const depId = trimmedString(health.optionalEnhancement.dependencyId);
    if (!depId) return null;
    const label = trimmedString(health.optionalEnhancement.label) || resolveDependencyName?.(depId) || depId;
    const mayIncurCost = health.optionalEnhancement.mayIncurCost === true;
    return {
      dependencyId: depId,
      label,
      statusLabel: MOBILE_PLUGIN_LOCAL_READY_LABEL,
      calloutText: `可按需开启「${label}」解锁进阶能力`,
      mayIncurCost,
      ...(mayIncurCost ? { costNotice: "开启后可能产生云端模型费用，默认不会自动启用" } : {}),
      fromLegacyRepairAction: false,
    };
  }
  if (health.repairAction === "enable_dependency") {
    const depId = trimmedString(health.dependencyId);
    if (!depId) return null;
    const label = resolveDependencyName?.(depId) || depId;
    return {
      dependencyId: depId,
      label,
      statusLabel: MOBILE_PLUGIN_LOCAL_READY_LABEL,
      calloutText: `可按需开启「${label}」解锁进阶能力`,
      mayIncurCost: false,
      fromLegacyRepairAction: true,
    };
  }
  return null;
}

function hasExplicitDraftEdit(
  fields: readonly MobilePluginAutoReuseFieldLike[] | undefined,
  savedCfg: MobilePluginConfigWithReuse | undefined,
  draftValues?: Record<string, string | number | boolean>,
  draftSecrets?: Record<string, string>,
): boolean {
  if (draftSecrets && Object.values(draftSecrets).some((v) => typeof v === "string" && v.trim().length > 0)) return true;
  if (!draftValues) return false;
  for (const field of fields ?? []) {
    if (field.type === "secret") continue;
    if (!(field.key in draftValues)) continue;
    const baseline = savedCfg?.values?.[field.key] ?? field.defaultValue ?? (field.type === "boolean" ? false : "");
    if (draftValues[field.key] !== baseline) return true;
  }
  return false;
}

/** Builds test-connection draft payload; returns `undefined` while auto-reusing without explicit edits. */
export function buildPluginTestDraftPayload(
  fields: readonly MobilePluginAutoReuseFieldLike[] | undefined,
  savedCfg: MobilePluginConfigWithReuse | undefined,
  draft?: { values: Record<string, string | number | boolean>; secrets: Record<string, string> },
): { values: Record<string, string | number | boolean>; secrets: Record<string, string> } | undefined {
  const autoReuse = resolvePluginAutoReuseState({ ...(savedCfg ?? {}), draftValues: draft?.values, draftSecrets: draft?.secrets }, fields);
  if (autoReuse.autoReusing && !autoReuse.hasCustomOverride && !hasExplicitDraftEdit(fields, savedCfg, draft?.values, draft?.secrets)) {
    return undefined;
  }
  const values: Record<string, string | number | boolean> = {};
  const secrets: Record<string, string> = {};
  for (const field of fields ?? []) {
    if (field.type === "secret") {
      const raw = (draft?.secrets[field.key] ?? "").trim();
      if (raw) secrets[field.key] = raw;
    } else {
      const raw = draft?.values[field.key] ?? savedCfg?.values?.[field.key];
      if (raw !== undefined && raw !== "") values[field.key] = raw;
    }
  }
  return { values, secrets };
}

/** Builds model-list refresh payload; returns `{ force: true }` only while auto-reusing without explicit edits. */
export function buildPluginFetchModelsPayload(
  fields: readonly MobilePluginAutoReuseFieldLike[] | undefined,
  savedCfg: MobilePluginConfigWithReuse | undefined,
  draftValues: Record<string, string | number | boolean>,
  draftSecrets: Record<string, string>,
): { values?: Record<string, string | number | boolean>; secrets?: Record<string, string>; force: true } {
  const autoReuse = resolvePluginAutoReuseState({ ...(savedCfg ?? {}), draftValues, draftSecrets }, fields);
  if (autoReuse.autoReusing && !autoReuse.hasCustomOverride && !hasExplicitDraftEdit(fields, savedCfg, draftValues, draftSecrets)) {
    return { force: true };
  }
  const values: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(draftValues)) if (v !== undefined && v !== "") values[k] = v;
  const secrets: Record<string, string> = {};
  for (const [k, v] of Object.entries(draftSecrets)) if (typeof v === "string" && v.trim()) secrets[k] = v.trim();
  return {
    ...(Object.keys(values).length > 0 ? { values } : {}),
    ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
    force: true,
  };
}

/** Computes a deterministic signature of Xiaoyang's active primary model to trigger plugin reuse refreshes. */
export function computeAssistantPrimaryModelSignature(
  activeModel?: string | null,
  config?: {
    rev?: number;
    executionMode?: string;
    models?: readonly { provider?: string; model?: string }[];
    acp?: { harness?: string; model?: string } | null;
  } | null,
): string {
  const first = config?.models?.[0];
  return [
    trimmedString(activeModel),
    String(config?.rev ?? ""),
    trimmedString(config?.executionMode),
    trimmedString(first?.provider),
    trimmedString(first?.model),
    trimmedString(config?.acp?.harness),
    trimmedString(config?.acp?.model),
  ].join("|");
}

export function resolvePluginRepairActionCta(
  health?: Partial<MobilePluginHealthWithReuse> | null,
  resolveDependencyName?: (depId: string) => string | undefined,
): MobilePluginRepairActionCta | null {
  const action = health?.repairAction;
  if (!action) return null;
  const depId = trimmedString(health?.dependencyId) || undefined;
  if (action === "configure_plugin") return { action, label: "展开自定义参数" };
  if (action === "enable_dependency") {
    const depName = depId ? resolveDependencyName?.(depId) || depId : "";
    return { action, label: depName ? `一键启用「${depName}」` : "一键启用联动能力", ...(depId ? { dependencyId: depId } : {}) };
  }
  if (action === "enable_opencu") return { action, label: "一键开启桌面操控" };
  if (action === "install_opencu") return { action, label: "前往安装桌面操控运行时" };
  return null;
}

export function resolvePluginHardBlockRepairCta(
  health?: Partial<MobilePluginHealthWithReuse> | null,
  resolveDependencyName?: (depId: string) => string | undefined,
): MobilePluginRepairActionCta | null {
  if (!health) return null;
  if (health.ok === true && health.state === "ready") return null;
  return resolvePluginRepairActionCta(health, resolveDependencyName);
}

export function findPendingPluginRepairCta(
  pluginConfigs?: Record<string, MobilePluginConfigWithReuse | undefined>,
  resolveDependencyName?: (depId: string) => string | undefined,
): MobilePluginRepairActionCta | null {
  for (const cfg of Object.values(pluginConfigs ?? {})) {
    const cta = resolvePluginHardBlockRepairCta(cfg?.health, resolveDependencyName);
    if (cta) return cta;
  }
  return null;
}
