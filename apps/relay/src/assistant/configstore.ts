/**
 * The assistant's configuration as phones change it: the name, model
 * providers and their keys, the order models are tried in, the voice service,
 * and prompt edits. The server's own settings (environment, POCKET_CONFIG)
 * are the starting point; a phone's change overrides them, "reset" goes back.
 *
 * Keys and prompt edits are sealed (AES-256-GCM) with a key kept in a file
 * next to the database, so a copy of the database alone holds neither. A key
 * never leaves the relay again: phones see whether one is set and its last
 * four characters.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import {
  ASSISTANT_CONNECTOR_KINDS,
  ASSISTANT_ONBOARDING_STATUSES, MAX_SYNCED_ASSISTANT_CUSTOM_NAME_LEN,
  ASSISTANT_ONBOARDING_STEPS,
  FEATURE_ANNOUNCEMENT_OUTCOMES,
  applyAssistantOnboardingPatch,
  getCommonAcpHarnessEntry,
  getOfficialAssistantPluginMeta,
  isNonReasoningModelName,
  isValidFeatureAnnouncementId,
  recordFeatureAnnouncementReceipt,
  sanitizeUserLifecycleState,
} from "@herdr-pocket/protocol";
import type {
  AcpFallbackCandidate,
  ActionChainDiscoveredModel,
  DecisionBackendConfig,
  AssistantAcpConfig,
  AssistantConfigChange,
  AssistantConfigView,
  AssistantConnectorConfig,
  AssistantConnectorKind,
  AssistantExecutionMode,
  AssistantOnboardingPatch,
  AssistantOnboardingStatus,
  AssistantOnboardingStepId,
  AssistantPluginConfigPatch,
  AssistantPluginConfigView,
  AssistantSubAssistantConfig,
  ConfigSource,
  FeatureAnnouncementOutcome,
  KeyView,
  ModelAuth,
  ModelProtocol,
  ModelRef,
  PromptId,
  ProviderPatch,
  ProviderView,
  RpcErrorCode,
  UserLifecycleState,
  VoicePatch,
  VoiceProviderId,
  VoiceView,
} from "@herdr-pocket/protocol";
import { RESERVED, urlOk } from "../config.ts";
import type { Store } from "../store.ts";
import { isBlockedIp } from "./plugins.ts";
import type { LlmTarget } from "./llm.ts";
import type { PluginRuntimeConfigSlice } from "./pluginRuntime.ts";
import { exposesPluginSecret, publicPluginView, trimBaseUrl } from "./pluginCredentialScope.ts";
import {
  assistantDecision, CLOUD_MEDIA_PLUGINS, decisionBinding, pluginBinding,
  resolveMediaConfig, trustedAssistantTarget, type AssistantDecisionAccess,
} from "./pluginInheritance.ts";
import type { LiveConfig } from "./live.ts";
import type { PromptEdit } from "./prompts.ts";
import { MOSS_DEFAULTS, REALTIME_DEFAULTS } from "./providers.ts";
import {
  ALL_WEB_SEARCH_PROVIDERS,
  buildWebSearchView,
  loadWebSearchConfigFromEnv,
  parseWebSearchOrder,
  type WebFetchMode,
  type WebSearchConfig,
  type WebSearchKeys,
  type WebSearchProviderId,
  type WebSearchSettingsView,
} from "./websearch.ts";

/** What the server's own settings give (src/config.ts). */
export interface ServerSetup {
  targets: LlmTarget[];
  name?: string;
  firstByteMs?: number;
  live?: LiveConfig;
  webSearch?: WebSearchConfig;
}

/** The configuration in force: what the relay runs with, and what phones are shown. */
export interface EffectiveConfig {
  targets: LlmTarget[];
  fallbackTargets?: LlmTarget[];
  /** Dedicated model targets for the background sub-assistant ("从助理"). */
  subTargets?: LlmTarget[];
  executionMode: AssistantExecutionMode;
  autoFailover: boolean;
  /** Compact concise replies by default (concise conclusions + compact action cards). */
  compactReplies: boolean;
  acp: AssistantAcpConfig;
  subAssistant: AssistantSubAssistantConfig;
  connectors: AssistantConnectorConfig[];
  onboardingCompleted: boolean;
  name: string;
  firstByteMs?: number;
  live?: LiveConfig;
  view: AssistantConfigView & { compactReplies: boolean };
}

