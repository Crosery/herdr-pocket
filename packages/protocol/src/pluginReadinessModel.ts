import type { AssistantPluginHealth, PluginConfigField } from "./pluginSdk.ts";

/**
 * Discriminated 5-state (+ complete-custom-untested) readiness model for plugins
 * that rely on an AI model / endpoint + secret credential.
 *
 * Strictly separates:
 * - `unconfigured`: no custom params and no compatible assistant model detected
 * - `inheritable`: compatible assistant model detected, available to reuse
 * - `inherited_unverified`: inheriting real assistant model, not yet live-verified
 * - `incomplete_config`: partial custom params (missing URL or key) or error/needs_config
 * - `configured_unverified`: complete custom params filled, awaiting live probe
 * - `verified`: live network probe succeeded for the exact current non-dirty config
 */
export type PluginModelReadinessState =
  | "unconfigured"
  | "inheritable"
  | "inherited_unverified"
  | "incomplete_config"
  | "configured_unverified"
  | "verified";

export type PluginReadinessVisualTone = "mint" | "sky" | "warn" | "blush" | "neutral";

export interface PluginFieldSpecLike {
  key: string;
  type?: string;
  label?: string;
  required?: boolean;
  defaultValue?: string | number | boolean;
  dynamicModels?: { modality?: string } | unknown;
}

export interface AssistantProviderSummaryLike {
  id?: string;
  label?: string;
  protocol?: string;
  baseUrl?: string;
  key?: { set?: boolean; from?: string | null } | null;
}

export interface AssistantModelContextLike {
  activeModel?: string | null;
  config?: {
    executionMode?: string;
    models?: readonly { provider?: string; model?: string }[];
    providers?: readonly AssistantProviderSummaryLike[];
    acp?: { harness?: string; model?: string } | null;
  } | null;
}

export interface CompatibleAssistantModelMatch {
  providerId: string;
  providerLabel: string;
  model: string;
  protocol?: string;
  displayLabel: string;
}

export interface PluginReadinessHealthLike extends Partial<AssistantPluginHealth> {
  inheritedFromAssistant?: boolean;
  effectiveProviderLabel?: string;
  verificationLevel?: "unverified" | "static_config" | "local_ready" | "live_verified";
}

export interface PluginReadinessModelInput {
  values?: Record<string, string | number | boolean | undefined | null>;
  secrets?: Record<string, { set?: boolean; hint?: string | null } | string | undefined | null>;
  draftValues?: Record<string, string | number | boolean | undefined | null>;
  draftSecrets?: Record<string, string | undefined | null>;
  health?: PluginReadinessHealthLike | null;
  inheritedFromAssistant?: boolean;
  effectiveProviderLabel?: string | null;
  hasApiKey?: boolean;
  baseUrl?: string | null;
  apiKeyEnv?: string | null;
  /** Set when local edits occurred since the last live verification; immediately invalidates `verified`. */
  dirtySinceVerification?: boolean;
  assistantContext?: AssistantModelContextLike | null;
}

export interface PluginReadinessModelSnapshot {
  /** Null for pure local/built-in plugins with no model/endpoint credential fields and no inheritance. */
  state: PluginModelReadinessState | null;
  label: string;
  nextStep: string;
  tone: PluginReadinessVisualTone;
  isInheriting: boolean;
  hasCompatibleAssistantModel: boolean;
  isVerified: boolean;
  hasCustomOverride: boolean;
  advancedFieldKeys: string[];
  missingFieldLabels: string[];
  effectiveProviderLabel: string | null;
  compatibleAssistantModel: CompatibleAssistantModelMatch | null;
  shouldExpandCustom: boolean;
  verificationLevel?: "unverified" | "static_config" | "local_ready" | "live_verified";
}

const ENGINEERING_FIELD_KEY_RE =
  /^(?:provider|base_?url|api_?base|endpoint|api_?key(?:_?env)?|auth_?(?:token|header|key)|secret(?:_?key)?|model(?:_?id)?)$/i;
const ENGINEERING_URL_KEY_RE = /^(?:base_?url|api_?base|endpoint)$/i;
const ENGINEERING_AUTH_KEY_RE = /(?:api_?key|secret|auth_?token|auth_?header)/i;

