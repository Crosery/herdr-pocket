/**
 * Pure zero-burden plugin helpers shared by Desktop & H5 Plugin Center UI.
 * Delegates model-inheritance & 5-state readiness strictly to the shared protocol SSOT
 * (`resolvePluginReadinessModel`) so Desktop never fabricates model reuse when unconfigured,
 * invalidates stale verification on edits via `PluginProbeEpochFence`, and keeps optional
 * enhancements cleanly separated from hard blockers.
 */
import {
  PluginConfigOperationFence,
  PluginProbeEpochFence,
  computePluginConfigFingerprint,
  detectCompatibleAssistantModel,
  isPluginEngineeringField,
  resolvePluginReadinessModel,
  type AssistantModelContextLike,
  type AssistantPluginConfigView,
  type AssistantPluginHealth,
  type CompatibleAssistantModelMatch,
  type DecisionBackendConfig,
  type PluginModelReadinessState,
  type PluginProbeTicket,
  type PluginReadinessModelSnapshot,
  type PluginReadinessVisualTone,
  type PluginSaveOutcome,
  type PluginSaveTicket,
} from "@herdr-pocket/protocol";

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

export type PluginRepairAction = "configure_plugin" | "enable_dependency" | "enable_opencu" | "install_opencu";

export type PluginVerificationLevel = "unverified" | "static_config" | "local_ready" | "live_verified";

export interface PluginOptionalEnhancement {
  dependencyId: string;
  label: string;
  mayIncurCost?: boolean;
}

export interface AssistantPluginHealthWithReuse extends AssistantPluginHealth {
  inheritedFromAssistant?: boolean;
  effectiveProviderLabel?: string;
  repairAction?: PluginRepairAction;
  dependencyId?: string;
  verificationLevel?: PluginVerificationLevel;
  optionalEnhancement?: PluginOptionalEnhancement;
}

export interface AssistantPluginConfigWithReuse extends AssistantPluginConfigView {
  inheritedFromAssistant?: boolean;
  effectiveProviderLabel?: string;
  health?: AssistantPluginHealthWithReuse;
}

export interface PluginAutoReuseFieldLike {
  key: string; type?: string; label?: string; required?: boolean; defaultValue?: string | number | boolean; dynamicModels?: unknown;
}
export interface PluginAutoReuseStateInput {
  values?: Record<string, string | number | boolean | undefined | null>;
  secrets?: Record<string, { set?: boolean; hint?: string | null } | string | undefined | null>;
  draftValues?: Record<string, string | number | boolean | undefined | null>;
  draftSecrets?: Record<string, string | undefined | null>;
  health?: Partial<AssistantPluginHealthWithReuse> | null;
  inheritedFromAssistant?: boolean; effectiveProviderLabel?: string | null;
  hasApiKey?: boolean; baseUrl?: string | null; apiKeyEnv?: string | null;
  dirtySinceVerification?: boolean;
  assistantContext?: AssistantModelContextLike | null;
}
export interface PluginAutoReuseResolution {
  autoReusing: boolean; badgeLabel: string; hasCustomOverride: boolean;
  advancedFieldKeys: string[]; expanded: boolean; effectiveProviderLabel: string | null;
  verificationLevel?: PluginVerificationLevel;
  readinessState: PluginModelReadinessState | null;
  readinessLabel: string;
  nextStep: string;
  readinessTone: PluginReadinessVisualTone;
  missingFieldLabels: string[];
  compatibleAssistantModel: CompatibleAssistantModelMatch | null;
}
export interface PluginRepairActionCta { action: PluginRepairAction; label: string; dependencyId?: string; }

export interface PluginVerificationStatus {
  level: PluginVerificationLevel;
  label: string;
  tone: "mint" | "sky" | "neutral";
  isLiveVerified: boolean;
}

export interface PluginOptionalEnhancementCallout {
  dependencyId: string;
  label: string;
  statusLabel: string;
  calloutText: string;
  mayIncurCost: boolean;
  costNotice?: string;
  fromLegacyRepairAction: boolean;
}