export class ConfigError extends Error {
  readonly status: number;
  readonly code: RpcErrorCode;
  constructor(status: number, code: RpcErrorCode, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

interface Sealed {
  iv: string;
  tag: string;
  data: string;
}

interface SavedProvider {
  /** Explicit user deletion, retained across server config reloads. */
  deleted?: true;
  label?: string;
  protocol?: ModelProtocol;
  baseUrl?: string;
  auth?: ModelAuth;
  key?: Sealed;
  /** The address (origin) the key was given for: it is never sent anywhere else. */
  keyFor?: string;
  pluginKeyFor?: string;
}

interface SavedVoice {
  /** Null: a phone turned voice calls off. */
  provider?: VoiceProviderId | null;
  url?: string;
  model?: string;
  voice?: string;
  speed?: number;
  key?: Sealed;
  keyFor?: string;
}

interface Saved {
  rev: number;
  name?: string;
  providers: Record<string, SavedProvider>;
  models?: ModelRef[];
  voice?: SavedVoice;
  executionMode?: AssistantExecutionMode;
  autoFailover?: boolean;
  compactReplies?: boolean;
  acp?: AssistantAcpConfig;
  subAssistant?: AssistantSubAssistantConfig;
  connectors?: AssistantConnectorConfig[];
  onboardingCompleted?: boolean;
  updatedAt?: number;
  updatedBy?: string;
}

const DEFAULT_ACP_CONFIG: AssistantAcpConfig = {
  harness: "omp",
  fallbackToModel: true,
  permissionMode: "auto",
  fallbacks: [],
};

const DEFAULT_SUB_ASSISTANT_DEBOUNCE_MS = 2_500;
const MIN_SUB_ASSISTANT_DEBOUNCE_MS = 250;
const MAX_SUB_ASSISTANT_DEBOUNCE_MS = 30_000;
const MAX_ACP_FALLBACKS = 8;
const MAX_CONNECTORS = 24;
const CONNECTOR_KINDS = new Set<string>(ASSISTANT_CONNECTOR_KINDS);
const CONNECTOR_HINT_LIMIT = 120;
const CONNECTOR_MESSAGE_LIMIT = 240;

const DEFAULT_SUB_ASSISTANT_CONFIG: AssistantSubAssistantConfig = {
  enabled: true,
  model: null,
  autoMemory: true,
  autoCalendar: true,
  autoWake: true,
  debounceMs: DEFAULT_SUB_ASSISTANT_DEBOUNCE_MS,
};

function sanitizeAcpConfig(raw: Partial<AssistantAcpConfig> | undefined, base: AssistantAcpConfig): AssistantAcpConfig {
  if (!raw) return { ...base, fallbacks: [...(base.fallbacks ?? [])] };
  const harness = text(raw.harness, 40) ?? base.harness ?? "omp";
  const harnessChanged = harness !== base.harness;
  const deviceId = raw.deviceId === "" ? undefined : (text(raw.deviceId, 80) ?? base.deviceId);
  // Switching to a different harness MUST NOT carry over the previous harness's model/effort
  // unless the caller explicitly supplied a new model/effort for the target harness.
  const model =
    raw.model === ""
      ? undefined
      : (text(raw.model, 120) ?? (harnessChanged ? undefined : base.model));
  const rawEffort =
    raw.effort === ""
      ? undefined
      : (text(raw.effort, 32) ?? (harnessChanged ? undefined : base.effort));
  const effort =
    rawEffort &&
    !(model && isNonReasoningModelName(model)) &&
    getCommonAcpHarnessEntry(harness)?.supportsEffort !== false
      ? rawEffort
      : undefined;
  const fallbackToModel = typeof raw.fallbackToModel === "boolean" ? raw.fallbackToModel : (base.fallbackToModel ?? true);
  const permissionMode =
    raw.permissionMode === "ask" || raw.permissionMode === "auto" || raw.permissionMode === "full"
      ? raw.permissionMode
      : (base.permissionMode ?? "auto");
  let fallbacks: AcpFallbackCandidate[] = [...(base.fallbacks ?? [])];
  if (Array.isArray(raw.fallbacks)) {
    fallbacks = [];
    for (const item of raw.fallbacks.slice(0, MAX_ACP_FALLBACKS)) {
      if (!item || typeof item !== "object") continue;
      const fh = text(item.harness, 40);
      const fm = text(item.model, 120);
      const fe = text(item.effort, 32);
      if (!fh && !fm) continue;
      fallbacks.push({ ...(fh ? { harness: fh } : {}), ...(fm ? { model: fm } : {}), ...(fe ? { effort: fe } : {}) });
    }
  }
  return {
    harness,
    ...(deviceId ? { deviceId } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    fallbacks,
    fallbackToModel,
    permissionMode,
  };
}

function sanitizeModelRefEffort(raw: unknown, model: string): string | undefined {
  const val = text(raw, 32)?.toLowerCase();
  if (!val || val === "auto" || val === "default") return undefined;
  if (isNonReasoningModelName(model)) return undefined;
  return val;
}

function sanitizeSubAssistantConfig(
  raw: Partial<AssistantSubAssistantConfig> | undefined,
  base: AssistantSubAssistantConfig,
): AssistantSubAssistantConfig {
  if (!raw) return { ...base };
  const enabled = typeof raw.enabled === "boolean" ? raw.enabled : base.enabled;
  const autoMemory = typeof raw.autoMemory === "boolean" ? raw.autoMemory : base.autoMemory;
  const autoCalendar = typeof raw.autoCalendar === "boolean" ? raw.autoCalendar : base.autoCalendar;
  const autoWake = typeof raw.autoWake === "boolean" ? raw.autoWake : base.autoWake;
  let model = base.model ?? null;
  if (raw.model === null) {
    model = null;
  } else if (raw.model && typeof raw.model === "object") {
    const p = text(raw.model.provider, 40);
    const m = text(raw.model.model, 120);
    const effort = m ? sanitizeModelRefEffort((raw.model as { effort?: unknown; reasoningEffort?: unknown }).effort ?? (raw.model as { reasoningEffort?: unknown }).reasoningEffort, m) : undefined;
    model = p && m ? { provider: p, model: m, ...(effort ? { effort } : {}) } : null;
  }
  const rawDebounce = typeof raw.debounceMs === "number" && Number.isFinite(raw.debounceMs) ? Math.round(raw.debounceMs) : (base.debounceMs ?? DEFAULT_SUB_ASSISTANT_DEBOUNCE_MS);
  const debounceMs = Math.max(MIN_SUB_ASSISTANT_DEBOUNCE_MS, Math.min(MAX_SUB_ASSISTANT_DEBOUNCE_MS, rawDebounce));
  return { enabled, model, autoMemory, autoCalendar, autoWake, debounceMs };
}

function sanitizeConnectors(raw: unknown): AssistantConnectorConfig[] {
  if (!Array.isArray(raw)) return [];
  const out: AssistantConnectorConfig[] = [];
  const seen = new Set<string>();
  for (const item of raw.slice(0, MAX_CONNECTORS)) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const id = text(obj.id, 48);
    const kind = typeof obj.kind === "string" && CONNECTOR_KINDS.has(obj.kind) ? (obj.kind as AssistantConnectorConfig["kind"]) : null;
    const label = text(obj.label, 64);
    if (!id || !kind || !label || seen.has(id)) continue;
    seen.add(id);
    const endpoint = text(obj.endpoint, 512);
    const accountHint = text(obj.accountHint, CONNECTOR_HINT_LIMIT);
    const lastTestMessage = text(obj.lastTestMessage, CONNECTOR_MESSAGE_LIMIT);
    const lastTestedAt = obj.lastTestedAt;
    const note = text(obj.note, 240);
    const pollIntervalMin =
      typeof obj.pollIntervalMin === "number" && Number.isFinite(obj.pollIntervalMin)
        ? Math.max(5, Math.min(1440, Math.round(obj.pollIntervalMin)))
        : undefined;
    const region = obj.region === "feishu" || obj.region === "lark" ? obj.region : undefined;
    const botName = text(obj.botName, 64);
    const ownerPaired = typeof obj.ownerPaired === "boolean" ? obj.ownerPaired : undefined;
    out.push({
      id,
      kind,
      label,
      enabled: obj.enabled !== false,
      ...(obj.role === "im" || obj.role === "subscription" ? { role: obj.role } : {}),
      ...(accountHint ? { accountHint } : {}),
      ...(typeof lastTestedAt === "number" && Number.isSafeInteger(lastTestedAt) && lastTestedAt > 0 ? { lastTestedAt } : {}),
      ...(typeof obj.lastTestOk === "boolean" ? { lastTestOk: obj.lastTestOk } : {}),
      ...(lastTestMessage ? { lastTestMessage } : {}),
      ...(endpoint ? { endpoint } : {}),
      ...(pollIntervalMin !== undefined ? { pollIntervalMin } : {}),
      ...(note ? { note } : {}),
      ...(region ? { region } : {}),
      ...(botName ? { botName } : {}),
      ...(ownerPaired !== undefined ? { ownerPaired } : {}),
    });
  }
  return out;
}

type SavedPrompts = Partial<Record<PromptId, { sealed: Sealed; updatedAt: number; updatedBy: string }>>;

const CONFIG_KEY = "assistant.config";
const PROMPTS_KEY = "assistant.prompts";
const WEB_SEARCH_KEY = "assistant.webSearch";
const CONNECTOR_SECRETS_KEY = "assistant.connectorSecrets";
const GENERIC_CONNECTOR_SECRETS_KEY = "assistant.connectorVaultSecrets";
const PLUGIN_CONFIGS_KEY = "assistant.pluginConfigs";
export interface GenericConnectorVaultSecret { kind: AssistantConnectorKind; secrets: Record<string, string>; updatedAt: number }
export type ConnectorConnectedListener = (transitions: Array<{ connector: AssistantConnectorConfig; by: string }>) => void;
const LIFECYCLE_KEY = "assistant.lifecycle";
const VALID_ONBOARDING_STATUSES = new Set<string>(ASSISTANT_ONBOARDING_STATUSES);
const VALID_ONBOARDING_STEPS = new Set<string>(ASSISTANT_ONBOARDING_STEPS);
const VALID_ANNOUNCEMENT_OUTCOMES = new Set<string>(FEATURE_ANNOUNCEMENT_OUTCOMES);

export interface FeishuConnectorSecret {
  kind: "feishu";
  region: "feishu" | "lark";
  appId: string;
  appSecret: string;
  ownerOpenId?: string;
  botOpenId?: string;
  botName?: string;
  allowedOpenIds?: string[];
  updatedAt?: number;
}

export interface QqConnectorSecret {
  kind: "qq";
  appId: string;
  appSecret: string;
  ownerOpenId?: string;
  botName?: string;
  allowedOpenIds?: string[];
  updatedAt?: number;
}

export interface WechatConnectorSecret {
  kind: "wechat";
  botToken: string;
  baseUrl: string;
  botId?: string;
  ownerIlinkId?: string;
  lastContextToken?: string;
  updatesBuf?: string;
  botName?: string;
  allowedIlinkIds?: string[];
  updatedAt?: number;
  appSecret?: undefined;
  ownerOpenId?: undefined;
}

export interface WecomConnectorSecret {
  kind: "wecom";
  botId: string;
  secret: string;
  wsUrl?: string;
  ownerUserId?: string;
  botName?: string;
  allowedUserIds?: string[];
  updatedAt?: number;
  appSecret?: undefined;
  ownerOpenId?: undefined;
}

export interface DingtalkConnectorSecret {
  kind: "dingtalk";
  clientId: string;
  clientSecret: string;
  ownerStaffId?: string;
  botName?: string;
  allowedStaffIds?: string[];
  updatedAt?: number;
  appSecret?: undefined;
  ownerOpenId?: undefined;
}

export type ConnectorSecretRecord =
  | FeishuConnectorSecret
  | QqConnectorSecret
  | WechatConnectorSecret
  | WecomConnectorSecret
  | DingtalkConnectorSecret;

function isValidConnectorSecretRecord(raw: unknown): raw is ConnectorSecretRecord {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  switch (r.kind) {
    case "feishu":
      return typeof r.appId === "string" && r.appId.trim().length > 0 && typeof r.appSecret === "string" && r.appSecret.trim().length > 0;
    case "qq":
      return typeof r.appId === "string" && r.appId.trim().length > 0 && typeof r.appSecret === "string" && r.appSecret.trim().length > 0;
    case "wechat":
      return typeof r.botToken === "string" && r.botToken.trim().length > 0 && typeof r.baseUrl === "string" && r.baseUrl.trim().length > 0;
    case "wecom":
      return typeof r.botId === "string" && r.botId.trim().length > 0 && typeof r.secret === "string" && r.secret.trim().length > 0;
    case "dingtalk":
      return typeof r.clientId === "string" && r.clientId.trim().length > 0 && typeof r.clientSecret === "string" && r.clientSecret.trim().length > 0;
    default:
      return false;
  }
}

type SavedConnectorSecrets = Record<string, { sealed: Sealed; updatedAt: number; updatedBy: string }>;

interface SavedPluginConfigEntry {
  preferAssistant?: true; // a subsequent manual save drops the preference, not the preserved model
  values: Record<string, string | number | boolean>;
  secrets: Record<string, Sealed>;
  updatedAt: number;
  updatedBy: string;
}

type SavedPluginConfigs = Record<string, SavedPluginConfigEntry>;

interface SavedWebSearch {
  order?: WebSearchProviderId[];
  fetchMode?: WebFetchMode;
  keys?: Partial<Record<keyof WebSearchKeys, Sealed>>;
  updatedAt?: number;
  updatedBy?: string;
}
const PROVIDER_ID = /^[a-z][a-z0-9-]{0,31}$/;
const PROTOCOLS: ModelProtocol[] = ["openai", "openai-responses", "anthropic", "gemini", "ollama"];
const AUTHS: ModelAuth[] = ["bearer", "x-api-key", "api-key", "x-goog-api-key", "none"];
const VOICES: VoiceProviderId[] = ["moss-live", "openai-realtime"];
const MAX_MODELS = 12;
const MAX_PROMPT = 20_000;

/** AES-256-GCM with a key in a file of its own (created on first use, owner-only). */
export class Sealer {
  private readonly key: Buffer;

  /** `path` null: the key lives in memory only (an in-memory database). */
  constructor(path: string | null) {
    if (!path) {
      this.key = randomBytes(32);
      return;
    }
    try {
      this.key = Buffer.from(readFileSync(path, "utf8").trim(), "base64");
      if (this.key.length !== 32) throw new Error(`${path} does not hold a 32-byte key`);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      this.key = randomBytes(32);
      writeFileSync(path, `${this.key.toString("base64")}\n`, { mode: 0o600, flag: "wx" });
    }
  }

  seal(plain: string): Sealed {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    const data = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return { iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: data.toString("base64") };
  }

  hmacSha256(data: string): string {
    return createHmac("sha256", this.key).update(data, "utf8").digest("base64url");
  }

  /** Undefined when it cannot be opened (another key file, a damaged value). */
  open(s: Sealed | undefined): string | undefined {
    if (!s) return undefined;
    try {
      const d = createDecipheriv("aes-256-gcm", this.key, Buffer.from(s.iv, "base64"));
      d.setAuthTag(Buffer.from(s.tag, "base64"));
      return Buffer.concat([d.update(Buffer.from(s.data, "base64")), d.final()]).toString("utf8");
    } catch {
      return undefined;
    }
  }
}

function keyView(key: string | undefined, from: ConfigSource | null): KeyView {
  return key ? { set: true, hint: key.length > 8 ? key.slice(-4) : null, from } : { set: false, hint: null, from: null };
}

/** Scheme, host and port: a key goes only to the address it was given for. */
function originOf(u: string | undefined): string {
  try {
    return u ? new URL(u).origin : "";
  } catch {
    return "";
  }
}

const text = (v: unknown, max: number): string | undefined => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);

export class ConfigStore {
  private readonly store: Store;
  private readonly sealer: Sealer;
  private readonly base: ServerSetup;
  private readonly connectorConnectedListeners = new Set<ConnectorConnectedListener>();

