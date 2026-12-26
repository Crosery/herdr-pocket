/**
 * Pure zero-burden plugin helpers for Mobile (Android & iOS) Plugin Center & Settings.
 * Resolves default assistant-model reuse, honest verification tiers (separating static,
 * local-ready, and live-verified states), optional enhancement separation (never auto-enabling
 * paid dependencies), optional engineering field folding, clean test/model-fetch payloads,
 * primary-model refresh signatures, and hard-block repair CTAs.
 */
import type { AssistantPluginConfigView, AssistantPluginHealth } from "@herdr-pocket/protocol";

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
}

export interface MobilePluginAutoReuseResolution {
  autoReusing: boolean;
  badgeLabel: string;
  hasCustomOverride: boolean;
  advancedFieldKeys: string[];
  expanded: boolean;
  effectiveProviderLabel: string | null;
  verificationLevel?: MobilePluginVerificationLevel;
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

export const MOBILE_PLUGIN_AUTO_REUSE_BADGE_BASE = "已自动复用小羊模型 · 开箱即用";
export const MOBILE_PLUGIN_AUTO_REUSE_UNVERIFIED_LABEL = "已自动复用小羊模型 · 待联网测试";
export const MOBILE_PLUGIN_VERIFIED_LIVE_LABEL = "已联网验证";
export const MOBILE_PLUGIN_LOCAL_READY_LABEL = "本地可用";
export const MOBILE_PLUGIN_STATIC_UNVERIFIED_LABEL = "参数已填 · 未联网验证";
export const MOBILE_PLUGIN_CUSTOM_SECTION_TITLE = "自定义模型与密钥（可选）";
export const MOBILE_PLUGIN_DEFAULT_MODEL_HINT = "默认复用小羊当前模型";

const ENGINEERING_FIELD_KEY_RE =
  /^(?:provider|base_?url|api_?base|endpoint|api_?key(?:_?env)?|auth_?(?:token|header|key)|secret(?:_?key)?|model(?:_?id)?)$/i;
const ENGINEERING_URL_KEY_RE = /^(?:base_?url|api_?base|endpoint)$/i;
const ENGINEERING_AUTH_KEY_RE = /(?:api_?key|secret|auth_?token|auth_?header)/i;

const trimmedString = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

export function isMobileAdvancedEngineeringField(field: MobilePluginAutoReuseFieldLike): boolean {
  return field.type === "secret" || Boolean(field.dynamicModels) || ENGINEERING_FIELD_KEY_RE.test(field.key) || ENGINEERING_AUTH_KEY_RE.test(field.key);
}

export function formatPluginAutoReuseBadge(effectiveProviderLabel?: string | null): string {
  const provider = trimmedString(effectiveProviderLabel);
  return provider ? `已自动复用小羊模型（${provider}）· 开箱即用` : MOBILE_PLUGIN_AUTO_REUSE_BADGE_BASE;
}

function hasAnySecretSet(
  secrets?: Record<string, { set?: boolean; hint?: string | null } | string | undefined | null>,
  draftSecrets?: Record<string, string | undefined | null>,
): boolean {
  for (const raw of Object.values(secrets ?? {})) {
    if ((typeof raw === "string" && raw.trim().length > 0) || (raw && typeof raw === "object" && raw.set === true)) return true;
  }
  for (const raw of Object.values(draftSecrets ?? {})) {
    if (typeof raw === "string" && raw.trim().length > 0) return true;
  }
  return false;
}

function hasCustomUrlOrAuthValue(
  values?: Record<string, string | number | boolean | undefined | null>,
  draftValues?: Record<string, string | number | boolean | undefined | null>,
  advancedKeys?: ReadonlySet<string>,
): boolean {
  for (const map of [values, draftValues]) {
    if (!map) continue;
    for (const [k, raw] of Object.entries(map)) {
      if (ENGINEERING_URL_KEY_RE.test(k) || ENGINEERING_AUTH_KEY_RE.test(k) || (advancedKeys?.has(k) && /url|endpoint|key|token|secret/i.test(k))) {
        if (trimmedString(raw).length > 0) return true;
      }
    }
  }
  return false;
}

export function resolvePluginAutoReuseState(
  pluginState?: (MobilePluginAutoReuseStateInput & Partial<Omit<MobilePluginConfigWithReuse, "health">>) | null,
  settingsFields?: readonly MobilePluginAutoReuseFieldLike[],
): MobilePluginAutoReuseResolution {
  const advancedFieldKeys = (settingsFields ?? []).filter(isMobileAdvancedEngineeringField).map((f) => f.key);
  const advancedSet = new Set(advancedFieldKeys);
  const inheritedFlag = Boolean(pluginState?.inheritedFromAssistant || pluginState?.health?.inheritedFromAssistant);
  const effectiveProviderLabel = trimmedString(pluginState?.effectiveProviderLabel) || trimmedString(pluginState?.health?.effectiveProviderLabel) || null;
  const verificationLevel = pluginState?.health?.verificationLevel;
  const hasCustomOverride =
    pluginState?.hasApiKey === true ||
    trimmedString(pluginState?.baseUrl).length > 0 ||
    trimmedString(pluginState?.apiKeyEnv).length > 0 ||
    hasAnySecretSet(pluginState?.secrets, pluginState?.draftSecrets) ||
    hasCustomUrlOrAuthValue(pluginState?.values, pluginState?.draftValues, advancedSet);
  const supportsModelReuse = inheritedFlag || settingsFields === undefined || advancedFieldKeys.length > 0;
  const autoReusing = supportsModelReuse && !hasCustomOverride;
  const badgeLabel = autoReusing ? formatPluginAutoReuseBadge(effectiveProviderLabel) : "";
  const expanded = hasCustomOverride || (!autoReusing && advancedFieldKeys.length > 0);
  return {
    autoReusing,
    badgeLabel,
    hasCustomOverride,
    advancedFieldKeys,
    expanded,
    effectiveProviderLabel,
    ...(verificationLevel ? { verificationLevel } : {}),
  };
}

/**
 * Resolves the honest verification label from server health evidence + local state.
 * Never claims live network verification unless `verificationLevel === "live_verified"`.
 */
export function resolvePluginVerificationStatus(input: {
  health?: Partial<MobilePluginHealthWithReuse> | null;
  inheritedFromAssistant?: boolean;
  autoReusing?: boolean;
  hasExplicitConfig?: boolean;
}): MobilePluginVerificationStatus | null {
  const level = input.health?.verificationLevel;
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