export const PLUGIN_AUTO_REUSE_BADGE_BASE = "已自动复用小羊模型 · 待联网测试";
export const PLUGIN_VERIFIED_LIVE_LABEL = "已联网验证";
export const PLUGIN_LOCAL_READY_LABEL = "本地可用";
export const PLUGIN_STATIC_UNVERIFIED_LABEL = "参数已填 · 未联网验证";
export const PLUGIN_CUSTOM_SECTION_TITLE = "自定义模型与密钥（可选）";
export const PLUGIN_DEFAULT_MODEL_HINT = "默认复用小羊当前模型";

const trimmedString = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

export function isAdvancedEngineeringField(field: PluginAutoReuseFieldLike): boolean {
  return isPluginEngineeringField(field);
}

export function formatPluginAutoReuseBadge(
  effectiveProviderLabel?: string | null,
  verificationLevel?: PluginVerificationLevel,
): string {
  const provider = trimmedString(effectiveProviderLabel);
  if (verificationLevel === "live_verified") {
    return provider ? `已自动复用小羊模型（${provider}）· ${PLUGIN_VERIFIED_LIVE_LABEL}` : `已自动复用小羊模型 · ${PLUGIN_VERIFIED_LIVE_LABEL}`;
  }
  return provider ? `已自动复用小羊模型（${provider}）· 待联网测试` : PLUGIN_AUTO_REUSE_BADGE_BASE;
}