  constructor(store: Store, sealer: Sealer, base: ServerSetup) {
    this.store = store;
    this.sealer = sealer;
    this.base = base;
    // Migrate old phone credentials once, before the first edit. A bare origin alone cannot
    // authorize a server-only tenant path that the phone never persisted.
    const s = this.saved();
    let migrated = false;
    for (const [id, row] of Object.entries(s.providers)) {
      if (!row?.key || row.pluginKeyFor !== undefined || row.deleted) continue;
      const base = this.base.targets.find(t => t.provider === id);
      const url = row.baseUrl ?? base?.baseUrl;
      const origin = originOf(url);
      const known = row.baseUrl || url === origin || url === origin + "/v1" || url === origin + "/v1beta";
      row.pluginKeyFor = known && origin && row.keyFor === origin ? pluginBinding({ ...base, ...row }) : "";
      migrated = true;
    }
    if (migrated) store.putSetting(CONFIG_KEY, s);
    // Pin legacy dedicated keys before any settings edit can change their original destination.
    const legacy = store.getSetting<Sealed & { boundTo?: string }>("assistant.action_chain_api_key_sealed");
    if (legacy?.iv && !legacy.boundTo) {
      const boundTo = decisionBinding(store.getSetting<DecisionBackendConfig>("assistant.action_chain_backend"));
      store.putSetting("assistant.action_chain_api_key_sealed", { ...legacy, boundTo });
    }
  }

  onConnectorConnected(listener: ConnectorConnectedListener): () => void {
    this.connectorConnectedListeners.add(listener);
    return () => { this.connectorConnectedListeners.delete(listener); };
  }

  private saved(): Saved {
    const s = this.store.getSetting<Saved>(CONFIG_KEY);
    return s && typeof s.rev === "number" ? { ...s, providers: s.providers ?? {} } : { rev: 0, providers: {} };
  }

  rev(): number {
    return this.saved().rev;
  }

  hmacAnchor(data: string): string {
    return this.sealer.hmacSha256(data);
  }

  sealActionChainApiKey(plain: string | null): void {
    const keyName = "assistant.action_chain_api_key_sealed";
    if (plain === null || !plain.trim()) {
      this.store.putSetting(keyName, null);
      return;
    }
    const trimmed = plain.trim();
    if (trimmed.length > 512 || /\s/.test(trimmed)) {
      throw new ConfigError(400, "bad_request", "行动链 API Key 格式无效（不能包含空白或过长）");
    }
    const boundTo = decisionBinding(this.store.getSetting<DecisionBackendConfig>("assistant.action_chain_backend"));
    this.store.putSetting(keyName, { ...this.sealer.seal(trimmed), boundTo });
  }

  getActionChainApiKey(): { hasKey: boolean; preview?: string; secret?: string; boundTo?: string } {
    const raw = this.store.getSetting<(Sealed & { boundTo?: string }) | null>("assistant.action_chain_api_key_sealed");
    if (!raw || typeof raw !== "object" || typeof raw.iv !== "string" || typeof raw.data !== "string") {
      return { hasKey: false };
    }
    const secret = this.sealer.open(raw);
    if (!secret) return { hasKey: false };
    const preview = secret.length > 8 ? `${secret.slice(0, 3)}…${secret.slice(-4)}` : "已设置";
    return { hasKey: true, preview, secret, boundTo: raw.boundTo };
  }

  /** Only the selected cloud model is eligible; never scan fallback, deleted or other providers. */
  private currentPluginProvider() {
    const s = this.saved();
    const selected = (s.models ?? this.base.targets)[0];
    if (!selected || s.executionMode === "acp") return;
    const row = this.providers(s, []).get(selected.provider);
    if (!row?.target || row.issue || (s.providers[selected.provider]?.key && row.view.key.from !== "phone")) return;
    const server = this.base.targets.find(t => t.provider === selected.provider);
    const binding = row.view.key.from === "phone"
      ? s.providers[selected.provider]?.pluginKeyFor
      : server && pluginBinding(server);
    return trustedAssistantTarget({ ...row.target, model: selected.model }, binding);
  }

  resolveAssistantDecision(backend?: DecisionBackendConfig | null): AssistantDecisionAccess | undefined {
    if (this.store.getSetting("assistant.action_chain_api_key_sealed")) return;
    return assistantDecision(this.currentPluginProvider(), backend);
  }

  getAssistantProviderApiKey(providerId: string): string | undefined {
    const target = this.currentPluginProvider();
    if (target && (target.provider === providerId || (target.gemini && providerId === "gemini"))) return target.apiKey;
    return undefined;
  }

  listAssistantDecisionCandidates(): ActionChainDiscoveredModel[] {
    const access = assistantDecision(this.currentPluginProvider());
    if (!access || access.backend.provider === "mock") return [];
    const { provider, model, baseUrl, localAuthSource, supportsImages, bypassProxy } = access.backend;
    return [{
      id: `${localAuthSource}:${model}`, label: model!, model: model!, provider, baseUrl,
      source: "assistant", sourceLabel: access.effectiveProviderLabel, localAuthSource, supportsImages,
      bypassProxy, ready: true, authHint: "复用当前助理模型服务的密钥",
    }];
  }

  // ---------------------------------------------------------------------------
  // What is in force
  // ---------------------------------------------------------------------------

  effective(): EffectiveConfig {
    const s = this.saved();
    const warnings: string[] = [];
    const providers = this.providers(s, warnings);
    const models: ModelRef[] = (
      s.models ??
      this.base.targets.map((t) => {
        const eff = sanitizeModelRefEffort(t.reasoningEffort ?? t.effort, t.model);
        return { provider: t.provider, model: t.model, ...(eff ? { effort: eff } : {}) };
      })
    )
      .filter((m) => !s.providers[m.provider]?.deleted)
      .map((m) => {
        const eff = sanitizeModelRefEffort(m.effort, m.model);
        return { provider: m.provider, model: m.model, ...(eff ? { effort: eff } : {}) };
      });
    const targets: LlmTarget[] = [];
    const named = (id: string) => providers.get(id)?.view.label ?? id;
    for (const m of models) {
      const p = providers.get(m.provider);
      if (!p) warnings.push(`模型 ${m.model}：服务商 ${m.provider} 已经不在了。`);
      else if (p.issue) warnings.push(`模型 ${m.model} 现在用不了：${named(m.provider)}${p.issue}。`);
      else targets.push({ ...p.target!, model: m.model, ...(m.effort ? { reasoningEffort: m.effort } : {}) });
    }
    const fallbackTargets: LlmTarget[] = [];
    if (s.models) {
      const seen = new Set(targets.map((t) => `${t.provider}\0${t.model}`));
      for (const bt of this.base.targets) {
        const key = `${bt.provider}\0${bt.model}`;
        if (seen.has(key)) continue;
        const p = providers.get(bt.provider);
        if (!p || p.issue || !p.target) continue;
        seen.add(key);
        const btEffort = sanitizeModelRefEffort(bt.reasoningEffort ?? bt.effort, bt.model);
        fallbackTargets.push({ ...p.target, model: bt.model, ...(btEffort ? { reasoningEffort: btEffort } : {}) });
      }
    }
    const executionMode: AssistantExecutionMode = s.executionMode === "acp" ? "acp" : "model";
    const acp = sanitizeAcpConfig(s.acp, DEFAULT_ACP_CONFIG);
    const autoFailover = typeof s.autoFailover === "boolean" ? s.autoFailover : acp.fallbackToModel !== false;
    const compactReplies = s.compactReplies !== false;
    const subAssistant = sanitizeSubAssistantConfig(s.subAssistant, DEFAULT_SUB_ASSISTANT_CONFIG);
    const connectors = sanitizeConnectors(s.connectors);
    const lifecycleState = this.lifecycle();
    const onboardingCompleted =
      Boolean(s.onboardingCompleted) || lifecycleState.onboarding.status === "completed";

    const subTargets: LlmTarget[] = [];
    if (subAssistant.model) {
      const sp = providers.get(subAssistant.model.provider);
      if (sp && !sp.issue && sp.target) {
        const subEffort = sanitizeModelRefEffort(subAssistant.model.effort, subAssistant.model.model);
        subTargets.push({ ...sp.target, model: subAssistant.model.model, ...(subEffort ? { reasoningEffort: subEffort } : {}) });
      }
    }
    for (const t of targets) {
      if (!subTargets.some((x) => x.provider === t.provider && x.model === t.model)) {
        subTargets.push(t);
      }
    }

    if (!targets.length && executionMode !== "acp") warnings.push("没有能用的文字模型：小羊只能说自己还没配好。");
    const voice = this.voice(s, warnings);
    const name = s.name ?? this.base.name ?? (this.store.firstConversation === "new-install" ? "" : "小羊");
    return {
      targets,
      ...(fallbackTargets.length ? { fallbackTargets } : {}),
      ...(subTargets.length ? { subTargets } : {}),
      executionMode, autoFailover, compactReplies, acp, subAssistant, connectors, onboardingCompleted, name,
      ...(this.base.firstByteMs ? { firstByteMs: this.base.firstByteMs } : {}),
      ...(voice.live ? { live: voice.live } : {}),
      view: {
        rev: s.rev, name: name || "助理",
        ...(this.store.firstConversation ? { firstConversation: name || onboardingCompleted ? "established" : "unnamed" } as const : {}),
        providers: [...providers.values()].map((p) => p.view), models, voice: voice.view,
        executionMode, autoFailover, compactReplies, acp, subAssistant, connectors, onboardingCompleted,
        edited: !!(s.name || s.models || (s.voice && Object.keys(s.voice).length) || Object.keys(s.providers).length ||
          s.executionMode || s.autoFailover !== undefined || s.compactReplies !== undefined || s.acp || s.subAssistant ||
          (s.connectors && s.connectors.length) || s.onboardingCompleted),
        ...(s.updatedAt ? { updatedAt: s.updatedAt, updatedBy: s.updatedBy } : {}),
        warnings,
      },
    };
  }