const MEDIA_COMPAT_PROTOCOLS = new Set(["openai", "openai-responses", "gemini"]);
const TEXT_COMPAT_PROTOCOLS = new Set(["openai", "openai-responses", "anthropic", "gemini", "ollama"]);

const trimmed = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

export function isPluginEngineeringField(field: PluginFieldSpecLike): boolean {
  return (
    field.type === "secret" ||
    Boolean(field.dynamicModels) ||
    ENGINEERING_FIELD_KEY_RE.test(field.key) ||
    ENGINEERING_AUTH_KEY_RE.test(field.key)
  );
}

function readDynamicModality(fields?: readonly PluginFieldSpecLike[]): string | null {
  for (const field of fields ?? []) {
    if (field.dynamicModels && typeof field.dynamicModels === "object") {
      const mod = (field.dynamicModels as { modality?: unknown }).modality;
      if (typeof mod === "string" && mod.trim()) return mod.trim().toLowerCase();
    }
  }
  return null;
}

function isProviderUsable(provider: AssistantProviderSummaryLike | undefined): boolean {
  if (!provider) return false;
  if (provider.key?.set === true) return true;
  if (trimmed(provider.protocol).toLowerCase() === "ollama" && trimmed(provider.baseUrl).length > 0) {
    return true;
  }
  return false;
}

function isProtocolCompatible(protocol: string | undefined, modality: string | null): boolean {
  const norm = trimmed(protocol).toLowerCase();
  if (!norm) return true;
  if (modality === "image" || modality === "video" || modality === "audio") {
    return MEDIA_COMPAT_PROTOCOLS.has(norm);
  }
  return TEXT_COMPAT_PROTOCOLS.has(norm);
}

/**
 * Inspects real configured assistant models & providers to determine whether a compatible
 * model is actually available for reuse by this plugin. Never fabricates availability when
 * the relay has zero configured models or no usable API key.
 */
export function detectCompatibleAssistantModel(
  assistantContext: AssistantModelContextLike | null | undefined,
  fields?: readonly PluginFieldSpecLike[],
): CompatibleAssistantModelMatch | null {
  const cfg = assistantContext?.config;
  if (!cfg) return null;
  const providers = Array.isArray(cfg.providers) ? cfg.providers : [];
  const models = Array.isArray(cfg.models) ? cfg.models : [];
  if (providers.length === 0 || models.length === 0) return null;

  const modality = readDynamicModality(fields);
  const byId = new Map<string, AssistantProviderSummaryLike>();
  for (const prov of providers) {
    const id = trimmed(prov?.id);
    if (id) byId.set(id, prov);
  }

  for (const ref of models) {
    const provId = trimmed(ref?.provider);
    const model = trimmed(ref?.model);
    if (!provId || !model) continue;
    const prov = byId.get(provId);
    if (!isProviderUsable(prov)) continue;
    if (!isProtocolCompatible(prov?.protocol, modality)) continue;
    const providerLabel = trimmed(prov?.label) || provId;
    return {
      providerId: provId,
      providerLabel,
      model,
      ...(prov?.protocol ? { protocol: prov.protocol } : {}),
      displayLabel: `${providerLabel} · ${model}`,
    };
  }
  return null;
}

function hasAnySecretValue(
  secrets?: Record<string, { set?: boolean; hint?: string | null } | string | undefined | null>,
  draftSecrets?: Record<string, string | undefined | null>,
): boolean {
  for (const raw of Object.values(secrets ?? {})) {
    if ((typeof raw === "string" && raw.trim().length > 0) || (raw && typeof raw === "object" && raw.set === true)) {
      return true;
    }
  }
  for (const raw of Object.values(draftSecrets ?? {})) {
    if (typeof raw === "string" && raw.trim().length > 0) return true;
  }
  return false;
}

