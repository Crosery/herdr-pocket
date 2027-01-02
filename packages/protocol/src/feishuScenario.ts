/**
 * T-072 Feishu / Lark Multi-Assistant Scenario, Identity Sync, Pure-LLM Group
 * Reply Arbitration, and In-Thread Bot-to-Bot Handoff Protocol Contracts.
 *
 * Shared SSOT between Relay backend (`apps/relay`) and Desktop/Mobile/H5 clients.
 */
import type { SocialProvisionAttemptView } from "./connectorContracts.ts";

// ---------------------------------------------------------------------------
// Documented Semantic Protocol Constants
// ---------------------------------------------------------------------------

/** Explicit deployment scenarios governing outbound visibility and multi-bot rules. */
export const FEISHU_SCENARIO_MODES = [
  "owner_dm",
  "work_group_oncall",
  "multi_bot_war_room",
  "quiet_observer",
] as const;
export type FeishuScenarioMode = (typeof FEISHU_SCENARIO_MODES)[number];

/** Honest per-binding identity & permission sync state indicators (coexisting drift supported). */
export const FEISHU_IDENTITY_SYNC_STATES = [
  "in_sync",
  "name_drift",
  "avatar_drift",
  "scope_missing",
  "unknown",
] as const;
export type FeishuIdentitySyncState = (typeof FEISHU_IDENTITY_SYNC_STATES)[number];

/** Verified group message capability levels based on granted scopes & observed delivery. */
export const FEISHU_GROUP_CAPABILITIES = [
  "full",
  "mention_only",
  "include_bot",
  "unknown",
] as const;
export type FeishuGroupCapability = (typeof FEISHU_GROUP_CAPABILITIES)[number];

/**
 * Single source of truth for baseline Feishu/Lark bot tenant scopes required by all
 * Atmamis `/open-apis/` calls (DM + group receive/send/reply/update, reactions read/write,
 * image/file resources, chat & member read/invite, and sender display-name/avatar lookup).
 */
export const FEISHU_BASE_BOT_TENANT_SCOPES = [
  "im:message",
  "im:message.group_msg",
  "im:message:send_as_bot",
  "im:message:update",
  "im:message.p2p_msg:readonly",
  "im:message.group_at_msg:readonly",
  "im:message:readonly",
  "im:message.reactions:read",
  "im:message.reactions:write_only",
  "im:resource",
  "im:chat:read",
  "im:chat:readonly",
  "im:chat.members:read",
  "im:chat.members:write_only",
  "im:chat.members:bot_access",
  "contact:user.base:readonly",
] as const;

/** Additional Feishu tenant scopes enabling multi-bot / bot-to-bot group visibility. */
export const FEISHU_BOT_TO_BOT_TENANT_SCOPES = [
  "im:message.group_msg.include_bot:read",
  "im:message.group_at_msg.include_bot:readonly",
] as const;

/** Complete one-shot Feishu bot tenant scopes granted during bot initialization & manual JSON import. */
export const FEISHU_ALL_BOT_TENANT_SCOPES = [
  ...FEISHU_BASE_BOT_TENANT_SCOPES,
  ...FEISHU_BOT_TO_BOT_TENANT_SCOPES,
] as const;

/** Required Feishu interactive callback subscriptions for bot initialization. */
export const FEISHU_BOT_REQUIRED_CALLBACKS = ["card.action.trigger"] as const;

/** Lifecycle states for an assistant-to-Feishu-bot channel binding. */
export const FEISHU_BINDING_STATUSES = [
  "active",
  "pending",
  "revoked",
  "error",
] as const;
export type FeishuBindingStatus = (typeof FEISHU_BINDING_STATUSES)[number];

/** Decoded sender classification unifying WS (`user|bot`) and REST (`user|app`) schemas. */
export const FEISHU_SENDER_KINDS = ["human", "bot", "unknown"] as const;
export type FeishuSenderKind = (typeof FEISHU_SENDER_KINDS)[number];

/** Pure-LLM group reply arbiter allowed structured actions. */
export const FEISHU_ARBITER_ACTIONS = [
  "ignore",
  "reply",
  "react_only",
  "escalate_owner",
] as const;
export type FeishuArbiterAction = (typeof FEISHU_ARBITER_ACTIONS)[number];

/** Stage-2 isolated group executor structured outcomes (no sentinel prose scraping). */
export const FEISHU_EXECUTION_OUTCOMES = [
  "silent",
  "draft",
  "needs_approval",
] as const;
export type FeishuExecutionOutcome = (typeof FEISHU_EXECUTION_OUTCOMES)[number];

export type FeishuTargetKind = "main" | "project";
export type FeishuChannelRegion = "feishu" | "lark";

/** Hard ceiling on sequential bot-to-bot handoff steps within one authorized human causal chain. */
export const FEISHU_GROUP_MAX_BOT_CHAIN_DEPTH = 4;

/** Default total wall-clock budget (ms) for shared group arbitration (coalesce + context + LLM). */
export const FEISHU_GROUP_DEFAULT_ARBITER_DEADLINE_MS = 3_500;