  /** Server providers first (in the order their models come), then the ones phones added. */
  private providers(s: Saved, warnings: string[]): Map<string, { target?: Omit<LlmTarget, "model">; view: ProviderView; issue?: string }> {
    const server = new Map<string, Omit<LlmTarget, "model">>();
    for (const { model: _, reasoningEffort: _re, effort: _ef, ...p } of this.base.targets) if (!server.has(p.provider)) server.set(p.provider, p);
    const ids = [...server.keys(), ...Object.keys(s.providers).filter((id) => !server.has(id))];
    const out = new Map<string, { target?: Omit<LlmTarget, "model">; view: ProviderView; issue?: string }>();
    for (const id of ids) {
      const b = server.get(id);
      const o = s.providers[id] ?? {};
      if (o.deleted) continue;
      const protocol = o.protocol ?? b?.protocol ?? "openai";
      const baseUrl = o.baseUrl ?? b?.baseUrl ?? "";
      const origin = originOf(baseUrl);
      const opened = this.sealer.open(o.key);
      if (o.key && opened === undefined) warnings.push(`${o.label ?? id} 在手机上设的密钥读不出来了（服务器的密钥文件换过），请重新设一次。`);
      // A key goes only to the address it was given for: moving the address does not take the key along.
      const phoneKey = opened !== undefined && o.keyFor === origin ? opened : undefined;
      const serverKey = b?.apiKey && originOf(b.baseUrl) === origin ? b.apiKey : undefined;
      const apiKey = phoneKey ?? serverKey;
      const auth = o.auth ?? b?.auth;
      const view: ProviderView = {
        id,
        ...(o.label ? { label: o.label } : {}),
        protocol,
        baseUrl,
        ...(auth ? { auth } : {}),
        key: keyView(apiKey, phoneKey ? "phone" : serverKey ? "server" : null),
        from: b ? "server" : "phone",
      };
      // A server provider the relay already took without a key (a local model) or Ollama needs none.
      const keyless = auth === "none" || protocol === "ollama" || (b !== undefined && !b.apiKey && !o.key && originOf(b.baseUrl) === origin);
      const moved = !apiKey && (opened !== undefined || !!b?.apiKey);
      const issue = !urlOk(baseUrl, ["http:", "https:"]) ? " 的地址不对" : !apiKey && !keyless ? (moved ? " 换了地址，密钥要重新填一次" : " 还没有密钥") : undefined;
      const { apiKey: _, ...rest } = b ?? ({} as Partial<Omit<LlmTarget, "model">>);
      const target = issue ? undefined : { ...rest, provider: id, protocol, baseUrl, ...(apiKey ? { apiKey } : {}), ...(auth ? { auth } : {}) };
      out.set(id, { ...(target ? { target } : {}), view, ...(issue ? { issue } : {}) });
    }
    return out;
  }

  private voice(s: Saved, warnings: string[]): { live?: LiveConfig; view: VoiceView } {
    const b = this.base.live;
    const o = s.voice ?? {};
    const provider = o.provider !== undefined ? o.provider : b ? (b.provider ?? "moss-live") : null;
    const opened = this.sealer.open(o.key);
    if (o.key && opened === undefined) warnings.push("语音在手机上设的密钥读不出来了（服务器的密钥文件换过），请重新设一次。");
    if (!provider) return { view: { provider: null, key: keyView(undefined, null) } };
    // The server's voice settings count only for the same service: a MOSS key is no OpenAI key.
    const same = b && (b.provider ?? "moss-live") === provider ? b : undefined;
    const moss = provider === "moss-live";
    const url = o.url ?? same?.url ?? (moss ? MOSS_DEFAULTS.url : REALTIME_DEFAULTS.url);
    const phoneKey = opened !== undefined && o.keyFor === originOf(url) ? opened : undefined;
    const serverKey = same?.apiKey && originOf(same.url) === originOf(url) ? same.apiKey : undefined;
    const apiKey = phoneKey ?? serverKey;
    const model = o.model ?? same?.model ?? (moss ? MOSS_DEFAULTS.model : REALTIME_DEFAULTS.model);
    const voice = o.voice ?? same?.voice ?? (moss ? undefined : REALTIME_DEFAULTS.voice);
    const speed = o.speed ?? same?.speed ?? (moss ? MOSS_DEFAULTS.speed : undefined);
    const view: VoiceView = { provider, url, model, ...(voice ? { voice } : {}), ...(speed ? { speed } : {}), key: keyView(apiKey, phoneKey ? "phone" : serverKey ? "server" : null) };
    if (!apiKey) {
      warnings.push("语音还没有密钥：电话打不通。");
      return { view };
    }
    if (!urlOk(url, ["ws:", "wss:"])) {
      warnings.push("语音的地址要以 ws:// 或 wss:// 开头：电话打不通。");
      return { view };
    }
    const common = { url, apiKey, model, ...(voice ? { voice } : {}), ...(speed ? { speed } : {}) };
    if (moss) return { live: { ...(same ?? {}), provider: "moss-live", ...common }, view };
    const r = same?.provider === "openai-realtime" ? same : undefined;
    const noiseReduction = r?.noiseReduction !== undefined ? r.noiseReduction : r?.auth === "api-key" ? undefined : ("near_field" as const);
    return {
      live: {
        dialect: "ga",
        vad: "server_vad",
        language: "zh",
        transcribeModel: REALTIME_DEFAULTS.transcribeModel,
        inputRate: REALTIME_DEFAULTS.rate,
        outputRate: REALTIME_DEFAULTS.rate,
        ...(noiseReduction !== undefined ? { noiseReduction } : {}),
        ...(r ?? {}),
        provider: "openai-realtime",
        ...common,
      },
      view,
    };
  }

  // ---------------------------------------------------------------------------
  // Changes from a phone
  // ---------------------------------------------------------------------------