function hasFieldValue(
  field: PluginFieldSpecLike,
  input: PluginReadinessModelInput,
): boolean {
  if (field.type === "secret") {
    const saved = input.secrets?.[field.key];
    const hasSaved =
      (typeof saved === "string" && saved.trim().length > 0) ||
      Boolean(saved && typeof saved === "object" && saved.set === true);
    const hasDraft = trimmed(input.draftSecrets?.[field.key]).length > 0;
    return hasSaved || hasDraft || (ENGINEERING_AUTH_KEY_RE.test(field.key) && input.hasApiKey === true);
  }
  const hasDraft = trimmed(input.draftValues?.[field.key]).length > 0;
  const hasSaved = trimmed(input.values?.[field.key]).length > 0;
  if (hasDraft || hasSaved) return true;
  if (ENGINEERING_URL_KEY_RE.test(field.key) && trimmed(input.baseUrl).length > 0) return true;
  if (ENGINEERING_AUTH_KEY_RE.test(field.key) && trimmed(input.apiKeyEnv).length > 0) return true;
  return false;
}

function hasCustomUrl(
  input: PluginReadinessModelInput,
  advancedSet: ReadonlySet<string>,
): boolean {
  if (trimmed(input.baseUrl).length > 0) return true;
  for (const map of [input.values, input.draftValues]) {
    if (!map) continue;
    for (const [k, raw] of Object.entries(map)) {
      if ((ENGINEERING_URL_KEY_RE.test(k) || (advancedSet.has(k) && /url|endpoint/i.test(k))) && trimmed(raw).length > 0) {
        return true;
      }
    }
  }
  return false;
}