/** Maximum rolling group/thread messages retained per isolated room context window. */
export const FEISHU_GROUP_CONTEXT_MAX_MESSAGES = 20;

/** Rolling group/thread history horizon (15 minutes) separated strictly from owner DM. */
export const FEISHU_GROUP_CONTEXT_WINDOW_MS = 15 * 60_000;

/** Token ceiling applied to rolling group/thread context serialized into arbitration/execution. */
export const FEISHU_GROUP_CONTEXT_MAX_TOKENS = 2_400;

/** Official Feishu reply API `uuid` deduplication window (1 hour). */
export const FEISHU_REPLY_DEDUP_WINDOW_MS = 60 * 60_000;

/** Product upper bound on prefilled Feishu bot name passed during QR provisioning. */
export const FEISHU_BOT_NAME_MAX_CHARS = 32;

/** Product upper bound on prefilled Feishu bot description passed during QR provisioning. */
export const FEISHU_BOT_DESC_MAX_CHARS = 120;

/** Default per-binding cooldown (ms) between autonomous replies in the same group room. */
export const FEISHU_DEFAULT_ROOM_COOLDOWN_MS = 15_000;

/** Default per-room hourly autonomous reply cap. */
export const FEISHU_DEFAULT_ROOM_HOURLY_MAX = 30;

/** Official Feishu OpenAPI shared bot send throughput limit in one group chat (5 QPS). */
export const FEISHU_GROUP_SHARED_QPS_LIMIT = 5;

/** Default maximum concurrent active turns inside a single group room. */
export const FEISHU_ROOM_MAX_CONCURRENT_TURNS = 2;

// ---------------------------------------------------------------------------
// Public Protocol Views (Never Expose App Secrets or Personal OAuth Tokens)
// ---------------------------------------------------------------------------

export interface FeishuBotIdentityView {
  connectorId: string;
  bindingId: string;
  bindingVersion: number;
  targetKind: FeishuTargetKind;
  /** For `targetKind === "project"`, corresponds to `ProjectBotRecord.projectId`. */
  botId?: string;
  botGeneration?: number;
  region: FeishuChannelRegion;
  /** Masked or public app id hint; NEVER an app secret. */
  appIdHint?: string;
  botOpenId?: string;
  feishuName?: string;
  feishuAvatarUrl?: string;
  assistantName: string;
  assistantAvatarId?: string;
  syncStates: FeishuIdentitySyncState[];
  /** Official Feishu/Lark Developer Console base-info URL for manual edits when write API is unavailable. */
  consoleUrl?: string;
  groupMsgCapability: FeishuGroupCapability;
  defaultScenario: FeishuScenarioMode;
  /** When true, colleagues (non-owners) who DM this bot receive isolated sandbox replies without owner privileges. */
  allowPeerDm?: boolean;
  pureLlmReplyEnabled: boolean;
  botToBotThreadEnabled: boolean;
  maxBotChainDepth: number;
  lastProbedAt?: number;
  status: FeishuBindingStatus;
}

export interface FeishuRoomPolicyView {
  bindingId: string;
  roomId: string;
  roomName?: string;
  scenario: FeishuScenarioMode;
  pureLlmEnabled: boolean;
  allowBotToBotInThread: boolean;
  allowInternalConsult: boolean;
  maxBotChainDepth: number;
  cooldownMs: number;
  hourlyMax: number;
  quietStartHour?: number;
  quietEndHour?: number;
  enabled: boolean;
  updatedAt: number;
}

export interface FeishuArbiterDecision {
  action: FeishuArbiterAction;
  speakerBindingId?: string;
  consultantBindingIds?: string[];
  reaction?: string;
  escalateRef?: string;
  reason: string;
  confidence: number;
  /** True strictly when arbitration failed closed due to deadline timeout (never counted as model silence). */
  timedOut?: boolean;
  /** Structured failure tag when arbitration failed closed due to validation/provider/budget error. */
  errorCode?: string;
}

export interface FeishuStage2ExecutionResult {
  outcome: FeishuExecutionOutcome;
  text?: string;
  approvalReason?: string;
  approvalDigest?: string;
  nextHandoff?: {
    recipientBindingId: string;
    taskSummary: string;
    artifactRef?: string;
  };
}

export interface FeishuBotHandoffRecord {
  handoffId: string;
  chainId: string;
  rootMessageId: string;
  roomId: string;
  threadId?: string;
  fromBindingId: string;
  recipientBindingId: string;
  step: number;
  inputVersion: number;
  platformMessageId?: string;
  source: "native_bot_event" | "internal_handoff";
  status: "pending" | "claimed" | "completed" | "blocked" | "expired";
  taskSummary: string;
  artifactRef?: string;
  createdAt: number;
  updatedAt: number;
}

export type FeishuProvisionAttemptView = SocialProvisionAttemptView & {
  targetKind?: FeishuTargetKind;
  targetBotId?: string;
  botGeneration?: number;
  scenario?: FeishuScenarioMode;
};