  /** Applies one change from a phone, all or nothing. Returns a line for the log (never a key). */
  apply(change: AssistantConfigChange & { compactReplies?: boolean }, by: string): string {
    const s = this.saved();
    if (typeof change?.rev !== "number" || change.rev !== s.rev) throw new ConfigError(409, "conflict", "另一台手机刚改过设置，先刷新再改。");
    const now = Date.now();
    if (change.reset) {
      this.store.putSetting(CONFIG_KEY, { rev: s.rev + 1, providers: {}, updatedAt: now, updatedBy: by } satisfies Saved);
      this.pruneConnectorSecrets(new Set());
      this.store.putSetting(PLUGIN_CONFIGS_KEY, {});
      return "went back to the server's settings";
    }
    const next: Saved = structuredClone(s);
    const said: string[] = [];
    if (change.name !== undefined) {
      const name = text(change.name, MAX_SYNCED_ASSISTANT_CUSTOM_NAME_LEN);
      if (name) next.name = name;
      else delete next.name;
      said.push(`name ${name ?? "(server's)"}`);
    }
    if (change.providers !== undefined) {
      if (!Array.isArray(change.providers)) throw new ConfigError(400, "bad_request", "服务商列表需要是数组。");
      for (const p of change.providers) {
        if (!p || typeof p !== "object" || Array.isArray(p)) throw new ConfigError(400, "bad_request", "服务商配置格式无效。");
        said.push(this.applyProvider(next, p));
      }
    }
    const removed = new Set(change.providers?.filter(p => p.remove).map(p => p.id.trim()));
    const defaults = this.base.targets.map(({ provider, model }) => ({ provider, model }));
    const active = (s.models ?? defaults).filter(m => !s.providers[m.provider]?.deleted);
    const removingLast = active.length > 0 && active.every(m => removed.has(m.provider));
    // Never silently disable the assistant. Explicitly clearing all active model
    // references in the same transaction is required for the last deletion.
    if (removingLast && change.models === undefined) throw new ConfigError(400, "bad_request", "请同时移除正在使用的模型。");
    if (change.models !== undefined) {
      if (!Array.isArray(change.models) || (!change.models.length && !removingLast)) throw new ConfigError(400, "bad_request", "至少要留一个模型。");
      if (change.models.length > MAX_MODELS) throw new ConfigError(400, "bad_request", `最多 ${MAX_MODELS} 个模型。`);
      const seen = new Set<string>();
      next.models = [];
      for (const m of change.models) {
        const provider = typeof m?.provider === "string" ? m.provider : "";
        const model = text(m?.model, 120);
        if (!model) throw new ConfigError(400, "bad_request", "模型名是空的。");
        if (seen.has(`${provider}:${model}`)) continue;
        seen.add(`${provider}:${model}`);
        const rawEffort = (m as { effort?: unknown; reasoningEffort?: unknown })?.effort ??
          (m as { reasoningEffort?: unknown })?.reasoningEffort;
        const effort = sanitizeModelRefEffort(rawEffort, model);
        next.models.push({ provider, model, ...(effort ? { effort } : {}) });
      }
      said.push(`models ${next.models.map((m) => `${m.provider}:${m.model}${m.effort ? `:${m.effort}` : ""}`).join(",")}`);
    }
    if (change.voice !== undefined) {
      if (!change.voice || typeof change.voice !== "object" || Array.isArray(change.voice)) {
        throw new ConfigError(400, "bad_request", "语音配置格式无效。");
      }
      said.push(this.applyVoice(next, change.voice));
    }
    if (change.executionMode !== undefined) {
      if (change.executionMode !== "model" && change.executionMode !== "acp") {
        throw new ConfigError(400, "bad_request", "执行模式仅支持 model 或 acp。");
      }
      next.executionMode = change.executionMode;
      said.push(`mode ${change.executionMode}`);
    }
    if (change.autoFailover !== undefined) {
      if (typeof change.autoFailover !== "boolean") throw new ConfigError(400, "bad_request", "autoFailover 需要是布尔值。");
      next.autoFailover = change.autoFailover;
      said.push(`autoFailover ${change.autoFailover ? "on" : "off"}`);
    }
    if (change.compactReplies !== undefined) {
      if (typeof change.compactReplies !== "boolean") throw new ConfigError(400, "bad_request", "compactReplies 需要是布尔值。");
      next.compactReplies = change.compactReplies;
      said.push(`compactReplies ${change.compactReplies ? "on" : "off"}`);
    }
    if (change.acp !== undefined) {
      if (change.acp === null) {
        delete next.acp;
        said.push("acp reset");
      } else if (typeof change.acp === "object" && !Array.isArray(change.acp)) {
        const curAcp = sanitizeAcpConfig(next.acp, DEFAULT_ACP_CONFIG);
        next.acp = sanitizeAcpConfig(change.acp, curAcp);
        if (typeof change.acp.fallbackToModel === "boolean" && change.autoFailover === undefined) {
          next.autoFailover = change.acp.fallbackToModel;
        } else if (typeof change.autoFailover === "boolean" && change.acp.fallbackToModel === undefined) {
          next.acp = { ...next.acp, fallbackToModel: change.autoFailover };
        }
        said.push(`acp ${next.acp.harness}${next.acp.model ? `:${next.acp.model}` : ""}`);
      } else {
        throw new ConfigError(400, "bad_request", "ACP 配置格式无效。");
      }
    } else if (typeof change.autoFailover === "boolean") {
      const curAcp = sanitizeAcpConfig(next.acp, DEFAULT_ACP_CONFIG);
      next.acp = { ...curAcp, fallbackToModel: change.autoFailover };
    }
    if (change.subAssistant !== undefined) {
      if (!change.subAssistant || typeof change.subAssistant !== "object" || Array.isArray(change.subAssistant)) {
        throw new ConfigError(400, "bad_request", "从助理配置格式无效。");
      }
      const curSub = sanitizeSubAssistantConfig(next.subAssistant, DEFAULT_SUB_ASSISTANT_CONFIG);
      next.subAssistant = sanitizeSubAssistantConfig(change.subAssistant, curSub);
      said.push(`subAssistant ${next.subAssistant.enabled ? "on" : "off"}`);
    }
    if (change.connectors !== undefined) {
      if (!Array.isArray(change.connectors)) {
        throw new ConfigError(400, "bad_request", "连接器列表需要是数组。");
      }
      next.connectors = sanitizeConnectors(change.connectors);
      said.push(`connectors ${next.connectors.length}`);
    }
    if (typeof change.onboardingCompleted === "boolean") {
      next.onboardingCompleted = change.onboardingCompleted;
      said.push(`onboarding ${change.onboardingCompleted ? "done" : "reset"}`);
    }

    // Every model must name a provider that is still there.
    const known = new Set([...this.base.targets.map((t) => t.provider), ...Object.keys(next.providers)]);
    for (const [id, provider] of Object.entries(next.providers)) if (provider.deleted) known.delete(id);
    if (change.models === undefined && next.models) next.models = next.models.filter(m => !removed.has(m.provider));
    for (const m of next.models ?? defaults.filter(m => !next.providers[m.provider]?.deleted)) {
      if (!known.has(m.provider)) throw new ConfigError(400, "bad_request", `模型 ${m.model} 用的服务商 ${m.provider} 不存在。`);
    }
    const prevConnectors = change.connectors !== undefined ? sanitizeConnectors(s.connectors) : null;
    next.rev = s.rev + 1; next.updatedAt = now; next.updatedBy = by;
    this.store.putSetting(CONFIG_KEY, next);
    if (change.connectors !== undefined) {
      const nextList = next.connectors ?? [];
      this.pruneConnectorSecrets(new Set(nextList.map((c) => c.id)));
      if (this.connectorConnectedListeners.size > 0 && prevConnectors) {
        const isReady = (c: AssistantConnectorConfig) =>
          c.enabled && !(c.lastTestOk === false && c.liveState !== "connected") &&
          (c.lastTestOk === true || c.liveState === "connected" || this.hasConnectorVaultSecret(c.id) || Boolean(c.endpoint?.trim()));
        const prevById = new Map(prevConnectors.map((c) => [c.id, c] as const));
        const transitions = nextList
          .filter((c) => isReady(c) && (!prevById.has(c.id) || !isReady(prevById.get(c.id)!)))
          .map((connector) => ({ connector, by }));
        if (transitions.length > 0) for (const fn of this.connectorConnectedListeners) fn(transitions);
      }
    }
    return said.join("; ") || "nothing changed";
  }

  private applyProvider(next: Saved, p: ProviderPatch): string {
    const id = typeof p?.id === "string" ? p.id.trim() : "";
    if (!PROVIDER_ID.test(id) || RESERVED.has(id)) throw new ConfigError(400, "bad_request", `服务商的名字“${id}”不行：用小写字母、数字和短横线，字母开头。`);
    const server = this.base.targets.some((t) => t.provider === id);
    if (p.reset && p.remove) throw new ConfigError(400, "bad_request", "不能同时删除和恢复同一服务商。");
    if (p.reset) {
      if (!server) throw new ConfigError(400, "bad_request", "只有服务器上配的服务商才能恢复默认。");
      if (next.providers[id]?.deleted && next.models?.length === 0) delete next.models;
      delete next.providers[id];
      return `provider ${id} reset`;
    }
    if (p.remove) {
      if (server) next.providers[id] = { deleted: true };
      else delete next.providers[id];
      return `provider ${id} removed`;
    }
    const o: SavedProvider = { ...(next.providers[id] ?? {}) };
    if (o.deleted) throw new ConfigError(400, "bad_request", "请先恢复已删除的服务器服务商。");
    const isNew = !server && !next.providers[id];
    const said: string[] = [];
    if (p.label !== undefined) {
      const label = text(p.label, 40);
      if (label) o.label = label;
      else delete o.label;
    }
    if (p.protocol !== undefined) {
      if (!PROTOCOLS.includes(p.protocol)) throw new ConfigError(400, "bad_request", `协议只能是 ${PROTOCOLS.join("、")}。`);
      o.protocol = p.protocol;
    }
    if (p.baseUrl !== undefined) {
      const u = text(p.baseUrl, 300)?.replace(/\/+$/, "");
      if (u && u !== p.baseUrl.trim().replace(/\/+$/, "")) throw new ConfigError(400, "bad_request", "服务地址过长或包含非法字符。");
      if (!u || !urlOk(u, ["http:", "https:"])) throw new ConfigError(400, "bad_request", "地址要以 http:// 或 https:// 开头。");
      o.baseUrl = u;
      said.push("address");
    }
    if (p.auth !== undefined) {
      if (p.auth === null) delete o.auth;
      else if (!AUTHS.includes(p.auth)) throw new ConfigError(400, "bad_request", `认证方式只能是 ${AUTHS.join("、")}。`);
      else o.auth = p.auth;
    }
    const where = originOf(o.baseUrl ?? this.base.targets.find((t) => t.provider === id)?.baseUrl);
    if (p.apiKey === null) {
      delete o.key;
      delete o.keyFor;
      delete o.pluginKeyFor;
      said.push("phone key removed");
    } else if (typeof p.apiKey === "string" && p.apiKey.trim()) {
      const key = p.apiKey.trim();
      if (key.length > 500 || /\s/.test(key)) throw new ConfigError(400, "bad_request", "密钥里不能有空格，也不能太长。");
      o.key = this.sealer.seal(key);
      o.keyFor = where;
      const base = this.base.targets.find(t => t.provider === id);
      o.pluginKeyFor = pluginBinding({ protocol: "openai", ...base, ...o });
      said.push("key replaced");
    } else if (o.key && o.keyFor !== where) {
      delete o.key;
      delete o.keyFor;
      delete o.pluginKeyFor;
      said.push("phone key dropped: new address");
    }
    if (isNew && (!o.protocol || !o.baseUrl)) throw new ConfigError(400, "bad_request", "新加的服务商要写协议和地址。");
    next.providers[id] = o;
    return `provider ${id}${isNew ? " added" : ""}${said.length ? ` (${said.join(", ")})` : ""}`;
  }