function hasCustomAuth(
  input: PluginReadinessModelInput,
  advancedSet: ReadonlySet<string>,
): boolean {
  if (input.hasApiKey === true || trimmed(input.apiKeyEnv).length > 0) return true;
  if (hasAnySecretValue(input.secrets, input.draftSecrets)) return true;
  for (const map of [input.values, input.draftValues]) {
    if (!map) continue;
    for (const [k, raw] of Object.entries(map)) {
      if ((ENGINEERING_AUTH_KEY_RE.test(k) || (advancedSet.has(k) && /key|token|secret/i.test(k))) && trimmed(raw).length > 0) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Resolves the truthful 5-state plugin readiness model.
 * Never claims model reuse merely because a plugin schema declares URL/API Key fields.
 */
export function resolvePluginReadinessModel(
  input?: PluginReadinessModelInput | null,
  fields?: readonly PluginFieldSpecLike[],
): PluginReadinessModelSnapshot {
  const safeInput: PluginReadinessModelInput = input ?? {};
  const fieldList = fields ?? [];
  const advancedFieldKeys = fieldList.filter(isPluginEngineeringField).map((f) => f.key);
  const advancedSet = new Set(advancedFieldKeys);

  const customUrl = hasCustomUrl(safeInput, advancedSet);
  const customAuth = hasCustomAuth(safeInput, advancedSet);
  const hasCustomOverride = customUrl || customAuth;

  const health = safeInput.health ?? null;
  const healthNeedsConfig = health?.state === "needs_config";
  const healthIsError = health?.state === "error" || (health?.ok === false && !healthNeedsConfig);
  const healthLiveVerified =
    health?.ok === true &&
    health?.state === "ready" &&
    health?.verificationLevel === "live_verified" &&
    safeInput.dirtySinceVerification !== true;

  const serverInherited = Boolean(
    (safeInput.inheritedFromAssistant || health?.inheritedFromAssistant) &&
      !healthNeedsConfig &&
      !healthIsError &&
      !hasCustomOverride,
  );
  const compatibleAssistantModel = detectCompatibleAssistantModel(safeInput.assistantContext, fieldList);
  const effectiveProviderLabel =
    trimmed(safeInput.effectiveProviderLabel) ||
    trimmed(health?.effectiveProviderLabel) ||
    compatibleAssistantModel?.providerLabel ||
    null;

  const requiredEngFields = fieldList.filter((f) => f.required && isPluginEngineeringField(f));
  const missingFieldLabels = requiredEngFields
    .filter((f) => !hasFieldValue(f, safeInput))
    .map((f) => trimmed(f.label) || f.key);

  if (advancedFieldKeys.length === 0 && !serverInherited) {
    return {
      state: null,
      label: "",
      nextStep: "",
      tone: "neutral",
      isInheriting: false,
      hasCompatibleAssistantModel: false,
      isVerified: healthLiveVerified,
      hasCustomOverride: false,
      advancedFieldKeys: [],
      missingFieldLabels: [],
      effectiveProviderLabel: null,
      compatibleAssistantModel: null,
      shouldExpandCustom: false,
      ...(health?.verificationLevel ? { verificationLevel: health.verificationLevel } : {}),
    };
  }

  // Branch A: Explicit custom credential / endpoint override
  if (hasCustomOverride) {
    const partialMissing =
      missingFieldLabels.length > 0 ||
      (requiredEngFields.length === 0 && customUrl !== customAuth);
    if (partialMissing || healthNeedsConfig) {
      const missingText =
        missingFieldLabels.length > 0
          ? `缺少${missingFieldLabels.join("与")}，请补齐后保存`
          : trimmed(health?.message) || "请补齐服务地址与 API 密钥后保存";
      return {
        state: "incomplete_config",
        label: "参数不足",
        nextStep: missingText,
        tone: "warn",
        isInheriting: false,
        hasCompatibleAssistantModel: Boolean(compatibleAssistantModel),
        isVerified: false,
        hasCustomOverride: true,
        advancedFieldKeys,
        missingFieldLabels,
        effectiveProviderLabel: null,
        compatibleAssistantModel,
        shouldExpandCustom: true,
        ...(health?.verificationLevel ? { verificationLevel: health.verificationLevel } : {}),
      };
    }
    if (healthIsError) {
      return {
        state: "incomplete_config",
        label: "连接异常",
        nextStep: trimmed(health?.message) || "连接测试未通过，请核对服务地址与 API 密钥",
        tone: "blush",
        isInheriting: false,
        hasCompatibleAssistantModel: Boolean(compatibleAssistantModel),
        isVerified: false,
        hasCustomOverride: true,
        advancedFieldKeys,
        missingFieldLabels: [],
        effectiveProviderLabel: null,
        compatibleAssistantModel,
        shouldExpandCustom: true,
        ...(health?.verificationLevel ? { verificationLevel: health.verificationLevel } : {}),
      };
    }
    if (healthLiveVerified) {
      return {
        state: "verified",
        label: "已验证",
        nextStep: trimmed(health?.message) || "当前独立参数已完成连通测试",
        tone: "mint",
        isInheriting: false,
        hasCompatibleAssistantModel: Boolean(compatibleAssistantModel),
        isVerified: true,
        hasCustomOverride: true,
        advancedFieldKeys,
        missingFieldLabels: [],
        effectiveProviderLabel: null,
        compatibleAssistantModel,
        shouldExpandCustom: true,
        verificationLevel: "live_verified",
      };
    }
    return {
      state: "configured_unverified",
      label: "参数已填 · 待测试",
      nextStep: "点击「测试连接」验证当前独立参数是否连通",
      tone: "sky",
      isInheriting: false,
      hasCompatibleAssistantModel: Boolean(compatibleAssistantModel),
      isVerified: false,
      hasCustomOverride: true,
      advancedFieldKeys,
      missingFieldLabels: [],
      effectiveProviderLabel: null,
      compatibleAssistantModel,
      shouldExpandCustom: true,
      ...(health?.verificationLevel ? { verificationLevel: health.verificationLevel } : {}),
    };
  }

  // Branch B: Server-confirmed real assistant model inheritance
  if (serverInherited) {
    if (healthLiveVerified) {
      return {
        state: "verified",
        label: effectiveProviderLabel ? `已复用（${effectiveProviderLabel}）· 已验证` : "已复用主模型 · 已验证",
        nextStep: trimmed(health?.message) || "当前复用的主模型已完成连通测试",
        tone: "mint",
        isInheriting: true,
        hasCompatibleAssistantModel: true,
        isVerified: true,
        hasCustomOverride: false,
        advancedFieldKeys,
        missingFieldLabels: [],
        effectiveProviderLabel,
        compatibleAssistantModel,
        shouldExpandCustom: false,
        verificationLevel: "live_verified",
      };
    }
    return {
      state: "inherited_unverified",
      label: effectiveProviderLabel ? `已复用（${effectiveProviderLabel}）· 待测试` : "已复用主模型 · 待测试",
      nextStep: "已继承当前可用主模型，点击「测试连接」验证联网连通",
      tone: "sky",
      isInheriting: true,
      hasCompatibleAssistantModel: true,
      isVerified: false,
      hasCustomOverride: false,
      advancedFieldKeys,
      missingFieldLabels: [],
      effectiveProviderLabel,
      compatibleAssistantModel,
      shouldExpandCustom: false,
      ...(health?.verificationLevel ? { verificationLevel: health.verificationLevel } : {}),
    };
  }

  // Branch C: Compatible assistant model detected locally (can inherit, not yet inherited/tested)
  if (compatibleAssistantModel && !healthNeedsConfig && !healthIsError) {
    return {
      state: "inheritable",
      label: `可复用 · ${compatibleAssistantModel.displayLabel}`,
      nextStep: `检测到可用主模型（${compatibleAssistantModel.displayLabel}），开启后可直接复用并测试连通`,
      tone: "sky",
      isInheriting: false,
      hasCompatibleAssistantModel: true,
      isVerified: false,
      hasCustomOverride: false,
      advancedFieldKeys,
      missingFieldLabels: [],
      effectiveProviderLabel: compatibleAssistantModel.providerLabel,
      compatibleAssistantModel,
      shouldExpandCustom: false,
    };
  }

  // Branch D: Unconfigured — no custom credentials and no compatible assistant model available
  return {
    state: "unconfigured",
    label: healthIsError ? "连接异常" : "待设置",
    nextStep:
      trimmed(health?.message) ||
      "暂未检测到可用的主模型，请先在模型设置里添加主模型，或填写服务地址与 API 密钥",
    tone: healthIsError ? "blush" : "warn",
    isInheriting: false,
    hasCompatibleAssistantModel: false,
    isVerified: false,
    hasCustomOverride: false,
    advancedFieldKeys,
    missingFieldLabels,
    effectiveProviderLabel: null,
    compatibleAssistantModel: null,
    shouldExpandCustom: true,
    ...(health?.verificationLevel ? { verificationLevel: health.verificationLevel } : {}),
  };
}

export interface PluginConfigFingerprintInput {
  assistantModelSig?: string | null;
  inheritedFromAssistant?: boolean;
  values?: Record<string, string | number | boolean | undefined | null>;
  secrets?: Record<string, { set?: boolean; hint?: string | null } | string | undefined | null>;
  draftValues?: Record<string, string | number | boolean | undefined | null>;
  draftSecrets?: Record<string, string | undefined | null>;
}

/** Deterministic fingerprint of effective plugin model/credential state for stale-probe fencing. */
export function computePluginConfigFingerprint(input: PluginConfigFingerprintInput): string {
  const mergedValues: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.values ?? {})) {
    if (v !== undefined && v !== null) mergedValues[k] = String(v).trim();
  }
  for (const [k, v] of Object.entries(input.draftValues ?? {})) {
    if (v !== undefined && v !== null) mergedValues[k] = String(v).trim();
  }
  const secretSigs: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.secrets ?? {})) {
    if (typeof v === "string") {
      secretSigs[k] = v.trim() ? `str:${v.trim().length}` : "empty";
    } else if (v && typeof v === "object") {
      secretSigs[k] = v.set ? `set:${v.hint ?? ""}` : "unset";
    }
  }
  for (const [k, v] of Object.entries(input.draftSecrets ?? {})) {
    if (typeof v === "string" && v.trim().length > 0) {
      // Never embed raw secret text into fingerprints; record deterministic change marker only.
      secretSigs[k] = `draft:${v.trim().length}:${v.trim().slice(-2)}`;
    }
  }
  const valPart = Object.keys(mergedValues)
    .sort()
    .map((k) => `${k}=${mergedValues[k]}`)
    .join("&");
  const secPart = Object.keys(secretSigs)
    .sort()
    .map((k) => `${k}=${secretSigs[k]}`)
    .join("&");
  return [
    trimmed(input.assistantModelSig),
    input.inheritedFromAssistant ? "inh:1" : "inh:0",
    valPart,
    secPart,
  ].join("|");
}

