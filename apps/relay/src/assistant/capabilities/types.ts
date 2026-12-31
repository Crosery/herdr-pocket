/**
 * Declarative Self-Registering App Capability Contract (Shift-Left Layer 1).
 *
 * Any feature domain registers itself once via `registerCapabilityModule(module)`
 * and automatically gains:
 *  1. Progressive discovery via `app_capabilities_list`
 *  2. Validated, risk-tiered owner-authorized execution via `app_capabilities_invoke`
 *  3. Compact cache-stable prompt index injection (within byte budgets)
 *  4. Full multi-channel coverage (desktop, mobile, Feishu DM/group, companion phone, voice)
 */
import type {
  Agent,
  AssistantConnectorConfig,
  AssistantPluginId,
  AssistantSettings,
  Device,
  ProjectBotRecord,
  WorkspaceTask,
} from "@herdr-pocket/protocol";
import type { TeaSourceSummary } from "../sourceAtlas.ts";
import type { ProjectBotRuntime } from "../projectBotRuntime.ts";
import type { RuntimeVaultInjector } from "../safetyBoundary.ts";
import type { SkillPlaybookRegistry } from "../skillPlaybooks.ts";
import type { SocialPhoneService } from "../socialPhoneService.ts";
import type { UnifiedMemoryService } from "../unifiedMemoryService.ts";
import type { WorkspaceStore } from "../workspace.ts";

export type CapabilityRisk = "read" | "write" | "destructive";

export type CapabilityChannel =
  | "all"
  | "app"
  | "desktop"
  | "mobile"
  | "feishu"
  | "feishu_dm"
  | "feishu_group"
  | "social_phone"
  | "voice"
  | "wechat"
  | "qq"
  | "wecom"
  | "dingtalk"
  | "tea";

export interface CapabilityCallerContext {
  readonly verifiedOwner: boolean;
  readonly senderRole: "owner" | "external" | "system";
  readonly channel: string;
  readonly chatType: "dm" | "group" | "thread" | "system";
  readonly isExternal: boolean;
  readonly isSyntheticWake?: boolean;
  readonly askFirst: boolean;
  readonly humanApproved?: boolean;
  readonly actor?: string;
  readonly userQuery?: string;
  readonly approvedActionId?: string;
}

export interface CapabilityAuthorityDecision {
  readonly allowed: boolean;
  readonly code:
    | "allowed_owner_read"
    | "allowed_public_read"
    | "allowed_owner_write"
    | "channel_not_supported"
    | "owner_authority_required"
    | "synthetic_wake_write_blocked"
    | "untrusted_injection_blocked"
    | "explicit_readonly_query_blocked"
    | "confirmation_required";
  readonly reason: string;
}

export interface CapabilityActionResult {
  readonly ok?: boolean;
  readonly summary: string;
  readonly data?: unknown;
  readonly step?: string;
  readonly error?: string;
  readonly errorCode?: string;
}

export interface CapabilityAuditEntry {
  readonly auditId: string;
  readonly ts: number;
  readonly domain: string;
  readonly action: string;
  readonly risk: CapabilityRisk;
  readonly channel: string;
  readonly chatType: string;
  readonly senderRole: string;
  readonly verifiedOwner: boolean;
  readonly allowed: boolean;
  readonly ok: boolean;
  readonly decisionCode: string;
  readonly actor?: string;
  readonly error?: string;
  readonly durationMs: number;
}