  private applyVoice(next: Saved, v: VoicePatch): string {
    const o: SavedVoice = { ...(next.voice ?? {}) };
    const said: string[] = [];
    if (v.provider !== undefined) {
      if (v.provider !== null && !VOICES.includes(v.provider)) throw new ConfigError(400, "bad_request", "语音服务只能是 moss-live 或 openai-realtime。");
      o.provider = v.provider;
      said.push(`provider ${v.provider ?? "off"}`);
    }
    for (const field of ["url", "model", "voice"] as const) {
      const val = v[field];
      if (val === undefined) continue;
      if (val === null || !String(val).trim()) delete o[field];
      else {
        const t = String(val).trim().slice(0, 300);
        if (field === "url" && !urlOk(t, ["ws:", "wss:"])) throw new ConfigError(400, "bad_request", "语音地址要以 ws:// 或 wss:// 开头。");
        o[field] = t;
      }
      said.push(field);
    }
    if (v.speed !== undefined) {
      if (v.speed === null) delete o.speed;
      else if (typeof v.speed !== "number" || !(v.speed >= 0.5 && v.speed <= 1.5)) throw new ConfigError(400, "bad_request", "语速要在 0.5 到 1.5 之间。");
      else o.speed = v.speed;
      said.push("speed");
    }
    // The address the voice key belongs to: the one in force after this change.
    const b = this.base.live;
    const provider = o.provider !== undefined ? o.provider : b ? (b.provider ?? "moss-live") : null;
    const same = b && (b.provider ?? "moss-live") === provider ? b : undefined;
    const where = originOf(o.url ?? same?.url ?? (provider === "openai-realtime" ? REALTIME_DEFAULTS.url : MOSS_DEFAULTS.url));
    if (v.apiKey === null) {
      delete o.key;
      delete o.keyFor;
      said.push("phone key removed");
    } else if (typeof v.apiKey === "string" && v.apiKey.trim()) {
      const key = v.apiKey.trim();
      if (key.length > 500 || /\s/.test(key)) throw new ConfigError(400, "bad_request", "密钥里不能有空格，也不能太长。");
      o.key = this.sealer.seal(key);
      o.keyFor = where;
      said.push("key replaced");
    } else if (o.key && o.keyFor !== where) {
      delete o.key;
      delete o.keyFor;
      said.push("phone key dropped: new address");
    }
    next.voice = o;
    return `voice (${said.join(", ") || "unchanged"})`;
  }

  /**
   * The target a test or a model list would use: a provider in force, or one
   * as a phone is about to save it (its key, if not given, stays the current one).
   */
  targetFor(provider: string | ProviderPatch, model: string): LlmTarget {
    const id = typeof provider === "string" ? provider : provider?.id;
    const m = text(model, 120) ?? "";
    if (typeof provider === "string") {
      const s = this.saved();
      const p = this.providers(s, []).get(id);
      if (!p) throw new ConfigError(404, "not_found", `没有叫 ${id} 的服务商。`);
      if (p.issue) throw new ConfigError(400, "bad_request", `${p.view.label ?? id}${p.issue}。`);
      return { ...p.target!, model: m };
    }
    // Not saved: try the change on a copy.
    const s = this.saved();
    const next: Saved = structuredClone(s);
    this.applyProvider(next, { ...provider, remove: false });
    const p = this.providers(next, []).get(id!);
    if (!p || p.issue) throw new ConfigError(400, "bad_request", `${provider.label ?? id}${p?.issue ?? " 没配好"}。`);
    return { ...p.target!, model: m };
  }

  // ---------------------------------------------------------------------------
  // Prompt edits
  // ---------------------------------------------------------------------------

  promptEdits(): Partial<Record<PromptId, PromptEdit>> {
    const saved = this.store.getSetting<SavedPrompts>(PROMPTS_KEY) ?? {};
    const out: Partial<Record<PromptId, PromptEdit>> = {};
    for (const [id, e] of Object.entries(saved) as Array<[PromptId, NonNullable<SavedPrompts[PromptId]>]>) {
      const t = this.sealer.open(e.sealed);
      if (t !== undefined) out[id] = { text: t, updatedAt: e.updatedAt, updatedBy: e.updatedBy };
    }
    return out;
  }

  /** `text` null: back to the default. Prompts are edited one at a time (the last save wins), apart from `rev`. */
  setPrompt(id: PromptId, value: string | null, by: string): void {
    const saved = { ...(this.store.getSetting<SavedPrompts>(PROMPTS_KEY) ?? {}) };
    if (value === null) delete saved[id];
    else {
      if (typeof value !== "string" || !value.trim()) throw new ConfigError(400, "bad_request", "提示词不能是空的；想用原来的就点恢复默认。");
      if (value.length > MAX_PROMPT) throw new ConfigError(400, "bad_request", `提示词太长了（最多 ${MAX_PROMPT} 字）。`);
      saved[id] = { sealed: this.sealer.seal(value.replace(/\r\n/g, "\n")), updatedAt: Date.now(), updatedBy: by };
    }
    this.store.putSetting(PROMPTS_KEY, saved);
  }

  // ---------------------------------------------------------------------------
  // Sealed Web Search & Web Fetch settings (keys never leave the relay)
  // ---------------------------------------------------------------------------

  webSearch(): { effective: WebSearchConfig; view: WebSearchSettingsView } {
    const serverCfg = this.base.webSearch ?? loadWebSearchConfigFromEnv({});
    const saved = this.store.getSetting<SavedWebSearch>(WEB_SEARCH_KEY) ?? {};
    const overrideKeys: WebSearchKeys = {};
    for (const field of ["brave", "exa", "tavily", "perplexity", "firecrawl", "jina", "searxngUrl"] as Array<keyof WebSearchKeys>) {
      const opened = this.sealer.open(saved.keys?.[field]);
      if (opened) overrideKeys[field] = opened;
    }
    const effectiveOrder = saved.order?.length ? parseWebSearchOrder(saved.order) : serverCfg.order;
    const effectiveFetchMode: WebFetchMode = saved.fetchMode ?? serverCfg.fetchMode;
    const effective: WebSearchConfig = { order: effectiveOrder, fetchMode: effectiveFetchMode, keys: { ...serverCfg.keys, ...overrideKeys } };
    return { effective, view: buildWebSearchView(serverCfg, overrideKeys, effectiveOrder, effectiveFetchMode) };
  }

  saveWebSearch(patch: { order?: string[] | string; fetchMode?: string; keys?: Record<string, string | null | undefined> }, by: string): WebSearchSettingsView {
    const prev = this.store.getSetting<SavedWebSearch>(WEB_SEARCH_KEY) ?? {};
    const next: SavedWebSearch = {
      ...(prev.order ? { order: [...prev.order] } : {}),
      ...(prev.fetchMode ? { fetchMode: prev.fetchMode } : {}),
      keys: { ...(prev.keys ?? {}) },
      updatedAt: Date.now(),
      updatedBy: by,
    };
    if (patch.order !== undefined) next.order = parseWebSearchOrder(patch.order);
    if (patch.fetchMode !== undefined) {
      if (patch.fetchMode !== "auto" && patch.fetchMode !== "direct") throw new ConfigError(400, "bad_request", "fetchMode 只能是 auto 或 direct");
      next.fetchMode = patch.fetchMode;
    }
    if (patch.keys && typeof patch.keys === "object") {
      const allowed = new Set<string>([...ALL_WEB_SEARCH_PROVIDERS.filter((p) => p !== "duckduckgo"), "searxngUrl"]);
      for (const [rawKey, rawVal] of Object.entries(patch.keys)) {
        if (!allowed.has(rawKey)) continue;
        const field = (rawKey === "searxng" ? "searxngUrl" : rawKey) as keyof WebSearchKeys;
        if (rawVal === null || rawVal === "") { delete next.keys![field]; continue; }
        if (typeof rawVal !== "string") continue;
        const trimmed = rawVal.trim();
        if (!trimmed) { delete next.keys![field]; continue; }
        if (field === "searxngUrl" && !urlOk(trimmed, ["http:", "https:"])) throw new ConfigError(400, "bad_request", "SearXNG 地址必须以 http:// 或 https:// 开头");
        if (field !== "searxngUrl" && (trimmed.length > 500 || /\s/.test(trimmed))) throw new ConfigError(400, "bad_request", `${field} 密钥格式无效`);
        next.keys![field] = this.sealer.seal(trimmed);
      }
    }
    this.store.putSetting(WEB_SEARCH_KEY, next);
    return this.webSearch().view;
  }

  // Sealed Connector Credentials (AES-256-GCM vault; secrets never leave the relay)
  getConnectorSecret(connectorId: string): ConnectorSecretRecord | null {
    const id = text(connectorId, 48);
    if (!id) return null;
    const entry = (this.store.getSetting<SavedConnectorSecrets>(CONNECTOR_SECRETS_KEY) ?? {})[id];
    const opened = entry?.sealed ? this.sealer.open(entry.sealed) : undefined;
    if (!opened) return null;
    try { const parsed = JSON.parse(opened) as unknown; return isValidConnectorSecretRecord(parsed) ? parsed : null; } catch { return null; }
  }

