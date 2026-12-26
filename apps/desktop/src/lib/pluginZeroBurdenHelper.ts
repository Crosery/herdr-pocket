/**
 * Pure zero-burden plugin helpers shared by Desktop & H5 Plugin Center UI.
 * Resolves default assistant-model reuse, optional engineering field folding,
 * clean test/model-fetch payloads (omitting SDK defaults while auto-reusing),
 * primary-model refresh signatures, and 1-click backend health repair CTAs.
 */
import type { AssistantPluginConfigView, AssistantPluginHealth, DecisionBackendConfig } from "@herdr-pocket/protocol";

export type PluginRepairAction = "configure_plugin" | "enable_dependency" | "enable_opencu" | "install_opencu";

export interface AssistantPluginHealthWithReuse extends AssistantPluginHealth {
  inheritedFromAssistant?: boolean;
  effectiveProviderLabel?: string;
  repairAction?: PluginRepairAction;
  dependencyId?: string;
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
}
export interface PluginAutoReuseResolution {
  autoReusing: boolean; badgeLabel: string; hasCustomOverride: boolean;
  advancedFieldKeys: string[]; expanded: boolean; effectiveProviderLabel: string | null;
}
export interface PluginRepairActionCta { action: PluginRepairAction; label: string; dependencyId?: string; }

export const PLUGIN_AUTO_REUSE_BADGE_BASE = "已自动复用小羊模型 · 开箱即用";
export const PLUGIN_CUSTOM_SECTION_TITLE = "自定义模型与密钥（可选）";
export const PLUGIN_DEFAULT_MODEL_HINT = "默认复用小羊当前模型";

const ENGINEERING_FIELD_KEY_RE =
  /^(?:provider|base_?url|api_?base|endpoint|api_?key(?:_?env)?|auth_?(?:token|header|key)|secret(?:_?key)?|model(?:_?id)?)$/i;
const ENGINEERING_URL_KEY_RE = /^(?:base_?url|api_?base|endpoint)$/i;
const ENGINEERING_AUTH_KEY_RE = /(?:api_?key|secret|auth_?token|auth_?header)/i;

const trimmedString = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

export function isAdvancedEngineeringField(field: PluginAutoReuseFieldLike): boolean {
  return field.type === "secret" || Boolean(field.dynamicModels) || ENGINEERING_FIELD_KEY_RE.test(field.key) || ENGINEERING_AUTH_KEY_RE.test(field.key);
}

export function formatPluginAutoReuseBadge(effectiveProviderLabel?: string | null): string {
  const provider = trimmedString(effectiveProviderLabel);
  return provider ? `已自动复用小羊模型（${provider}）· 开箱即用` : PLUGIN_AUTO_REUSE_BADGE_BASE;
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
  pluginState?: (PluginAutoReuseStateInput & Partial<AssistantPluginConfigWithReuse>) | null,
  settingsFields?: readonly PluginAutoReuseFieldLike[],
): PluginAutoReuseResolution {
  const advancedFieldKeys = (settingsFields ?? []).filter(isAdvancedEngineeringField).map((f) => f.key);
  const advancedSet = new Set(advancedFieldKeys);
  const inheritedFlag = Boolean(pluginState?.inheritedFromAssistant || pluginState?.health?.inheritedFromAssistant);
  const effectiveProviderLabel = trimmedString(pluginState?.effectiveProviderLabel) || trimmedString(pluginState?.health?.effectiveProviderLabel) || null;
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
  return { autoReusing, badgeLabel, hasCustomOverride, advancedFieldKeys, expanded, effectiveProviderLabel };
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
}

export function resolveActionChainAutoReuseState(input: ActionChainAutoReuseInput): PluginAutoReuseResolution {
  return resolvePluginAutoReuseState(
    {
      baseUrl: trimmedString(input.draftBaseUrl) || trimmedString(input.savedBackend?.baseUrl),
      apiKeyEnv: trimmedString(input.draftApiKeyEnv) || trimmedString(input.savedBackend?.apiKeyEnv),
      hasApiKey: Boolean(input.hasApiKey || trimmedString(input.draftApiKey)),
      inheritedFromAssistant: input.actionChainInheritedFromAssistant,
      effectiveProviderLabel: input.actionChainEffectiveProviderLabel ?? undefined,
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

export function findPendingPluginRepairCta(
  pluginConfigs?: Record<string, AssistantPluginConfigWithReuse | undefined>,
  resolveDependencyName?: (depId: string) => string | undefined,
): PluginRepairActionCta | null {
  for (const cfg of Object.values(pluginConfigs ?? {})) {
    const cta = resolvePluginRepairActionCta(cfg?.health, resolveDependencyName);
    if (cta) return cta;
  }
  return null;
}
