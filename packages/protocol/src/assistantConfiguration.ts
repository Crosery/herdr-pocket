import { MAX_SYNCED_ASSISTANT_CUSTOM_NAME_LEN } from "./firstMeetingNotes.ts";
import type { DecisionBackendConfig } from "./actionChain.ts";
import type {
  AssistantAcpConfig,
  AssistantExecutionMode,
  AssistantSubAssistantConfig,
  ModelAuth,
  ModelProtocol,
  ModelRef,
  ProviderView,
  VoiceProviderId,
  VoiceView,
} from "./providerContracts.ts";
import type { AssistantConnectorConfig } from "./connectorContracts.ts";

// ---------------------------------------------------------------------------
// Assistant (runs on the relay; one shared thread for the owner of all devices)
// ---------------------------------------------------------------------------

/** Whether the assistant acts at once (`never`, default) or asks first in typed chats (`always`). */
export type AssistantConfirm = "never" | "always";

export type PluginScope = "assistant" | "pocket";
export type PluginCategory =
  | "tools"
  | "cli"
  | "workflow"
  | "media"
  | "creative"
  | "productivity"
  | "research"
  | "dev"
  | "social"
  | "automation";

export interface PluginManifestUpstream {
  name: string;
  repoUrl: string;
  license: string;
  copyright?: string;
  version?: string;
}

export interface PluginManifest {
  sdkVersion?: 1;
  id: string;
  scope: PluginScope;
  category: PluginCategory;
  name: string;
  nameZh?: string;
  version?: string;
  summary: string;
  summaryZh?: string;
  defaultEnabled: boolean;
  /** Other assistant plugin IDs composed with this plugin when available. */
  requires?: string[];
  /** Schema-driven parameter fields rendered in Desktop & Mobile Plugin Center. */
  configFields?: import("./pluginSdk.ts").PluginConfigField[];
  /** Tool names exposed to Xiaoyang when `scope === "assistant"`. */
  tools?: string[];
  /** CLI commands exposed under `herdr-pocket` when `scope === "pocket"`. */
  cli?: string[];
  /** Client config key when `scope === "pocket"` (e.g. `"plugins.aiBrowser"`). */
  configKey?: string;
  /** Semantic icon identifier (no emoji). */
  icon: string;
  /** Optional upstream open-source project attribution (e.g. Daily-AC/opencu). */
  upstream?: PluginManifestUpstream;
}

export interface AssistantWebhookTool {
  id: string;
  name: string;
  description: string;
  url: string;
  secretHeader?: string;
}

export const MAX_SYNCED_AVATAR_ID_LEN = 64;
const SYNCED_AVATAR_ID_RE = /^(?:[a-z0-9][a-z0-9_-]{0,63}|live-rig:[a-z0-9][a-z0-9_-]{0,54})$/i;
export function normalizeSyncedAvatarId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SYNCED_AVATAR_ID_LEN || !SYNCED_AVATAR_ID_RE.test(trimmed)) return undefined;
  return trimmed;
}

export function normalizeSyncedAssistantCustomName(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  return raw.trim().slice(0, MAX_SYNCED_ASSISTANT_CUSTOM_NAME_LEN);
}

export interface AssistantSettings {
  confirm: AssistantConfirm;
  busyMessageMode?: import("./assistantQueue.ts").AssistantBusyMessageMode;
  /** Xiaoyang tool-pack plugin states (`herdr`/`uniflo` default true; others default false). */
  plugins?: Partial<Record<import("./pluginCatalogContracts.ts").CoreAssistantPluginId | import("./pluginCatalogContracts.ts").SdkAssistantPluginId, boolean>>;
  /** User-configured HTTP POST webhook tools active when `plugins.webhooks` is enabled. */
  webhooks?: AssistantWebhookTool[];
  /** Globally synced assistant companion/avatar ID across Desktop, Mobile, and HarmonyOS. */
  avatarId?: string;
  /** Globally synced assistant custom nickname (empty string falls back to default name). */
  customName?: string;
  /** Globally synced status indicator skin across Desktop, Mobile, and HarmonyOS. */
  statusIndicatorSkin?: StatusIndicatorSkin;
  /** Globally synced agent icon theme ID across Desktop, Mobile, and HarmonyOS (default: `"default"`). */
  agentIconTheme?: string;
  /** Experimental 2.5D pure-white-background dynamic avatar DIY studio flag (default false). */
  liveAvatarDiyEnabled?: boolean;
  /** Globally synced 2.5D dynamic avatar rig descriptor (active when `liveAvatarDiyEnabled === true`). */
  liveAvatarRig?: import("./liveAvatar.ts").LiveAvatarRigConfigV1 | null;
  /** Experimental Tea House E2EE social network toggle (default `false`; zero footprint when OFF). */
  teaHouseEnabled?: boolean;
  /** Opt-in experimental fast Action-Chain decision plugin toggle (default: `false`). */
  actionChainEnabled?: boolean;
  /** Display-only: inherited credentials must never be returned or persisted by the viewer. */
  actionChainInheritedFromAssistant?: boolean;
  actionChainEffectiveProviderLabel?: string;
  /** Optional synced decision backend parameters when `actionChainEnabled` is active (never stores raw keys). */
  actionChainBackend?: DecisionBackendConfig | null;
  /** True when the relay holds an AES-GCM sealed API key for the action-chain decision backend (plaintext is never returned). */
  actionChainHasApiKey?: boolean;
  /** Masked preview of the sealed action-chain API key (e.g. `sk-…4f9a`), safe for display. */
  actionChainKeyPreview?: string;
  /** Masked SDK v1 per-plugin parameter views (plaintext secrets are never returned). */
  pluginConfigs?: Record<string, import("./pluginSdk.ts").AssistantPluginConfigView>;
}