export function resolvePluginAutoReuseState(
  pluginState?: (PluginAutoReuseStateInput & Partial<Omit<AssistantPluginConfigWithReuse, "health">>) | null,
  settingsFields?: readonly PluginAutoReuseFieldLike[],
): PluginAutoReuseResolution {
  const model = resolvePluginReadinessModel(pluginState, settingsFields);
  const autoReusing = model.isInheriting;
  const badgeLabel = autoReusing
    ? formatPluginAutoReuseBadge(model.effectiveProviderLabel, model.verificationLevel)
    : model.state === "inheritable"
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
 * Never claims live network connectivity unless `verificationLevel === "live_verified"`
 * and never claims assistant inheritance when no real inheritance is active.
 */
export function resolvePluginVerificationStatus(input: {
  health?: Partial<AssistantPluginHealthWithReuse> | null;
  inheritedFromAssistant?: boolean;
  autoReusing?: boolean;
  hasExplicitConfig?: boolean;
  dirtySinceVerification?: boolean;
}): PluginVerificationStatus | null {
  const level = input.dirtySinceVerification ? "unverified" : input.health?.verificationLevel;
  const isHardError = input.health?.ok === false || input.health?.state === "error" || input.health?.state === "needs_config";
  if (level === "live_verified" && !isHardError) {
    return { level: "live_verified", label: PLUGIN_VERIFIED_LIVE_LABEL, tone: "mint", isLiveVerified: true };
  }
  if (level === "local_ready" && !isHardError) {
    return { level: "local_ready", label: PLUGIN_LOCAL_READY_LABEL, tone: "sky", isLiveVerified: false };
  }
  if (isHardError) return null;
  const inherited = Boolean(input.inheritedFromAssistant || input.health?.inheritedFromAssistant || input.autoReusing);
  if (inherited) {
    return {
      level: level ?? "static_config",
      label: PLUGIN_AUTO_REUSE_BADGE_BASE,
      tone: "sky",
      isLiveVerified: false,
    };
  }
  if (input.hasExplicitConfig || level === "static_config" || level === "unverified") {
    return {
      level: level ?? "static_config",
      label: PLUGIN_STATIC_UNVERIFIED_LABEL,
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
  health?: Partial<AssistantPluginHealthWithReuse> | null,
  resolveDependencyName?: (depId: string) => string | undefined,
): PluginOptionalEnhancementCallout | null {
  if (!health || health.ok !== true || health.state !== "ready") return null;
  if (health.optionalEnhancement) {
    const depId = trimmedString(health.optionalEnhancement.dependencyId);
    if (!depId) return null;
    const label = trimmedString(health.optionalEnhancement.label) || resolveDependencyName?.(depId) || depId;
    const mayIncurCost = health.optionalEnhancement.mayIncurCost === true;
    return {
      dependencyId: depId,
      label,
      statusLabel: PLUGIN_LOCAL_READY_LABEL,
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
      statusLabel: PLUGIN_LOCAL_READY_LABEL,
      calloutText: `可按需开启「${label}」解锁进阶能力`,
      mayIncurCost: false,
      fromLegacyRepairAction: true,
    };
  }
  return null;
}

function hasExplicitDraftEdit(
  fields: readonly PluginAutoReuseFieldLike[] | undefined,
  savedCfg: AssistantPluginConfigWithReuse | undefined,
  draftValues?: Record<string, string | number | boolean>,
  draftSecrets?: Record<string, string>,
): boolean {
  if (draftSecrets && Object.values(draftSecrets).some((v) => typeof v === "string" && v.trim().length > 0)) return true;
  if (!draftValues) return false;
  for (const field of fields ?? []) {
    if (field.type === "secret" || !(field.key in draftValues)) continue;
    const baseline = savedCfg?.values?.[field.key] ?? field.defaultValue ?? (field.type === "boolean" ? false : "");
    if (draftValues[field.key] !== baseline) return true;
  }
  return false;
}

/** Builds test-connection draft payload; returns `undefined` while auto-reusing without explicit edits. */
export function buildPluginTestDraftPayload(
  fields: readonly PluginAutoReuseFieldLike[] | undefined,
  savedCfg: AssistantPluginConfigWithReuse | undefined,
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
  fields: readonly PluginAutoReuseFieldLike[] | undefined,
  savedCfg: AssistantPluginConfigWithReuse | undefined,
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
  return { ...(Object.keys(values).length > 0 ? { values } : {}), ...(Object.keys(secrets).length > 0 ? { secrets } : {}), force: true };
}

/** Computes a deterministic signature of Xiaoyang's active primary model to trigger plugin reuse refreshes. */
export function computeAssistantPrimaryModelSignature(
  activeModel?: string | null,
  config?: { rev?: number; executionMode?: string; models?: readonly { provider?: string; model?: string }[]; acp?: { harness?: string; model?: string } | null } | null,
): string {
  const first = config?.models?.[0];
  return [trimmedString(activeModel), String(config?.rev ?? ""), trimmedString(config?.executionMode), trimmedString(first?.provider), trimmedString(first?.model), trimmedString(config?.acp?.harness), trimmedString(config?.acp?.model)].join("|");
}

const ACTION_CHAIN_ENGINEERING_FIELDS: readonly PluginAutoReuseFieldLike[] = [
  { key: "provider", type: "select" },
  { key: "model", type: "string" },
  { key: "baseUrl", type: "url" },
  { key: "apiKeyEnv", type: "string" },
  { key: "apiKey", type: "secret" },
];

export interface ActionChainAutoReuseInput {
  savedBackend?: DecisionBackendConfig | null;
  hasApiKey?: boolean;
  draftBaseUrl?: string;
  draftApiKeyEnv?: string;
  draftApiKey?: string;
  actionChainInheritedFromAssistant?: boolean;
  actionChainEffectiveProviderLabel?: string | null;
  verificationLevel?: PluginVerificationLevel;
  assistantContext?: AssistantModelContextLike | null;
}

export function resolveActionChainAutoReuseState(input: ActionChainAutoReuseInput): PluginAutoReuseResolution {
  return resolvePluginAutoReuseState(
    {
      baseUrl: trimmedString(input.draftBaseUrl) || trimmedString(input.savedBackend?.baseUrl),
      apiKeyEnv: trimmedString(input.draftApiKeyEnv) || trimmedString(input.savedBackend?.apiKeyEnv),
      hasApiKey: Boolean(input.hasApiKey || trimmedString(input.draftApiKey)),
      inheritedFromAssistant: input.actionChainInheritedFromAssistant,
      effectiveProviderLabel: input.actionChainEffectiveProviderLabel ?? undefined,
      assistantContext: input.assistantContext,
      ...(input.verificationLevel ? { health: { verificationLevel: input.verificationLevel } } : {}),
    },
    ACTION_CHAIN_ENGINEERING_FIELDS,
  );
}

export function resolvePluginRepairActionCta(
  health?: Partial<AssistantPluginHealthWithReuse> | null,
  resolveDependencyName?: (depId: string) => string | undefined,
): PluginRepairActionCta | null {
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

/**
 * Returns a primary hard-block repair CTA ONLY when the plugin is genuinely blocked
 * (`!health.ok` or `health.state !== "ready"`). Already-ready plugins with optional enhancements
 * are handled via `resolvePluginOptionalEnhancement` instead.
 */
export function resolvePluginHardBlockRepairCta(
  health?: Partial<AssistantPluginHealthWithReuse> | null,
  resolveDependencyName?: (depId: string) => string | undefined,
): PluginRepairActionCta | null {
  if (!health) return null;
  if (health.ok === true && health.state === "ready") return null;
  return resolvePluginRepairActionCta(health, resolveDependencyName);
}

export function findPendingPluginRepairCta(
  pluginConfigs?: Record<string, AssistantPluginConfigWithReuse | undefined>,
  resolveDependencyName?: (depId: string) => string | undefined,
): PluginRepairActionCta | null {
  for (const cfg of Object.values(pluginConfigs ?? {})) {
    const cta = resolvePluginHardBlockRepairCta(cfg?.health, resolveDependencyName);
    if (cta) return cta;
  }
  return null;
}

export function stripStalePluginLiveVerification<T extends { health?: Partial<AssistantPluginHealthWithReuse> }>(
  cfg: T,
): T {
  const h = cfg.health;
  if (!h || h.verificationLevel !== "live_verified") return cfg;
  return { ...cfg, health: { ...h, verificationLevel: "unverified" } };
}

export interface ExperimentalPluginsRowSummary {
  badgeLabel: string;
  badgeTone: "mint" | "sky" | "warn" | "neutral";
  subtitle: string;
}

/**
 * Summarizes real assistant-model & plugin readiness for Settings quick rows (`ExperimentalSettingsWeb`).
 * Never claims model reuse or out-of-the-box readiness when no compatible assistant model exists.
 */
export function summarizeExperimentalPluginsReadiness(input: {
  enabledPluginCount: number;
  pluginConfigs?: Record<string, AssistantPluginConfigWithReuse | undefined>;
  pendingRepairCta?: PluginRepairActionCta | null;
  assistantContext?: AssistantModelContextLike | null;
}): ExperimentalPluginsRowSummary {
  const { enabledPluginCount, pluginConfigs, pendingRepairCta, assistantContext } = input;
  if (pendingRepairCta) {
    return {
      badgeLabel: "待处理",
      badgeTone: "warn",
      subtitle: `${pendingRepairCta.label} · 已开启 ${enabledPluginCount} 项`,
    };
  }
  const cfgList = Object.values(pluginConfigs ?? {}).filter(Boolean) as AssistantPluginConfigWithReuse[];
  const liveVerified = cfgList.find(
    (c) => c.health?.ok === true && c.health?.state === "ready" && c.health?.verificationLevel === "live_verified",
  );
  if (liveVerified) {
    return {
      badgeLabel: "已验证",
      badgeTone: "mint",
      subtitle: `已开启 ${enabledPluginCount} 项 · 已通过连通测试`,
    };
  }
  const inherited = cfgList.find(
    (c) =>
      (c.inheritedFromAssistant || c.health?.inheritedFromAssistant) &&
      c.health?.state !== "needs_config" &&
      c.health?.state !== "error",
  );
  if (inherited) {
    const label = trimmedString(inherited.effectiveProviderLabel) || trimmedString(inherited.health?.effectiveProviderLabel);
    return {
      badgeLabel: label ? `已复用（${label}）· 待测试` : "已复用主模型 · 待测试",
      badgeTone: "sky",
      subtitle: `已继承主模型 · 已开启 ${enabledPluginCount} 项`,
    };
  }
  const compatible = detectCompatibleAssistantModel(assistantContext);
  if (compatible) {
    return {
      badgeLabel: `可复用 · ${compatible.providerLabel}`,
      badgeTone: "sky",
      subtitle: `检测到可用主模型（${compatible.displayLabel}）· 已开启 ${enabledPluginCount} 项`,
    };
  }
  return {
    badgeLabel: "待设置",
    badgeTone: "warn",
    subtitle:
      enabledPluginCount > 0
        ? `已开启 ${enabledPluginCount} 项 · 暂未检测到可用主模型`
        : "暂未检测到可用主模型，前往设置主模型或填写插件参数",
  };
}