export interface PluginProbeTicket {
  readonly pluginId: string;
  readonly epoch: number;
  readonly fingerprint: string;
}

/**
 * Per-plugin monotonic probe epoch fence.
 * Editing a model/field/secret or changing the assistant's primary model calls `invalidate(pluginId)`,
 * ensuring late in-flight probe responses from a superseded config can NEVER pollute newer state.
 */
export class PluginProbeEpochFence {
  private epochByPlugin = new Map<string, number>();
  private activeByPlugin = new Map<string, PluginProbeTicket>();

  epochOf(pluginId: string): number {
    return this.epochByPlugin.get(pluginId) ?? 0;
  }

  invalidate(pluginId: string): number {
    const next = this.epochOf(pluginId) + 1;
    this.epochByPlugin.set(pluginId, next);
    this.activeByPlugin.delete(pluginId);
    return next;
  }

  invalidateAll(): void {
    for (const id of [...this.epochByPlugin.keys()]) {
      this.invalidate(id);
    }
    this.activeByPlugin.clear();
  }

  begin(pluginId: string, fingerprint: string): PluginProbeTicket {
    const epoch = this.invalidate(pluginId);
    const ticket: PluginProbeTicket = { pluginId, epoch, fingerprint };
    this.activeByPlugin.set(pluginId, ticket);
    return ticket;
  }