/** Current assistant onboarding flow version. Bump only when a new mandatory onboarding revision is intentionally introduced. */
export const ASSISTANT_ONBOARDING_FLOW_VERSION = 1;

/** Hard upper bound on persisted feature announcement receipts per relay. */
export const MAX_FEATURE_ANNOUNCEMENT_RECEIPTS = 64;

export const ASSISTANT_ONBOARDING_STATUSES = ["pending", "in_progress", "completed", "skipped"] as const;
export type AssistantOnboardingStatus = (typeof ASSISTANT_ONBOARDING_STATUSES)[number];

export const ASSISTANT_ONBOARDING_STEPS = ["identity", "engine", "ready"] as const;
export type AssistantOnboardingStepId = (typeof ASSISTANT_ONBOARDING_STEPS)[number];

export const FEATURE_ANNOUNCEMENT_OUTCOMES = ["seen", "dismissed", "acted"] as const;
export type FeatureAnnouncementOutcome = (typeof FEATURE_ANNOUNCEMENT_OUTCOMES)[number];

export interface AssistantOnboardingState {
  /** Schema & flow revision; if stored `completedVersion < ASSISTANT_ONBOARDING_FLOW_VERSION`, user enters onboarding once. */
  flowVersion: number;
  /** Highest flow version the user completed or explicitly skipped. `0` means never finished current onboarding. */
  completedVersion: number;
  status: AssistantOnboardingStatus;
  /** Last visited step for seamless resume across Desktop & Mobile. */
  lastStep?: AssistantOnboardingStepId;
  /** Chosen mode during onboarding (`"acp"` | `"model"`). */
  chosenMode?: AssistantExecutionMode;
  updatedAt?: number;
  updatedBy?: string;
}

/**
 * Extensible ledger for future feature-announcement modals / release highlights.
 * Persisted on relay now; UI rendering of announcements is intentionally out of scope for this milestone.
 */
export interface FeatureAnnouncementReceipt {
  /** Announcement campaign id, e.g. `"2026-q4-social-beta"`. */
  id: string;
  /** Revision number of that announcement. */
  version: number;
  outcome: FeatureAnnouncementOutcome;
  updatedAt: number;
  updatedBy?: string;
}

export interface UserLifecycleState {
  onboarding: AssistantOnboardingState;
  /** Keyed by announcement id. Empty object `{}` by default; strictly bounded (max 64 entries). */
  announcements: Record<string, FeatureAnnouncementReceipt>;
}

export interface AssistantOnboardingPatch {
  status?: AssistantOnboardingStatus;
  lastStep?: AssistantOnboardingStepId;
  chosenMode?: AssistantExecutionMode;
  reset?: boolean;
}

export interface AssistantOnboardingApplyRequest {
  name?: string;
  avatarId?: string;
  /** Optional experimental 2.5D dynamic avatar opt-in toggled during Step 1 of onboarding. */
  liveAvatarDiyEnabled?: boolean;
  /** Optional selected 2.5D dynamic avatar rig persisted alongside onboarding completion. */
  liveAvatarRig?: import("./liveAvatar.ts").LiveAvatarRigConfigV1 | null;
  executionMode?: AssistantExecutionMode;
  /** Automatic failover to backup engines / cloud models when the primary engine hits quota or goes offline (default true). */
  autoFailover?: boolean;
  acp?: Partial<AssistantAcpConfig>;
  subAssistant?: Partial<AssistantSubAssistantConfig>;
  connectors?: AssistantConnectorConfig[];
  presets?: string[];
  triggerGreeting?: boolean;
}

