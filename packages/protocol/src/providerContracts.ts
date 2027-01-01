import type { AcpHarnessHealth } from "./acpHealth.ts";
import type { AcpProbeStatus } from "./acpCatalog.ts";
import type { AcpFallbackCandidate, AcpPermissionMode } from "./acpPrompt.ts";

// ---- Assistant configuration: models, keys, voice and prompts, edited from any phone ----
//
// The relay keeps it; every phone reads and changes the same copy, and the
// others are told (`assistant_config`). What the server's environment or
// POCKET_CONFIG file sets is the starting point: a phone's change overrides
// it, "reset" goes back to it. Keys go one way: a phone can set or clear one,
// it never reads one back (only whether one is set and its last characters).

export type ModelProtocol = "openai" | "openai-responses" | "anthropic" | "gemini" | "ollama";
export type ModelAuth = "bearer" | "x-api-key" | "api-key" | "x-goog-api-key" | "none";

export interface ProviderPresetItem {
  id: string;
  label: string;
  protocol: ModelProtocol;
  baseUrl: string;
  auth?: ModelAuth;
  recommendedModel?: string;
}

export const PROVIDER_PRESETS: readonly ProviderPresetItem[] = [
  { id: "mimo", label: "小米 MiMo", protocol: "openai", baseUrl: "https://token-plan-cn.xiaomimimo.com/v1", recommendedModel: "mimo-v2.6-flash" },
  { id: "deepseek", label: "DeepSeek", protocol: "openai", baseUrl: "https://api.deepseek.com/v1", recommendedModel: "deepseek-chat" },
  { id: "openai", label: "OpenAI", protocol: "openai", baseUrl: "https://api.openai.com/v1", recommendedModel: "gpt-4.1-mini" },
  { id: "openai-codex", label: "OpenAI Responses / Codex", protocol: "openai-responses", baseUrl: "https://api.openai.com/v1", recommendedModel: "gpt-5-codex" },
  { id: "anthropic", label: "Anthropic Claude", protocol: "anthropic", baseUrl: "https://api.anthropic.com", recommendedModel: "claude-sonnet-4-5" },
  { id: "gemini", label: "Google Gemini 原生", protocol: "gemini", baseUrl: "https://generativelanguage.googleapis.com", recommendedModel: "gemini-2.5-flash" },
  { id: "qwen", label: "通义千问 (DashScope)", protocol: "openai", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", recommendedModel: "qwen-plus" },
  { id: "moonshot", label: "Moonshot Kimi", protocol: "openai", baseUrl: "https://api.moonshot.cn/v1", recommendedModel: "kimi-k2-0711-preview" },
  { id: "zhipu", label: "智谱 GLM", protocol: "openai", baseUrl: "https://open.bigmodel.cn/api/paas/v4", recommendedModel: "glm-4.5-air" },
  { id: "siliconflow", label: "SiliconFlow", protocol: "openai", baseUrl: "https://api.siliconflow.cn/v1" },
  { id: "openrouter", label: "OpenRouter", protocol: "openai", baseUrl: "https://openrouter.ai/api/v1" },
  { id: "ollama", label: "Ollama 本地", protocol: "ollama", baseUrl: "http://localhost:11434", auth: "none" },
] as const;

/** Where a value comes from: the server's own settings, or a phone. */
export type ConfigSource = "server" | "phone";

/** A key as phones see it. */
export interface KeyView {
  set: boolean;
  /** Last 4 characters, for telling keys apart; null without a key. */
  hint: string | null;
  from: ConfigSource | null;
}

/** A model provider (an endpoint and its key). */
export interface ProviderView {
  /** Lowercase letters, digits and dashes: `custom`, `deepseek`, `my-gateway`. Models name it as `provider:model`. */
  id: string;
  label?: string;
  protocol: ModelProtocol;
  baseUrl: string;
  auth?: ModelAuth;
  key: KeyView;
  /** Server: defined by the environment or the config file (a phone can override it, not delete it). */
  from: ConfigSource;
}

export interface ModelRef {
  provider: string;
  model: string;
  /** Optional reasoning/thinking effort level for this HTTP API model (e.g. "low", "medium", "high", "xhigh", "max"). */
  effort?: string;
}

export type VoiceProviderId = "moss-live" | "openai-realtime";

export interface VoiceOption {
  id: string;
  label: string;
  gender?: "female" | "male" | "neutral";
  hint?: string;
  recommended?: boolean;
}

export interface VoiceCatalogResponse {
  provider: VoiceProviderId;
  defaultVoice?: string;
  voices: VoiceOption[];
}

export const OPENAI_REALTIME_VOICES: readonly VoiceOption[] = [
  { id: "marin", label: "Marin · 自然女声", gender: "female", hint: "新一代旗舰女声，自然清晰", recommended: true },
  { id: "shimmer", label: "Shimmer · 轻柔女声", gender: "female", hint: "柔和甜美，适合日常通话", recommended: true },
  { id: "coral", label: "Coral · 温暖女声", gender: "female", hint: "亲切轻快，聊天感强" },
  { id: "sage", label: "Sage · 沉稳女声", gender: "female", hint: "清晰柔和，语调平稳" },
  { id: "cedar", label: "Cedar · 沉稳男声", gender: "male", hint: "新一代旗舰男声，温暖稳重" },
  { id: "ash", label: "Ash · 磁性男声", gender: "male", hint: "表现力强的自然男声" },
  { id: "verse", label: "Verse · 明快男声", gender: "male", hint: "节奏利落，适合问答" },
  { id: "ballad", label: "Ballad · 温和男声", gender: "male", hint: "柔和叙事风格" },
  { id: "echo", label: "Echo · 清朗男声", gender: "male", hint: "干净标准的男声" },
  { id: "alloy", label: "Alloy · 中性标准", gender: "neutral", hint: "初代默认中性音色" },
] as const;

export const MOSS_LIVE_VOICES: readonly VoiceOption[] = [] as const;

export function voiceCatalogFor(provider: VoiceProviderId): VoiceCatalogResponse {
  if (provider === "openai-realtime") {
    return { provider, defaultVoice: "marin", voices: OPENAI_REALTIME_VOICES.map((v) => ({ ...v })) };
  }
  return { provider: "moss-live", voices: [] };
}

export interface VoiceView {
  /** Null: voice calls are off. */
  provider: VoiceProviderId | null;
  url?: string;
  model?: string;
  voice?: string;
  speed?: number;
  key: KeyView;
}

export type AssistantExecutionMode = "model" | "acp";

export interface AcpModelOptionView {
  id: string;
  label?: string;
  description?: string;
  isDefault?: boolean;
  reasoning?: boolean;
  thinkingLevels?: readonly string[];
}

export interface AcpHarnessInfoView {
  health?: AcpHarnessHealth;
  id: string;
  label: string;
  available: boolean;
  command: string;
  args: string[];
  supportsModelSelect: boolean;
  supportsSessionResume: boolean;
  supportsEffort?: boolean;
  version?: string;
  models?: AcpModelOptionView[];
  /** True when the local CLI binary exists but requires interactive login before answering. */
  authRequired?: boolean;
  /** Structured availability status distinguishing missing binaries from transient probe failures. */
  probeStatus?: AcpProbeStatus;
  /** Safe normalized probe failure code (e.g. `"auth_required"`, `"timeout"`, `"cancelled"`). */
  probeError?: string;
  /** True on the single silently recommended ready engine inferred from local usage history + availability. */
  recommended?: boolean;
}

export interface AssistantAcpConfig {
  /** Target host device id running the ACP harness; omitted prefers an online host with a healthy matching catalog. */
  deviceId?: string;
  /** Primary ACP harness id (e.g. "omp", "claude", "codex", "opencode", "gemini", "cursor"). */
  harness: string;
  /** Free-form model id selected for the ACP harness (empty = harness default). */
  model?: string;
  /** Optional reasoning effort level. */
  effort?: string;
  /** Ordered fallback chain tried automatically when the primary model/harness fails or rate-limits. */
  fallbacks?: AcpFallbackCandidate[];
  /** Seamlessly fall back to Relay Model Mode if all local ACP candidates are offline/failed (default true). */
  fallbackToModel?: boolean;
  /** Tool permission policy inside ACP ("auto", "full", or "ask"). */
  permissionMode?: AcpPermissionMode;
}

export interface AssistantSubAssistantConfig {
  /** Whether the background sub-assistant ("从助理") triage pipeline is active (default true). */
  enabled: boolean;
  /** Independent background model; null/omitted reuses the main assistant model chain. */
  model?: ModelRef | null;
  /** Automatically extract, merge, and update durable memories (default true). */
  autoMemory: boolean;
  /** Automatically strike completed calendar tasks and create dynamic scheduled tasks (default true). */
  autoCalendar: boolean;
  /** Proactively wake the main assistant on urgent/important events with anti-spam discipline (default true). */
  autoWake: boolean;
  /** Debounce merge window in ms (centralized default when omitted). */
  debounceMs?: number;
}