// ---------------------------------------------------------------------------
// Pure Protocol Validators & Helpers
// ---------------------------------------------------------------------------

export function isFeishuScenarioMode(value: unknown): value is FeishuScenarioMode {
  return typeof value === "string" && (FEISHU_SCENARIO_MODES as readonly string[]).includes(value);
}

export function isFeishuTargetKind(value: unknown): value is FeishuTargetKind {
  return value === "main" || value === "project";
}

export function isFeishuArbiterAction(value: unknown): value is FeishuArbiterAction {
  return typeof value === "string" && (FEISHU_ARBITER_ACTIONS as readonly string[]).includes(value);
}

export function clampFeishuBotChainDepth(raw: unknown, fallback = FEISHU_GROUP_MAX_BOT_CHAIN_DEPTH): number {
  const n = typeof raw === "number" && Number.isFinite(raw) ? Math.trunc(raw) : fallback;
  return Math.max(0, Math.min(FEISHU_GROUP_MAX_BOT_CHAIN_DEPTH, n));
}

export function buildFeishuConsoleUrl(region: FeishuChannelRegion, appId: string | undefined): string | undefined {
  const clean = typeof appId === "string" ? appId.trim() : "";
  if (!clean) return undefined;
  const host = region === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn";
  return `${host}/app/${encodeURIComponent(clean)}/baseinfo`;
}

export function maskFeishuAppId(appId: string | undefined): string | undefined {
  const clean = typeof appId === "string" ? appId.trim() : "";
  if (!clean) return undefined;
  if (clean.length <= 10) return clean;
  return `${clean.slice(0, 8)}...${clean.slice(-4)}`;
}

export interface ComputeFeishuSyncStatesInput {
  assistantName: string;
  feishuName?: string;
  assistantAvatarFingerprint?: string;
  /** Current local assistant avatar id (e.g. `"xiaoyang-color"`). */
  assistantAvatarId?: string;
  /** Persisted baseline local assistant avatar id captured on initial verified probe. */
  baselineAssistantAvatarId?: string;
  feishuAvatarUrl?: string;
  feishuAvatarFingerprint?: string;
  /** Persisted baseline remote Feishu avatar fingerprint captured on initial verified probe. */
  baselineFeishuAvatarFingerprint?: string;
  groupMsgCapability: FeishuGroupCapability;
  defaultScenario: FeishuScenarioMode;
  /** When true, colleagues (non-owners) who DM this bot receive isolated sandbox replies without owner privileges. */
  allowPeerDm?: boolean;
  pureLlmReplyEnabled: boolean;
  botToBotThreadEnabled: boolean;
  lastProbedAt?: number;
}

/**
 * Computes honest, coexisting identity & capability sync states.
 * Never claims `in_sync` without a verified probe, and never conflates an avatar URL
 * change with content drift when the avatar content fingerprint is unknown.
 */
export function computeFeishuIdentitySyncStates(input: ComputeFeishuSyncStatesInput): FeishuIdentitySyncState[] {
  if (!input.lastProbedAt) return ["unknown"];
  const states: FeishuIdentitySyncState[] = [];
  const localName = input.assistantName.trim();
  const remoteName = (input.feishuName ?? "").trim();
  if (!remoteName) {
    states.push("unknown");
  } else if (localName && localName !== remoteName) {
    states.push("name_drift");
  }

  if (input.feishuAvatarUrl) {
    if (!input.feishuAvatarFingerprint) {
      // URL exists but binary fingerprint could not be verified: surface unknown honestly.
      if (!states.includes("unknown")) states.push("unknown");
    } else if (input.assistantAvatarFingerprint) {
      if (input.assistantAvatarFingerprint !== input.feishuAvatarFingerprint) {
        states.push("avatar_drift");
      }
    } else {
      const localAvatarChanged = Boolean(
        input.assistantAvatarId &&
          input.baselineAssistantAvatarId &&
          input.assistantAvatarId !== input.baselineAssistantAvatarId,
      );
      const remoteAvatarChanged = Boolean(
        input.baselineFeishuAvatarFingerprint &&
          input.feishuAvatarFingerprint !== input.baselineFeishuAvatarFingerprint,
      );
      if (localAvatarChanged || remoteAvatarChanged) {
        states.push("avatar_drift");
      }
    }
  } else if (
    input.assistantAvatarId &&
    input.baselineAssistantAvatarId &&
    input.assistantAvatarId !== input.baselineAssistantAvatarId
  ) {
    states.push("avatar_drift");
  }

  const needsFullGroup =
    input.pureLlmReplyEnabled ||
    input.defaultScenario === "work_group_oncall" ||
    input.defaultScenario === "multi_bot_war_room";
  const needsIncludeBot =
    input.botToBotThreadEnabled || input.defaultScenario === "multi_bot_war_room";

  if (needsIncludeBot && input.groupMsgCapability !== "include_bot") {
    states.push("scope_missing");
  } else if (needsFullGroup && input.groupMsgCapability === "mention_only") {
    states.push("scope_missing");
  }

  return states.length > 0 ? states : ["in_sync"];
}