export interface AssistantConfigView {
  /** Goes up with every change; a change sent with an older `rev` is refused (someone else changed it first). */
  rev: number;
  name: string;
  firstConversation?: "unnamed" | "established"; // Explicit install evidence. Never infer from a display name.
  providers: ProviderView[];
  /** Tried in this order: the first is the main model, the rest step in when one fails or stays silent. */
  models: ModelRef[];
  voice: VoiceView;
  /** Assistant runtime mode: direct cloud/local model mode ("model") or local ACP agent harness ("acp"). */
  executionMode?: AssistantExecutionMode;
  /** Automatic failover to backup engines / cloud models when the primary engine hits quota or goes offline (default true). */
  autoFailover?: boolean;
  /** ACP harness configuration when `executionMode === "acp"`. */
  acp?: AssistantAcpConfig;
  /** Background sub-assistant ("从助理") configuration. */
  subAssistant?: AssistantSubAssistantConfig;
  /** External IM & RSS connectors feeding the assistant / sub-assistant pipeline. */
  connectors?: AssistantConnectorConfig[];
  /** Backward-compatible mirror of `UserLifecycleState.onboarding.status === "completed"`. */
  onboardingCompleted?: boolean;
  /** Whether a phone has changed anything (reset goes back to the server's settings). */
  edited: boolean;
  updatedAt?: number;
  updatedBy?: string;
  /** Things that keep part of it from working (a provider without a key, an invalid URL). */
  warnings: string[];
}

/** A change to one provider. `apiKey`: a string sets it, null removes the phone's key, absent keeps it. */
export interface ProviderPatch {
  id: string;
  label?: string;
  protocol?: ModelProtocol;
  baseUrl?: string;
  auth?: ModelAuth | null;
  apiKey?: string | null;
  /** Remove or hide a provider. Send models: [] explicitly to remove the last active provider. */
  remove?: boolean;
  /** Reset a server-defined provider back to the server's settings without touching other config. */
  reset?: boolean;
}

export interface VoicePatch {
  provider?: VoiceProviderId | null;
  url?: string | null;
  model?: string | null;
  voice?: string | null;
  speed?: number | null;
  apiKey?: string | null;
}

export interface AssistantConfigChange {
  rev: number;
  name?: string;
  providers?: ProviderPatch[];
  models?: ModelRef[];
  voice?: VoicePatch;
  executionMode?: AssistantExecutionMode;
  autoFailover?: boolean;
  acp?: Partial<AssistantAcpConfig> | null;
  subAssistant?: Partial<AssistantSubAssistantConfig>;
  connectors?: AssistantConnectorConfig[];
  onboardingCompleted?: boolean;
  /** Drop every phone change and go back to the server's settings (keys a phone set are removed too). */
  reset?: boolean;
}

/** One short request to a model, to see that it answers and how fast. */
export interface ModelTestResult {
  ok: boolean;
  /** Until the first word of the answer. */
  firstMs?: number;
  totalMs?: number;
  reply?: string;
  error?: string;
}

/** The prompts a phone can edit. Wake-up material and tool descriptions stay in code. */
export type PromptId =
  | "base"
  | "act_direct"
  | "act_ask"
  | "text"
  | "cards_direct"
  | "cards_ask"
  | "call"
  | "woken"
  | "persona"
  | "voice_rules";

export interface PromptView {
  id: PromptId;
  /** Short name, for the list. */
  title: string;
  /** What it decides, one sentence. */
  about: string;
  /** Group in the list: 性格与规矩, 文字聊天, 通话, 被叫醒. */
  group: string;
  /** Placeholders the relay fills in, e.g. `{{name}}`; leaving one out leaves that part out. */
  slots: Array<{ slot: string; means: string }>;
  /** What is used now. */
  text: string;
  /** The text the relay ships with. */
  defaultText: string;
  /** Changed from a phone. */
  edited: boolean;
  updatedAt?: number;
  updatedBy?: string;
}

/** Selectable visual skins for live agent status indicators (default: "equalizer"). */
export const STATUS_INDICATOR_SKINS = [
  "equalizer",
  "radar",
  "beacon",
  "sector",
  "arc",
  "spark",
] as const;

export type StatusIndicatorSkin = (typeof STATUS_INDICATOR_SKINS)[number];