  listConnectorSecrets(): Record<string, ConnectorSecretRecord> {
    const saved = this.store.getSetting<SavedConnectorSecrets>(CONNECTOR_SECRETS_KEY) ?? {};
    const out: Record<string, ConnectorSecretRecord> = {};
    for (const [id, entry] of Object.entries(saved)) {
      const opened = entry?.sealed ? this.sealer.open(entry.sealed) : undefined;
      if (!opened) continue;
      try { const parsed = JSON.parse(opened) as unknown; if (isValidConnectorSecretRecord(parsed)) out[id] = parsed; } catch { /* ignore */ }
    }
    return out;
  }

  setConnectorSecret(connectorId: string, secret: ConnectorSecretRecord, by: string): void {
    const id = text(connectorId, 48);
    if (!id) throw new ConfigError(400, "bad_request", "无效的连接 ID");
    const saved = { ...(this.store.getSetting<SavedConnectorSecrets>(CONNECTOR_SECRETS_KEY) ?? {}) };
    const now = Date.now();
    saved[id] = { sealed: this.sealer.seal(JSON.stringify({ ...secret, updatedAt: now })), updatedAt: now, updatedBy: by };
    this.store.putSetting(CONNECTOR_SECRETS_KEY, saved);
  }

  deleteConnectorSecret(connectorId: string): void {
    const id = text(connectorId, 48);
    if (!id) return;
    for (const key of [CONNECTOR_SECRETS_KEY, GENERIC_CONNECTOR_SECRETS_KEY] as const) {
      const saved = this.store.getSetting<SavedConnectorSecrets>(key);
      if (!saved || !(id in saved)) continue;
      const next = { ...saved }; delete next[id]; this.store.putSetting(key, next);
    }
  }

  sealGenericConnectorSecret(connectorId: string, kind: AssistantConnectorKind, secrets: Record<string, string>, by: string): { keys: string[]; hint: string | null } {
    const id = text(connectorId, 48);
    if (!id) throw new ConfigError(400, "bad_request", "无效的连接 ID");
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(secrets).slice(0, 16)) {
      const ck = text(k, 48); const cv = typeof v === "string" ? v.trim() : "";
      if (!ck || !cv) continue;
      if (cv.length > 1024 || /[\r\n\x00-\x1f]/.test(cv)) throw new ConfigError(400, "bad_request", `${ck} 凭据格式无效`);
      clean[ck] = cv;
    }
    const keys = Object.keys(clean);
    if (!keys.length) throw new ConfigError(400, "bad_request", "请至少填写一项有效凭据");
    const saved = { ...(this.store.getSetting<SavedConnectorSecrets>(GENERIC_CONNECTOR_SECRETS_KEY) ?? {}) };
    const now = Date.now();
    saved[id] = { sealed: this.sealer.seal(JSON.stringify({ kind, secrets: clean, updatedAt: now } satisfies GenericConnectorVaultSecret)), updatedAt: now, updatedBy: by };
    this.store.putSetting(GENERIC_CONNECTOR_SECRETS_KEY, saved);
    const first = clean[keys[0]!]!;
    return { keys, hint: first.length > 8 ? `••••${first.slice(-4)}` : null };
  }

  openGenericConnectorSecret(connectorId: string): GenericConnectorVaultSecret | null {
    const id = text(connectorId, 48);
    if (!id) return null;
    const entry = (this.store.getSetting<SavedConnectorSecrets>(GENERIC_CONNECTOR_SECRETS_KEY) ?? {})[id];
    const opened = entry?.sealed ? this.sealer.open(entry.sealed) : undefined;
    if (!opened) return null;
    try {
      const p = JSON.parse(opened) as Partial<GenericConnectorVaultSecret>;
      if (typeof p.kind === "string" && CONNECTOR_KINDS.has(p.kind) && p.secrets && typeof p.secrets === "object" && !Array.isArray(p.secrets)) {
        return { kind: p.kind as AssistantConnectorKind, secrets: { ...p.secrets }, updatedAt: Number(p.updatedAt ?? 0) };
      }
    } catch { /* ignore */ }
    return null;
  }

  hasConnectorVaultSecret(connectorId: string): boolean {
    return Boolean(this.getConnectorSecret(connectorId) || this.openGenericConnectorSecret(connectorId));
  }

  private pruneConnectorSecrets(keepIds: ReadonlySet<string>): void {
    for (const key of [CONNECTOR_SECRETS_KEY, GENERIC_CONNECTOR_SECRETS_KEY] as const) {
      const saved = this.store.getSetting<SavedConnectorSecrets>(key);
      if (!saved) continue;
      let changed = false; const next: SavedConnectorSecrets = {};
      for (const [id, entry] of Object.entries(saved)) { if (keepIds.has(id)) next[id] = entry; else changed = true; }
      if (changed) this.store.putSetting(key, next);
    }
  }

  // ---------------------------------------------------------------------------
  // Sealed Assistant SDK v1 Plugin Configs (secrets sealed at rest via AES-256-GCM)
  // ---------------------------------------------------------------------------

  getPluginConfigRaw(pluginId: string): Pick<PluginRuntimeConfigSlice, "values" | "secrets"> {
    const saved = this.store.getSetting<SavedPluginConfigs>(PLUGIN_CONFIGS_KEY) ?? {};
    const entry = saved[pluginId];
    if (!entry) return { values: {}, secrets: {} };
    const secrets: Record<string, string> = {};
    for (const [k, sealed] of Object.entries(entry.secrets ?? {})) {
      const opened = this.sealer.open(sealed);
      if (opened) secrets[k] = opened;
    }
    return { values: { ...(entry.values ?? {}) }, secrets };
  }

  /** Process-only binding; setup never receives plain credentials or provider addresses. */
  pluginSetupScope(pluginId: string): string {
    return this.hmacAnchor(JSON.stringify(["plugin-setup/provider", pluginId, this.getEffectivePluginConfig(pluginId)]));
  }

  getEffectivePluginConfig(pluginId: string): PluginRuntimeConfigSlice {
    const raw = this.getPluginConfigRaw(pluginId);
    if (!CLOUD_MEDIA_PLUGINS.some(id => id === pluginId) || raw.secrets.apiKey || raw.values.baseUrl) return raw;
    const entry = this.store.getSetting<SavedPluginConfigs>(PLUGIN_CONFIGS_KEY)?.[pluginId];
    // Even an unreadable seal is an explicit tenant boundary.
    if (entry?.secrets.apiKey || (raw.values.model && !entry?.preferAssistant)) return raw;
    if (entry?.preferAssistant) delete raw.values.model;
    return resolveMediaConfig(pluginId, raw, this.currentPluginProvider());
  }

  /** Only a disabled, model-only draft can fall back. No credentials, URLs or user values are rewritten. */
  preferAssistantModel(pluginId: string, by: string, commit: boolean): boolean {
    if (!CLOUD_MEDIA_PLUGINS.some(id => id === pluginId)) return false;
    const saved = this.store.getSetting<SavedPluginConfigs>(PLUGIN_CONFIGS_KEY) ?? {};
    const entry = saved[pluginId];
    if (!entry?.values.model || entry.preferAssistant || Object.keys(entry.secrets).length ||
        Object.keys(entry.values).some(key => key !== "model")) return false;
    if (!resolveMediaConfig(pluginId, { values: {}, secrets: {} }, this.currentPluginProvider()).inheritedFromAssistant) return false;
    if (commit) this.store.putSetting(PLUGIN_CONFIGS_KEY, {
      ...saved, [pluginId]: { ...entry, preferAssistant: true, updatedAt: Date.now(), updatedBy: by },
    });
    return true;
  }

  getPluginConfigView(pluginId: string): AssistantPluginConfigView {
    const entry = this.store.getSetting<SavedPluginConfigs>(PLUGIN_CONFIGS_KEY)?.[pluginId];
    return publicPluginView(pluginId, this.getPluginConfigRaw(pluginId), this.getEffectivePluginConfig(pluginId), entry?.updatedAt);
  }

  getPluginConfigViews(): Record<string, AssistantPluginConfigView> {
    const saved = this.store.getSetting<SavedPluginConfigs>(PLUGIN_CONFIGS_KEY) ?? {};
    const out: Record<string, AssistantPluginConfigView> = {};
    for (const pluginId of new Set([...Object.keys(saved), ...CLOUD_MEDIA_PLUGINS])) {
      if (!getOfficialAssistantPluginMeta(pluginId)) continue;
      const view = this.getPluginConfigView(pluginId);
      if (saved[pluginId] || view.inheritedFromAssistant) out[pluginId] = view;
    }
    return out;
  }