  canCommit(ticket: PluginProbeTicket, currentFingerprint: string): boolean {
    if (this.epochOf(ticket.pluginId) !== ticket.epoch) return false;
    const active = this.activeByPlugin.get(ticket.pluginId);
    if (!active || active.epoch !== ticket.epoch) return false;
    return active.fingerprint === currentFingerprint;
  }

  finish(ticket: PluginProbeTicket): boolean {
    const active = this.activeByPlugin.get(ticket.pluginId);
    if (active && active.epoch === ticket.epoch) {
      this.activeByPlugin.delete(ticket.pluginId);
      return true;
    }
    return false;
  }
}

export interface PluginSaveTicket {
  readonly pluginId: string;
  readonly epoch: number;
  readonly draftEpoch: number;
  readonly modelSig: string;
}

export type PluginSaveOutcome = "current" | "stale_draft" | "stale_model" | "superseded";

/**
 * Shared single-source-of-truth concurrency & draft-epoch coordinator for Desktop and Mobile
 * plugin configuration forms (`test` probe + `save` / `clearSecret` writes).
 *
 * Guarantees:
 * 1. Single-flight `beginProbe` / `beginSave` per plugin (same-frame rapid clicks emit strictly 1 RPC).
 * 2. Editing a draft, switching the primary assistant model, or starting a save immediately invalidates
 *    and releases any active probe so UI never gets stuck in "测试中" or permanently disabled.
 * 3. Every save captures `(draftEpoch, modelSig)` at submission time; if the user edits newer draft B
 *    while save A is in flight, save A's response is classified `"stale_draft"` so draft B and any
 *    newer probe result on draft B are never overwritten or falsely marked saved.
 */
export class PluginConfigOperationFence {
  private readonly probeEpochByPlugin = new Map<string, number>();
  private readonly activeProbeByPlugin = new Map<string, PluginProbeTicket>();
  private readonly draftEpochByPlugin = new Map<string, number>();
  private readonly saveEpochByPlugin = new Map<string, number>();
  private readonly activeSaveByPlugin = new Map<string, PluginSaveTicket>();

  probeEpochOf(pluginId: string): number {
    return this.probeEpochByPlugin.get(pluginId) ?? 0;
  }

  draftEpochOf(pluginId: string): number {
    return this.draftEpochByPlugin.get(pluginId) ?? 0;
  }

  isProbing(pluginId: string): boolean {
    return this.activeProbeByPlugin.has(pluginId);
  }

  isSaving(pluginId: string): boolean {
    return this.activeSaveByPlugin.has(pluginId);
  }