/** Narrow structural interface for Feishu bridge capabilities (avoids circular imports). */
export interface CapabilityFeishuBridgeLike {
  sendOutbound(opts: {
    text: string;
    threadId?: string;
    replyToMessageId?: string;
    chatType?: "dm" | "group" | "thread" | "system";
    connectorId?: string;
    identity?: "bot" | "user";
    humanConfirmed?: boolean;
  }): Promise<{
    ok: boolean;
    externalMessageId?: string;
    sentChunks: number;
    totalChunks: number;
    requiresConfirmation?: boolean;
    error?: string;
  }>;
  sendProactiveToOwners?(text: string): Promise<number>;
  queryUserReadOnly?(opts: {
    resource: "chats" | "messages" | "contacts";
    connectorId?: string;
    chatId?: string;
    query?: string;
    pageSize?: number;
  }): Promise<{
    ok: boolean;
    items?: unknown[];
    errorCode?: string;
    message?: string;
  }>;
  testConnector?(connectorId: string): Promise<{ ok: boolean; message: string; botName?: string }>;
}

export interface AppCapabilityServices {
  readonly now: () => number;
  readonly projectBots: ProjectBotRuntime;
  readonly unifiedMemory: UnifiedMemoryService;
  readonly skills: SkillPlaybookRegistry;
  readonly workspace?: WorkspaceStore;
  readonly vault?: RuntimeVaultInjector;
  readonly getDevices: () => Device[];
  readonly getAgents: () => Agent[];
  readonly callHost: <T = unknown>(
    deviceId: string,
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ) => Promise<T>;
  readonly resolveHostDeviceId: (ref?: unknown) => string;
  readonly deviceName: (id: string) => string;
  readonly resolveAgent?: (ref: unknown) => Agent;
  readonly getConnectors: () => AssistantConnectorConfig[];
  readonly getFeishuBridge?: () => CapabilityFeishuBridgeLike | null | undefined;
  readonly getSocialPhone?: () => SocialPhoneService | null | undefined;
  readonly getSettings: () => AssistantSettings;
  readonly updateSettings: (patch: Record<string, unknown>, by: string) => AssistantSettings;
  readonly getEnabledPlugins: () => Partial<Record<AssistantPluginId, boolean>>;
  readonly getTeaSourceSummary?: () => TeaSourceSummary | null;
  readonly broadcastWorkspaceRow?: (row: unknown) => void;
  readonly sendOutboundFeishu?: (opts: {
    text: string;
    threadId?: string;
    chatType?: "dm" | "group" | "thread" | "system";
    connectorId?: string;
    humanConfirmed?: boolean;
  }) => Promise<{ ok: boolean; externalMessageId?: string; error?: string }>;
  readonly onAudit?: (entry: CapabilityAuditEntry) => void;
}

export interface CapabilityExecutionContext {
  readonly caller: CapabilityCallerContext;
  readonly services: AppCapabilityServices;
  readonly signal?: AbortSignal;
}

export interface CapabilityActionSpec {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly risk: CapabilityRisk;
  readonly ownerOnly: boolean;
  readonly channels?: readonly CapabilityChannel[];
  readonly inputSchema: Record<string, unknown>;
  readonly execute: (
    ctx: CapabilityExecutionContext,
    args: Record<string, unknown>,
  ) => Promise<CapabilityActionResult> | CapabilityActionResult;
}

export interface CapabilityModule {
  readonly id: string;
  readonly domain: string;
  readonly title: string;
  readonly summary: string;
  readonly actions: readonly CapabilityActionSpec[];
}

export interface PublicCollabBotSummary {
  readonly projectId: string;
  readonly name: string;
  readonly specialty?: string;
  readonly roleKind?: ProjectBotRecord["roleKind"];
  readonly enabled: boolean;
  readonly executionMode: ProjectBotRecord["executionMode"];
  readonly thinkingEffort?: ProjectBotRecord["thinkingEffort"];
  readonly providerId?: string;
  readonly model?: string;
  readonly acpDeviceId?: string;
  readonly acpHarness?: string;
  readonly acpModel?: string;
  readonly deviceId?: string;
  readonly spaceId?: string;
  readonly spaceName?: string;
  readonly boundAgentKey?: string;
  readonly repoPath?: string;
}

export interface TaskBroadcastPayload {
  readonly task: WorkspaceTask;
  readonly version: number;
}