  savePluginConfig(
    pluginId: string,
    patch: AssistantPluginConfigPatch,
    by: string,
  ): AssistantPluginConfigView {
    const meta = getOfficialAssistantPluginMeta(pluginId);
    if (!meta || !meta.isSdkPlugin) {
      throw new ConfigError(404, "not_found", `未找到支持参数保存的插件：${pluginId}`);
    }
    const fields = meta.configFields ?? [];
    if (exposesPluginSecret(fields, this.getEffectivePluginConfig(pluginId), patch)) {
      throw new ConfigError(400, "bad_request", "密钥请使用独立密钥框，服务地址不得携带查询参数或片段");
    }
    const fieldByKey = new Map(fields.map((f) => [f.key, f] as const));
    const saved = { ...(this.store.getSetting<SavedPluginConfigs>(PLUGIN_CONFIGS_KEY) ?? {}) };
    const prev = saved[pluginId];
    const nextValues: Record<string, string | number | boolean> = { ...(prev?.values ?? {}) };
    const nextSecrets: Record<string, Sealed> = { ...(prev?.secrets ?? {}) };

    if (patch.values && typeof patch.values === "object" && !Array.isArray(patch.values)) {
      for (const [key, rawVal] of Object.entries(patch.values)) {
        const field = fieldByKey.get(key);
        if (!field || field.type === "secret") continue;
        if (rawVal === null || rawVal === "") {
          const hadSavedUrl = field.type === "url" && typeof prev?.values?.[key] === "string" && String(prev.values[key]).trim().length > 0;
          delete nextValues[key];
          if (hadSavedUrl) {
            for (const sf of fields) {
              if (sf.type === "secret") delete nextSecrets[sf.key];
            }
          }
          continue;
        }
        if (field.type === "url") {
          if (typeof rawVal !== "string") {
            throw new ConfigError(400, "bad_request", `${field.label}需要是字符串地址`);
          }
          const trimmed = rawVal.trim().replace(/\/+$/, "");
          if (!urlOk(trimmed, ["http:", "https:"])) {
            throw new ConfigError(400, "bad_request", `${field.label}必须以 http:// 或 https:// 开头`);
          }
          let parsedUrl: URL;
          try {
            parsedUrl = new URL(trimmed);
          } catch {
            throw new ConfigError(400, "bad_request", `${field.label}格式无效`);
          }
          if (parsedUrl.username || parsedUrl.password) {
            throw new ConfigError(400, "bad_request", `${field.label}禁止内嵌用户名或密码凭据`);
          }
          const host = parsedUrl.hostname.trim().toLowerCase().replace(/\.+$/, "").replace(/^\[|\]$/g, "");
          if (
            host === "localhost" ||
            host.endsWith(".local") ||
            host.endsWith(".internal") ||
            host.endsWith(".localhost") ||
            host.endsWith(".arpa") ||
            (isIP(host) !== 0 && isBlockedIp(host))
          ) {
            throw new ConfigError(400, "bad_request", `${field.label}不允许使用内网、回环或保留地址`);
          }
          // A service path can identify a different tenant on the same origin.
          const prevRawUrl = prev?.values?.[key] ?? field.defaultValue;
          if (trimBaseUrl(prevRawUrl) !== trimmed) {
            for (const sf of fields) if (sf.type === "secret") delete nextSecrets[sf.key];
          }
          // Respect the existing storage limit without silently changing the key destination.
          const maxPluginUrlChars = 400;
          if (trimmed.length > maxPluginUrlChars) throw new ConfigError(400, "bad_request", field.label + "过长");
          nextValues[key] = trimmed;
        } else if (field.type === "select") {
          const valStr = typeof rawVal === "string" ? rawVal.trim() : "";
          const allowed = new Set((field.options ?? []).map((o) => o.value));
          if (!allowed.has(valStr)) {
            throw new ConfigError(400, "bad_request", `${field.label}选项无效`);
          }
          if (key === "provider" && valStr !== (prev?.values?.[key] ?? field.defaultValue)) {
            for (const sf of fields) if (sf.type === "secret") delete nextSecrets[sf.key];
          }
          nextValues[key] = valStr;
        } else if (field.type === "number") {
          const num = typeof rawVal === "number" ? rawVal : Number(rawVal);
          if (!Number.isFinite(num)) {
            throw new ConfigError(400, "bad_request", `${field.label}需要是有效数字`);
          }
          nextValues[key] = num;
        } else if (field.type === "boolean") {
          if (typeof rawVal !== "boolean") {
            throw new ConfigError(400, "bad_request", `${field.label}需要是布尔值`);
          }
          nextValues[key] = rawVal;
        } else {
          if (typeof rawVal !== "string") {
            throw new ConfigError(400, "bad_request", `${field.label}需要是文本`);
          }
          nextValues[key] = rawVal.trim().slice(0, 500);
        }
      }
    }

    if (patch.secrets && typeof patch.secrets === "object" && !Array.isArray(patch.secrets)) {
      for (const [key, rawSecret] of Object.entries(patch.secrets)) {
        const field = fieldByKey.get(key);
        if (!field || field.type !== "secret") continue;
        if (rawSecret === null || rawSecret === "") {
          delete nextSecrets[key];
          continue;
        }
        if (typeof rawSecret !== "string") {
          throw new ConfigError(400, "bad_request", `${field.label}需要是字符串`);
        }
        const trimmed = rawSecret.trim();
        if (!trimmed) {
          delete nextSecrets[key];
          continue;
        }
        if (trimmed.length > 512 || /\s/.test(trimmed)) {
          throw new ConfigError(400, "bad_request", `${field.label}格式无效（不能包含空格或超长）`);
        }
        nextSecrets[key] = this.sealer.seal(trimmed);
      }
    }

    saved[pluginId] = {
      values: nextValues,
      secrets: nextSecrets,
      updatedAt: Date.now(),
      updatedBy: by,
    };
    this.store.putSetting(PLUGIN_CONFIGS_KEY, saved);
    return this.getPluginConfigView(pluginId);
  }

  // ---------------------------------------------------------------------------
  // Versioned Assistant Onboarding & Extensible Feature Announcement Lifecycle
  // (decoupled from assistant.config so resetting models never resets onboarding)
  // ---------------------------------------------------------------------------

  lifecycle(): UserLifecycleState {
    const raw = this.store.getSetting<unknown>(LIFECYCLE_KEY);
    return sanitizeUserLifecycleState(raw);
  }

  patchOnboarding(raw: Record<string, unknown>, by: string): UserLifecycleState {
    const patch: AssistantOnboardingPatch = {};
    if (Object.hasOwn(raw, "reset")) {
      if (typeof raw.reset !== "boolean") {
        throw new ConfigError(400, "bad_request", "reset 需要是布尔值");
      }
      patch.reset = raw.reset;
    }
    if (Object.hasOwn(raw, "status") && raw.status !== undefined) {
      if (typeof raw.status !== "string" || !VALID_ONBOARDING_STATUSES.has(raw.status)) {
        throw new ConfigError(400, "bad_request", "status 必须是 pending、in_progress、completed 或 skipped");
      }
      patch.status = raw.status as AssistantOnboardingStatus;
    }
    if (Object.hasOwn(raw, "lastStep") && raw.lastStep !== undefined) {
      if (typeof raw.lastStep !== "string" || !VALID_ONBOARDING_STEPS.has(raw.lastStep)) {
        throw new ConfigError(400, "bad_request", "lastStep 必须是 identity、engine 或 ready");
      }
      patch.lastStep = raw.lastStep as AssistantOnboardingStepId;
    }
    if (Object.hasOwn(raw, "chosenMode") && raw.chosenMode !== undefined) {
      if (raw.chosenMode !== "acp" && raw.chosenMode !== "model") {
        throw new ConfigError(400, "bad_request", "chosenMode 仅支持 acp 或 model");
      }
      patch.chosenMode = raw.chosenMode;
    }
    if (
      patch.reset === undefined &&
      patch.status === undefined &&
      patch.lastStep === undefined &&
      patch.chosenMode === undefined
    ) {
      throw new ConfigError(400, "bad_request", "至少需要传入 status、lastStep、chosenMode 或 reset");
    }
    const next = applyAssistantOnboardingPatch(this.lifecycle(), patch, {
      by,
      now: Date.now(),
    });
    this.store.putSetting(LIFECYCLE_KEY, next);
    return next;
  }

  recordAnnouncement(
    id: string,
    raw: Record<string, unknown>,
    by: string,
  ): UserLifecycleState {
    if (!isValidFeatureAnnouncementId(id)) {
      throw new ConfigError(400, "bad_request", "无效的公告标识");
    }
    const version = raw.version;
    if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1 || version > 100_000) {
      throw new ConfigError(400, "bad_request", "version 必须是正整数");
    }
    const outcome = raw.outcome;
    if (typeof outcome !== "string" || !VALID_ANNOUNCEMENT_OUTCOMES.has(outcome)) {
      throw new ConfigError(400, "bad_request", "outcome 必须是 seen、dismissed 或 acted");
    }
    const next = recordFeatureAnnouncementReceipt(
      this.lifecycle(),
      { id, version, outcome: outcome as FeatureAnnouncementOutcome },
      { by, now: Date.now() },
    );
    if (!next) {
      throw new ConfigError(400, "bad_request", "公告回执格式无效");
    }
    this.store.putSetting(LIFECYCLE_KEY, next);
    return next;
  }

  /** Exports user/phone-saved providers for workspace migration; omits API keys unless explicitly requested. */
  exportProvidersForMigration(includeSecrets: boolean): Array<{ id: string; label?: string; protocol: ModelProtocol; baseUrl: string; auth?: ModelAuth; hasKey: boolean; apiKey?: string }> {
    const s = this.saved();
    const eff = this.effective().view.providers;
    return eff.filter((p) => p.baseUrl).map((p) => {
      const saved = s.providers[p.id];
      const opened = includeSecrets && saved?.key && saved.keyFor === originOf(p.baseUrl) ? this.sealer.open(saved.key) : undefined;
      return { id: p.id, ...(p.label ? { label: p.label } : {}), protocol: p.protocol, baseUrl: p.baseUrl, ...(p.auth ? { auth: p.auth } : {}), hasKey: p.key.set, ...(opened ? { apiKey: opened } : {}) };
    });
  }
}