  activeProbingPluginId(): string | null {
    for (const id of this.activeProbeByPlugin.keys()) return id;
    return null;
  }

  activeSavingPluginId(): string | null {
    for (const id of this.activeSaveByPlugin.keys()) return id;
    return null;
  }

  /** Record a user draft edit (bumps `draftEpoch` and immediately releases any active probe). */
  markDraftEdited(pluginId: string): boolean {
    this.draftEpochByPlugin.set(pluginId, this.draftEpochOf(pluginId) + 1);
    return this.invalidateProbe(pluginId);
  }

  /** Invalidate and immediately release any active probe for `pluginId`. */
  invalidateProbe(pluginId: string): boolean {
    this.probeEpochByPlugin.set(pluginId, this.probeEpochOf(pluginId) + 1);
    return this.activeProbeByPlugin.delete(pluginId);
  }

  /** Invalidate and immediately release active probes across all plugins (e.g. primary model switch). */
  invalidateAllProbes(): boolean {
    let released = this.activeProbeByPlugin.size > 0;
    const allIds = new Set([...this.probeEpochByPlugin.keys(), ...this.activeProbeByPlugin.keys()]);
    for (const id of allIds) {
      if (this.invalidateProbe(id)) released = true;
    }
    return released;
  }

  /** Single-flight probe acquisition: returns `null` if a probe is already in flight for `pluginId`. */
  beginProbe(pluginId: string, fingerprint: string): PluginProbeTicket | null {
    if (this.activeProbeByPlugin.has(pluginId)) return null;
    const epoch = this.probeEpochOf(pluginId) + 1;
    this.probeEpochByPlugin.set(pluginId, epoch);
    const ticket: PluginProbeTicket = { pluginId, epoch, fingerprint };
    this.activeProbeByPlugin.set(pluginId, ticket);
    return ticket;
  }

  canCommitProbe(ticket: PluginProbeTicket, currentFingerprint: string): boolean {
    if (this.probeEpochOf(ticket.pluginId) !== ticket.epoch) return false;
    const active = this.activeProbeByPlugin.get(ticket.pluginId);
    if (!active || active.epoch !== ticket.epoch) return false;
    return active.fingerprint === currentFingerprint;
  }

  finishProbe(ticket: PluginProbeTicket): boolean {
    const active = this.activeProbeByPlugin.get(ticket.pluginId);
    if (active && active.epoch === ticket.epoch) {
      this.activeProbeByPlugin.delete(ticket.pluginId);
      return true;
    }
    return false;
  }

  /** Single-flight save acquisition: returns `null` if a save is already in flight for `pluginId`. */
  beginSave(pluginId: string, modelSig: string): { ticket: PluginSaveTicket; cancelledProbe: boolean } | null {
    if (this.activeSaveByPlugin.has(pluginId)) return null;
    const cancelledProbe = this.invalidateProbe(pluginId);
    const epoch = (this.saveEpochByPlugin.get(pluginId) ?? 0) + 1;
    this.saveEpochByPlugin.set(pluginId, epoch);
    const ticket: PluginSaveTicket = {
      pluginId,
      epoch,
      draftEpoch: this.draftEpochOf(pluginId),
      modelSig: trimmed(modelSig),
    };
    this.activeSaveByPlugin.set(pluginId, ticket);
    return { ticket, cancelledProbe };
  }

  classifySaveCommit(ticket: PluginSaveTicket, currentModelSig: string): PluginSaveOutcome {
    const active = this.activeSaveByPlugin.get(ticket.pluginId);
    if (!active || active.epoch !== ticket.epoch) return "superseded";
    if (this.draftEpochOf(ticket.pluginId) !== ticket.draftEpoch) return "stale_draft";
    if (trimmed(currentModelSig) !== ticket.modelSig) return "stale_model";
    return "current";
  }

  finishSave(ticket: PluginSaveTicket): boolean {
    const active = this.activeSaveByPlugin.get(ticket.pluginId);
    if (active && active.epoch === ticket.epoch) {
      this.activeSaveByPlugin.delete(ticket.pluginId);
      return true;
    }
    return false;
  }
}

export type PluginConfigFieldsList = readonly PluginConfigField[];
