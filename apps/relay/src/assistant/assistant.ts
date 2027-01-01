/**
 * The assistant: one shared conversation for the owner of every device on this
 * relay. It answers in text (through an Anthropic-compatible model, e.g. a
 * self-hosted gateway), does the work for live voice calls (MOSS-Live delegation),
 * watches agent status to speak up on its own, and keeps reminders.
 *
 * Anything that touches a real agent (send text, press keys, start an agent)
 * is an action with a card in the thread. By default it runs at once and the
 * card and the answer say what really happened; with "ask first" on
 * (`AssistantConfirm`), typed chats get a pending action that runs only after
 * the person confirms it. Voice calls never wait for a confirmation.
 */
import { createHash, randomUUID } from "node:crypto";
import { normalizeAgentRelativeFilePath } from "./agentFilePath.ts";
import { HostEventsCircuitBreaker } from "./hostRpcBreaker.ts";
import {
  ACP_CANCEL_RPC_TIMEOUT_MS,
  ACP_ZERO_STATE_CACHE_TTL_MS,
  ASSISTANT_CLIENT_HISTORY_LIMIT,
  ASSISTANT_INITIAL_SYNC_LIMIT,
  ASSISTANT_MEMORY_LIMITS,
  CHANNEL_COALESCE_WINDOW_MS,
  CONNECTOR_SETUP_TOOL_NAME,
  HERDR_COMMANDS,
  INLINE_PROSE_DETAIL_MAX_ITEMS,
  RELAY_ASSISTANT_SEND_CAPABILITIES,
  STATUS_INDICATOR_SKINS,
  TASK_SCHEDULED_TIME_RE,
  buildAutoFailoverCandidates,
  channelDisplayLabel,
  deriveMeaningfulDetailLabel,
  formatUserModelDisplayName,
  isOpaqueProtocolSender, isPhoneConversationChannel, isPhoneConversationItem,
  isQuotaOrRateLimitErrorText,
  isValidCalendarDateKey,
  formatAssistantSourceDeviceContext,
  normalizeLiveAvatarRigConfig,
  normalizeOriginChannel,
  normalizeReachoutChannel,
  formatAssistantReferenceMemosPrompt,
  normalizeStatusIndicatorSkin,
  normalizeSyncedAgentIconThemeId,
  normalizeSyncedAssistantCustomName,
  normalizeSyncedAvatarId,
  normalizeTeaHouseEnabled,
  parseClientMessageId,
  resolveTaskExecutor,
  sanitizeAssistantBusyLabel,
  sanitizeAssistantNoticePayload,
  sanitizeAssistantOrigin,
  sanitizeDecisionBackendConfig,
  stripRedundantChannelPrefix,
  validateAssistantUserText,
  verdictToAnchorStatus,
  type AcpHarnessInfoView,
  type AssistantCollapsibleDetail,
  type AssistantInlineAction,
  type AssistantInlineAnchor,
  type AssistantOrigin,
  type AssistantOriginChannel,
  type AssistantReachoutChannel,
  type AssistantStopResponse,
  type AssistantStopTarget,
  type AssistantTriageTier,
  type ActionChainDiscoverResult,
  type ActionChainProbeResult, type ActionChainProbeRequest,
  type DecisionBackendConfig,
  type AcpPromptStreamEvent,
  ALL_ASSISTANT_PLUGIN_IDS,
  type Agent,
  type AgentStatus,
  type AssistantAcpConfig,
  type AssistantAction,
  type AssistantBusyMessageMode,
  type AssistantConfirm,
  type AssistantConnectorConfig,
  type AssistantExecutionMode,
  type AssistantItem,
  type AssistantItemAttachment,
  type AssistantPluginConfigView,
  type AssistantTraceStep,
  type AssistantSubAssistantConfig,
  type SideAssistantAuditEntry,
  type AssistantMemoryAuthority,
  type AssistantMemoryEdgeRelation,
  type AssistantMemoryNode,
  type AssistantMemorySearchHit,
  type AssistantMemorySource,
  type AssistantMemorySourceKind,
  type AssistantMemoryTemporalKind,
  type AssistantMemoryValidity,
  type AssistantSettings,
  type AssistantSourceDevice,
  type AssistantState,
  type AssistantWebhookTool,
  type HostQuotasResult,
  type LogEntry,
  type ConvEvent,
  type Device,
  type HerdrCommand,
  type LaunchOption,
  type LayoutSpace,
  type Notice,
  type NoticeVerdict,
  type Reminder,
  type RpcMethod,
  type RpcParams,
  type RpcResult,
  type ServerFrame,
  type SessionInfo,
  type StatusIndicatorSkin,
  type TaskCompletionReceipt,
  type TaskExecutor,
  type TaskPriority,
  type TaskSessionSnapshot,
  type WorkspaceTask,
  type WorkspaceTaskRecurrence,
} from "@herdr-pocket/protocol";
import { phoneActivityNotice, phoneIncidentKey } from "./phoneIncident.ts";
import { PhoneAppTurn, isImReply, privatePhoneTool } from "./phoneAppTools.ts";
import { executeChannelReply } from "./phoneChannelReply.ts";
import { CHATUI_REPLY, cleanPhoneReply, draftPhoneReply, finalReplyInput, phonePartitionToken, phoneTurnIdentity } from "./phoneReply.ts";
import { buildPhoneTeamTools } from "./phoneTeamTools.ts";
import type { SocialPhoneService } from "./socialPhoneService.ts";
import type { EventQuery, Store } from "../store.ts";
import type { EventInput } from "../eventlog.ts";
import { claimsDelivery, guardClaims, newFacts, type RunFacts } from "./guard.ts";
import { accumulateTurnUsage, usageLogSuffix, usageTelemetryData } from "./turnUsage.ts";
import { chatPluginTool, takePluginChat, type PluginChatTurn } from "./pluginChatSetup.ts";
import { isPluginChatTool, matchesPluginRequest, sanitizePluginCall, SETUP_PLUGIN } from "./pluginChatIntent.ts";
import { isPluginToolOutputFailure } from "./pluginExecControl.ts";
import { MATCH_MIN, agentNames, foldName, pickOne, rank } from "./lookup.ts";
import {
  formatPromptCacheKey,
  sortToolsDeterministically,
  type ContentBlock,
  type Llm,
  type LlmUsage,
  type Msg,
  type ToolDef,
} from "./llm.ts";
import { PROMPT_EPOCH, delegateAsk, wakeBatch, wakeBlocked, wakeFinished, type Occasion } from "./prompts.ts";
import {
  buildTaskCompletionReceipt,
  evaluateOneOffCalendarTriggerCompletion,
  findCandidateOpenTasksForAgent,
  formatTaskCompletionReceiptLine,
  isRecurringWorkspaceTask,
  isSessionOutputCompleted,
  judgeTaskCompletionsWithLlm,
  matchOpenTasksForAgentCompletion,
  type AgentCompletionContext,
  type MatchedTaskCompletion,
} from "./taskCompletion.ts";
import { createSpaceRenameIndex, resolveSpaceAliasNames, scopeOpenCalendarTasksForAgent } from "./calendarCandidateScope.ts";
import { readCalendarEvidence, sameCalendarSession } from "./calendarSessionEvidence.ts";
import {
  disabledBuiltinToolMessage,
  executePluginTool,
  filterBuiltinToolsByPlugins,
  isOwnerExplicitBrowserDelegation,
  isOwnerPostHandoffCompletion,
  maskWebhooks,
  normalizePlugins,
  normalizeWebhooks,
  pluginPromptHints,
  pluginToolDefs,
  serializePlugins,
  type AssistantPluginMap,
} from "./plugins.ts";
import {
  mediaAssetsToAttachments,
  type AssistantPluginRuntime,
} from "./pluginRuntime.ts";
import { hasFastDecisionRoute, prioritizeDesktopChain } from "./actionChainRoute.ts";
import { ActionChainProbeCoordinator } from "./actionChainProbe.ts";
import { resolveActionChainAccess, type AssistantDecisionAccess } from "./pluginInheritance.ts";
import {
  GOAL_MODE_MAX_ROUNDS,
  GOAL_PROGRESS_HEARTBEAT_ROUNDS,
  MAX_CONCURRENT_BACKGROUND_GOALS,
  MAX_RECENT_BACKGROUND_GOALS,
  compactLongHorizonMessages,
  createGoalLedger,
  detectToolOscillation,
  evaluateStopHookGate,
  isBackgroundGoalStopRequest,
  parseBackgroundGoalRequest,
  parseGoalModeRequest,
  recordGoalCheckpoint,
  type BackgroundGoalSnapshot,
  type GoalModeRequest,
  type GoalPhase,
} from "./goalLoop.ts";
import { AdaptiveStrategyTracker } from "./adaptiveStrategy.ts";
import { classifyAcpTurnEffort, classifyCloudTurnEffort } from "./adaptiveEffort.ts";
import { MAX_KEEP, clip, filterTalk, noEmoji, normName, oneLine, parseWakeWithMemories, splitScript, stripMd, type ParsedWakeMemory, type ParsedWakeWithMemories } from "./speech.ts";
import { timeZone, utcOffset, zoneName, zonedDateKey, zonedDateTimeToEpochMs } from "./timezone.ts";
import type { WebSearchConfig } from "./websearch.ts";
import type { WorkspaceStore } from "./workspace.ts";
import type { MemoryMeshStore } from "./memoryStore.ts";
import type { AssistantMemoStore } from "./memoStore.ts";
import { blendFtsRecallHits, writeOrMergeAssistantMemory } from "./unifiedMemoryBridge.ts";
import { UnifiedMemoryService } from "./unifiedMemoryService.ts";
import { MemoryDistiller, isOwnerMemoryItem } from "./memoryDistiller.ts";
import { emptyReflection, reflectOwnerEvidence, type ReflectionContext, type ReflectionResult } from "./memoryReflection.ts";
import { DEFAULT_BUSY_MESSAGE_MODE, MAILBOX_MAX_TEXT_CHARS, MailboxError, SETTING_BUSY_MESSAGE_MODE, buildUserChatItem, createQueuedUserItem, normalizeBusyMessageMode, type MailboxChannel, type MailboxEntry, type TurnMailbox } from "./turnMailbox.ts";
import { AssistantSendLedger, resolveTargetedStop, type ActiveTurnIdentity } from "./sendIdempotency.ts";
import { buildAssistantQueueListResponse, dispatchAssistantQueueAction, type AssistantQueueActionResponse, type AssistantQueueHttpContext } from "./queueHttp.ts";
import { TurnSlots } from "./turnSlots.ts";
import {
  evaluateMemoryAdmission,
} from "./memoryPolicy.ts";
import { AssistantTelemetryTree, type AssistantSpanHandle, type AssistantTelemetryStats, type AssistantTraceSummary } from "./telemetryTree.ts";
import { AssistantTelemetryTreeStore } from "./telemetryTreeStore.ts";
import { WakeQueueManager, WakeStormCoalescer, deriveWakeCauseKey } from "./wakeCoalescer.ts";
import { formatAgentCostsSummary, isAllHostsSelector, resolveHostDeviceWithContext, type HostDeviceResolveContext } from "./hostDeviceResolver.ts";
import { LIST_ACCOUNTS_TOOL_NAME, SWITCH_ACCOUNT_AND_RECOVER_TOOL_NAME, executeListAccountsTool, executeSwitchAccountAndRecoverTool } from "./accountRecoveryTools.ts";
import { computeNextScheduledOccurrence, evaluateAssistantSelfVsDelegate, normalizeHHMM } from "./scheduledDispatch.ts";
import { DEFAULT_SCHEDULE_OFFSET_MINUTES } from "./scheduleNlp.ts";
import { AcpDeviceRouter, AcpRouteFailure, discoverAcpDefault, sameAcpOwner } from "./acpDeviceRouter.ts";
import { createAcpBackedLlm, type AcpBackedLlmDeps } from "./acpLlmBridge.ts";
import { buildEligibleRegisteredRelayToolNames, inheritCrossTurnTools, sanitizeAssistantFinalReply } from "./acpToolCallGuard.ts";
import { refreshLiveAssistantSourceDevice } from "./sourceDevice.ts";
import { ChannelIngressCoalescer } from "./channelCoalescer.ts";
import {
  ACK_INCIDENT_TOOL_NAME, CHANNEL_REPLY_TOOL_MAP, CHANNEL_TOOL_NAMES, LIST_SOCIAL_CHANNELS_TOOL_NAME,
  NOTIFY_OWNER_TOOL_NAME, SEARCH_TOOLS_TOOL_NAME, isAuditableUnconfirmedCrossChannelGroupCall,
  resolveLazyChannelToolDefs, searchLazyChannelTools,
} from "./channelTools.ts";
import {
  OwnerActivityTracker,
  inferPocketSurfaceFromDevice,
} from "./ownerActivity.ts";
import { collectAssistantOwnerOutreachConstraints } from "./ownerOutreachConstraints.ts"; import {
  SingleOutboundGateway,
  formatInlineAnchorLabel,
  redactOutboundSecrets,
  type OutboundAuditEntry,
  type OutboundChannelAdapter,
  type OutboundChannelAdapterMap,
  type OutboundDispatchResult,
  type OutboundGatewayLedgerSnapshot,
} from "./outboundGateway.ts";
import type {
  SideInboundSourceDecision,
  SideInboundSourceInput,
} from "./sideAssistant.ts";
import {
  buildUnifiedSourceAtlas,
  formatSocialChannelsToolOutput,
  type TeaSourceSummary,
  type UnifiedSourceAtlasResult,
} from "./sourceAtlas.ts";
import { isBoilerplate, isSocialChannel, ownerDeliveryIntent, type OwnerDeliveryIntent, WakeOutreach } from "./smartOutreachPolicy.ts";
import { redactTeaConsultSecrets } from "./teaTools.ts";
import {
  buildTriagePromptDirective,
  classifyTriageEvent,
  extractUrgencySignals,
  type TriageAssessment,
} from "./triagePolicy.ts";
import type { AssistantAttachmentStore } from "./attachments.ts";
import {
  ActionConflictError,
  ASSISTANT_ACTION_TTL_MS,
  buildGuardedAssistantAction,
  formatLauncherLine,
  inferLauncherFromModel,
  pickLauncher,
  pickSpace,
  runAssistantActionExecution,
  syncActionItemInMemory,
} from "./actionGuard.ts";
import { HARNESS_NAMES, HOST_QUOTAS_TIMEOUT_MS, ago, buildBackendBoard, buildSocialChannelBoardLines, buildTodoOnlyBoard, buildVoiceBoard, collectAlertsReport, fmtClock, fmtTime, formatQuotasReport, handlesFor, parseAgo, spaceOf, span, titleOf, tokens } from "./boardAndAlerts.ts";
import { raceWithAbortSignal } from "./raceWithAbortSignal.ts";
import { desktopDestination, checkDesktopHost, desktopDecision } from "./computerUseTarget.ts";
import { ASSISTANT_CU_AGENT_KEY, computerUseRecovery, describeOpenCuHost } from "./computerUse.ts";
import { ProjectBotRuntime } from "./projectBotRuntime.ts";
import { collabModels, type CollabTargets } from "./collabBotCrudTools.ts";
import { handleProjectBotRoutes, type ProjectBotRouteDeps } from "./projectBotRoutes.ts";
import {
  createDeltaBuffer,
  extractThinkingTraceDetail,
  THINKING_TRACE_STEP_TITLE,
  upsertAssistantTraceStep,
} from "./deltaBuffer.ts";
import {
  formatAssistantErrorByCode,
  formatUserFacingAssistantError,
  getOutOfRoundsPrompt,
  SERVER_SHUTDOWN_INTERRUPTED_REPLY,
} from "./errorCopy.ts";
import {
  CrossTurnRollingCompactor,
  buildMessagesFromThread,
  formatActionStateLabel,
  latestUserMessageText,
  pushUser,
  textOf,
} from "./historyCompactor.ts";
import { imagePermissionsForChat, isImageOperation, takeImageChat, type ImageChatTurn } from "./imageChat.ts";
import { classifyTurnErrorCode, failedTurnEvent, scheduleReplyTelemetry, textTurnEvent } from "./turnEvidence.ts";
import { projectChatRequest, runProjectChat } from "./projectChat.ts";
import { parseProjectRequest } from "./projectChatIntent.ts";
import {
  buildSplitUserMemoryPrompt,
  compileSystemPrompt,
  extractUtilizationTerms,
  formatMemorySourceTag,
  renderCompiledSystemPrompt,
  splitTriageDirectiveStableAndVolatile,
  EMPTY_USER_MEMORY_STABLE_BLOCK,
  type CompiledSystemPrompt,
  type CoreMemoryCacheEntry,
  type TurnMemoryContext,
} from "./promptCompiler.ts";
import { explicitMemoryRequest, forgetAcrossStores, turnMemoryScopes, withActiveProject, canUseTurnMemory } from "./memoryPromptPolicy.ts";
import { formatForgetUserFactOutput, formatRememberUserFactOutput, projectMemosForAiPrompt, recallAuthorizedMemosForTurn, recordAndFormatRecallToolOutput, reprojectRecallToolMessages, retireSupersededMemoForRemember, revokeMemoReferenceForForget, type RecallToolProjection } from "./memoRecall.ts";
import {
  argSummary, buildCalendarTaskFromInput, buildQuietGoalProgressEvent, buildScheduledTaskPromptLines,
  CALENDAR_BRIEFING_FULL_BODY_MAX_CHARS, CALENDAR_NOTICE_BODY_MAX_CHARS, findPendingBlockedToolCall,
  formatCalendarBriefingNoticeBody, hasRecentAssistantBrowserHandoff, hashTerminalForWakeFingerprint,
  hashWakeContent, headTail, INTERACTIVE_EXPLORATION_TOOLS, isCalendarErrorNotice, isRoutineCalendarBriefingNotice,
  NON_PROGRESS_WAKE_VERDICTS, normalizeNoticeTextForDedup, normalizeTerminalForWakeFingerprint,
  promisesLookWithoutTools, renderEvents, resolveQuietTurnDisposition, resolveScheduledTaskDueAt,
  resolveTurnRoundBudget, shouldKeepFullCalendarBriefingBody, splitCalendarNoticeBodyAndDetails, tail, toolInput,
} from "./quietRuns.ts";
import {
  ScheduledFenceStaleError, ScheduledRetryManager, ScheduledRunTracker, buildCalendarAutoMemoryOptions,
  buildCalendarInteractionToken, buildScheduledFailurePlan, buildScheduledNoLlmFallbackText, buildScheduledTaskTrace,
  detectScheduledCapabilityFailure, extractSeamToolTargetId, formatCalendarTaskListOutput,
  isScheduledRetrySupersededByNextOccurrence, isScheduledToolCapabilityBlocked, prepareTaskTraceForNewOccurrence,
  resolveBlockedWakeOutcome, resolveScheduledFailureAlertPolicy, shouldEnforceReplyClaimGate,
  type ScheduledRetryConfig, type ScheduledTraceMetaPatch,
} from "./scheduledTaskRecovery.ts";
import { applyCalendarTaskMetadataPatch, executeBatchCreateCalendarTasks, executeBatchUpdateCalendarTasks } from "./scheduledTaskFormatting.ts";
import { ProactiveAssistantSeam } from "./proactiveAssistantSeam.ts";
import { ProactivePromiseLedger, type PromiseLedgerSnapshot } from "./proactivePromiseLedger.ts";
import { StructuredTurnOutcomeVerifier, extractClaimedDomains, findConflictingReminderTarget } from "./structuredTurnOutcomeVerifier.ts";
import { runBoundedReadOnlyBackfill, type OutcomeDomainKey } from "./outcomeCopyAndBackfill.ts";
import { executeValidatedSetReminder, isProseOnlyNoWriteRequest, markReminderJournalFired, markReminderJournalTurnErrored } from "./reminderValidation.ts";
import { createCalendarTurnWriteLedger, executeValidatedCreateCalendarTask, markCalendarJournalTurnErrored, resolveCalendarWriteReplyGuard, validateCalendarTaskAgainstUserQuery, type CalendarTurnWriteLedger } from "./calendarTaskValidation.ts";
import {
  ChannelContextBoundarySeam, buildChannelContextPartitionId, filterToolsForChannelPartition,
  resolveChannelIsolationPolicy, type BoundedChannelContext, type ChannelPartitionThreadScope,
} from "./channelContextBoundary.ts";
import {
  BACKGROUND_WAKE_TOOLS, LOCAL_WAKE_TOOLS,
  buildBuiltinTools,
  CALENDAR_TRIGGER_TOOLS,
  describeRelayBatchBusyLabel,
  describeRelayToolRunningTitle,
  READ_ONLY_TOOLS,
  selectToolsForTurn, toolsForPluginChat,
  WAKE_TOOLS,
} from "./toolRegistry.ts";
import { isDynamicConnectorToolName, resolveDynamicConnectorToolDefs, type ConnectorSetupFlow } from "./connectorSetupFlow.ts";
import type { ConnectorReadyEvent } from "@herdr-pocket/protocol";
import type { Sealer } from "./configstore.ts";
import { evaluateToolSafetyBoundaryForTurn, createFiveLayerRuntime, executeFiveLayerTool, FIVE_LAYER_TOOL_DEFS, type FiveLayerRuntime } from "./fiveLayerTools.ts";
import { APP_CAPABILITY_TOOL_DEFS, APP_CAPABILITY_TOOL_NAMES, createAssistantCapabilityRegistry, resolveAssistantTurnAuthority, type AppCapabilityRegistry, type CapabilityFeishuBridgeLike } from "./capabilities/index.ts";
import {
  DelegatedFollowThroughStore,
  WAKE_TOOL_ROUNDS,
  WakeBudgetGate,
  type WakeBudgetLease,
  buildFollowThroughPromptSection,
  computeNormalizedNoticeBodyHash,
  drainDelegatedFollowThroughMailbox,
  enqueueDelegatedFollowUp,
  type WakeBudgetPool,
} from "./followThrough.ts";
import {
  ASSISTANT_PRACTICAL_INPUT_TOKEN_BUDGET,
  ASSISTANT_PROACTIVE_HANDOFF_THRESHOLD_RATIO,
  HANDOFF_CHECKPOINT_SETTING_KEY,
  HANDOFF_MESSAGE_PREFIX,
  buildStructuredHandoffPacket,
  estimateMessagesTokenDelta,
  evaluateProactiveHandoffUsage,
  isContextOverflowError,
  sanitizePersistedHandoffCheckpoint,
  scrubHandoffText,
  type PersistedHandoffCheckpoint,
} from "./contextHandoff.ts";

const SETTING_OUTBOUND_GATEWAY_LEDGER = "assistant_outbound_gateway_ledger_v1";
const SETTING_PROMISE_LEDGER = "assistant_promise_ledger_v1";

export {
  buildScheduledTaskPromptLines, CALENDAR_BRIEFING_FULL_BODY_MAX_CHARS, findPendingBlockedToolCall,
  formatCalendarBriefingNoticeBody, formatUserFacingAssistantError, handlesFor, hasRecentAssistantBrowserHandoff,
  normalizeTerminalForWakeFingerprint, promisesLookWithoutTools, resolveScheduledTaskDueAt,
  resolveTurnRoundBudget, shouldKeepFullCalendarBriefingBody, splitCalendarNoticeBodyAndDetails, titleOf,
};

export { ASSISTANT_CU_AGENT_KEY };
const OPENCU_READ_ONLY_TOOLS = new Set([
  "get_app_state", "list_apps", "wait_for_change", "get_screen_state", "ocr", "read_text",
  "list_installed_apps", "list_devices", "observe", "screenshot", "capture",
  "list_windows", "get_windows", "ui_tree", "get_ui_tree", "inspect", "status", "devices",
]);

import { NoticeRuns, batchEvidence, isErrorStop, type BatchEntry, type Stop, type StopLease } from "./noticeStops.ts";

export { clip, noEmoji } from "./speech.ts";

export interface AssistantHost {
  devices(): Device[];
  agents(): Agent[];
  call<M extends RpcMethod>(deviceId: string, method: M, params: RpcParams<M>, timeoutMs?: number): Promise<RpcResult<M>>;
  toViewers(frame: ServerFrame): void;
  log(msg: string): void;
  /** Structured event log (journal + table); falls back to `log`. */
  event?(e: EventInput): void;
  /** Reads the event log, for the `read_logs` tool. */
  logs?(q: EventQuery): LogEntry[];
  /** Optional cached probed local engines for automatic backup failover selection. */
  acpHarnesses?(deviceId: string): readonly AcpHarnessInfoView[] | undefined;
  /** Optional lazy single-flight host probe when Auto failover is ON and cache is cold. */
  resolveAcpHarnesses?(deviceId: string, recheck?: boolean): Promise<readonly AcpHarnessInfoView[]>;
}

export interface AssistantOptions {
  store: Store;
  collabTargets?: CollabTargets;
  sealer?: Sealer;
  host: AssistantHost;
  /** Shared sealed calendar & sources workspace store. */
  workspace?: WorkspaceStore;
  /** Cloud SQLite associative memory mesh & verbatim phone memo stores. */
  memoryMesh?: MemoryMeshStore;
  memoStore?: AssistantMemoStore;
  unifiedMemory?: UnifiedMemoryService;
  turnMailbox?: TurnMailbox;
  turnSlots?: TurnSlots;
  busyMessageMode?: AssistantBusyMessageMode;
  /** Controlled on-disk storage for multimodal assistant image attachments. */
  attachments?: AssistantAttachmentStore;
  /** Assistant Plugin SDK v1 runtime, masked configs & budget-safe learned model context. */
  pluginRuntime?: AssistantPluginRuntime; pluginConfigViews?: () => Record<string, AssistantPluginConfigView>;
  learnedPluginModelsContext?: (enabledPlugins: Partial<Record<string, boolean>>) => string;
  /** Resolves live multi-provider web search / fetch configuration. */
  webSearch?: () => WebSearchConfig;
  /** Sealed action-chain API key & assistant provider secret reuse (never exposed in plaintext). */
  actionChainSecrets?: {
    getKey(): { hasKey: boolean; preview?: string; secret?: string; boundTo?: string };
    setKey(plain: string | null): void;
    resolveAssistantBackend?(backend?: DecisionBackendConfig | null): AssistantDecisionAccess | undefined;
  };
  /** Text model; without it the assistant explains that it is not set up. */
  llm?: Llm;
  /** Optional dedicated background sub-assistant ("从助理") model client. */
  subLlm?: Llm;
  executionMode?: AssistantExecutionMode;
  autoFailover?: boolean;
  acp?: AssistantAcpConfig;
  subAssistant?: AssistantSubAssistantConfig;
  connectors?: AssistantConnectorConfig[];
  /** A phone-backed relay never mirrors external conversations into the app workspace. */
  getSocialPhone?: () => SocialPhoneService;
  getFeishuBridge?: () => CapabilityFeishuBridgeLike | null;
  /** Live enriched snapshot of all external IM connectors (aggregated from active bridge runtimes). */
  getSocialChannelSnapshots?: () => AssistantConnectorConfig[];
  /** Optional observer invoked when assistant executes external IM channel tools (pushes live social_phone_event frames). */
  onSocialActivity?: (ev: { opId?: string; turnId?: string; channel: "feishu" | "wechat" | "qq" | "dingtalk" | "wecom"; threadId: string; phase: "reading" | "drafting" | "pending_approval" | "sending" | "sent" | "failed" | "unverified"; targetLabel: string; detail?: string }) => void;
  /** Shared Relay live owner presence & activity tracker. */
  ownerActivity?: OwnerActivityTracker;
  /** Optional provider summarizing Tea House online peers & specialties for the Unified Source Atlas. */
  getTeaSourceSummary?: () => TeaSourceSummary | null;
  /** @deprecated Presence-aware escalation is always enabled. */
  stagedEscalation?: boolean;
  /** Optional wave delay overrides (ms) for presence-aware multi-wave escalation testing/tuning. */
  escalationWaveDelaysMs?: { activePocketMs?: number; awayWaveMs?: number };
  model?: string;
  /** Primary cloud HTTP model's configured reasoning effort (for adaptive turn convergence & latency telemetry). */
  configuredEffort?: string;
  name?: string;
  voice?: boolean;
  /** Ask before acting, until the app changes it (POCKET_ASSISTANT_CONFIRM). Default `never`. */
  confirm?: AssistantConfirm;
  /** Times are tunable for tests. */
  blockedDelayMs?: number;
  doneDelayMs?: number;
  noticeGapMs?: number;
  reminderTickMs?: number;
  /** A turn shorter than this is not worth a wake-up (a quick question and answer). */
  minTurnMs?: number;
  /** A turn that ended already seen on the desktop counts only when it ran at least this long. */
  deskTurnMs?: number;
  /** This many agents stopping within the window are reported once, together. */
  batchSize?: number;
  batchWindowMs?: number;
  /** How long a stopped agent waits for its subagents before it is reported anyway. */
  subagentWaitMs?: number;
  subagentPollMs?: number;
  wakeTimeoutMs?: number;
  /** Optional context window budget override (tokens) for proactive percentage-based context handoff. */
  contextWindowTokens?: number;
  /** Optional proactive handoff ratio override (default `ASSISTANT_PROACTIVE_HANDOFF_THRESHOLD_RATIO = 0.70`). */
  handoffThresholdRatio?: number;
  /** Optional practical single-turn input token ceiling before proactive handoff triggers (default `ASSISTANT_PRACTICAL_INPUT_TOKEN_BUDGET = 96_000`). */
  practicalInputTokenBudget?: number;
  blockedWakeTimeoutMs?: number;
  wakesPerHour?: number;
  wakesPerDay?: number;
  /** History before this is not given to the model; tests set 0. */
  promptEpoch?: number;
  /** Optional outbound reachout adapters (phone_push, desktop_notify, feishu, wechat, qq, agents). */
  outboundAdapters?: OutboundChannelAdapterMap;
  /** Burst coalescing window (ms) for `ingestChannelMessage`; defaults to CHANNEL_COALESCE_WINDOW_MS (450ms). */
  coalesceWindowMs?: number;
  /** Optional retry budget/backoff override for read-only scheduled calendar tasks. */
  scheduledRetry?: ScheduledRetryConfig;
  /** Optional quiet-hours range for non-urgent outbound reachouts (Tier 2 urgent breaks through safely). */
  quietHours?: { startHour: number; endHour: number };
  now?: () => number;
}

/** Sink for proactive notices: phone push channel and an open voice call. */
export type NoticeSink = (notice: Notice) => void;

/** One live call's hooks into the assistant. */
export interface VoiceSink {
  notice(notice: Notice): void;
  /** Agent statuses changed: the snapshot the voice answers from is stale. */
  board?(): void;
}

/** What the voice gets back from a task: the line to say and silent notes for follow-ups. */
export interface Script {
  say: string;
  keep: string;
}

/** Who asked, for the log. */
export interface Asker {
  id: string;
  name: string;
}

/** One run of the model: what it is for and what it really did. */
interface Turn {
  appPhone?: PhoneAppTurn;
  pluginChat?: PluginChatTurn;
  image?: ImageChatTurn;
  outreach?: WakeOutreach;
  outcomeVerifier?: StructuredTurnOutcomeVerifier;
  calendarWriteRejection?: string; lastCreatedCalendarTask?: WorkspaceTask; createdCalendarTaskIds?: string[]; calendarLedger?: CalendarTurnWriteLedger;
  replyTurnId?: string;
  ownerDelivery?: OwnerDeliveryIntent;
  inboundText?: string;
  senderRole?: "owner" | "external" | "system"; isExternalPartition?: boolean;
  occasion: Occasion;
  facts: RunFacts;
  /** Agents held once for a look before acting on them at once (readFirst). */
  checked?: Set<string>;
  /** Provenance automatically stamped onto memories written during this run. */
  sourceContext?: AssistantMemorySource;
  /** Memory IDs created/updated during this run (prevents duplicate fallback capture). */
  capturedMemoryIds: string[];
  seenMemoVersions?: Map<string, number>;
  recallToolProjections?: Map<string, RecallToolProjection>;
  /** Correlated Relay telemetry trace ID for end-to-end Relay → Hostd → Desktop tracing. */
  traceId?: string;
  /** Correlated long-horizon goal ID when executing in persistent or background goal mode. */
  goalId?: string;
  /** Verified sender-device metadata for this turn (derived by Relay from auth + host registry). */
  sourceDevice?: AssistantSourceDevice;
  /** Online host ID bound during this turn (e.g., resolved ACP host or prior tool target). */
  boundHostId?: string;
  /** Latest user message belonging strictly to this turn (prevents cross-turn contamination with background goals). */
  userQuery?: string;
  /** Immutable snapshot of recent conversation items prior to this turn for handoff-resume attribution. */
  priorHandoffItems?: ReadonlyArray<{ role?: string; text?: string; content?: unknown; steps?: readonly string[] }>;
  /** True when executing a detached background goal, due calendar task, or background wake check. */
  isBackgroundTask?: boolean;
  /** True for autonomous scheduled/woken turns that must explicitly call op='open' before acting on any browser space. */
  requiresIsolatedBrowserOpen?: boolean;
  /** Per-turn pinned browser space per host device so concurrent tasks never cross-contaminate spaces. */
  browserSpaces?: Map<string, { spaceId: string; createdByBackground: boolean; lastOwnership?: string }>;
  /** Optional per-turn abort signal for immediate mid-turn stop / steer cancellation. */
  signal?: AbortSignal;
  /** First-class origin metadata for channel-originated turns. */
  origin?: AssistantOrigin;
  /** Autonomous-first 3-tier triage assessment for this turn. */
  triage?: TriageAssessment;
  /** Lazily unlocked Stage-2 channel tools discovered via `search_tools` during this turn. */
  unlockedChannelTools?: Set<string>;
  /** Media attachments generated by SDK v1 plugin tools during this turn. */
  generatedAttachments: AssistantItemAttachment[];
}

const SETTING_CONFIRM = "assistant.confirm";
const SETTING_PLUGINS = "assistant.plugins";
const SETTING_WEBHOOKS = "assistant.webhooks";
const SETTING_AVATAR_ID = "assistant_avatar_id";
const SETTING_CUSTOM_NAME = "assistant_custom_name";
const SETTING_STATUS_INDICATOR_SKIN = "status_indicator_skin";
const VALID_STATUS_INDICATOR_SKINS = new Set<string>(STATUS_INDICATOR_SKINS);
const SETTING_AGENT_ICON_THEME = "agent_icon_theme";
const SETTING_LIVE_AVATAR_DIY_ENABLED = "live_avatar_diy_enabled";
const SETTING_LIVE_AVATAR_RIG = "live_avatar_rig";
const SETTING_TEA_HOUSE_ENABLED = "assistant.tea_house_enabled";
const SETTING_ACTION_CHAIN_ENABLED = "assistant.action_chain_enabled";
const SETTING_ACTION_CHAIN_BACKEND = "assistant.action_chain_backend";

export interface AssistantUserMemoryEntry {
  id: string;
  fact: string;
  category?: string;
  updatedAt: number;
}

const MAX_USER_MEMORY_TEXT_CHARS = 240;
const MAX_USER_MEMORY_CATEGORY_CHARS = 24;
const MAX_USER_MEMORY_SUMMARY_CHARS = 80;
const MAX_AUTO_MEMORY_SUMMARY_CHARS = 64;
const MEMORY_TOOL_NAMES = new Set([
  "recall_memories",
  "remember_about_user",
  "update_memory",
  "forget_about_user",
  "link_memories",
  "list_memories",
]);
const RECALL_TOOL_DEFAULT_LIMIT = 8;
const LIST_MEMORY_DISPLAY_LIMIT = 40;
/** Max exchanges and character budget for capturing a full running -> done agent turn trajectory. */
const MAX_RUN_USER_EXCHANGES = 6;
// Keep evidence eligibility and the actual wake payload within the same prompt budget.
const WAKE_MATERIAL_MAX_CHARS = 4_000;
const WAKE_TRAJECTORY_MAX_CHARS = 1_800;
const WAKE_AUTO_MEMORY_FACT_MAX_CHARS = 220;
const WAKE_SOURCE_EXCERPT_MAX_CHARS = 160;
/** Max base64 length (~1.1 MiB binary) forwarded from an OpenCU screenshot into a vision LLM turn. */
const MAX_TOOL_IMAGE_BASE64_CHARS = 1_500_000;
const MAX_SIDE_AUDIT_RECORDS = 80;
const ACP_PROMPT_RPC_TIMEOUT_MS = 120_000;
/** Bounded RPC timeout for lightweight background sub-assistant / wake ACP runs. */
const ACP_SUB_ASSISTANT_RPC_TIMEOUT_MS = 45_000;
const ACP_ASSISTANT_SESSION_KEY = "assistant:main";
const ACP_SUB_ASSISTANT_SESSION_KEY = "assistant:sub";
const ACP_WOKEN_SESSION_KEY = "assistant:woken";
const ACP_REMINDER_SESSION_KEY = "assistant:reminder";

import {
  ASSISTANT_ONBOARDING_PRESETS,
  buildDailyPresetRecurrence,
  runHealOnboardingPresetTasks,
  utcOffsetMinutes,
  type OnboardingPresetSpec,
} from "./onboardingPresets.ts";
export { ASSISTANT_ONBOARDING_PRESETS, type OnboardingPresetSpec };

export type SideAssistantEnqueueFn = (event: {
  sourceKind: "user_chat" | "voice_call" | "agent_notice" | "calendar_trigger" | "external_source";
  speaker: "owner" | "visitor" | "system";
  userText: string;
  reply?: string;
  dedupKey?: string;
  urgent?: boolean;
  alreadySurfaced?: boolean;
  sourceAgentKey?: string;
  sourceDeviceId?: string;
  sourceDeviceName?: string;
  sourceSessionTitle?: string;
  sourceSessionKey?: string;
  sourceHarness?: string;
  sourceSpaceName?: string;
  sourceTaskId?: string;
  toolNames?: string[];
}) => void;

interface TurnMetrics {
  startedAtMs: number;
  firstTextAtMs: number | null;
  configuredEffort?: string;
  effectiveEffort?: string;
  usage?: LlmUsage;
}

/** Max characters forwarded from compacted owner messages into SideAssistant memory distillation during handoff. */
const HANDOFF_SIDE_DISTILL_MAX_CHARS = 3_200;

const MAX_ITEMS = 400;
/** A task from a call needs the last few lines, not the whole chat (4.12). */
const VOICE_CONTEXT_ITEMS = 6;
const ACTION_TTL_MS = ASSISTANT_ACTION_TTL_MS;
/** RPC timeout for OpenCU `cu.act` (aligned above hostd's 135_000ms call timeout floor). */
export const COMPUTER_USE_RPC_TIMEOUT_MS = 145_000;
/** Number of recent conversation items inspected when checking for a preceding assistant handoff turn. */
const RECENT_HANDOFF_LOOKBACK_ITEMS = 6;
/** Hex prefix length of the full-body SHA-256 digest used in state-aware oscillation signatures. */
const OSCILLATION_HASH_HEX_LEN = 16;
/** Stop extending rounds if the model repeats the exact same tool+arguments+output this many times in a row. */
const MAX_CONSECUTIVE_IDENTICAL_TOOL_CALLS = 3;
/** Output token budgets per occasion (roomy text budget prevents mid-synthesis truncation on deep tasks). */
const TEXT_MAX_OUTPUT_TOKENS = 3200;
const CALL_MAX_OUTPUT_TOKENS = 400;
const WOKEN_MAX_OUTPUT_TOKENS = 1200;

type ForegroundStopReason = "user_stopped" | "user_steered" | "thread_cleared" | "server_shutdown";

/** One tool result as a call keeps it when the model wrote no notes. */
const NOTE_CHARS = 200;
/** Max UTF-8 chars returned per `read_agent` / `read_session` conversation look (leaves full plans/lists intact). */
const AGENT_CONVERSATION_CLIP_CHARS = 14_000;
/** Default and upper byte cap for direct `read_file` assistant tool calls. */
const ASSISTANT_READ_FILE_DEFAULT_BYTES = 16_384;
const ASSISTANT_READ_FILE_MAX_BYTES = 32_768;
/** Max directory entries shown per `list_files` assistant tool call. */
const ASSISTANT_LIST_FILES_MAX_ENTRIES = 120;
/** Max tasks accepted in one atomic `batch_create_calendar_tasks` call. */
const MAX_BATCH_CALENDAR_TASKS = 60;
const DEFAULT_BLOCKED_DELAY_MS = 4000;
const WAKE_CONCURRENCY = 2;
const TOUCH_WINDOW_MS = 10 * 60_000;
const MAX_WAKE_FINGERPRINTS = 512;
const SETTING_WAKE_FINGERPRINTS = "assistant.wake_fingerprints_v1";
const SETTING_AUTO_STRIKE_LEDGER = "assistant.calendar_auto_strike_ledger_v1";
const MAX_AUTO_STRIKE_LEDGER_ENTRIES = 512;
const MAX_RECONCILED_SESSION_SIGS = 512;
const MAX_RECONCILE_AGENTS_PER_PASS = 24;
const RECONCILE_EVENTS_LIMIT = 40;
const RECONCILE_TERMINAL_LINES = 25;
const RECONCILE_TERMINAL_TIMEOUT_MS = 5_000;
const DEFAULT_SILENT_RECONCILE_DELAY_MS = 1_500;
const MAX_TASK_TRACE_MESSAGES_RETAINED = 200;
const AGENT_NOTICE_OK_HEADER_RE = /^[^\n]{1,60}·\s*成了\s*/;

type AutoStrikeLedgerEntry = {
  taskId: string;
  agentKey: string;
  sessionStateFingerprint: string;
  evidenceHash?: string;
  autoStruckVersion: number;
  struckAt: number;
  reopened?: boolean;
  reopenedAt?: number;
};

export interface CalendarReconciliationMatch {
  taskId: string;
  title: string;
  deviceId: string;
  deviceName: string;
  agentKey: string;
  sessionTitle: string;
  reason: MatchedTaskCompletion["reason"];
  confidence: number;
  receipt: TaskCompletionReceipt;
}

export interface CalendarReconciliationResult {
  scannedAgents: number;
  openTasks: number;
  completed: CalendarReconciliationMatch[];
  skippedReopened: number;
  skippedUnchanged: number;
}

type WakeFingerprint = {
  lastEventId: string;
  wants: string;
  terminalHash: string;
  verdict: NoticeVerdict;
  interactionToken: string;
};

const STATUS_ZH: Record<AgentStatus, string> = { blocked: "需要你", working: "工作中", done: "已完成", idle: "空闲", unknown: "未知" };

export class Assistant {
  private store: Store;
  private host: AssistantHost;
  private workspace?: WorkspaceStore;
  private memoryMesh: MemoryMeshStore;
  private memoStore: AssistantMemoStore;
  readonly unifiedMemory: UnifiedMemoryService;
  private readonly ownsUnifiedMemory: boolean;
  private readonly memoryDistiller: MemoryDistiller;
  private attachments?: AssistantAttachmentStore;
  private pluginRuntime?: AssistantPluginRuntime;
  private llm?: Llm;
  private opts: AssistantOptions;
  private items: AssistantItem[];
  private reminders: Reminder[];
  private activeCalendarTriggers = new Set<string>();
  private calendarScan?: { token: string; zone: string; nextDueAt: number };
  private openReconcilableCache?: { token: string; hasOpen: boolean };
  private readonly spaceRenameIndex: ReturnType<typeof createSpaceRenameIndex>;
  private readonly hostEventsBreaker = new HostEventsCircuitBreaker();
  private autoStrikeLedger = new Map<string, AutoStrikeLedgerEntry[]>();
  private lastReconciledSessionSig = new Map<string, string>();
  private inFlightReconcileAgentKeys = new Map<string, "l1" | "l2">();
  private silentReconcileTimers = new Map<string, NodeJS.Timeout>();
  private lastPeriodicReconcileKey = "";
  private periodicReconcileInFlight = false;
  private chain: Promise<unknown> = Promise.resolve();
  private busy = false;
  private queued = false;
  private readonly runs = new NoticeRuns();
  private lastNotice = new Map<string, number>();
  /** Last conversation event id processed by wakeFinished for each agent (deterministic run boundary). */
  private lastWakeEventId = new Map<string, string>();
  /** Bounded per-agent/scope fingerprint of the last emitted proactive notice for deterministic delta gating (persisted in SQLite). */
  private lastEmittedWakeFingerprint = new Map<string, WakeFingerprint>();
  /** Guards against re-entrant/concurrent double-firing of the same time-based reminder. */
  private firingReminderIds = new Set<string>();
  /** Active in-flight wake signatures per agent to prevent concurrent duplicate LLM wakes on identical state. */
  private inFlightWakeSignatures = new Map<string, Set<string>>();
  /** Monotonic counter bumped on `clear()` so in-flight foreground turns never write ghost bubbles after thread reset. */
  private clearSeq = 0;
  /** Frozen core memory prompt snapshot cached by mesh revision to preserve LLM prompt cache prefixes. */
  private coreMemoryPromptCache?: CoreMemoryCacheEntry;
  /** Last timestamp automatic idle Sleep-Time consolidation ran (ms). */
  private lastSleepConsolidationAt = 0;
  /** When the assistant last sent text or keys to an agent on the person's behalf. */
  private touched = new Map<string, number>();
  /** Why an agent is stopped, in the assistant's own sentence; gone once it works again. */
  private reasons = new Map<string, string>();
  /** Agents that stopped and passed the thresholds, waiting to be looked at (possibly together). */
  private stops: Stop[] = [];
  private readonly wakeBudget: WakeBudgetGate;
  private readonly wakeCoalescer: WakeStormCoalescer;
  private readonly wakeQueueMgr = new WakeQueueManager({ concurrency: WAKE_CONCURRENCY });
  private readonly followThrough: DelegatedFollowThroughStore;
  private wakeQuotaCooldownUntil = 0;
  private readonly phoneTurns = new Set<AbortController>();
  private activeWakeAborts = new Set<AbortController>();
  private readonly sendLedger = new AssistantSendLedger();
  private queuedTurnIdentity: ActiveTurnIdentity | null = null;
  private activeForegroundTurn: { controller: AbortController; kind: "chat" | "channel"; draftId: string; userItemId?: string; userClientMessageId?: string; stopReason?: ForegroundStopReason } | null = null;
  private queuedTurnCancelled = false;
  readonly turnMailbox: TurnMailbox;
  readonly turnSlots: TurnSlots;
  readonly fiveLayer: FiveLayerRuntime;
  readonly projectBots: ProjectBotRuntime;
  private pendingMailboxEntryId: string | null = null;
  private pendingInternalWakePrompt: string | null = null;
  private boardSig = "";
  private timers = new Set<NodeJS.Timeout>();
  private reminderTimer: NodeJS.Timeout;
  private sinks = new Set<NoticeSink>();
  private voices = new Set<VoiceSink>();
  private pendingPluginConfirms = new Map<string, number>();
  private executionMode: AssistantExecutionMode;
  private autoFailover: boolean;
  private acpConfig?: AssistantAcpConfig;
  private readonly acpStreams = new Map<string, { deviceId: string; onEvent: (ev: AcpPromptStreamEvent) => void }>();
  private readonly registerAcpStream: NonNullable<AcpBackedLlmDeps["registerStream"]> = (streamId, deviceId, onEvent) => {
    this.acpStreams.set(streamId, { deviceId, onEvent });
    return () => { this.acpStreams.delete(streamId); };
  };
  private readonly statefulAcpSessions = new Set<string>();
  /** Set when user explicitly switches ACP engine/model/mode so the next prompt clears stale hostd cooldown. */
  private acpCooldownResetPending = false;
  /** Persisted Relay context handoff checkpoint for slicing long threads cleanly across restarts. */
  private handoffCheckpoint: PersistedHandoffCheckpoint | null = null;
  /** Stateful cross-turn rolling compactor with atomic tool-exchange slicing & 3-failure breaker. */
  private readonly rollingCompactor = new CrossTurnRollingCompactor();
  /** Timestamp of the latest upstream prompt-cache touch for 90% TTL pre-compaction. */
  private lastCacheTouchMs: number | null = null;
  private recentTurnTools: string[] = []; private recentUnlockedChannelTools: string[] = [];
  /** Monotonic handoff epoch counter used to keep `prompt_cache_key` constant per epoch and rotate cleanly on handoff/reset. */
  private handoffEpoch = 0;
  /** Latest real upstream `inputTokens` reported on the active append-only text epoch (preferred over local char estimate). */
  private lastReportedInputTokens: number | null = null;
  /** Message count corresponding to `lastReportedInputTokens` so incremental delta tokens can be added accurately. */
  private lastReportedMessageCount = 0;
  /** Handoff epoch corresponding to `lastReportedInputTokens`. */
  private lastReportedEpoch = -1;
  private subAssistantConfig?: AssistantSubAssistantConfig;
  private subLlm?: Llm;
  private connectors: AssistantConnectorConfig[] = [];
  private sideAudit: SideAssistantAuditEntry[] = [];
  private sideHook?: SideAssistantEnqueueFn;
  private sideSourceJudge?: (input: SideInboundSourceInput) => Promise<SideInboundSourceDecision | null>;
  private recurringAdvanceHook?: (taskId: string, dueAtMs: number) => void;
  private connectorSetupFlow?: ConnectorSetupFlow;
  private pendingResumeEntry: MailboxEntry | null = null;
  private readonly ownerActivity: OwnerActivityTracker;
  private readonly telemetryTreeStore: AssistantTelemetryTreeStore;
  private readonly telemetryTree: AssistantTelemetryTree;
  private readonly activeGoals = new Map<
    string,
    { snapshot: BackgroundGoalSnapshot; abort: AbortController; steering: string[] }
  >();
  private readonly recentGoals: BackgroundGoalSnapshot[] = [];
  private readonly outboundGateway: SingleOutboundGateway;
  private readonly proactiveSeam: ProactiveAssistantSeam;
  private readonly channelBoundary = new ChannelContextBoundarySeam();
  private readonly channelCoalescer: ChannelIngressCoalescer<string>;
  private readonly scheduledRetry: ScheduledRetryManager;
  readonly capabilities: AppCapabilityRegistry;
  private closed = false;
  name: string;

  constructor(opts: AssistantOptions) {
    this.opts = opts;
    this.ownerActivity =
      opts.ownerActivity ??
      new OwnerActivityTracker({
        now: () => this.now(),
        getOnlineViewers: () => this.host.devices().filter((d) => d.kind === "viewer" && d.online),
      });
    this.telemetryTreeStore = new AssistantTelemetryTreeStore(opts.store.database(), { now: () => this.now() });
    this.telemetryTree = new AssistantTelemetryTree({ now: () => this.now(), sink: { onTraceComplete: (s) => this.telemetryTreeStore.save(s) }, initialCompleted: this.telemetryTreeStore.listRecent(120) });
    this.store = opts.store;
    this.host = opts.host;
    this.workspace = opts.workspace;
    this.spaceRenameIndex = this.workspace?.calendarIdentity?.index ?? createSpaceRenameIndex();
    this.workspace?.calendarIdentity?.observe(this.host.agents(), this.now());
    this.memoryMesh = opts.memoryMesh ?? this.store.memoryMesh(undefined, { now: () => this.now() });
    this.memoStore = opts.memoStore ?? this.store.memoStore({ now: () => this.now() });
    this.turnMailbox = opts.turnMailbox ?? this.store.turnMailbox(undefined, { now: () => this.now() });
    this.fiveLayer = createFiveLayerRuntime({
      store: this.store, sealer: opts.sealer, mailbox: this.turnMailbox, now: () => this.now(),
      getSubagentLlm: () => this.subLlm ?? this.llm,
      onMailboxWake: () => { if (!this.closed && !this.busy && !this.activeForegroundTurn) this.drainMailbox("main"); },
    });
    this.ownsUnifiedMemory = !opts.unifiedMemory;
    this.unifiedMemory = opts.unifiedMemory ?? new UnifiedMemoryService({
      memoryMesh: this.memoryMesh, memoStore: this.memoStore, structuredMemory: this.fiveLayer.structuredMemory,
      now: () => this.now(), autoMigrateLegacyMemos: false,
    });
    const owner = { host: this.host, items: () => this.items, memoStore: this.memoStore };
    this.projectBots = new ProjectBotRuntime({
      store: this.store, now: () => this.now(), getAdvisorLlm: () => this.subLlm ?? this.llm,
      collaboration: { ...owner, publishAnswer: item => this.put(item),
        onRoomChange: roomId => this.host.toViewers({ type: "bot_room_changed", roomId }),
        models: collabModels(this.host, { ...opts.collabTargets, vault: this.fiveLayer.vault, registerStream: this.registerAcpStream,
          onEvent: (level, msg) => this.event({ kind: "assistant.acp", level, msg }),
          main: () => {
            const acp = this.executionMode === "acp" && this.acpConfig?.harness ? this.acpConfig : !this.llm ? this.zeroStateAcpCache?.config : undefined;
            return acp?.harness ? { acp, autoFailover: this.autoFailover, fallbackLlm: this.llm ?? this.subLlm } : { llm: this.llm ?? this.subLlm };
          } }) },
    });
    this.fiveLayer.collabBots?.bind({ ...owner, runtime: this.projectBots });
    this.capabilities = createAssistantCapabilityRegistry({
      now: () => this.now(), projectBots: this.projectBots, unifiedMemory: this.unifiedMemory, skills: this.fiveLayer.skills,
      workspace: this.workspace, vault: this.fiveLayer.vault,
      getDevices: () => this.host.devices(), getAgents: () => this.host.agents(),
      callHost: <T = unknown>(id: string, method: string, params: Record<string, unknown>, timeoutMs?: number) => this.ask(id, method as RpcMethod, params as never, timeoutMs) as unknown as Promise<T>,
      resolveHostDeviceId: (ref) => (typeof ref === "string" && ref.trim() ? this.resolveDevice(ref) : this.host.devices().find((d) => d.kind === "host" && d.online)?.id ?? this.resolveDevice(ref)),
      deviceName: (id) => this.deviceName(id), resolveAgent: (ref) => this.resolveAgent(ref),
      getConnectors: () => this.opts.getSocialChannelSnapshots?.() ?? this.connectors,
      getFeishuBridge: () => this.opts.getFeishuBridge?.() ?? null, getSocialPhone: () => this.opts.getSocialPhone?.() ?? null,
      getSettings: () => this.settings(), updateSettings: (patch, by) => this.updateSettings(patch as Parameters<Assistant["updateSettings"]>[0], by),
      getEnabledPlugins: () => this.pluginMap(), getTeaSourceSummary: () => this.opts.getTeaSourceSummary?.() ?? null,
      broadcastWorkspaceRow: (row) => { const v = (row as { version?: number } | null)?.version; if (typeof v === "number") this.host.toViewers({ type: "assistant_workspace", version: v }); },
      sendOutboundFeishu: async (o) => { const r = await this.outboundGateway.sendChannelReply({ targetChannel: "feishu", text: o.text, ...(o.threadId ? { threadId: o.threadId } : {}), chatType: o.chatType === "group" ? "group" : "dm", confirmed: o.humanConfirmed === true }); return { ok: r.status === "sent", error: r.reason }; },
      onAudit: (e) => this.event({ kind: "assistant.capability", level: e.allowed ? "info" : "warn", msg: `${e.domain}.${e.action} (${e.decisionCode})`, data: { auditId: e.auditId, channel: e.channel, ok: e.ok } }),
    });
    this.memoStore.bindGenerationResolver((aid) => (aid.toLowerCase() === "main" ? null : (this.projectBots.store.collaboration.generation(aid) ?? null)), (aid, ex) => this.projectBots.store.hasRetiredGeneration(aid, ex));
    this.turnSlots = opts.turnSlots ?? new TurnSlots({ maxSlots: 1 + MAX_CONCURRENT_BACKGROUND_GOALS, reservedForegroundSlots: 1, now: () => this.now() });
    this.attachments = opts.attachments;
    this.pluginRuntime = opts.pluginRuntime;
    this.llm = opts.llm;
    this.subLlm = opts.subLlm;
    this.executionMode = opts.executionMode === "acp" ? "acp" : "model";
    this.autoFailover = opts.autoFailover !== false;
    this.acpConfig = opts.acp;
    this.subAssistantConfig = opts.subAssistant;
    this.connectors = opts.connectors ?? [];
    this.name = opts.name ?? "小羊";
    this.items = this.store.listAssistantItems<AssistantItem>(MAX_ITEMS, opts.getSocialPhone ? item => !isPhoneConversationItem(item) : undefined);
    this.sendLedger.hydrate(this.items);
    this.healInterruptedStreamingItems();
    this.reminders = this.store.listReminders<Reminder>();
    this.wakeBudget = new WakeBudgetGate({ now: () => this.now(), backgroundPerHour: opts.wakesPerHour, backgroundPerDay: opts.wakesPerDay });
    this.wakeCoalescer = new WakeStormCoalescer({ now: () => this.now(), ...(opts.batchWindowMs !== undefined ? { stormWindowMs: opts.batchWindowMs } : {}), ...(opts.batchSize !== undefined ? { stormThreshold: opts.batchSize } : {}) });
    this.followThrough = new DelegatedFollowThroughStore(this.store, { now: () => this.now() });
    this.handoffCheckpoint = sanitizePersistedHandoffCheckpoint(
      this.store.getSetting(this.handoffKey()),
    );
    this.handoffEpoch = this.handoffCheckpoint?.epoch ?? (this.handoffCheckpoint ? 1 : 0);
    this.channelCoalescer = new ChannelIngressCoalescer<string>({
      windowMs: opts.coalesceWindowMs ?? CHANNEL_COALESCE_WINDOW_MS,
      now: () => this.now(),
    });
    this.scheduledRetry = new ScheduledRetryManager(opts.scheduledRetry);
    const persistedLedger = this.store.getSetting(SETTING_OUTBOUND_GATEWAY_LEDGER) as
      | OutboundGatewayLedgerSnapshot
      | undefined;
    const deliveredSinkNoticeIds = new Set<string>();
    const rememberSinkDispatched = (noticeId: string) => {
      deliveredSinkNoticeIds.add(noticeId);
      while (deliveredSinkNoticeIds.size > 256) {
        const oldest = deliveredSinkNoticeIds.values().next().value;
        if (oldest) deliveredSinkNoticeIds.delete(oldest);
        else break;
      }
    };
    this.outboundGateway = new SingleOutboundGateway({
      now: () => this.now(),
      quietHours: opts.quietHours,
      initialLedger: persistedLedger ?? null,
      onPersistLedger: (snapshot) => {
        this.store.putSetting(SETTING_OUTBOUND_GATEWAY_LEDGER, snapshot);
      },
      getBoundChannels: () => this.boundReachoutChannels(),
      getOwnerActivity: () => this.getOwnerActivitySnapshot(), getOwnerOutreachConstraints: () => collectAssistantOwnerOutreachConstraints({ structuredMemory: this.fiveLayer.structuredMemory, memoryMesh: this.memoryMesh, memoStore: this.memoStore, nowMs: this.now() }),
      activePocketDelayMs: opts.escalationWaveDelaysMs?.activePocketMs,
      awayWaveDelayMs: opts.escalationWaveDelaysMs?.awayWaveMs,
      adapters: {
        phone_push: async (payload) => {
          if (payload.notice) {
            if (!deliveredSinkNoticeIds.has(payload.notice.id)) {
              rememberSinkDispatched(payload.notice.id);
              for (const s of this.sinks) s(payload.notice);
              for (const v of this.voices) v.notice(payload.notice);
            }
          }
          return { ok: true };
        },
        desktop_notify: async (payload) => {
          if (payload.notice) {
            if (!deliveredSinkNoticeIds.has(payload.notice.id)) {
              rememberSinkDispatched(payload.notice.id);
              for (const s of this.sinks) s(payload.notice);
            }
            this.event({
              kind: "assistant.desktop_notify",
              msg: `desktop notify: ${payload.title}`,
              data: {
                incidentKey: payload.incidentKey,
                noticeId: payload.notice.id,
                urgency: payload.urgency,
                sinks: this.sinks.size,
              },
            });
          }
          return { ok: true };
        },
        ...(opts.outboundAdapters ?? {}),
      },
      onEmitTimelineNotice: (event) => {
        const notice = opts.getSocialPhone ? phoneActivityNotice(event) : event;
        if (!notice) return;
        this.store.putNotice(notice.id, notice.ts, notice);
        this.put({
          id: `item-${notice.id}`,
          ts: notice.ts,
          role: "notice",
          text: [notice.body, notice.details].filter(Boolean).join("\n"),
          notice,
          ...(notice.origin ? { origin: notice.origin } : {}),
          ...(notice.triageTier !== undefined ? { triageTier: notice.triageTier } : {}),
          ...(notice.anchors?.length ? { anchors: notice.anchors } : {}),
          ...(notice.collapsibleDetails?.length ? { collapsibleDetails: notice.collapsibleDetails } : {}),
          ...(notice.actions?.length ? { actions: notice.actions } : {}),
          ...(notice.incidentKey ? { incidentKey: notice.incidentKey } : {}),
        });
        this.event({
          kind: "notice",
          msg: `outbound(${notice.urgent ? "urgent" : "normal"}): ${notice.title} — ${clip(notice.body, 120)}`,
          data: {
            incidentKey: notice.incidentKey,
            triageTier: notice.triageTier,
            channels: notice.deliveredChannels?.join(",") || undefined,
          },
        });
        this.boardChanged();
      },
      onMirrorTimelineItem: (mirrored) => {
        this.put(mirrored);
      },
      onUpdateNoticeAck: (incidentKey, ack) => {
        const projected = phoneIncidentKey(incidentKey);
        const windowStart = Math.max(0, this.items.length - ASSISTANT_INITIAL_SYNC_LIMIT);
        const liveCacheStart = Math.max(0, this.items.length - ASSISTANT_CLIENT_HISTORY_LIMIT);
        const ackPatch = { acknowledged: true, acknowledgedAt: ack.acknowledgedAt, acknowledgedBy: ack.acknowledgedBy };
        const matchedIndices: number[] = [];
        let hasInWindowMatch = false;
        for (let idx = 0; idx < this.items.length; idx += 1) {
          const it = this.items[idx]!;
          if (it.acknowledged && (!it.notice || it.notice.acknowledged)) continue;
          const matchesNotice = Boolean(it.notice && (it.notice.incidentKey === incidentKey || it.notice.dedupKey === incidentKey || it.incidentKey === incidentKey || it.notice.incidentKey === projected));
          if (!matchesNotice && (it.notice || it.incidentKey !== incidentKey)) continue;
          matchedIndices.push(idx);
          if (idx >= windowStart) hasInWindowMatch = true;
        }
        for (const idx of matchedIndices) {
          const it = this.items[idx]!;
          const broadcast = idx >= windowStart || (!hasInWindowMatch && idx >= liveCacheStart);
          if (it.notice) {
            const updatedNotice: Notice = { ...it.notice, ...ackPatch };
            this.store.putNotice(updatedNotice.id, updatedNotice.ts, updatedNotice);
            this.put({ ...it, notice: updatedNotice, ...ackPatch }, broadcast);
          } else this.put({ ...it, ...ackPatch }, broadcast);
        }
      },
      onLog: (level, msg, data) => {
        this.event({ kind: "assistant.outbound", level, msg, ...(data ? { data } : {}) });
      },
    });
    const persistedPromises = this.store.getSetting(SETTING_PROMISE_LEDGER) as PromiseLedgerSnapshot | undefined;
    this.proactiveSeam = new ProactiveAssistantSeam({
      gateway: this.outboundGateway, getOwnerActivity: () => this.ownerActivity.snapshot(this.now()),
      getConfiguredPriority: () => this.outboundGateway.availableChannels(), now: () => this.now(),
      promiseLedger: new ProactivePromiseLedger({
        now: () => this.now(), initialSnapshot: persistedPromises ?? null,
        onPersist: (snap) => { this.store.putSetting(SETTING_PROMISE_LEDGER, snap); },
      }),
    });
    this.loadWakeFingerprints();
    // Idempotent startup migration: deduplicate legacy preset:* tasks, attach daily recurrence, and revive stale schedules.
    if (this.workspace) {
      this.healOnboardingPresetTasks();
      this.healStaleRecurringTasks();
    }
    this.loadAutoStrikeLedger();
    // Startup crash recovery: in-flight `running` actions become `outcome_unknown` (never auto-retried);
    // stale `pending` actions expire cleanly.
    const recovered = this.store.recoverInterruptedAssistantActions<AssistantItem>();
    for (const updated of recovered.updatedItems) {
      syncActionItemInMemory(this.items, updated);
    }
    this.drainFollowThroughMailbox();
    this.memoryDistiller = new MemoryDistiller({
      state: this.store, mesh: this.memoryMesh, now: () => this.now(), items: () => this.items,
      enabled: () => this.autoMemoryEnabled() && Boolean(this.llm || this.subLlm || this.zeroStateAcpCache?.config?.harness ||
        (this.executionMode === "acp" && this.acpConfig?.harness)), idle: () => !this.busy && !this.activeForegroundTurn,
      runtime: () => this.getSubAssistantRuntime(), debounce: () => this.subAssistantConfig?.debounceMs,
      reflect: (text, runner, context) => this.reflectConversationTurn(text, "", runner, context),
      changed: () => this.notifyMemoryRevision(),
    });
    this.reminderTimer = setInterval(() => this.tickReminders(), opts.reminderTickMs ?? 15_000);
  }

  /**
   * Models, name and voice as a phone just set them (Settings): the next
   * message or call uses them; one already running finishes on the old ones.
   */
  useModels(m: {
    llm?: Llm;
    subLlm?: Llm;
    model?: string;
    configuredEffort?: string;
    name: string;
    voice: boolean;
    executionMode?: AssistantExecutionMode;
    autoFailover?: boolean;
    acp?: AssistantAcpConfig;
    subAssistant?: AssistantSubAssistantConfig;
    connectors?: AssistantConnectorConfig[];
  }): void {
    this.llm = m.llm;
    this.subLlm = m.subLlm;
    this.name = m.name;
    if (typeof m.autoFailover === "boolean") {
      if (m.autoFailover !== this.autoFailover) this.acpCooldownResetPending = true;
      this.autoFailover = m.autoFailover;
    }
    if (m.executionMode) {
      if (m.executionMode !== this.executionMode) {
        this.statefulAcpSessions.clear();
        this.zeroStateAcpCache = undefined;
        this.acpCooldownResetPending = true;
      }
      this.executionMode = m.executionMode;
    }
    if (m.acp !== undefined) {
      const changed =
        (this.acpConfig?.harness ?? "") !== (m.acp?.harness ?? "") ||
        (this.acpConfig?.deviceId ?? "") !== (m.acp?.deviceId ?? "") ||
        (this.acpConfig?.model ?? "") !== (m.acp?.model ?? "");
      const effortChanged = (this.acpConfig?.effort ?? "") !== (m.acp?.effort ?? "");
      this.acpConfig = m.acp;
      if (changed) {
        this.statefulAcpSessions.clear();
        this.acpCooldownResetPending = true;
      }
      if (effortChanged) this.acpCooldownResetPending = true;
      if (changed || effortChanged) this.zeroStateAcpCache = undefined;
    }
    if (m.subAssistant !== undefined) this.subAssistantConfig = m.subAssistant;
    if (!this.autoMemoryEnabled()) this.memoryDistiller.clear();
    if (m.connectors !== undefined) this.connectors = m.connectors;
    this.opts = { ...this.opts, model: m.model, configuredEffort: m.configuredEffort, voice: m.voice, name: m.name };
  }

  /** Dispatches live streaming chunks emitted by hostd during an in-flight `acp.prompt` RPC. */
  handleAcpStream(deviceId: string, streamId: string, event: AcpPromptStreamEvent): void {
    if (!streamId) return;
    const entry = this.acpStreams.get(streamId);
    if (!entry) return;
    if (entry.deviceId && entry.deviceId !== deviceId) return;
    entry.onEvent(event);
  }

  setSideAssistantHook(hook: SideAssistantEnqueueFn | undefined): void { this.sideHook = hook; }
  setSideSourceJudge(judge: ((input: SideInboundSourceInput) => Promise<SideInboundSourceDecision | null>) | undefined): void { this.sideSourceJudge = judge; }
  setConnectorSetupFlow(flow: ConnectorSetupFlow | undefined): void { this.connectorSetupFlow = flow; }
  findItemById(id: string): AssistantItem | undefined { return this.items.find((x) => x.id === id); }
  findUserItemByClientMessageId(clientMessageId: string): AssistantItem | undefined {
    const delivered = this.sendLedger.findDeliveredItem(clientMessageId, this.items);
    if (delivered) return delivered;
    const queued = this.turnMailbox.findBySaveHash("main", clientMessageId);
    return queued ? createQueuedUserItem(queued) : undefined;
  }
  upsertConnectorSetupCardItem(item: AssistantItem): AssistantItem { return this.put(item); }
  broadcastConnectorReady(event: ConnectorReadyEvent, item?: AssistantItem): void {
    this.host.toViewers({ type: "connector_ready", event });
    this.host.toViewers({ type: "assistant_event", kind: "connector_ready", event, ...(item ? { item } : {}) });
  }
  wakeFromConnectorReady(): boolean { return this.drainMailbox("main"); }
  getOwnerActivityTracker(): OwnerActivityTracker { return this.ownerActivity; }
  getOwnerActivitySnapshot() { return this.ownerActivity.snapshot(this.now()); }
  onOwnerActivityObserved(meta: { channel: AssistantOriginChannel; actor?: string; threadId?: string; agentKey?: string; text?: string }): string[] {
    this.proactiveSeam.recordOwnerResolution({ surface: meta.channel === "app" ? "app" : meta.channel as never, resolutionKind: "replied", actor: meta.actor, threadId: meta.threadId });
    return this.outboundGateway.acknowledgeFromOwnerActivity(meta);
  }

  private buildCurrentSourceAtlas(
    nowMs = this.now(),
    opts?: { dedupeSocialSummary?: boolean },
  ): UnifiedSourceAtlasResult {
    const tasks = this.workspace?.listTasks() ?? [];
    let openTaskCount = 0;
    let scheduledTaskCount = 0;
    for (const row of tasks) {
      if (row.task.status !== "done") {
        openTaskCount += 1;
        if (row.task.triggerAssistant) scheduledTaskCount += 1;
      }
    }
    return buildUnifiedSourceAtlas({
      devices: this.host.devices(),
      agents: this.host.agents(),
      socialSnapshots: this.currentSocialSnapshots(),
      ownerActivity: this.ownerActivity.snapshot(nowMs),
      teaSummary: this.opts.getTeaSourceSummary?.() ?? null,
      openTaskCount,
      scheduledTaskCount,
      webhookCount: this.storedWebhooks().length,
      ...(opts?.dedupeSocialSummary ? { dedupeSocialSummary: true } : {}),
    });
  }

  /** Registers the callback invoked after a scheduled recurring calendar task completes to advance its next run. */
  setRecurringAdvanceHook(hook: ((taskId: string, dueAtMs: number) => void) | undefined): void {
    this.recurringAdvanceHook = hook;
  }

  /** True when the owner has already replied in foreground chat after the given timestamp. */
  hasOwnerRepliedAfter(ts: number): boolean {
    for (let i = this.items.length - 1; i >= 0; i -= 1) {
      const it = this.items[i]!;
      if (it.ts <= ts) break;
      if (it.role === "user" && !it.error) return true;
    }
    return false;
  }

  /**
   * Builds an isolated ACP-backed `Llm` bound to a dedicated `sessionKey` so foreground chat
   * (`assistant:main`), background sub-assistant (`assistant:sub`), proactive wakes (`assistant:woken`),
   * reminders (`assistant:reminder`), calendar tasks (`assistant:cal:<id>`), and goals (`assistant:goal:<id>`)
   * execute cleanly in parallel without polluting each other's conversation state.
   */
  private createAcpLlmForSession(
    sessionKey: string,
    opts?: {
      acpConfigOverride?: AssistantAcpConfig;
      lightweight?: boolean;
      permissionModeOverride?: AssistantAcpConfig["permissionMode"];
      timeoutMs?: number;
      senderDeviceContext?: string;
      fallbackLlm?: Llm;
      onBusy?: (label: string) => void;
      onAcpSteps?: (steps: string[]) => void;
      onAcpToolStep?: (step: AssistantTraceStep) => void;
      onSessionRotated?: (info: { harness: string; reason?: string }) => void;
      shouldDeferFallbackOnStaleTimeout?: () => boolean;
      resolveRegisteredToolNames?: () => ReadonlySet<string> | undefined;
      onResolved?: (device: Device, cfg: AssistantAcpConfig) => void;
    },
  ): Llm | undefined {
    const phone = sessionKey.startsWith("assistant:phone:");
    const explicitConfig = opts?.acpConfigOverride;
    const activeConfig = explicitConfig ?? (this.executionMode === "acp" ? this.acpConfig : undefined);
    if (!activeConfig?.harness) return undefined;
    const resolveConfig = (): AssistantAcpConfig | undefined => {
      const base = explicitConfig ?? (this.executionMode === "acp" ? this.acpConfig : undefined);
      if (!base?.harness) return undefined;
      let next = phone ? {...base, permissionMode:"ask" as const, fallbacks:[],fallbackToModel:false} : base;
      if (opts?.permissionModeOverride && next.permissionMode !== opts.permissionModeOverride) {
        next = { ...next, permissionMode: opts.permissionModeOverride };
      }
      // Background wakes (`assistant:woken`) and sub-assistant (`assistant:sub`) ACP turns avoid
      // burning 1.8-2.9s on serial auto-thinking judge calls when effort is unset or "auto".
      if (opts?.lightweight) {
        const eff = (next.effort ?? "").trim().toLowerCase();
        if (!eff || eff === "auto") {
          next = { ...next, effort: "low" };
        }
      }
      return next;
    };
    const route = new AcpDeviceRouter(this.host, !opts?.lightweight);
    return createAcpBackedLlm({
      sessionKey,
      timeoutMs: opts?.timeoutMs ?? (opts?.lightweight ? ACP_SUB_ASSISTANT_RPC_TIMEOUT_MS : ACP_PROMPT_RPC_TIMEOUT_MS),
      getAcpConfig: resolveConfig,
      resolveHostDevice: async (cfg, signal) => {
        const destination = await route.resolve(cfg, signal);
        if (destination && "id" in destination) opts?.onResolved?.(destination, cfg);
        return destination;
      },
      currentOwner: (device, cfg) => route.valid(device, cfg, resolveConfig()),
      callAcpPrompt: (deviceId, params, rpcTimeoutMs) => this.ask(deviceId, "acp.prompt", phone
        ? {...params,disableNativeTools:true,forceNewSession:true} : params, rpcTimeoutMs),
      callAcpCancel: (deviceId, params, rpcTimeoutMs) =>
        this.ask(deviceId, "acp.cancel", params, rpcTimeoutMs ?? ACP_CANCEL_RPC_TIMEOUT_MS),
      registerStream: opts?.lightweight ? undefined : this.registerAcpStream,
      hasStatefulSession: phone || opts?.lightweight
        ? undefined
        : (deviceId, sk, harness) => this.statefulAcpSessions.has(`${deviceId}:${sk}:${harness}`),
      markStatefulSession: phone || opts?.lightweight
        ? undefined
        : (deviceId, sk, harness) => {
            this.statefulAcpSessions.add(`${deviceId}:${sk}:${harness}`);
          },
      clearStatefulSession: phone || opts?.lightweight
        ? undefined
        : (deviceId, sk, harness) => {
            this.statefulAcpSessions.delete(`${deviceId}:${sk}:${harness}`);
          },
      consumeClearCooldown: phone || opts?.lightweight
        ? undefined
        : () => {
            if (!this.acpCooldownResetPending) return false;
            this.acpCooldownResetPending = false;
            return true;
          },
      ...(opts?.senderDeviceContext ? { senderDeviceContext: opts.senderDeviceContext } : {}),
      isAutoFailoverEnabled: () => !phone && this.autoFailover,
      resolveAutoFallbacks: async (deviceId, primaryHarness) => {
        const cached = route.directory(deviceId) ?? this.host.acpHarnesses?.(deviceId);
        const harnesses =
          cached && cached.length > 0
            ? cached
            : (await this.host.resolveAcpHarnesses?.(deviceId)) ?? [];
        return buildAutoFailoverCandidates({
          primaryHarness,
          harnesses,
          autoFailover: this.autoFailover,
        });
      },
      resolveRegisteredToolNames: opts?.resolveRegisteredToolNames,
      fallbackLlm: opts?.fallbackLlm !== undefined ? opts.fallbackLlm : this.llm,
      onBusy: opts?.onBusy,
      onAcpSteps: opts?.onAcpSteps,
      onAcpToolStep: opts?.onAcpToolStep,
      onSessionRotated: opts?.onSessionRotated,
      shouldDeferFallbackOnStaleTimeout: opts?.shouldDeferFallbackOnStaleTimeout,
      onEvent: (level, msg) => {
        this.event({ kind: "assistant.acp", level, msg });
      },
    });
  }

  getSubAssistantRuntime(phonePartition?: string): { llm?: Llm; config?: AssistantSubAssistantConfig } {
    const session = phonePartition ? "assistant:phone:judge:" + phonePartitionToken(phonePartition) : ACP_SUB_ASSISTANT_SESSION_KEY;
    // Priority:
    // 1. User-selected dedicated sub-assistant model (`this.subLlm`)
    // 2. Active ACP engine (`assistant:sub`, concurrent & isolated from `assistant:main`, following the exact same active harness+model+effort)
    // 3. Cached zero-state ACP engine when no custom HTTP model exists
    // 4. Primary custom HTTP model (`this.llm`)
    if (this.subLlm) {
      return { llm: this.subLlm, config: this.subAssistantConfig };
    }
    if (this.executionMode === "acp" && this.acpConfig?.harness) {
      const acpSub = this.createAcpLlmForSession(session, {
        lightweight: true,
        permissionModeOverride: phonePartition || this.acpConfig.permissionMode === "ask" ? "ask" : "auto",
        fallbackLlm: this.llm,
      });
      if (acpSub) {
        return { llm: acpSub, config: this.subAssistantConfig };
      }
    }
    if (!this.llm && this.zeroStateAcpCache?.config?.harness) {
      const zeroSub = this.createAcpLlmForSession(session, {
        acpConfigOverride: this.zeroStateAcpCache.config,
        lightweight: true,
        permissionModeOverride: phonePartition ? "ask" : "auto",
      });
      if (zeroSub) {
        return { llm: zeroSub, config: this.subAssistantConfig };
      }
    }
    return { llm: this.llm, config: this.subAssistantConfig };
  }

  recordSideAudit(entry: SideAssistantAuditEntry): void {
    this.sideAudit.unshift(entry);
    if (this.sideAudit.length > MAX_SIDE_AUDIT_RECORDS) {
      this.sideAudit.length = MAX_SIDE_AUDIT_RECORDS;
    }
  }

  listSideAudit(limit = 30): SideAssistantAuditEntry[] {
    const n = Math.max(1, Math.min(MAX_SIDE_AUDIT_RECORDS, Math.round(limit)));
    return this.sideAudit.slice(0, n);
  }

  recentTraces(limit = 30): AssistantTraceSummary[] {
    return this.telemetryTree.recentTraces(limit);
  }

  telemetryStats(): AssistantTelemetryStats {
    return this.telemetryTree.stats();
  }

  /** Lists active and recent detached background long-horizon goal jobs. */
  getBackgroundGoals(): BackgroundGoalSnapshot[] {
    const active = [...this.activeGoals.values()].map((entry) => ({ ...entry.snapshot }));
    const activeIds = new Set(active.map((g) => g.id));
    const recent = this.recentGoals.filter((g) => !activeIds.has(g.id)).map((g) => ({ ...g }));
    return [...active, ...recent];
  }

  /** Stops one specific background goal job (or all active background goals when omitted). */
  stopBackgroundGoal(goalId?: string): BackgroundGoalSnapshot[] {
    const targets = goalId
      ? [this.activeGoals.get(goalId)].filter((v): v is NonNullable<typeof v> => Boolean(v))
      : [...this.activeGoals.values()];
    const stopped: BackgroundGoalSnapshot[] = [];
    for (const entry of targets) {
      entry.snapshot.phase = "stopped";
      entry.snapshot.endedAt = this.now();
      entry.snapshot.updatedAt = entry.snapshot.endedAt;
      entry.snapshot.lastStep = "已被主人手动停止";
      entry.abort.abort();
      this.activeGoals.delete(entry.snapshot.id);
      this.rememberFinishedGoal(entry.snapshot);
      this.event({
        kind: "goal.lifecycle",
        level: "info",
        msg: `goal stopped (${entry.snapshot.id}): ${clip(oneLine(entry.snapshot.objective), 100)}`,
        data: { traceId: entry.snapshot.traceId, goalId: entry.snapshot.id, phase: "stopped", round: entry.snapshot.round },
      });
      stopped.push({ ...entry.snapshot });
    }
    return stopped;
  }

  /** Queues a live steering instruction into a running background goal without restarting it. */
  steerBackgroundGoal(instruction: string, goalId?: string): BackgroundGoalSnapshot | null {
    const clean = instruction.trim();
    if (!clean) return null;
    const entry = goalId ? this.activeGoals.get(goalId) : [...this.activeGoals.values()].at(-1);
    if (!entry) return null;
    entry.steering.push(clean);
    entry.snapshot.updatedAt = this.now();
    this.event({
      kind: "goal.lifecycle",
      level: "info",
      msg: `goal steered (${entry.snapshot.id}): ${clip(oneLine(clean), 100)}`,
      data: { traceId: entry.snapshot.traceId, goalId: entry.snapshot.id, phase: entry.snapshot.phase, round: entry.snapshot.round },
    });
    return { ...entry.snapshot };
  }

  private rememberFinishedGoal(snapshot: BackgroundGoalSnapshot): void {
    const idx = this.recentGoals.findIndex((g) => g.id === snapshot.id);
    if (idx >= 0) this.recentGoals.splice(idx, 1);
    this.recentGoals.unshift({ ...snapshot });
    if (this.recentGoals.length > MAX_RECENT_BACKGROUND_GOALS) {
      this.recentGoals.splice(MAX_RECENT_BACKGROUND_GOALS);
    }
  }

  /** Proactive wake entry used by background sub-assistant ("从助理") for high-signal unaddressed events. */
  emitSideWakeNotice(opts: { topic: string; reason: string; urgency: string; body: string }): void {
    const verdict: NoticeVerdict = opts.urgency === "high" ? "decide" : "progress";
    const normTopic = normName(opts.topic).slice(0, 32) || "general";
    const sideKey = `side-wake:${normTopic}`;
    const body = clip(oneLine(opts.body || opts.reason), 180);
    const details = opts.reason && opts.body && opts.reason !== opts.body ? opts.reason : undefined;
    const contentHash = hashWakeContent(
      normalizeNoticeTextForDedup(`${opts.topic}\n${body}\n${details ?? ""}`),
    );
    const prevFp = this.lastEmittedWakeFingerprint.get(sideKey);
    if (prevFp && prevFp.terminalHash === contentHash && prevFp.verdict === verdict) {
      this.event({
        kind: "wake",
        msg: `suppressed duplicate side-wake notice (${sideKey})`,
        data: { scope: sideKey, verdict },
      });
      return;
    }
    const notice: Omit<Notice, "id" | "ts"> = {
      kind: opts.urgency === "high" ? "blocked" : "done",
      title: `从助理唤醒 · ${clip(oneLine(opts.topic), 28)}`,
      body,
      details,
      verdict,
      targetIdentity: sideKey,
    };
    this.recordWakeFingerprint(sideKey, {
      lastEventId: "",
      wants: opts.urgency,
      terminalHash: contentHash,
      verdict,
      interactionToken: "side",
    });
    void this.emit(notice, {
      scopeKey: sideKey,
      stateFingerprint: `${verdict}:${contentHash}`,
    });
  }

  /** Ingests an external IM / RSS / Webhook connector event into the background sub-assistant queue. */
  ingestConnectorEvent(input: {
    connectorId: string;
    sourceLabel?: string;
    text: string;
    urgent?: boolean;
    dedupKey?: string;
  }): { accepted: boolean; reason?: string } {
    const clean = input.text.trim();
    if (!clean) return { accepted: false, reason: "empty_text" };
    const prefix = input.sourceLabel ? `[来源:${input.sourceLabel}] ` : `[连接器:${input.connectorId}] `;
    this.sideHook?.({
      sourceKind: "external_source",
      speaker: "visitor",
      userText: `${prefix}${clean}`,
      dedupKey: input.dedupKey || `conn:${input.connectorId}:${clean.slice(0, 80)}`,
      urgent: Boolean(input.urgent),
    });
    return { accepted: true };
  }

  /**
   * Idempotent self-healing migration for onboarding daily preset tasks (`sourceRef === "preset:*"`):
   * - Deduplicates any legacy duplicate rows sharing the same `preset:<id>` marker (keeps 1 canonical survivor,
   *   merges unique execution trace messages, and tombstones duplicate rows).
   * - Backfills structured daily `recurrence` (`{ kind: "daily", times: [HH:MM], tzOffsetMinutes }`) and
   *   `triggerAssistant: true` on legacy one-off preset tasks.
   * - Revives stale/expired or auto-completed (`status: "done"`) preset tasks and advances their next trigger
   *   to today's upcoming wall-clock time (if not yet passed) or tomorrow's matching time.
   * - Strictly zero-write no-op when tasks are already healthy (safe on repeated restarts & re-toggles).
   */
  healOnboardingPresetTasks(): { healed: number; deduped: number; revived: number } {
    const { healed, deduped, revived, lastVersion } = runHealOnboardingPresetTasks(this.workspace, this.now());
    if (lastVersion !== null) {
      this.host.toViewers({ type: "assistant_workspace", version: lastVersion });
      this.event({
        kind: "reminder",
        level: "info",
        msg: `healed onboarding preset tasks: healed=${healed} deduped=${deduped} revived=${revived}`,
        data: { healed, deduped, revived },
      });
    }
    return { healed, deduped, revived };
  }

  /**
   * Generalized idempotent self-healing for ALL non-paused recurring tasks (`task.recurrence && !task.recurrence.paused`),
   * regardless of `sourceRef` (covers custom recurring tasks without `preset:*` such as `晚报：刷推特 + linux.do 热帖`).
   *
   * Safety invariants:
   * - Never resurrects or unpauses `paused: true` tasks.
   * - Never touches explicitly human-owned (`executor === "human"`) or user-disarmed (`triggerAssistant === false`) tasks.
   * - Never races with in-flight calendar triggers (`activeCalendarTriggers`).
   * - Never skips an unfired slot on `todayKey` that is currently due to fire (`dateKey === todayKey && dueAt <= now && lastTriggeredAt < dueAt`).
   * - Strictly zero-write no-op on already-healthy tasks.
   */
  healStaleRecurringTasks(): { healed: number; revived: number } {
    if (!this.workspace) return { healed: 0, revived: 0 };
    const { healed, revived } = this.healStaleRecurringTasksFromEntries(
      this.workspace.listTasks(),
      this.now(),
      timeZone(),
    );
    return { healed, revived };
  }

  /**
   * Single-pass recurring self-heal operating on already-decrypted workspace task entries so
   * `tickCalendarTasks()` incurs ZERO redundant SQLite decryptions on idle ticks.
   */
  private healStaleRecurringTasksFromEntries(
    entries: ReadonlyArray<{ task: WorkspaceTask }>,
    now: number,
    zone: string,
  ): { healed: number; revived: number; updatedTasks: Map<string, WorkspaceTask> } {
    const updatedTasks = new Map<string, WorkspaceTask>();
    if (!this.workspace) return { healed: 0, revived: 0, updatedTasks };
    const todayKey = zonedDateKey(now, zone);
    let healed = 0;
    let revived = 0;
    let lastVersion: number | null = null;

    for (const { task } of entries) {
      if (this.activeCalendarTriggers.has(task.id) || this.scheduledRetry.hasPendingRetry(task.id)) continue;
      const rec = task.recurrence;
      if (!rec || rec.paused === true) continue;
      if (task.executor === "human") continue;
      if (task.triggerAssistant === false) continue;

      const dueAt = resolveScheduledTaskDueAt(task, zone);
      const alreadyFiredThisSlot = dueAt !== null && (task.lastTriggeredAt ?? 0) >= dueAt;
      const pastCalendarDate = task.dateKey === "backlog" || task.dateKey < todayKey;
      // Preserve today's recoverable retry across process restarts instead of skipping silently to tomorrow.
      if (!pastCalendarDate && alreadyFiredThisSlot && task.trace?.recoverable === true &&
          (task.trace.lastRunStatus === "timed_out" || task.trace.lastRunStatus === "failed")) continue;
      const needsAdvance = pastCalendarDate || dueAt === null || alreadyFiredThisSlot || task.status === "done";

      if (!needsAdvance) continue;

      const advanceAfterMs =
        task.status === "done" && dueAt !== null ? Math.max(now, dueAt) : pastCalendarDate ? Math.max(dueAt ?? 0, now - 1) : now;

      const rawTime =
        rec.times?.find((t) => Boolean(normalizeHHMM(t))) ??
        task.scheduledTime?.split("-")[0]?.trim() ??
        "";
      const effectiveTime = normalizeHHMM(rawTime) ?? "09:00";

      let targetRecurrence: WorkspaceTaskRecurrence = rec;
      if (rec.tzOffsetMinutes === undefined) {
        targetRecurrence = { ...targetRecurrence, tzOffsetMinutes: utcOffsetMinutes(now) };
      }
      if (
        targetRecurrence.kind !== "cron" &&
        (!targetRecurrence.times || targetRecurrence.times.length === 0)
      ) {
        targetRecurrence = { ...targetRecurrence, times: [effectiveTime] };
      }
      if (targetRecurrence.skipNextDateKey && targetRecurrence.skipNextDateKey < todayKey) {
        const { skipNextDateKey: _expiredSkip, ...restRec } = targetRecurrence;
        targetRecurrence = restRec;
      }

      const nextOcc = computeNextScheduledOccurrence(
        targetRecurrence,
        advanceAfterMs,
        effectiveTime,
        isValidCalendarDateKey(task.dateKey) ? task.dateKey : undefined,
      );
      if (!nextOcc) continue;

      const nextExecutor: TaskExecutor | undefined =
        task.executor ??
        (task.source === "assistant" || resolveTaskExecutor(task) === "assistant"
          ? "assistant"
          : undefined);

      const nextTask: WorkspaceTask = {
        ...task,
        dateKey: nextOcc.dateKey,
        scheduledTime: nextOcc.scheduledTime,
        triggerAt: nextOcc.triggerAt,
        triggerAssistant: true,
        ...(pastCalendarDate && task.trace ? { trace: prepareTaskTraceForNewOccurrence(task.trace) } : {}),
        ...(nextExecutor ? { executor: nextExecutor } : {}),
        recurrence: targetRecurrence,
        status: "todo",
      };
      if (typeof nextTask.lastTriggeredAt === "number" && nextTask.lastTriggeredAt >= nextOcc.triggerAt) {
        delete nextTask.lastTriggeredAt;
      }

      if (JSON.stringify(nextTask) !== JSON.stringify(task)) {
        const savedTask: WorkspaceTask = { ...nextTask, updatedAt: now };
        const row = this.workspace.upsertTask(savedTask);
        lastVersion = row.version;
        updatedTasks.set(task.id, savedTask);
        healed += 1;
        if (pastCalendarDate || alreadyFiredThisSlot || task.status === "done") {
          revived += 1;
        }
      }
    }

    if (lastVersion !== null) {
      this.host.toViewers({ type: "assistant_workspace", version: lastVersion });
      this.event({
        kind: "reminder",
        level: "info",
        msg: `healed stale recurring tasks: healed=${healed} revived=${revived}`,
        data: { healed, revived },
      });
    }
    return { healed, revived, updatedTasks };
  }

  /** Seeds preset dynamic scheduled tasks idempotently into the calendar workspace with daily recurrence. */
  applyOnboardingPresets(presetIds: readonly string[]): { created: WorkspaceTask[]; existing: string[] } {
    const created: WorkspaceTask[] = [];
    const existing: string[] = [];
    if (!this.workspace) return { created, existing };
    this.healOnboardingPresetTasks();
    const now = this.now();
    const todayKey = zonedDateKey(now);
    const currentTasks = this.workspace.listTasks().map((entry) => entry.task);
    const uniquePresetIds = [...new Set(presetIds)];
    let lastVersion: number | null = null;
    for (let i = 0; i < uniquePresetIds.length; i += 1) {
      const rawId = uniquePresetIds[i]!;
      const spec = ASSISTANT_ONBOARDING_PRESETS.find((p) => p.id === rawId);
      if (!spec) continue;
      const markerRef = `preset:${spec.id}`;
      const already = currentTasks.find(
        (t) => t.sourceRef === markerRef && (t.status !== "done" || t.recurrence?.paused === true),
      );
      if (already) {
        existing.push(spec.id);
        continue;
      }
      const dailyRecurrence = buildDailyPresetRecurrence(spec.scheduledTime, now);
      const { task } = buildCalendarTaskFromInput(
        {
          title: spec.title,
          goal: spec.description,
          priority: spec.priority,
          date_key: todayKey,
          scheduled_time: spec.scheduledTime,
          trigger_assistant: true,
          recurrence: dailyRecurrence,
        },
        now + i,
        todayKey,
      );
      const taggedTask: WorkspaceTask = {
        ...task,
        sourceRef: markerRef,
        triggerAssistant: true,
        executor: "assistant",
        recurrence: task.recurrence ?? dailyRecurrence,
      };
      const row = this.workspace.upsertTask(taggedTask);

      lastVersion = row.version;
      currentTasks.push(taggedTask);
      created.push(taggedTask);
    }
    if (lastVersion !== null) {
      this.host.toViewers({ type: "assistant_workspace", version: lastVersion });
    }
    return { created, existing };
  }

  /**
   * Emits a single idempotent opening greeting when onboarding finishes on an empty thread.
   * Never inserts duplicates or interrupts an existing conversation.
   */
  ensureOnboardingGreeting(opts: {
    name: string;
    engineLabel: string;
    onlineHosts: number;
    activeAgents: number;
  }): AssistantItem | null {
    if (this.items.length > 0) return null;
    const safeName = opts.name.trim() || this.name || "小羊";
    const engine = opts.engineLabel.trim();
    const envPart =
      opts.onlineHosts > 0
        ? opts.activeAgents > 0
          ? `已接入 ${opts.onlineHosts} 台在线电脑，当前有 ${opts.activeAgents} 个运行中的会话。`
          : `已接入 ${opts.onlineHosts} 台在线电脑，当前暂未发现运行中的会话。`
        : "目前还没有在线电脑，连上电脑后我就能帮你盯住任务进度。";
    const text = `你好，我是${safeName}${engine ? `，现在由 ${engine} 驱动` : ""}。${envPart}有什么需要跟进的事情，直接告诉我就好。`;
    const item: AssistantItem = {
      id: "onboarding-greeting-v1",
      ts: this.now(),
      role: "assistant",
      text,
    };
    return this.put(item, true);
  }

  close(): void {
    const active = this.activeForegroundTurn;
    this.stopActiveTurn("server_shutdown");
    if (active) {
      this.finalizeAbortedForegroundDraft(active.draftId, "server_shutdown");
    }
    this.healInterruptedStreamingItems();
    this.closed = true;
    this.wakeQueueMgr.cancelAll();
    this.memoryDistiller.close();
    if (this.ownsUnifiedMemory) this.unifiedMemory.close();
    this.turnSlots.close();
    for (const entry of this.activeGoals.values()) {
      entry.abort.abort();
    }
    this.activeGoals.clear();
    this.channelCoalescer.close();
    for (const ctrl of this.phoneTurns) ctrl.abort();
    this.scheduledRetry.close();
    this.outboundGateway.close();
    this.projectBots.collaboration.close();
    this.fiveLayer.close();
    this.telemetryTree.flushAll("assistant_close");
    clearInterval(this.reminderTimer);
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    for (const t of this.silentReconcileTimers.values()) clearTimeout(t);
    this.silentReconcileTimers.clear();
  }

  /** Registers an outbound delivery adapter on the Single Outbound Gateway (e.g., Feishu, WeChat, QQ). */
  registerOutboundAdapter(channel: AssistantReachoutChannel, adapter: OutboundChannelAdapter): void {
    this.outboundGateway.registerAdapter(channel, adapter);
  }

  /** Unregisters an outbound delivery adapter when no enabled connectors remain for that channel. */
  unregisterOutboundAdapter(channel: AssistantReachoutChannel): void {
    this.outboundGateway.unregisterAdapter(channel);
  }

  /** Marks an incident acknowledged (Ack-Stop) from any client or channel, halting follow-up escalations. */
  acknowledgeIncident(
    incidentKey: string,
    meta: { channel?: AssistantOriginChannel; actor?: string } = {},
  ): { acknowledged: boolean; stoppedTimers: number; incidentKey: string } {
    const key = incidentKey.startsWith("phone-incident:")
      ? this.outboundGateway.activeIncidentKeys().find(id => phoneIncidentKey(id) === incidentKey) ?? incidentKey : incidentKey;
    this.proactiveSeam.recordOwnerResolution({ surface: (meta.channel ?? "app") as never, resolutionKind: "acked", actor: meta.actor, incidentKey:key });
    return {...this.outboundGateway.acknowledge(key, { channel: meta.channel ?? "app", actor: meta.actor }),incidentKey};
  }

  /** Returns the audited outbound gateway dispatch log (for telemetry and verification). */
  getOutboundAuditLog(): readonly OutboundAuditEntry[] {
    return this.outboundGateway.getAuditLog();
  }

  /** Returns currently bound reachout channels derived from enabled social connectors. */
  private currentSocialSnapshots(): AssistantConnectorConfig[] {
    return this.opts.getSocialChannelSnapshots?.() ?? this.connectors;
  }

  boundReachoutChannels(): AssistantReachoutChannel[] {
    const out = new Set<AssistantReachoutChannel>(["phone_push", "desktop_notify"]);
    for (const c of this.currentSocialSnapshots()) {
      if (!c.enabled) continue;
      const ep = (c.endpoint || "").toLowerCase();
      const managedImChannel: AssistantReachoutChannel | null =
        c.kind === "wecom" || ep.startsWith("wecom://")
          ? "wecom"
          : c.kind === "dingtalk" || ep.startsWith("dingtalk://")
            ? "dingtalk"
            : c.kind === "wechat"
              ? "wechat"
              : c.kind === "feishu"
                ? "feishu"
                : c.kind === "qq"
                  ? "qq"
                  : null;
      if (managedImChannel) {
        // Strict reachout gate for all 5 managed IM bridges: MUST be live connected AND paired.
        if (c.liveState !== "connected" || c.ownerPaired === false) continue;
        out.add(managedImChannel);
        continue;
      }
      const ch = normalizeReachoutChannel(c.kind);
      if (ch) out.add(ch);
    }
    return [...out];
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------

  state(): AssistantState {
    const acpActive = this.executionMode === "acp" && Boolean(this.acpConfig?.harness);
    const activeModelLabel = acpActive
      ? `ACP · ${this.acpConfig!.harness}${this.acpConfig!.model ? `/${this.acpConfig!.model}` : ""}`
      : this.opts.model;
    return {
      items: this.items.slice(-ASSISTANT_INITIAL_SYNC_LIMIT),
      busy: this.busy,
      ready: !!this.llm || acpActive,
      voice: !!this.opts.voice,
      model: activeModelLabel,
      reminders: [...this.reminders].sort((a, b) => (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity)),
      settings: this.settings(),
      memorySummary: this.memoryMesh.summary(this.now()),
      sendCapabilities: RELAY_ASSISTANT_SEND_CAPABILITIES,
    };
  }

  confirmMode(): AssistantConfirm { const saved = this.store.getSetting<AssistantConfirm>(SETTING_CONFIRM); return saved === "always" || saved === "never" ? saved : (this.opts.confirm ?? "never"); }
  busyMessageMode(): AssistantBusyMessageMode { return normalizeBusyMessageMode(this.store.getSetting(SETTING_BUSY_MESSAGE_MODE)) ?? this.opts.busyMessageMode ?? DEFAULT_BUSY_MESSAGE_MODE; }

  pluginMap(): AssistantPluginMap {
    return normalizePlugins(this.store.getSetting(SETTING_PLUGINS));
  }

  storedWebhooks(): AssistantWebhookTool[] {
    return normalizeWebhooks(this.store.getSetting(SETTING_WEBHOOKS));
  }

  userMemory(): AssistantUserMemoryEntry[] {
    const listed = this.memoryMesh.list({ nowMs: this.now() });
    return listed.nodes.map((n) => ({
      id: n.id,
      fact: n.fact,
      ...(n.category ? { category: n.category } : {}),
      updatedAt: n.updatedAt,
    }));
  }

  rememberUserFact(
    factRaw: string,
    categoryRaw?: string,
    extra: {
      summary?: string;
      tags?: string[];
      temporalKind?: AssistantMemoryTemporalKind;
      authority?: AssistantMemoryAuthority;
      pinned?: boolean;
      sourceQuote?: string;
      topicKey?: string;
      sources?: AssistantMemorySource[];
      linkedTaskIds?: string[];
      evolutionReason?: string;
      relatedTo?: string[];
      reconcileSemantic?: boolean; explicitRemember?: boolean;
    } = {},
  ): { entry: AssistantUserMemoryEntry; node: AssistantMemoryNode; autoLinked: number; replaced: boolean } {
    const fact = noEmoji(factRaw).trim().slice(0, MAX_USER_MEMORY_TEXT_CHARS);
    if (!fact) throw new Error("要记住的内容是空的");
    const category =
      typeof categoryRaw === "string" && categoryRaw.trim()
        ? noEmoji(categoryRaw).trim().slice(0, MAX_USER_MEMORY_CATEGORY_CHARS)
        : undefined;
    const summary =
      typeof extra.summary === "string" && extra.summary.trim()
        ? noEmoji(extra.summary).trim().slice(0, MAX_USER_MEMORY_SUMMARY_CHARS)
        : undefined;
    const linkTo = Array.isArray(extra.relatedTo)
      ? extra.relatedTo
          .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          .map((targetId) => ({ targetId: targetId.trim(), relation: "related" as const }))
      : undefined;
    const authority = extra.authority ?? "assistant";
    const { node, edges, stats, replaced } = writeOrMergeAssistantMemory(
      this.memoryMesh,
      {
        fact, ...(summary ? { summary } : {}), ...(category ? { category } : {}),
        ...(extra.tags?.length ? { tags: extra.tags } : {}), ...(extra.temporalKind ? { temporalKind: extra.temporalKind } : {}),
        authority, ...(extra.pinned !== undefined ? { pinned: extra.pinned } : {}),
        ...(extra.sourceQuote ? { sourceQuote: extra.sourceQuote } : {}), ...(extra.topicKey ? { topicKey: extra.topicKey } : {}),
        ...(extra.sources?.length ? { sources: extra.sources } : {}), ...(extra.linkedTaskIds?.length ? { linkedTaskIds: extra.linkedTaskIds } : {}),
        ...(extra.evolutionReason ? { evolutionReason: extra.evolutionReason } : {}), ...(linkTo?.length ? { linkTo } : {}),
      },
      { nowMs: this.now(), explicitRemember: extra.explicitRemember, reconcileSemantic: extra.reconcileSemantic },
    );
    if (node.linkedTaskIds?.length) {
      for (const tid of node.linkedTaskIds) this.linkTaskToMemory(tid, node.id);
    }
    this.host.toViewers({ type: "assistant_memories", revision: stats.revision, by: "assistant" });
    return {
      entry: {
        id: node.id,
        fact: node.fact,
        ...(node.category ? { category: node.category } : {}),
        updatedAt: node.updatedAt,
      },
      node,
      autoLinked: edges.length,
      replaced,
    };
  }

  /** Bidirectionally attaches a memory ID to an existing calendar task in WorkspaceStore (no-op if already linked or missing). */
  private linkTaskToMemory(taskId: string, memoryId: string): void {
    if (!this.workspace || !taskId || !memoryId) return;
    const found = this.workspace.getTask(taskId);
    if (!found) return;
    const cur = found.task;
    const prev = cur.linkedMemoryIds ?? [];
    if (prev.includes(memoryId)) return;
    const nextIds = [...prev, memoryId].slice(-ASSISTANT_MEMORY_LIMITS.maxLinkedTaskIds);
    try {
      const row = this.workspace.upsertTask({ ...cur, linkedMemoryIds: nextIds, updatedAt: this.now() });
      this.host.toViewers({ type: "assistant_workspace", version: row.version });
    } catch {
      // Never fail memory write if task store rejects an optional backlink.
    }
  }

  /** Bidirectionally attaches a calendar task ID to existing memory nodes. */
  private linkMemoriesToTask(memoryIds: readonly string[], task: WorkspaceTask): void {
    const now = this.now();
    let lastRevision: number | null = null;
    for (const memId of memoryIds) {
      const existing = this.memoryMesh.get(memId, now);
      if (!existing) continue;
      const mergedTasks = [...new Set([...(existing.linkedTaskIds ?? []), task.id])];
      try {
        const out = this.memoryMesh.update(
          memId,
          {
            linkedTaskIds: mergedTasks,
            sources: [{ kind: "calendar_task", taskId: task.id, taskTitle: task.title, at: now }],
          },
          { nowMs: now },
        );
        lastRevision = out.stats.revision;
      } catch {
        // Ignore missing/invalid individual memory ids.
      }
    }
    if (lastRevision !== null) {
      this.host.toViewers({ type: "assistant_memories", revision: lastRevision, by: "assistant" });
    }
  }

  forgetUserFact(idOrKeywordRaw: string, scopes?: readonly string[]): number {
    const removed = forgetAcrossStores(this.memoryMesh, this.fiveLayer.structuredMemory, idOrKeywordRaw, this.now(), scopes);
    if (removed) this.host.toViewers({ type: "assistant_memories", revision: this.memoryMesh.stats().revision, by: "assistant" });
    return removed;
  }

  /** Only populated by direct unit-test calls to `userMemoryPromptBlock`; `run()` uses a run-local `memoryContext`. */
  private lastDirectPromptMemoryContext: TurnMemoryContext | null = null;

  private recordTurnMemoryUtilization(
    replyText: string,
    tools: readonly string[],
    explicitCtx?: TurnMemoryContext | null,
    confirmedOwnerReply = false,
  ): void {
    const ctx = explicitCtx !== undefined ? explicitCtx : this.lastDirectPromptMemoryContext;
    if (explicitCtx === undefined) this.lastDirectPromptMemoryContext = null;
    if (!ctx) return;
    const replyLower = replyText.toLowerCase();
    const matchedIds: string[] = [];
    for (const node of ctx.injectedNodes) {
      const tokens = extractUtilizationTerms(`${node.category ?? ""} ${node.fact}`);
      if (tokens.some((tok) => replyLower.includes(tok))) {
        matchedIds.push(node.id);
      }
    }
    const matchedInReplyCount = matchedIds.length;
    // Only a delivered, trusted owner reply proves silent adherence, not a preview, draft or mirrored DM.
    if (matchedIds.length || (confirmedOwnerReply && ctx.injectedNodes.length)) {
      this.memoryMesh.recordUsefulHits(matchedIds, this.now(), { exposedIds: confirmedOwnerReply ? ctx.injectedNodes.map(n => n.id) : [] });
    }
    const memoryToolCalls = tools.filter((t) => MEMORY_TOOL_NAMES.has(t)).length;
    const injectedCount = ctx.injectedNodes.length;
    this.event({
      kind: "assistant.memory.utilization",
      level: "info",
      msg: "memory turn utilization",
      data: {
        occasion: ctx.occasion,
        totalNodes: ctx.totalNodes,
        injectedCount,
        coreCount: ctx.coreCount,
        recalledCount: ctx.recalledCount,
        matchedInReplyCount,
        memoryToolCalls,
        utilizationRatePct: injectedCount > 0 ? Number(((matchedInReplyCount * 100) / injectedCount).toFixed(1)) : 0,
      },
    });
  }

  private autoMemoryEnabled(): boolean {
    return !this.closed && this.subAssistantConfig?.enabled !== false && this.subAssistantConfig?.autoMemory !== false;
  }

  private notifyMemoryRevision(): void {
    this.host.toViewers({ type: "assistant_memories", revision: this.memoryMesh.stats(this.now()).revision, by: "assistant" });
  }

  /** Only confirmed app and voice items enqueue this path. The assistant reply may contain external data. */
  async reflectConversationTurn(
    userText: string, _replyText: string, llmOverride?: Llm, context?: ReflectionContext,
  ): Promise<ReflectionResult> {
    if (!this.autoMemoryEnabled()) return emptyReflection();
    const runner = llmOverride ?? this.getSubAssistantRuntime().llm;
    if (!runner) return emptyReflection();
    const seq = this.clearSeq;
    const result = await reflectOwnerEvidence({
      userText, runner, mesh: this.memoryMesh, now: () => this.now(),
      current: () => this.autoMemoryEnabled() && seq === this.clearSeq,
      forget: (id, scopes) => forgetAcrossStores(this.memoryMesh, this.fiveLayer.structuredMemory, id, this.now(), scopes),
      context: context ?? { source: { kind: "chat", at: this.now(), spaceName: this.projectBots.store.getActiveProjectId() ?? undefined } },
    });
    if (result.applied) this.notifyMemoryRevision();
    return result;
  }

  private userMemoryPromptBlock(currentQuery: string, recordRecall: boolean, occasion?: string): string {
    const built = this.buildUserMemoryPrompt(currentQuery, recordRecall, occasion);
    this.lastDirectPromptMemoryContext = built.memoryContext;
    return built.block;
  }

  private buildUserMemoryPrompt(currentQuery: string, recordRecall: boolean, occasion?: string, scopes?: readonly string[], seenMemoVersions?: Map<string, number>): { block: string; stableCoreBlock: string; dynamicRecalledBlock: string; memoryContext: TurnMemoryContext } {
    const built = buildSplitUserMemoryPrompt({
      memoryMesh: this.memoryMesh, unifiedMemory: this.unifiedMemory, nowMs: this.now(), currentQuery, recordRecall, occasion, cachedCore: this.coreMemoryPromptCache, scopes, structuredMemory: this.fiveLayer.structuredMemory,
      onTelemetry: (data) => { this.event({ kind: "assistant.memory", level: "info", msg: "memory prompt injection", data }); },
    });
    this.coreMemoryPromptCache = built.nextCache;
    const isOwnerTurn = !scopes || scopes.some((s) => s === "global" || s.startsWith("project:"));
    const projectScope = scopes?.find((s) => s.startsWith("project:"))?.slice("project:".length) ?? null;
    const refMemos = isOwnerTurn ? this.memoStore.listReferenceableForAssistant({ assistantId: "main", projectId: projectScope, nowMs: this.now(), isExternalGroup: false, speakerRole: "owner", query: currentQuery }) : [];
    if (seenMemoVersions) for (const m of refMemos) if (!seenMemoVersions.has(m.id)) seenMemoVersions.set(m.id, m.version);
    const memoBlock = refMemos.length ? formatAssistantReferenceMemosPrompt(projectMemosForAiPrompt(this.memoStore, refMemos), { query: currentQuery }) : "";
    return memoBlock ? { ...built, dynamicRecalledBlock: [built.dynamicRecalledBlock, memoBlock].filter(Boolean).join("\n\n"), block: [built.block, memoBlock].filter(Boolean).join("\n\n") } : built;
  }

  settings(): AssistantSettings {
    const plugins = serializePlugins(this.pluginMap());
    const webhooks = maskWebhooks(this.storedWebhooks());
    const avatarId = normalizeSyncedAvatarId(this.store.getSetting(SETTING_AVATAR_ID));
    const customName = normalizeSyncedAssistantCustomName(this.store.getSetting(SETTING_CUSTOM_NAME));
    const rawSkin = this.store.getSetting(SETTING_STATUS_INDICATOR_SKIN);
    const statusIndicatorSkin =
      typeof rawSkin === "string" && VALID_STATUS_INDICATOR_SKINS.has(rawSkin)
        ? normalizeStatusIndicatorSkin(rawSkin)
        : undefined;
    const agentIconTheme = normalizeSyncedAgentIconThemeId(this.store.getSetting(SETTING_AGENT_ICON_THEME));
    const rawLiveDiy = this.store.getSetting(SETTING_LIVE_AVATAR_DIY_ENABLED);
    const liveAvatarDiyEnabled = typeof rawLiveDiy === "boolean" ? rawLiveDiy : undefined;
    const rawLiveRig = this.store.getSetting(SETTING_LIVE_AVATAR_RIG);
    const liveAvatarRig = rawLiveRig !== undefined ? normalizeLiveAvatarRigConfig(rawLiveRig) : undefined;
    const teaHouseEnabled = normalizeTeaHouseEnabled(this.store.getSetting(SETTING_TEA_HOUSE_ENABLED));
    const actionChainEnabled = this.store.getSetting(SETTING_ACTION_CHAIN_ENABLED) === true;
    const actionChainBackend = sanitizeDecisionBackendConfig(this.store.getSetting(SETTING_ACTION_CHAIN_BACKEND));
    const actionChainKey = this.opts.actionChainSecrets?.getKey();
    const inherited = actionChainEnabled && !actionChainKey?.hasKey
      ? this.opts.actionChainSecrets?.resolveAssistantBackend?.(actionChainBackend) : undefined;
    const pluginConfigs = this.opts.pluginConfigViews?.();
    const busyMode = this.busyMessageMode();
    return {
      confirm: this.confirmMode(),
      ...(busyMode === "queue" ? { busyMessageMode: busyMode } : {}),
      ...(Object.keys(plugins).length ? { plugins } : {}),
      ...(webhooks.length ? { webhooks } : {}),
      ...(avatarId !== undefined ? { avatarId } : {}),
      ...(customName !== undefined ? { customName } : {}),
      ...(statusIndicatorSkin !== undefined ? { statusIndicatorSkin } : {}),
      ...(agentIconTheme !== undefined ? { agentIconTheme } : {}),
      ...(liveAvatarDiyEnabled !== undefined ? { liveAvatarDiyEnabled } : {}),
      ...(liveAvatarRig !== undefined ? { liveAvatarRig } : {}),
      ...(teaHouseEnabled !== undefined ? { teaHouseEnabled } : {}),
      ...(actionChainEnabled ? { actionChainEnabled: true } : {}),
      ...(inherited ? { actionChainInheritedFromAssistant: true, actionChainEffectiveProviderLabel: inherited.effectiveProviderLabel } : {}),
      ...(actionChainBackend ? { actionChainBackend } : {}),
      ...(actionChainKey?.hasKey
        ? {
            actionChainHasApiKey: true,
            ...(actionChainKey.preview ? { actionChainKeyPreview: actionChainKey.preview } : {}),
          }
        : {}),
      ...(pluginConfigs && Object.keys(pluginConfigs).length > 0 ? { pluginConfigs } : {}),
    };
  }

  /** What the relay starts with when the app has not chosen. */
  defaultConfirm(): AssistantConfirm {
    return this.opts.confirm ?? "never";
  }

  setConfirm(confirm: AssistantConfirm, by: string): AssistantSettings {
    return this.updateSettings({ confirm }, by);
  }

  updateSettings(
    patch: Partial<Pick<AssistantSettings,
      "confirm" | "busyMessageMode" | "plugins" | "avatarId" | "customName" |
      "statusIndicatorSkin" | "agentIconTheme" | "liveAvatarDiyEnabled" | "liveAvatarRig" |
      "teaHouseEnabled" | "actionChainEnabled" | "actionChainBackend"
    >> & { webhooks?: unknown; actionChainApiKey?: string | null },
    by: string,
    afterCommit: (publish: () => void) => void = publish => publish(),
  ): AssistantSettings {
    const event = (msg: string) => afterCommit(() => this.event({ kind: "settings", msg }));
    let behaviorChanged = false;
    let appearanceChanged = false;
    if (patch.confirm === "always" || patch.confirm === "never") {
      const before = this.confirmMode();
      this.store.putSetting(SETTING_CONFIRM, patch.confirm);
      if (before !== patch.confirm) {
        event(`ask before acting: ${before} -> ${patch.confirm} (by ${by})`);
        behaviorChanged = true;
      }
    }
    if (patch.busyMessageMode === "steer" || patch.busyMessageMode === "queue") {
      const before = this.busyMessageMode();
      this.store.putSetting(SETTING_BUSY_MESSAGE_MODE, patch.busyMessageMode);
      if (before !== patch.busyMessageMode) { event(`busyMessageMode: ${before} -> ${patch.busyMessageMode} (by ${by})`); appearanceChanged = true; }
    }
    if (patch.plugins && typeof patch.plugins === "object") {
      const cur = this.pluginMap();
      const next = normalizePlugins({ ...cur, ...patch.plugins });
      this.store.putSetting(SETTING_PLUGINS, serializePlugins(next));
      const diff = ALL_ASSISTANT_PLUGIN_IDS
        .filter((k) => Boolean(cur[k]) !== Boolean(next[k]))
        .map((k) => `${k}:${next[k] ? "on" : "off"}`);
      if (diff.length) {
        event(`plugins changed ${diff.join(",")} (by ${by})`);
        behaviorChanged = true;
      }
    }
    if (patch.webhooks !== undefined) {
      const prev = this.storedWebhooks();
      const next = normalizeWebhooks(patch.webhooks, prev);
      this.store.putSetting(SETTING_WEBHOOKS, next);
      event(`webhooks updated (${next.length} tools, by ${by})`);
      behaviorChanged = true;
    }
    if (patch.avatarId !== undefined) {
      const nextAvatar = normalizeSyncedAvatarId(patch.avatarId);
      if (nextAvatar !== undefined) {
        const before = normalizeSyncedAvatarId(this.store.getSetting(SETTING_AVATAR_ID));
        this.store.putSetting(SETTING_AVATAR_ID, nextAvatar);
        if (before !== nextAvatar) {
          event(`avatarId changed ${before ?? "(default)"} -> ${nextAvatar} (by ${by})`);
          appearanceChanged = true;
        }
      }
    }
    if (patch.customName !== undefined) {
      const nextName = normalizeSyncedAssistantCustomName(patch.customName);
      if (nextName !== undefined) {
        const before = normalizeSyncedAssistantCustomName(this.store.getSetting(SETTING_CUSTOM_NAME));
        this.store.putSetting(SETTING_CUSTOM_NAME, nextName);
        if (before !== nextName) {
          event(`customName updated (by ${by})`);
          appearanceChanged = true;
        }
      }
    }
    if (patch.statusIndicatorSkin !== undefined) {
      if (typeof patch.statusIndicatorSkin === "string" && VALID_STATUS_INDICATOR_SKINS.has(patch.statusIndicatorSkin)) {
        const nextSkin = normalizeStatusIndicatorSkin(patch.statusIndicatorSkin);
        const rawBefore = this.store.getSetting(SETTING_STATUS_INDICATOR_SKIN);
        const before =
          typeof rawBefore === "string" && VALID_STATUS_INDICATOR_SKINS.has(rawBefore)
            ? normalizeStatusIndicatorSkin(rawBefore)
            : undefined;
        this.store.putSetting(SETTING_STATUS_INDICATOR_SKIN, nextSkin);
        if (before !== nextSkin) {
          event(`statusIndicatorSkin changed ${before ?? "(default)"} -> ${nextSkin} (by ${by})`);
          appearanceChanged = true;
        }
      }
    }
    if (patch.agentIconTheme !== undefined) {
      const nextTheme = normalizeSyncedAgentIconThemeId(patch.agentIconTheme);
      if (nextTheme !== undefined) {
        const before = normalizeSyncedAgentIconThemeId(this.store.getSetting(SETTING_AGENT_ICON_THEME));
        this.store.putSetting(SETTING_AGENT_ICON_THEME, nextTheme);
        if (before !== nextTheme) {
          event(`agentIconTheme changed ${before ?? "(default)"} -> ${nextTheme} (by ${by})`);
          appearanceChanged = true;
        }
      }
    }
    if (typeof patch.liveAvatarDiyEnabled === "boolean") {
      const before = this.store.getSetting(SETTING_LIVE_AVATAR_DIY_ENABLED) === true;
      this.store.putSetting(SETTING_LIVE_AVATAR_DIY_ENABLED, patch.liveAvatarDiyEnabled);
      if (before !== patch.liveAvatarDiyEnabled) {
        event(`liveAvatarDiyEnabled changed ${before} -> ${patch.liveAvatarDiyEnabled} (by ${by})`);
        appearanceChanged = true;
      }
    }
    if (patch.liveAvatarRig !== undefined) {
      const nextRig = normalizeLiveAvatarRigConfig(patch.liveAvatarRig);
      if (nextRig !== undefined) {
        const beforeRaw = this.store.getSetting(SETTING_LIVE_AVATAR_RIG);
        const beforeJson = JSON.stringify(beforeRaw ?? null);
        const nextJson = JSON.stringify(nextRig);
        this.store.putSetting(SETTING_LIVE_AVATAR_RIG, nextRig);
        if (beforeJson !== nextJson) {
          event(`liveAvatarRig updated -> ${nextRig ? nextRig.id : "null"} (by ${by})`);
          appearanceChanged = true;
        }
      }
    }
    if (patch.teaHouseEnabled !== undefined) {
      const nextTea = normalizeTeaHouseEnabled(patch.teaHouseEnabled);
      if (nextTea !== undefined) {
        const before = normalizeTeaHouseEnabled(this.store.getSetting(SETTING_TEA_HOUSE_ENABLED));
        this.store.putSetting(SETTING_TEA_HOUSE_ENABLED, nextTea);
        if (before !== nextTea) {
          event(`teaHouseEnabled changed ${before ?? false} -> ${nextTea} (by ${by})`);
          appearanceChanged = true;
        }
      }
    }
    if (typeof patch.actionChainEnabled === "boolean") {
      const before = this.store.getSetting(SETTING_ACTION_CHAIN_ENABLED) === true;
      this.store.putSetting(SETTING_ACTION_CHAIN_ENABLED, patch.actionChainEnabled);
      if (before !== patch.actionChainEnabled) {
        event(`actionChainEnabled changed ${before ? "on" : "off"} -> ${patch.actionChainEnabled ? "on" : "off"} (by ${by})`);
        appearanceChanged = true;
      }
    }
    if (patch.actionChainBackend !== undefined) {
      const before = sanitizeDecisionBackendConfig(this.store.getSetting(SETTING_ACTION_CHAIN_BACKEND));
      const nextBackend =
        patch.actionChainBackend === null ? null : sanitizeDecisionBackendConfig(patch.actionChainBackend);
      this.store.putSetting(SETTING_ACTION_CHAIN_BACKEND, nextBackend);
      if (JSON.stringify(before) !== JSON.stringify(nextBackend)) {
        event(`actionChainBackend updated (${nextBackend?.provider ?? "none"}, by ${by})`);
        appearanceChanged = true;
      }
    }
    if (patch.actionChainApiKey !== undefined && this.opts.actionChainSecrets) {
      const nextRaw = patch.actionChainApiKey === null ? null : patch.actionChainApiKey.trim() || null;
      this.opts.actionChainSecrets.setKey(nextRaw);
      event(`actionChainApiKey ${nextRaw ? "updated" : "cleared"} (by ${by})`);
      appearanceChanged = true;
    }
    const nextSettings = this.settings();
    if (behaviorChanged) {
      afterCommit(() => this.host.toViewers({ type: "assistant_reset" }));
    }
    if (appearanceChanged || behaviorChanged) {
      afterCommit(() => this.host.toViewers({ type: "assistant_settings", settings: nextSettings, by }));
    }
    return nextSettings;
  }

  resolveActionChainApiKey(backend?: DecisionBackendConfig | null, explicitKey?: string): string | undefined {
    return resolveActionChainAccess(this.opts.actionChainSecrets, backend, explicitKey).apiKey;
  }

  async discoverActionChainModels(_deviceId?: string): Promise<ActionChainDiscoverResult> {
    // Host-side OMP/Pi discovery is retired; never dispatch `actionChain.discover` to hosts.
    return { models: [], hasProxy: false };
  }

  private readonly chainProbes = new ActionChainProbeCoordinator();

  async probeActionChainBackend(opts: ActionChainProbeRequest): Promise<ActionChainProbeResult> {
    const inherited = opts.backend === null && !this.opts.actionChainSecrets?.getKey().hasKey
      && this.store.getSetting(SETTING_ACTION_CHAIN_ENABLED) === true
      ? this.opts.actionChainSecrets?.resolveAssistantBackend?.(sanitizeDecisionBackendConfig(this.store.getSetting(SETTING_ACTION_CHAIN_BACKEND)))
      : undefined;
    const backend = opts.backend ?? inherited?.backend;
    if (!backend) return { ok: false, latencyMs: 0, provider: "systemone", error: "当前没有可复用的小羊决策模型" };
    const hosts = this.host.devices().filter((d) => d.kind === "host" && d.online);
    const deviceId = opts.deviceId?.trim();
    const chosen = deviceId ? hosts.find(h => h.id === deviceId) : hosts[0];
    if (!chosen) return {
      ok: false, latencyMs: 0, provider: backend.provider, model: backend.model,
      error: deviceId ? "指定的电脑不在线，未改用其他电脑" : "当前没有在线的电脑端 hostd，请先确认宿主机在线",
    };
    const apiKey = inherited?.apiKey ?? this.resolveActionChainApiKey(backend, opts.apiKey);
    return this.chainProbes.run(chosen, { backend, apiKey, timeoutMs: opts.timeoutMs },
      (p, deadline) => this.ask(chosen.id, "actionChain.probe", p, deadline), () => this.now(), { allowCachedSuccess: opts.backend === null });
  }

  private event(e: EventInput): void {
    if (this.host.event) this.host.event(e);
    else this.host.log(`${e.kind}: ${e.msg}`);
  }

  /** Items older than the current prompts are not shown to the model (4.8). */
  private fresh(): AssistantItem[] {
    const epoch = this.opts.promptEpoch ?? PROMPT_EPOCH;
    return this.items.filter((i) => i.ts >= epoch);
  }

  /** Recent conversation, for a voice call to pick up where text left off. */
  recentForVoice(limit = 6): string {
    return this.fresh()
      .filter((i) => i.role !== "notice" && i.text && !i.error && !i.action)
      .slice(-limit)
      .map((i) => `${i.role === "user" ? "我" : this.name}：${clip(oneLine(i.text), 80)}`)
      .join("\n");
  }

  onNotice(sink: NoticeSink): () => void {
    this.sinks.add(sink);
    return () => this.sinks.delete(sink);
  }

  attachVoice(v: VoiceSink): () => void {
    this.voices.add(v);
    return () => this.voices.delete(v);
  }


  clear(): void {
    this.clearSeq += 1;
    this.memoryDistiller.clear();
    this.pendingMailboxEntryId = null; this.pendingInternalWakePrompt = null; this.pendingResumeEntry = null; this.askers = [];
    this.turnMailbox.clearChannel("main");
    this.stopActiveTurn("thread_cleared");
    this.sendLedger.clear(); this.queuedTurnIdentity = null;
    this.items = [];
    this.statefulAcpSessions.clear();
    this.clearHandoffCheckpoint();
    this.rollingCompactor.resetCircuit();
    this.lastCacheTouchMs = null;
    this.recentTurnTools = []; this.recentUnlockedChannelTools = [];
    this.handoffEpoch += 1;
    this.resetReportedUsageTracking();
    this.store.clearAssistantItems();
    this.attachments?.clearAll();
    this.host.toViewers({ type: "assistant_reset" });
  }

  private resetReportedUsageTracking(): void {
    this.lastReportedInputTokens = null;
    this.lastReportedMessageCount = 0;
    this.lastReportedEpoch = -1;
  }

  private evictStatefulAcpSession(sessionKey: string): void {
    const marker = `:${sessionKey}:`;
    for (const key of [...this.statefulAcpSessions]) {
      if (key.includes(marker)) this.statefulAcpSessions.delete(key);
    }
  }

  // Legacy checkpoints may summarize messages whose original rows have already rolled out.
  private handoffKey() { return this.opts.getSocialPhone ? HANDOFF_CHECKPOINT_SETTING_KEY + "_app" : HANDOFF_CHECKPOINT_SETTING_KEY; }

  private saveHandoffCheckpoint(checkpoint: PersistedHandoffCheckpoint): void {
    this.handoffCheckpoint = checkpoint;
    if (typeof checkpoint.epoch === "number" && checkpoint.epoch > this.handoffEpoch) {
      this.handoffEpoch = checkpoint.epoch;
    }
    this.store.putSetting(this.handoffKey(), checkpoint);
  }

  private clearHandoffCheckpoint(): void {
    this.handoffCheckpoint = null;
    this.store.putSetting(this.handoffKey(), null);
  }

  cancelReminder(id: string, opts?: { preserveCommitment?: boolean }): boolean {
    const had = this.store.deleteReminder(id);
    this.reminders = this.reminders.filter((r) => r.id !== id);
    if (had && !opts?.preserveCommitment) this.followThrough.cancelByReminderId(id);
    if (had) this.host.toViewers({ type: "assistant_reset" });
    return had;
  }

  private persist(item: AssistantItem): void {
    this.store.putAssistantItem(item.id, item.ts, item);
  }

  /** Adds or replaces an item and tells every phone. */
  private put(item: AssistantItem, broadcast = true, persistNow = true): AssistantItem {
    if (this.opts.getSocialPhone && isPhoneConversationItem(item)) return item;
    const i = this.items.findIndex((x) => x.id === item.id);
    if (i >= 0) {
      const moved = this.items[i]!.ts !== item.ts;
      this.items[i] = item;
      // A streamed answer gets a later time with every draft: it belongs after the cards its tools put up meanwhile,
      // the order the store reloads in (by time).
      if (moved) this.items.sort((a, b) => a.ts - b.ts);
    } else {
      const outOfOrder = this.items.length > 0 && item.ts < this.items[this.items.length - 1]!.ts;
      this.items.push(item);
      if (outOfOrder) this.items.sort((a, b) => a.ts - b.ts);
      if (this.items.length > MAX_ITEMS) {
        this.items.splice(0, this.items.length - MAX_ITEMS);
        this.store.pruneAssistantItems(MAX_ITEMS);
        if (this.attachments) {
          const referencedIds = new Set<string>();
          for (const liveItem of this.items) {
            for (const att of liveItem.attachments ?? []) {
              referencedIds.add(att.id);
            }
          }
          this.attachments.pruneUnreferenced(referencedIds);
        }
      }
    }
    if (persistNow) this.persist(item);
    if (broadcast) this.host.toViewers({ type: "assistant_item", item });
    return item;
  }

  /** Retracts any empty/streaming draft bubble left in memory/SQLite when a turn exits quietly. */
  private retractDraftIfPresent(draftId: string): void {
    const idx = this.items.findIndex((x) => x.id === draftId);
    let removed = false;
    if (idx >= 0) {
      this.items.splice(idx, 1);
      removed = true;
    }
    if (this.store.deleteAssistantItem(draftId)) {
      removed = true;
    }
    if (removed) {
      this.host.toViewers({ type: "assistant_reset" });
    }
  }

  private setBusy(busy: boolean, label?: string): void {
    this.busy = busy;
    if (busy && this.executionMode === "acp") this.turnSlots.setForegroundExclusive(true);
    else if (!busy) this.turnSlots.setForegroundExclusive(false);
    const cleanLabel = label ? sanitizeAssistantBusyLabel(label) : undefined;
    this.host.toViewers({ type: "assistant_busy", busy, ...(cleanLabel ? { label: cleanLabel } : {}) });
  }

  private queueController() {
    return {
      mailbox: this.turnMailbox, slots: this.turnSlots, getBusyMessageMode: () => this.busyMessageMode(), isBusy: () => this.busy || this.activeForegroundTurn !== null,
      onDrainChannel: (ch: MailboxChannel) => this.drainMailbox(ch),
      onSteerNowEntry: (entry: MailboxEntry) => {
        this.preemptBackgroundWakes(); if (this.activeForegroundTurn) this.stopActiveTurn("user_steered");
        if (this.pendingMailboxEntryId && this.pendingMailboxEntryId !== entry.id) { if (this.items.some((x) => x.id === this.pendingMailboxEntryId)) this.turnMailbox.settleInFlight(this.pendingMailboxEntryId); else this.turnMailbox.requeue(this.pendingMailboxEntryId); }
        return this.dispatchUserChat(entry.text, entry.asker, entry.sourceDevice, entry.attachments, entry.id, entry.clientMessageId);
      },
    };
  }
  listQueue(query?: { channel?: string; includeDone?: boolean; limit?: number }): AssistantQueueActionResponse { return buildAssistantQueueListResponse(this.queueController(), query); }
  handleQueueAction(body: Record<string, unknown>, ctx?: AssistantQueueHttpContext): AssistantQueueActionResponse { return dispatchAssistantQueueAction(this.queueController(), body, ctx); }
  handleProjectBotHttp(deps: Omit<ProjectBotRouteDeps, "runtime">): Promise<boolean> { return handleProjectBotRoutes({ ...deps, runtime: this.projectBots }); }
  /** Explicitly appends ONLY an owner-confirmed excerpt from an isolated external IM thread to the main chat timeline. */
  appendPromotedSocialExcerpt(input: { threadId: string; channelLabel: string; title: string; excerpt: string; note?: string; actor?: string }): AssistantItem {
    const body = input.note?.trim() ? `[来自${input.channelLabel} · ${input.title}] ${input.note.trim()}\n> ${input.excerpt.trim()}` : `[来自${input.channelLabel} · ${input.title}]\n> ${input.excerpt.trim()}`;
    return this.put({ id: newId("sp"), ts: this.now(), role: "user", text: body, ...(input.actor ? { by: input.actor } : {}), via: "text" });
  }

  private dispatchUserChat(text: string, from?: Asker, sourceDevice?: AssistantSourceDevice, attachments?: AssistantItemAttachment[], mailboxEntryId?: string, clientMessageId?: string): AssistantItem {
    const check = validateAssistantUserText(text, { maxChars: MAILBOX_MAX_TEXT_CHARS, trim: false });
    if (!check.ok) throw new MailboxError(400, check.code, check.message);
    if (this.items.at(-1)?.role === "assistant" && this.items.at(-1)?.error) this.acpCooldownResetPending = true;
    this.queuedTurnCancelled = false; if (mailboxEntryId) this.pendingMailboxEntryId = mailboxEntryId;
    this.ownerActivity.record({ surface: inferPocketSurfaceFromDevice(sourceDevice ? { platform: sourceDevice.viewerPlatform, name: sourceDevice.viewerDeviceName } : undefined), kind: "chat_send", label: "助理对话", deviceId: sourceDevice?.viewerDeviceId ?? from?.id, deviceName: sourceDevice?.viewerDeviceName ?? from?.name });
    this.outboundGateway.acknowledgeFromOwnerActivity({ channel: "app", actor: from?.name, text: text || (attachments ? `[附带 ${attachments.length} 张图片]` : "") });
    const item = this.put(buildUserChatItem(mailboxEntryId ?? newId("u"), this.now(), text, from, sourceDevice, attachments, clientMessageId));
    this.sendLedger.recordDelivered(clientMessageId, item.id);
    const routed = !attachments?.length && !parseProjectRequest(text) ? this.projectBots.tryRouteMainAssistantMessage(text) : null;
    if (routed) {
      this.put({ id: newId("pb"), ts: this.now() + 1, role: "assistant", text: routed.receiptText, incidentKey: routed.proxyMarker, via: "text" });
      if (mailboxEntryId) { this.turnMailbox.settleInFlight(mailboxEntryId); this.pendingMailboxEntryId = null; }
      return item;
    }
    this.queuedTurnIdentity = { userItemId: item.id, ...(clientMessageId ? { userClientMessageId: clientMessageId } : {}) };
    if (from) this.askers.push(from.name); this.schedule(); return item;
  }
  private drainFollowThroughMailbox(): void {
    if (this.closed) return;
    drainDelegatedFollowThroughMailbox({
      turnMailbox: this.turnMailbox,
      followThrough: this.followThrough,
      onSettled: (rec) => this.event({ kind: "wake", msg: `settled delegated follow-through (${rec.commitmentId ?? rec.entryId})`, data: { agent: rec.agentKey, noticeId: rec.noticeId, verdict: rec.verdict } }),
    });
  }
  private settleDelegatedFollowThrough(agentKey: string, emitted: Notice, opts: { verdict: NoticeVerdict; lastEventId?: string; hasSubstantiveOutcome: boolean; isQuotaPause: boolean; hasTold: boolean }): void {
    try {
      const { settled } = this.followThrough.recordStoppedOutcome(agentKey, opts);
      if (settled.length > 0 && opts.hasTold) {
        const summaryText = [emitted.body, emitted.details].filter(Boolean).join("\n");
        for (const commitment of settled) enqueueDelegatedFollowUp({ turnMailbox: this.turnMailbox, commitment, notice: emitted, summaryText });
        this.drainFollowThroughMailbox();
      }
    } catch (e) {
      this.event({ kind: "wake", level: "warn", msg: `delegated follow-through settle failed: ${(e as Error).message.slice(0, 160)}`, data: { agent: agentKey } });
    }
  }
  private drainMailbox(channel: MailboxChannel = "main"): boolean {
    this.drainFollowThroughMailbox();
    if (channel !== "main" || this.closed || this.queued || this.activeForegroundTurn || this.pendingMailboxEntryId) return false;
    const entry = this.turnMailbox.claimNext("main"); if (!entry) return false;
    if (entry.meta?.kind === "connector_ready_resume") {
      this.queuedTurnCancelled = false; this.pendingMailboxEntryId = entry.id; this.pendingResumeEntry = entry; this.schedule(); return true;
    }
    if (entry.meta?.internalSystemWake === true) { this.queuedTurnCancelled = false; this.pendingMailboxEntryId = entry.id; this.pendingInternalWakePrompt = entry.text; this.schedule(); return true; }
    this.dispatchUserChat(entry.text, entry.asker, entry.sourceDevice, entry.attachments, entry.id, entry.clientMessageId); return true;
  }

  // -------------------------------------------------------------------------
  // Talking
  // -------------------------------------------------------------------------

  /** Who typed the messages the next answer is for, for the log. */
  private askers: string[] = [];

  /** Preempts in-flight & queued background wake lookups so live voice/text turns never queue behind idle wakes. */
  private preemptBackgroundWakes(): void {
    this.wakeQueueMgr.cancelAll();
  }

  /**
   * Immediately interrupts the active foreground assistant turn (`answer()` or `askFromChannel()`).
   * Cascades cancellation to in-flight `acp.prompt` (`acp.cancel`) and `actionChain.run`
   * (`actionChain.cancel`), and aborts waiting on `cu.act`/`browser.act` WITHOUT calling `cu.stop`
   * so OpenCU's `stoppedPermanent` latch is never poisoned.
   */
  stopActiveTurn(reason: ForegroundStopReason = "user_stopped", target?: AssistantStopTarget): AssistantStopResponse {
    const active = this.activeForegroundTurn;
    const isHardStop = reason === "user_stopped" || reason === "thread_cleared" || reason === "server_shutdown";
    const resolved = resolveTargetedStop({ target, active, queued: this.queued, queuedIdentity: this.queuedTurnIdentity, items: this.items, ledger: this.sendLedger, nowMs: this.now(), cancelQueuedByClientId: (cid) => this.turnMailbox.cancelQueuedByClientMessageId(cid) });
    if (resolved.action === "return") return resolved.response;
    if (resolved.action === "cancel_queued") { this.queuedTurnCancelled = true; this.queuedTurnIdentity = null; if (isHardStop && this.busy && !active) this.setBusy(false); return { stopped: true, hadActiveTurn: false, matched: true }; }
    if (isHardStop && this.queued) { this.queuedTurnCancelled = true; this.queuedTurnIdentity = null; }
    if (isHardStop) { this.pendingInternalWakePrompt = null; this.pendingResumeEntry = null; this.askers = []; }
    if (isHardStop && this.pendingMailboxEntryId) { const id = this.pendingMailboxEntryId; this.pendingMailboxEntryId = null; this.turnMailbox.settleInFlight(id, reason); }
    if (!active) { if (isHardStop && this.busy) this.setBusy(false); return { stopped: false, hadActiveTurn: false }; }
    active.stopReason = reason;
    if (!active.controller.signal.aborted) active.controller.abort(reason);
    if (isHardStop) this.setBusy(false);
    this.event({ kind: "assistant.turn", level: "info", msg: `foreground turn ${active.kind}(${active.draftId}) interrupted (${reason})`, data: { reason, kind: active.kind, draftId: active.draftId } });
    return { stopped: true, hadActiveTurn: true, ...(target ? { matched: true } : {}) };
  }

  /**
   * Idempotently settles any persisted assistant drafts left stuck in a live streaming
   * or running-step state (e.g. after a Relay restart, OOM kill, or SIGKILL).
   */
  private healInterruptedStreamingItems(): number {
    let healedCount = 0;
    for (let i = 0; i < this.items.length; i += 1) {
      const item = this.items[i]!;
      const hasRunningStep =
        Array.isArray(item.traceSteps) && item.traceSteps.some((step) => step.status === "running");
      if (item.streaming !== true && item.thinkingStreaming !== true && !hasRunningStep) {
        continue;
      }
      const finalizedTraceSteps = item.traceSteps?.map((step) =>
        step.status === "running" ? { ...step, status: "done" as const } : step,
      );
      const settledText = item.text?.trim() ? item.text : SERVER_SHUTDOWN_INTERRUPTED_REPLY;
      const healed: AssistantItem = {
        ...item,
        text: settledText,
        ...(finalizedTraceSteps ? { traceSteps: finalizedTraceSteps } : {}),
        thinkingStreaming: false,
        streaming: false,
      };
      this.items[i] = healed;
      this.persist(healed);
      healedCount += 1;
    }
    return healedCount;
  }

  /** Cleanly settles an aborted foreground draft bubble so no viewer stays stuck in streaming state. */
  private finalizeAbortedForegroundDraft(
    draftId: string,
    reason: ForegroundStopReason,
    turnClearSeq?: number,
    signal?: AbortSignal,
  ): string {
    if (reason === "thread_cleared" || (turnClearSeq !== undefined && this.clearSeq !== turnClearSeq)) {
      return "";
    }
    const existing = this.items.find((x) => x.id === draftId);
    if (this.closed) {
      return existing?.text ?? "";
    }
    const finalizedTraceSteps = existing?.traceSteps?.map((step) =>
      step.status === "running" ? { ...step, status: "done" as const } : step,
    );
    if (reason === "server_shutdown") {
      if (!existing) return "";
      const settledText = existing.text?.trim() ? existing.text : SERVER_SHUTDOWN_INTERRUPTED_REPLY;
      this.put({
        ...existing,
        id: draftId,
        ts: existing.ts,
        role: "assistant",
        text: settledText,
        ...(finalizedTraceSteps ? { traceSteps: finalizedTraceSteps } : {}),
        thinkingStreaming: false,
        streaming: false,
        stopped: true,
        stopReason: reason,
        via: existing.via ?? "text",
      });
      return settledText;
    }
    if (reason === "user_steered") {
      if (!existing) return "";
      const settledText = existing.text?.trim() ? existing.text : "已按新指令切换处理。";
      this.put({
        ...existing,
        id: draftId,
        ts: existing.ts,
        role: "assistant",
        text: settledText,
        ...(finalizedTraceSteps ? { traceSteps: finalizedTraceSteps } : {}),
        thinkingStreaming: false,
        streaming: false,
        via: existing.via ?? "text",
      });
      return settledText;
    }
    const baseText = existing?.text?.trim() ? existing.text : "已停止当前回复。";
    const observedJobs = signal ? this.pluginRuntime?.observedJobs : undefined;
    const notice = signal && observedJobs ? observedJobs.formatSignalNotice(signal) : null;
    const stoppedText = notice && !baseText.includes(notice) ? `${baseText}\n${notice}` : baseText;
    this.put({
      ...(existing ?? {}),
      id: draftId,
      ts: existing?.ts ?? this.now(),
      role: "assistant",
      text: stoppedText,
      ...(finalizedTraceSteps ? { traceSteps: finalizedTraceSteps } : {}),
      thinkingStreaming: false,
      streaming: false,
      stopped: true,
      stopReason: reason,
      via: existing?.via ?? "text",
    });
    if (signal && observedJobs) {
      const unsub = observedJobs.subscribeSignal(signal, () => {
        const cur = this.items.find((x) => x.id === draftId);
        const late = observedJobs.formatSignalNotice(signal);
        if (!cur || !late || cur.text.includes(late) || this.closed) return;
        this.put({ ...cur, text: `${cur.text}\n${late}` });
        unsub();
      });
    }
    return stoppedText;
  }

  /** A typed (or image-attached) message: steers by default, or queues non-destructively in `"queue"` mode. */
  say(text: string, from?: Asker, sourceDevice?: AssistantSourceDevice, attachments?: AssistantItemAttachment[], opts?: { busyMode?: AssistantBusyMessageMode; saveHash?: string; channel?: string; clientMessageId?: string }): AssistantItem {
    const textCheck = validateAssistantUserText(text, { maxChars: MAILBOX_MAX_TEXT_CHARS, trim: false });
    if (!textCheck.ok) throw new MailboxError(400, textCheck.code, textCheck.message);
    const cidCheck = parseClientMessageId(opts?.clientMessageId);
    if (!cidCheck.ok) throw new MailboxError(400, "bad_request", cidCheck.message);
    const cleanText = textCheck.text, clientMessageId = cidCheck.value;
    const cleanAttachments = attachments?.length ? attachments.map((a) => ({ ...a })) : undefined;
    if (clientMessageId) {
      const existing = this.findUserItemByClientMessageId(clientMessageId);
      if (existing) return existing;
      if (this.sendLedger.consumeCancelled(clientMessageId, this.now())) {
        const stoppedItem = this.put({ ...buildUserChatItem(newId("u"), this.now(), cleanText, from, sourceDevice, cleanAttachments, clientMessageId), stopped: true });
        this.sendLedger.recordDelivered(clientMessageId, stoppedItem.id);
        if (!this.activeForegroundTurn && !this.queued && this.busy) this.setBusy(false);
        return stoppedItem;
      }
    }
    const ch = opts?.channel;
    if ((opts?.busyMode ?? this.busyMessageMode()) === "queue" && (this.activeForegroundTurn !== null || this.busy || this.queued || this.turnMailbox.isPaused(ch) || Boolean(opts?.saveHash) || (ch !== undefined && ch !== "main"))) {
      const enq = this.turnMailbox.enqueue({ channel: ch, text: cleanText, saveHash: opts?.saveHash ?? clientMessageId, clientMessageId, asker: from, sourceDevice, attachments: cleanAttachments });
      const pausedMain = enq.entry.channel === "main" && this.turnMailbox.isPaused("main");
      if (!enq.deduplicated && enq.entry.channel === "main" && !pausedMain && !this.busy && !this.activeForegroundTurn) this.drainMailbox("main");
      else if ((pausedMain || enq.entry.channel !== "main") && !this.busy && !this.activeForegroundTurn) this.host.toViewers({ type: "assistant_busy", busy: false });
      return createQueuedUserItem(enq.entry);
    }
    this.preemptBackgroundWakes();
    if (this.activeForegroundTurn) this.stopActiveTurn("user_steered");
    return this.dispatchUserChat(cleanText, from, sourceDevice, cleanAttachments, undefined, clientMessageId);
  }

  /**
   * High-concurrency channel ingress pipeline with 450ms same-conversation burst coalescing,
   * per-conversation serial lock, first-class origin metadata, autonomous-first 3-tier triage,
   * and cross-channel Ack-Stop.
   */
  async ingestChannelMessage(req: {
    text: string;
    origin: AssistantOrigin;
    senderRole?: "owner" | "external" | "system";
    isMentioned?: boolean;
    coalesceWindowMs?: number;
    flushImmediately?: boolean;
    bypassSideJudge?: boolean;
    priorPartitionContext?: BoundedChannelContext;
    phoneActive?: () => boolean;
    phoneConsultAllowed?: () => boolean;
    phoneSignal?:AbortSignal;
  }): Promise<{
    handled: boolean;
    suppressed: boolean;
    coalescedParts: number;
    triage: TriageAssessment;
    reply: string;
    ackedIncidents: string[];
    sideDecision?: SideInboundSourceDecision;
  }> {
    const cleanOrigin = sanitizeAssistantOrigin(req.origin) ?? {
      channel: normalizeOriginChannel(req.origin.channel),
      chatType: req.origin.chatType ?? "dm",
    };
    if (this.opts.getSocialPhone && cleanOrigin.channel === "app" && isPhoneConversationChannel(req.origin.channel)) {
      return {handled:false,suppressed:true,coalescedParts:1,reply:"",ackedIncidents:[],
        triage:classifyTriageEvent({text:req.text, origin:cleanOrigin})};
    }
    const urgencySignals = extractUrgencySignals(req.text, cleanOrigin);
    const enrichedOrigin: AssistantOrigin = {
      ...cleanOrigin,
      direction: "inbound",
      ...(urgencySignals.length > 0 ? { urgencySignals } : {}),
    };

    if (req.senderRole === "owner") {
      if (
        enrichedOrigin.channel === "wechat" ||
        enrichedOrigin.channel === "qq" ||
        enrichedOrigin.channel === "feishu" ||
        enrichedOrigin.channel === "wecom" ||
        enrichedOrigin.channel === "dingtalk" ||
        enrichedOrigin.channel === "tea"
      ) {
        this.ownerActivity.record({
          surface: enrichedOrigin.channel,
          kind: "im_message",
          label: channelDisplayLabel(enrichedOrigin.channel),
        });
      } else if (enrichedOrigin.channel === "app") {
        this.ownerActivity.record({
          surface: "desktop",
          kind: "chat_send",
          label: "助理对话",
        });
      }
    }

    const ackedIncidents =
      req.senderRole === "owner"
        ? this.outboundGateway.acknowledgeFromOwnerActivity({
            channel: enrichedOrigin.channel,
            actor: enrichedOrigin.sender,
            threadId: enrichedOrigin.threadId,
            text: req.text,
          })
        : [];

    const initialTriage = classifyTriageEvent({
      text: req.text,
      origin: enrichedOrigin,
      isMentioned: req.isMentioned,
      boundChannels: this.outboundGateway.availableChannels(),
    });

    // Tier 0 quiet group chatter (not mentioned, no urgency signals) -> silent autonomous drop, 0 disturbance.
    if (initialTriage.tier === 0 && initialTriage.suppressQuietly && enrichedOrigin.chatType === "group" && !req.isMentioned) {
      return {
        handled: false,
        suppressed: true,
        coalescedParts: 1,
        triage: initialTriage,
        reply: "",
        ackedIncidents,
      };
    }

    let recordedSideDecision: SideInboundSourceDecision | undefined;
    const batch = await this.channelCoalescer.enqueue(
      {
        text: req.text,
        origin: enrichedOrigin,
        coalesceWindowMs: req.coalesceWindowMs,
        flushImmediately: req.flushImmediately ?? initialTriage.tier === 2,
        handlerKey: "ingest_channel_message", partitionId: req.priorPartitionContext?.partitionId,
        senderRole: req.senderRole,
        isMentioned: req.isMentioned,
      },
      async (merged) => {
        const mergedSenderRole = merged.senderRole ?? req.senderRole;
        const mergedIsMentioned = merged.isMentioned ?? req.isMentioned;
        const mergedLayer0OwnerDm = mergedSenderRole === "owner" && merged.origin.chatType === "dm" && merged.origin.channel !== "tea";
        const mergedTriage = classifyTriageEvent({
          text: merged.text, origin: merged.origin, isMentioned: mergedIsMentioned, boundChannels: this.outboundGateway.availableChannels(),
        });
        const boundedCtx = req.priorPartitionContext ?? this.channelBoundary.prepareInboundContext({
          channel: merged.origin.channel, chatType: merged.origin.chatType, roomId: merged.origin.threadId,
          connectorId: merged.origin.connectorId, senderRole: mergedSenderRole, senderId: merged.origin.senderId,
          senderName: merged.origin.sender, excludeExternalMessageId: merged.origin.externalMessageId,
        });

        // Layer 1 (SideAssistant autonomous multi-source judge) for non-owner / group / Tea House / external sources.
        // Owner direct DMs (Layer 0) skip this step completely with <5ms overhead and go straight to Main Assistant.
        if (!mergedLayer0OwnerDm && !req.bypassSideJudge && this.sideSourceJudge) {
          const isExternalOrTea = mergedSenderRole !== "owner" || merged.origin.channel === "tea" || Boolean(this.opts.getSocialPhone);
          const atlas = isExternalOrTea ? null : this.buildCurrentSourceAtlas();
          const judgeDecision = await this.sideSourceJudge({
            text: merged.text, origin: merged.origin, senderRole: mergedSenderRole, isMentioned: mergedIsMentioned,
            ...(atlas ? { sourceAtlasSummary: atlas.promptBlock, ownerActivity: atlas.ownerActivity } : {}),
            boundChannels: this.outboundGateway.availableChannels(),
            partitionKey: boundedCtx.partitionKey, priorPartitionContext: boundedCtx,
          });
          if (judgeDecision) {
            recordedSideDecision = judgeDecision;
            if (judgeDecision.action === "ignore" || judgeDecision.action === "absorb") {
              if (judgeDecision.action === "absorb") {
                this.channelBoundary.recordTurn({
                  partitionKey: boundedCtx.partitionKey, role: "contact", text: merged.text,
                  senderName: merged.origin.sender, senderId: merged.origin.senderId,
                  externalMessageId: merged.origin.externalMessageId, createdAt: this.now(), absorbed: true,
                });
              }
              return "";
            }
            if (judgeDecision.action === "fast_reply" && judgeDecision.replyText) {
              const fastGate = this.channelBoundary.evaluateFastReply({
                replyText: judgeDecision.replyText, inboundText: merged.text, origin: merged.origin,
                senderRole: mergedSenderRole, isMentioned: mergedIsMentioned,
              });
              if (fastGate.allowed) {
                if (this.opts.getSocialPhone || req.priorPartitionContext) return cleanPhoneReply(judgeDecision.replyText, merged.origin);
                return merged.origin.channel === "tea"
                  ? redactTeaConsultSecrets(redactOutboundSecrets(judgeDecision.replyText))
                  : redactOutboundSecrets(judgeDecision.replyText);
              }
            }
          } else if (mergedTriage.tier === 0 && mergedTriage.suppressQuietly && mergedSenderRole !== "owner") {
            return "";
          }
        } else if (mergedTriage.tier === 0 && mergedTriage.suppressQuietly && mergedSenderRole !== "owner" && !(req.bypassSideJudge && mergedIsMentioned)) {
          return "";
        }

        const effectiveTriage: TriageAssessment =
          recordedSideDecision?.urgency === "urgent" && mergedTriage.tier < 2
            ? {
                ...mergedTriage, tier: 2, anchorStatus: "urgent", shouldInterruptOwner: true,
                shouldPreInvestigate: true, suppressQuietly: false,
                recommendedChannels: recordedSideDecision.recommendedChannels?.length
                  ? recordedSideDecision.recommendedChannels : mergedTriage.recommendedChannels,
              }
            : mergedTriage;

        const reply = await this.askFromChannel({
          channel: merged.origin.channelLabel || channelDisplayLabel(merged.origin.channel),
          ...(merged.origin.sender && !(mergedSenderRole === "owner" && merged.origin.chatType === "dm") ? { senderLabel: merged.origin.sender } : {}),
          text: merged.text, connectorId: merged.origin.connectorId, origin: merged.origin,
          triage: effectiveTriage, senderRole: mergedSenderRole, phoneActive: req.phoneActive, phoneConsultAllowed:req.phoneConsultAllowed, phoneSignal:req.phoneSignal,
          partitionBoundary: this.channelBoundary.toThreadScope(boundedCtx, { currentInbound: { text: merged.text, origin: merged.origin, createdAt: this.now() } }),
        });
        if (boundedCtx.authoritative) return reply; // Only the phone store can attest a delivery.
        this.channelBoundary.recordTurn({ partitionKey: boundedCtx.partitionKey, role: "contact", text: merged.text, senderName: merged.origin.sender, senderId: merged.origin.senderId, externalMessageId: merged.origin.externalMessageId, createdAt: this.now() });
        if (reply.trim()) this.channelBoundary.recordTurn({ partitionKey: boundedCtx.partitionKey, role: "assistant", text: reply, createdAt: this.now() });
        return reply;
      },
    );

    if (!batch || batch.coalescedFollower) {
      return {
        handled: false,
        suppressed: true,
        coalescedParts: batch?.parts ?? 0,
        triage: initialTriage,
        reply: "",
        ackedIncidents,
        ...(recordedSideDecision ? { sideDecision: recordedSideDecision } : {}),
      };
    }

    const finalTriage = classifyTriageEvent({
      text: batch.text,
      origin: batch.origin,
      isMentioned: batch.isMentioned ?? req.isMentioned,
      boundChannels: this.outboundGateway.availableChannels(),
    });

    return {
      handled: Boolean(batch.result),
      suppressed: !batch.result,
      coalescedParts: batch.parts,
      triage: finalTriage,
      reply: batch.result ?? "",
      ackedIncidents,
      ...(recordedSideDecision ? { sideDecision: recordedSideDecision } : {}),
    };
  }

  /**
   * Routes an inbound Tea House peer message/consultation as a first-class source through
   * the Layer 1 SideAssistant judge -> Layer 2 Main Assistant pipeline with strict privacy redaction.
   */
  async handleInboundTeaPeerMessage(req: {
    text: string;
    peerName: string;
    peerIdentityId?: string;
    roomId?: string;
    chatType?: "dm" | "group";
    consultId?: string;
    isMentioned?: boolean;
    flushImmediately?: boolean;
  }) {
    const safeInbound = redactTeaConsultSecrets(req.text);
    const res = await this.ingestChannelMessage({
      text: safeInbound,
      origin: {
        channel: "tea",
        chatType: req.chatType ?? "dm",
        sender: req.peerName,
        ...(req.peerIdentityId ? { senderId: req.peerIdentityId } : {}),
        ...(req.roomId ? { threadId: req.roomId } : {}),
        ...(req.consultId ? { externalMessageId: req.consultId } : {}),
        channelLabel: "伙伴",
        direction: "inbound",
      },
      senderRole: "external",
      isMentioned: req.isMentioned ?? true,
      flushImmediately: req.flushImmediately ?? true,
    });
    const safeReply = res.reply ? redactTeaConsultSecrets(redactOutboundSecrets(redactTeaConsultSecrets(res.reply))) : "";
    return {
      ...res,
      reply: safeReply,
    };
  }

  /**
   * Bidirectional IM channel turn (e.g. Feishu / Lark / WeChat / QQ): appends the user message to
   * the shared thread with first-class origin metadata so desktop & mobile stay in sync, serializes
   * on `this.chain`, and resolves with the final displayable reply text to send back to the originating IM chat.
   */
  async askFromChannel(req: {
    channel: string;
    senderLabel?: string;
    text: string;
    connectorId?: string;
    origin?: Partial<AssistantOrigin>;
    triage?: TriageAssessment;
    senderRole?: "owner" | "external" | "system";
    partitionBoundary?: ChannelPartitionThreadScope;
    phoneActive?: () => boolean;
    phoneConsultAllowed?: () => boolean;
    phoneSignal?:AbortSignal;
  }): Promise<string> {
    if (this.closed) return "";
    const clean = req.text.trim().slice(0, 4000);
    if (!clean) return "";
    const label = req.channel.trim() || "连接";
    const resolvedChannel = normalizeOriginChannel(req.origin?.channel ?? label);
    const isOwnerFeishuDm = req.senderRole === "owner" && (req.origin?.chatType ?? "dm") === "dm" && resolvedChannel === "feishu";
    if (!isOwnerFeishuDm && parseProjectRequest(clean)) return "涉及协作助理，请从已配对的应用直接操作。";
    if (this.opts.getSocialPhone && resolvedChannel === "app" && isPhoneConversationChannel(req.origin?.channel ?? label)) return "";
    const resolvedChatType = req.origin?.chatType ?? "dm";
    const isOwnerDm = req.senderRole === "owner" && resolvedChatType === "dm";
    const candidateSender = isOwnerDm ? undefined : (req.origin?.sender ?? req.senderLabel);
    const cleanSender =
      candidateSender && !isOpaqueProtocolSender(candidateSender) ? candidateSender.trim() : undefined;
    const cleanBody = stripRedundantChannelPrefix(clean, {
      channel: resolvedChannel,
      channelLabel: req.origin?.channelLabel ?? label,
    });
    const extractedSignals = extractUrgencySignals(
      cleanBody,
      req.origin ? { channel: resolvedChannel, chatType: resolvedChatType, ...req.origin } : undefined,
    );
    const turnOrigin: AssistantOrigin = sanitizeAssistantOrigin({
      ...req.origin,
      channel: resolvedChannel,
      chatType: resolvedChatType,
      sender: cleanSender,
      connectorId: req.origin?.connectorId ?? req.connectorId,
      channelLabel: req.origin?.channelLabel ?? label,
      direction: "inbound",
      ...(extractedSignals.length > 0 ? { urgencySignals: extractedSignals } : {}),
    }) ?? {
      channel: resolvedChannel,
      chatType: resolvedChatType,
      channelLabel: label,
      direction: "inbound",
    };
    if (isPhoneConversationChannel(resolvedChannel) && (this.opts.getSocialPhone || req.partitionBoundary?.boundedContext?.authoritative)) {
      const boundary = req.partitionBoundary ?? this.channelBoundary.toThreadScope(this.channelBoundary.prepareInboundContext({
        channel: resolvedChannel, connectorId: turnOrigin.connectorId, roomId: turnOrigin.threadId, senderId: turnOrigin.senderId,
        senderRole: req.senderRole, chatType: turnOrigin.chatType, excludeExternalMessageId: turnOrigin.externalMessageId,
      }), {currentInbound:{text:cleanBody, origin:turnOrigin}});
      const ctrl = new AbortController();
      const signal = req.phoneSignal ? AbortSignal.any([ctrl.signal,req.phoneSignal]) : ctrl.signal;
      this.phoneTurns.add(ctrl);
      try {
        if (req.phoneActive && !req.phoneActive()) return "";
        const { partitionId, turnId } = phoneTurnIdentity(boundary, turnOrigin);
        const authorized = () => !this.closed && !signal.aborted && req.phoneActive?.() !== false && !!req.phoneConsultAllowed?.();
        const team = authorized() && this.projectBots.collaboration.store.phoneTeam.contactsForMain().some(c => c.enabled)
          ? buildPhoneTeamTools(this.projectBots.collaboration, {
            assistantId:"main", source:"phone", partitionId, turnId, signal,
            authorized, originalText:cleanBody, forbiddenIds:[turnOrigin.connectorId,turnOrigin.senderId,turnOrigin.threadId,turnOrigin.externalMessageId].filter((s): s is string => !!s),
          }) : undefined;
        const llm = this.executionMode === "acp" && this.acpConfig?.harness
          ? this.createAcpLlmForSession("assistant:phone:" + partitionId, { permissionModeOverride:"ask", fallbackLlm:this.llm })
          : this.llm;
        if (!llm) throw new Error("phone_model_unavailable");
        const phoneCaps = isOwnerDm ? this.capabilities.createPhoneAdapter(resolveAssistantTurnAuthority({
          occasion: "text", origin: turnOrigin, senderRole: req.senderRole, userQuery: cleanBody,
          askFirst: this.confirmMode() === "always", isExternalPartition: false, items: this.items,
        })) : undefined;
        return await draftPhoneReply({
          assistantName:this.name, llm, origin:turnOrigin, boundary, partitionId, signal, team, capabilities: phoneCaps, maxTokens:TEXT_MAX_OUTPUT_TOKENS,
        });
      } catch (err) {
        if (signal.aborted || this.closed) return "";
        throw err;
      } finally { this.phoneTurns.delete(ctrl); }
    }
    this.preemptBackgroundWakes();
    const turnTriage =
      req.triage ??
      classifyTriageEvent({
        text: cleanBody,
        origin: turnOrigin,
        boundChannels: this.outboundGateway.availableChannels(),
      });
    if (req.senderRole === "owner") {
      if (
        turnOrigin.channel === "wechat" ||
        turnOrigin.channel === "qq" ||
        turnOrigin.channel === "feishu" ||
        turnOrigin.channel === "wecom" ||
        turnOrigin.channel === "dingtalk" ||
        turnOrigin.channel === "tea"
      ) {
        this.ownerActivity.record({
          surface: turnOrigin.channel,
          kind: "im_message",
          label: channelDisplayLabel(turnOrigin.channel),
        });
      }
      this.outboundGateway.acknowledgeFromOwnerActivity({
        channel: turnOrigin.channel,
        actor: turnOrigin.sender,
        threadId: turnOrigin.threadId,
        text: cleanBody,
      });
    }
    const queuedClearSeq = this.clearSeq;
    const runTurn = async (): Promise<string> => {
      if (this.closed || this.clearSeq !== queuedClearSeq) return "";
      const turnClearSeq = this.clearSeq;
      this.put({
        id: newId("u"), ts: this.now(), role: "user", text: cleanBody,
        via: "text", origin: turnOrigin, triageTier: turnTriage.tier,
      });
      const draftId = newId("a");
      const acpReady = this.executionMode === "acp" && Boolean(this.acpConfig?.harness);
      if (!this.llm && !acpReady) {
        const zeroStateAcp = await this.discoverZeroStateAcpConfig();
        if (this.clearSeq !== turnClearSeq) return "";
        if (!zeroStateAcp) {
          const errReply = formatAssistantErrorByCode("no_model_configured", { surface: "channel" });
          this.put({ id: draftId, ts: this.now(), role: "assistant", text: errReply, error: true, via: "text", origin: { ...turnOrigin, direction: "outbound_reply" } });
          return errReply;
        }
      }
      const controller = new AbortController();
      const turnHandle: NonNullable<typeof this.activeForegroundTurn> = {
        controller,
        kind: "channel",
        draftId,
      };
      this.activeForegroundTurn = turnHandle;
      this.setBusy(true, `${label}消息`);
      const t0 = Date.now();
      const turnMetrics: TurnMetrics = {
        startedAtMs: t0,
        firstTextAtMs: null,
      };
      const who = cleanSender ? `${label}:${cleanSender}` : label;
      const replyOrigin: AssistantOrigin = {
        ...turnOrigin,
        direction: "outbound_reply",
        ...(turnOrigin.channel === "wechat" ||
        turnOrigin.channel === "feishu" ||
        turnOrigin.channel === "qq" ||
        turnOrigin.channel === "wecom" ||
        turnOrigin.channel === "dingtalk"
          ? { deliveredChannels: [turnOrigin.channel] }
          : {}),
      };
      try {
        const bgReply = this.tryHandleBackgroundGoalRouting(cleanBody, who, draftId);
        if (bgReply !== null) {
          return bgReply;
        }
        const run = await this.run(this.messagesFromThread(undefined, req.partitionBoundary), {
          occasion: "text",
          reportBusy: true,
          signal: controller.signal,
          origin: turnOrigin,
          ownerDelivery: isOwnerDm ? ownerDeliveryIntent(cleanBody) : undefined,
          inboundText: cleanBody,
          ...(req.senderRole ? { senderRole: req.senderRole } : {}),
          triage: turnTriage,
          partitionBoundary: req.partitionBoundary,
          turnMetrics,
          draftItemId: draftId,
          sourceContext: {
            kind: "chat",
            excerpt: clip(oneLine(cleanBody), WAKE_SOURCE_EXCERPT_MAX_CHARS) || undefined,
            at: this.now(),
          },
          onDraft: (draftText, steps, meta) => {
            if (this.closed || controller.signal.aborted || this.clearSeq !== turnClearSeq) return;
            this.put({
              id: draftId,
              ts: this.now(),
              role: "assistant",
              text: draftText,
              steps,
              ...(meta?.thinking ? { thinking: meta.thinking } : {}),
              ...(meta?.thinkingStreaming !== undefined ? { thinkingStreaming: meta.thinkingStreaming } : {}),
              ...(meta?.traceSteps?.length ? { traceSteps: meta.traceSteps } : {}),
              ...(meta?.streaming !== undefined ? { streaming: meta.streaming } : {}),
              via: "text",
              origin: replyOrigin,
              triageTier: turnTriage.tier,
            }, true, meta?.persist !== false);
          },
        });
        if (this.closed || this.clearSeq !== turnClearSeq) return "";
        if (controller.signal.aborted) {
          return this.finalizeAbortedForegroundDraft(draftId, turnHandle.stopReason ?? "user_stopped", turnClearSeq, controller.signal);
        }
        const quietDisp = resolveQuietTurnDisposition(run.text, {
          occasion: "text",
          hasActions: run.hadActions,
          hasAttachments: Boolean(run.attachments?.length),
        });
        if (quietDisp.quiet) {
          this.retractDraftIfPresent(draftId);
          this.event({
            kind: "assistant.turn",
            msg: `channel(${who}) quiet exit (${quietDisp.reason})`,
            data: { occasion: "text", from: who, quietReason: quietDisp.reason },
          });
          return "";
        }
        const said = ((s) => this.pluginRuntime ? this.pluginRuntime.appendTurnReplyNotices(s, controller.signal) : s)(filterTalk(run.text));
        if (!said) throw new Error("model returned no displayable answer");
        this.put({
          id: draftId,
          ts: this.now(),
          role: "assistant",
          text: said,
          steps: run.steps,
          ...(run.attachments?.length ? { attachments: run.attachments } : {}),
          ...(run.thinking ? { thinking: run.thinking } : {}),
          thinkingStreaming: false,
          ...(run.traceSteps.length ? { traceSteps: run.traceSteps } : {}),
          streaming: false,
          via: "text",
          origin: replyOrigin,
          triageTier: turnTriage.tier,
        });
        this.recordTurnMemoryUtilization(said, run.tools, run.memoryContext);
        const totalMs = Math.max(0, Date.now() - t0);
        this.event(textTurnEvent(who, totalMs, run, { asked: clean, said }, { label: `channel(${who})`, occasion: "external_im" }));
        scheduleReplyTelemetry("external_im", clean, said, run, () => this.closed, e => this.event(e));
        // Channel turns are not authenticated app-owner evidence, including mirrored DMs.
        return said;
      } catch (e) {
        if (this.closed || this.clearSeq !== turnClearSeq) return "";
        if (controller.signal.aborted) {
          return this.finalizeAbortedForegroundDraft(draftId, turnHandle.stopReason ?? "user_stopped", turnClearSeq, controller.signal);
        }
        const totalMs = Math.max(0, Date.now() - t0);
        const ttftMs = turnMetrics.firstTextAtMs !== null ? Math.max(0, turnMetrics.firstTextAtMs - t0) : null;
        this.event(failedTurnEvent({ label: `channel(${who}) failed`, level: "error", occasion: "external_im", totalMs, ttftMs, errorCode: classifyTurnErrorCode(e), askedChars: Array.from(clean).length, configuredEffort: turnMetrics.configuredEffort, effectiveEffort: turnMetrics.effectiveEffort }));
        const failReply = e instanceof AcpRouteFailure ? e.message : formatUserFacingAssistantError(e, {
          executionMode: this.executionMode,
          harness: this.acpConfig?.harness,
        });
        this.put({
          id: draftId,
          ts: this.now(),
          role: "assistant",
          text: failReply,
          thinkingStreaming: false,
          streaming: false,
          error: true,
          via: "text",
        });
        return failReply;
      } finally {
        if (this.activeForegroundTurn === turnHandle) {
          this.activeForegroundTurn = null;
          const steeredIntoQueuedNext = turnHandle.stopReason === "user_steered" && this.queued;
          if (!steeredIntoQueuedNext && this.busy) {
            this.setBusy(false);
          }
        }
      }
    };
    const next = this.chain.catch(() => undefined).then(runTurn);
    this.chain = next.then(() => undefined, () => undefined);
    return next;
  }

  /** Transcript lines from a voice call join the same thread. */
  voiceLine(role: "user" | "assistant", text: string, key?: string, ts?: number, sourceDevice?: AssistantSourceDevice): void {
    const clean = text.trim();
    if (!clean) return;
    const id = key ? `v-${role}-${key}` : newId(role === "user" ? "u" : "a");
    const old = this.items.find((x) => x.id === id);
    const itemTs = old?.ts ?? (typeof ts === "number" && Number.isFinite(ts) ? ts : this.now());
    const resolvedSource = role === "user" ? (sourceDevice ?? old?.sourceDevice) : undefined;
    this.put({
      id,
      ts: itemTs,
      role,
      text: clean.slice(0, 4000),
      via: "voice",
      ...(resolvedSource ? { sourceDevice: resolvedSource } : {}),
    });
    if (role === "user") {
      this.event({ kind: "live.heard", msg: clip(oneLine(clean), 200) });
      if (!old) {
        this.sideHook?.({
          sourceKind: "voice_call",
          speaker: "owner",
          userText: clean,
          dedupKey: `voice:${id}`,
        });
      }
    } else if (!old) {
      this.checkVoiceClaim(clean);
      const owner = this.items.findLast(item => item.role === "user");
      if (owner?.via === "voice") this.memoryDistiller.owner(owner, this.projectBots.store.getActiveProjectId() ?? undefined);
    }
  }

  /**
   * The voice model speaks on its own between tasks. A line that says a message
   * went out (or that someone answered) while nothing was sent lately cannot be
   * taken back, but it is recorded so the log shows where the story went wrong.
   */
  private checkVoiceClaim(text: string): void {
    if (!claimsDelivery(text)) return;
    const since = this.now() - 3 * 60_000;
    const sent = this.items.some((x) => x.action && x.action.createdAt >= since && x.action.state === "done" && ["send", "keys", "create", "resume"].includes(x.action.kind));
    if (sent) return;
    const pending = this.items.some((x) => x.action && x.action.createdAt >= since && x.action.state === "pending");
    this.event({
      kind: "guard.voice",
      level: "warn",
      msg: `voice said it was delivered or answered, but ${pending ? "the action is still waiting for confirmation" : "nothing was sent in the last 3 minutes"}: ${clip(oneLine(text), 160)}`,
    });
  }

  /** Runs one answer after whatever is running; several quick messages share one answer. */
  private schedule(): void {
    if (this.queued) return;
    this.queued = true;
    this.chain = this.chain
      .then(async () => {
        this.queued = false;
        if (this.queuedTurnCancelled) {
          this.queuedTurnCancelled = false; this.pendingInternalWakePrompt = null; this.pendingResumeEntry = null; this.askers = [];
          if (this.pendingMailboxEntryId) { const id = this.pendingMailboxEntryId; this.pendingMailboxEntryId = null; this.turnMailbox.settleInFlight(id, "user_stopped"); }
          return;
        }
        await this.answer();
      })
      .catch((e) => this.host.log(`assistant: ${(e as Error).message}`));
  }

  private zeroStateAcpCache?: { at: number; config: AssistantAcpConfig | null; device?: Device };

  private async discoverZeroStateAcpConfig(): Promise<AssistantAcpConfig | null> {
    const now = this.now();
    const previous = this.zeroStateAcpCache;
    if (previous?.config && previous.device && sameAcpOwner(this.host, previous.device) &&
        Math.abs(now - previous.at) < ACP_ZERO_STATE_CACHE_TTL_MS) return previous.config;
    const found = await discoverAcpDefault(this.host);
    const config = found?.config ?? null;
    this.zeroStateAcpCache = { at: now, config, device: found?.device };
    return config;
  }

  private async answer(): Promise<void> {
    const mailboxEntryId = this.pendingMailboxEntryId;
    const internalWakePrompt = this.pendingInternalWakePrompt;
    this.pendingMailboxEntryId = null;
    this.pendingInternalWakePrompt = null;
    if (this.closed) { this.turnMailbox.settleInFlight(mailboxEntryId, "server_shutdown"); return; }
    const turnClearSeq = this.clearSeq;
    const draftId = newId("a");
    const acpReady = this.executionMode === "acp" && Boolean(this.acpConfig?.harness);
    const project = !internalWakePrompt && !this.pendingResumeEntry ? projectChatRequest(this.projectBots, this.items) : undefined;
    if (!this.llm && !acpReady && !project) {
      const discoveredAcp = await this.discoverZeroStateAcpConfig();
      if (this.clearSeq !== turnClearSeq) { this.turnMailbox.settleInFlight(mailboxEntryId, "thread_cleared"); return; }
      if (!discoveredAcp) {
        this.turnMailbox.settleInFlight(mailboxEntryId);
        this.put({
          id: draftId,
          ts: this.now(),
          role: "assistant",
          text: formatAssistantErrorByCode("no_model_configured", { surface: "app" }),
          error: true,
        });
        return;
      }
    }
    const controller = new AbortController();
    const latestUserForTurn = [...this.items].reverse().find((i) => i.role === "user");
    const turnHandle: NonNullable<typeof this.activeForegroundTurn> = { controller, kind: "chat", draftId, ...(latestUserForTurn ? { userItemId: latestUserForTurn.id, ...(latestUserForTurn.clientMessageId ? { userClientMessageId: latestUserForTurn.clientMessageId } : {}) } : {}) };
    this.queuedTurnIdentity = null; this.activeForegroundTurn = turnHandle;
    const slotLease = await this.turnSlots.acquire({ channel: "main", priority: "foreground", label: "chat", signal: controller.signal }).catch(() => null);
    if (this.closed || controller.signal.aborted || this.clearSeq !== turnClearSeq) {
      slotLease?.release();
      this.turnMailbox.settleInFlight(mailboxEntryId, turnHandle.stopReason);
      if (this.activeForegroundTurn === turnHandle) this.activeForegroundTurn = null;
      return;
    }
    this.setBusy(true, "在想");
    const t0 = Date.now();
    const turnMetrics: TurnMetrics = {
      startedAtMs: t0,
      firstTextAtMs: null,
    };
    const resumeEntry = this.pendingResumeEntry;
    this.pendingResumeEntry = null;
    const isSyntheticWake = Boolean(resumeEntry || internalWakePrompt);
    const memoryProject = isSyntheticWake ? undefined : this.projectBots.store.getActiveProjectId() ?? undefined;
    const who = internalWakePrompt ? "system_wake" : ([...new Set(this.askers.splice(0))].join(",") || (resumeEntry ? "connector_ready" : "app"));
    const latestUser = [...this.items].reverse().find((i) => i.role === "user");
    const asked = internalWakePrompt ?? (resumeEntry?.text?.trim() || latestUser?.text?.trim() || (latestUser?.attachments?.length ? `[附带 ${latestUser.attachments.length} 张图片]` : ""));
    const turnSourceDevice = internalWakePrompt ? undefined : latestUser?.sourceDevice;
    const current = () => !this.closed && !controller.signal.aborted && this.clearSeq === turnClearSeq &&
      this.activeForegroundTurn === turnHandle && this.items.findLast(item => item.role === "user") === latestUser;
    const pluginChat = !isSyntheticWake && !mailboxEntryId ? takePluginChat(latestUser, controller.signal, current) : undefined;
    let image: ImageChatTurn | undefined;
    try {
      if (project) {
        if (project.item !== latestUser) return;
        const result = await runProjectChat({ runtime: this.projectBots, host: this.host,
          current: () => !mailboxEntryId && current(), reviewRequired: () => this.confirmMode() === "always" }, project);
        if (!current()) return;
        this.put({ id: draftId, ts: this.now(), role: "assistant", text: result.text, via: "text", traceSteps: result.traceSteps });
        this.event({ kind: "assistant.tool", msg: result.tool + ": " + result.outcome, data: { outcome: result.outcome, ms: Date.now() - t0 } });
        return;
      }
      const decision = !isSyntheticWake ? takeImageChat(this.items, latestUser, draftId, this.attachments, controller.signal, current) : undefined;
      if (decision && "text" in decision) {
        if (current()) this.put({ id: draftId, ts: this.now(), role: "assistant", via: "text", ...decision });
        return;
      }
      image = decision;
      const bgReply = isSyntheticWake || image ? null : this.tryHandleBackgroundGoalRouting(asked, who, draftId, turnSourceDevice);
      if (bgReply !== null) return;
      const runMessages = image ? [{ role: "user" as const, content: image.prompt }] : internalWakePrompt
        ? [...this.messagesFromThread(), { role: "user" as const, content: `[系统事件唤醒]\n${internalWakePrompt}` }]
        : resumeEntry
          ? [...this.messagesFromThread(), { role: "user" as const, content: resumeEntry.text }]
          : this.messagesFromThread();
      const run = await this.run(runMessages, {
        occasion: "text",
        appUserId: !isSyntheticWake && !image && !pluginChat?.intent ? latestUser?.id : undefined,
        pluginChat, image,
        ownerDelivery: !isSyntheticWake && latestUser?.origin?.channel === "app" &&
          latestUser.origin.direction === "inbound" && latestUser.origin.chatType === "dm" ? ownerDeliveryIntent(asked) : undefined,
        reportBusy: true,
        draftItemId: draftId,
        signal: controller.signal,
        turnMetrics,
        ...(turnSourceDevice ? { sourceDevice: turnSourceDevice } : {}),
        sourceContext: {
          kind: "chat",
          excerpt: clip(oneLine(asked), WAKE_SOURCE_EXCERPT_MAX_CHARS) || undefined,
          at: this.now(),
        },
        onDraft: (image || pluginChat?.intent) ? undefined : (text, steps, meta) => {
          if (this.closed || controller.signal.aborted || this.clearSeq !== turnClearSeq) return;
          this.put({
            id: draftId,
            ts: this.now(),
            role: "assistant",
            text,
            steps,
            ...(meta?.thinking ? { thinking: meta.thinking } : {}),
            ...(meta?.thinkingStreaming !== undefined ? { thinkingStreaming: meta.thinkingStreaming } : {}),
            ...(meta?.traceSteps?.length ? { traceSteps: meta.traceSteps } : {}),
            ...(meta?.streaming !== undefined ? { streaming: meta.streaming } : {}),
            via: "text",
          }, true, meta?.persist !== false);
        },
      });
      if (this.closed || this.clearSeq !== turnClearSeq) return;
      if (controller.signal.aborted) {
        this.finalizeAbortedForegroundDraft(draftId, turnHandle.stopReason ?? "user_stopped", turnClearSeq, controller.signal);
        return;
      }
      const quietDisp = resolveQuietTurnDisposition(run.text, {
        occasion: "text",
        hasActions: run.hadActions,
        hasAttachments: Boolean(run.attachments?.length),
      });
      if (quietDisp.quiet) {
        this.retractDraftIfPresent(draftId);
        this.event({
          kind: "assistant.turn",
          msg: `text from ${who} quiet exit (${quietDisp.reason})`,
          data: { occasion: "text", from: who, quietReason: quietDisp.reason },
        });
        return;
      }
      const said = ((s) => this.pluginRuntime ? this.pluginRuntime.appendTurnReplyNotices(s, controller.signal) : s)(filterTalk(run.text));
      if (!said) throw new Error("model returned no displayable answer");
      const delivered = this.put({
        id: draftId,
        ts: this.now(),
        role: "assistant",
        text: said,
        steps: run.steps,
        ...(pluginChat?.receipt?.setupCard ? { setupCard: pluginChat.receipt.setupCard } : {}),
        ...(run.attachments?.length ? { attachments: run.attachments } : {}),
        ...(run.thinking ? { thinking: run.thinking } : {}),
        thinkingStreaming: false,
        ...(run.traceSteps.length ? { traceSteps: run.traceSteps } : {}),
        streaming: false,
        via: "text",
      });
      image?.noteDelivered(delivered);
      this.recordTurnMemoryUtilization(said, run.tools, run.memoryContext, !isSyntheticWake && !image && isOwnerMemoryItem(latestUser));
      this.event(textTurnEvent(who, Math.max(0, Date.now() - t0), run, image ? undefined : { asked, said }));
      scheduleReplyTelemetry("text", asked, said, run, () => this.closed, e => this.event(e));
      if (!isSyntheticWake && !image && isOwnerMemoryItem(latestUser)) {
        this.memoryDistiller.owner(latestUser, memoryProject);
        this.sideHook?.({
          sourceKind: "user_chat", speaker: "owner", userText: latestUser.text, alreadySurfaced: true,
          dedupKey: `chat:${draftId}`, toolNames: run.tools, sourceSpaceName: memoryProject,
        });
      }
    } catch (e) {
      if (this.closed || this.clearSeq !== turnClearSeq) return;
      if (controller.signal.aborted) {
        this.finalizeAbortedForegroundDraft(draftId, turnHandle.stopReason ?? "user_stopped", turnClearSeq, controller.signal);
        return;
      }
      const totalMs = Math.max(0, Date.now() - t0);
      const ttftMs = turnMetrics.firstTextAtMs !== null ? Math.max(0, turnMetrics.firstTextAtMs - t0) : null;
      this.event(failedTurnEvent({ label: image ? "image request failed" : `text from ${who} failed`, level: "error", occasion: "text", totalMs, ttftMs, errorCode: classifyTurnErrorCode(e), ...(image ? {} : { askedChars: Array.from(asked).length }), configuredEffort: turnMetrics.configuredEffort, effectiveEffort: turnMetrics.effectiveEffort }));
      this.put({
        id: draftId,
        ts: this.now(),
        role: "assistant",
        text: image ? "这次图片请求未完成，请检查服务设置。" : e instanceof AcpRouteFailure ? e.message : formatUserFacingAssistantError(e, {
          executionMode: this.executionMode,
          harness: this.acpConfig?.harness,
        }),
        thinkingStreaming: false,
        streaming: false,
        error: true,
      });
    } finally {
      slotLease?.release();
      this.turnMailbox.settleInFlight(mailboxEntryId, turnHandle.stopReason);
      if (this.activeForegroundTurn === turnHandle) {
        this.activeForegroundTurn = null;
        if (!(turnHandle.stopReason === "user_steered" && this.queued) && this.busy) this.setBusy(false);
      }
      if (!this.closed && !this.queued && !this.activeForegroundTurn && turnHandle.stopReason !== "thread_cleared" && this.clearSeq === turnClearSeq && !this.turnMailbox.isPaused("main")) this.drainMailbox("main");
    }
  }

  /**
   * Shared routing for explicit background-goal stop and detached background-goal launch requests,
   * applied consistently across app chat (`answer`) and external IM channels (`askFromChannel`).
   */
  private tryHandleBackgroundGoalRouting(
    asked: string,
    who: string,
    draftId: string,
    sourceDevice?: AssistantSourceDevice,
  ): string | null {
    if (isBackgroundGoalStopRequest(asked) && this.activeGoals.size > 0) {
      const stopped = this.stopBackgroundGoal();
      const summary = stopped.map((g) => `「${clip(oneLine(g.objective), 36)}」（已跑 ${g.round} 轮）`).join("；");
      const reply = `已立即停止 ${stopped.length} 个后台长程任务：${summary}。`;
      this.put({
        id: draftId,
        ts: this.now(),
        role: "assistant",
        text: reply,
        via: "text",
      });
      return reply;
    }
    const bgParsed = parseBackgroundGoalRequest(asked);
    if (bgParsed.background && bgParsed.goal.active) {
      const launched = this.launchBackgroundGoal(asked, who, bgParsed.goal, sourceDevice);
      const shortTitle = clip(oneLine(bgParsed.goal.objective), 36);
      const reply = launched.ok
        ? `已在后台启动长程任务「${shortTitle}」（${launched.snapshot.id}）。\n你可以继续和我正常聊天或切去其他窗口，我会在后台持续推进并在关键节点汇报；如遇登录或验证码会自动暂停叫你。随时说「查看后台任务」或「停止后台任务」即可控制。`
        : launched.reason;
      this.put({
        id: draftId,
        ts: this.now(),
        role: "assistant",
        text: reply,
        via: "text",
      });
      return reply;
    }
    return null;
  }

  /**
   * Launches a detached background long-horizon goal outside `this.chain`, keeping foreground chat
   * responsive in parallel while streaming progress milestones and end-to-end telemetry.
   */
  private launchBackgroundGoal(
    asked: string,
    who: string,
    goalReq: GoalModeRequest,
    sourceDevice?: AssistantSourceDevice,
  ): { ok: true; snapshot: BackgroundGoalSnapshot } | { ok: false; reason: string } {
    if (this.activeGoals.size >= MAX_CONCURRENT_BACKGROUND_GOALS) {
      const running = [...this.activeGoals.values()].map((e) => e.snapshot.id).join("、");
      return {
        ok: false,
        reason: `当前已有 ${this.activeGoals.size} 个后台长程任务在运行（${running}），请先说「停止后台任务」再启动新任务。`,
      };
    }
    const goalId = `goal_${newId("g")}`;
    const traceId = `tr_${newId("t")}`;
    const startedAt = this.now();
    const abort = new AbortController();
    const snapshot: BackgroundGoalSnapshot = {
      id: goalId,
      traceId,
      objective: goalReq.objective,
      phase: "active",
      round: 0,
      maxRounds: GOAL_MODE_MAX_ROUNDS,
      lastStep: "已启动后台长程执行",
      startedAt,
      updatedAt: startedAt,
    };
    const entry = { snapshot, abort, steering: [] as string[] };
    this.activeGoals.set(goalId, entry);
    const shortTitle = clip(oneLine(goalReq.objective), 36);
    const seedMessages = this.messagesFromThread();
    let lastHeartbeatRound = 0;
    let handoffBubbleEmitted = false;

    this.event({
      kind: "goal.lifecycle",
      level: "info",
      msg: `background goal launched (${goalId}): ${clip(oneLine(goalReq.objective), 120)}`,
      data: { traceId, goalId, from: who, phase: "active", maxRounds: GOAL_MODE_MAX_ROUNDS },
    });

    void (async () => {
      const t0 = Date.now();
      try {
        const result = await this.run(seedMessages, {
          occasion: "goal_background",
          reportBusy: false,
          signal: abort.signal,
          goalId,
          explicitTraceId: traceId,
          forceGoal: goalReq,
          ...(sourceDevice ? { sourceDevice } : {}),
          sourceContext: {
            kind: "chat",
            excerpt: clip(oneLine(asked), WAKE_SOURCE_EXCERPT_MAX_CHARS) || undefined,
            at: this.now(),
          },
          drainSteering: () => entry.steering.splice(0),
          onGoalProgress: (prog) => {
            if (abort.signal.aborted || !this.activeGoals.has(goalId)) return;
            snapshot.round = prog.round;
            snapshot.phase = prog.phase;
            snapshot.lastStep = prog.lastStep;
            snapshot.updatedAt = this.now();
            // Emit structured progress telemetry without spamming main chat with 4-turn raw ID heartbeats.
            if (prog.handoffPending || (prog.round > 0 && prog.round - lastHeartbeatRound >= GOAL_PROGRESS_HEARTBEAT_ROUNDS)) {
              lastHeartbeatRound = prog.round;
              this.event(buildQuietGoalProgressEvent({ goalId, traceId, ...prog }));
            }
            if (prog.handoffPending && !handoffBubbleEmitted) {
              handoffBubbleEmitted = true;
              this.put({
                id: newId("a"),
                ts: this.now(),
                role: "assistant",
                text: `后台任务「${shortTitle}」（${goalId}）已暂停，需要你协助一下：${prog.lastStep}`,
                via: "text",
              });
            }
          },
        });
        if (!this.activeGoals.has(goalId) || abort.signal.aborted) return;
        const finalPhase: BackgroundGoalSnapshot["phase"] =
          result.handoffPending || result.goalPhase === "resting"
            ? "resting"
            : result.goalPhase === "blocked"
              ? "blocked"
              : "completed";
        const defaultSummary =
          finalPhase === "resting"
            ? "后台长程任务已暂停，等待你协助完成登录或人工验证。"
            : finalPhase === "blocked"
              ? "后台长程任务遇到阻塞或达到守护上限，已暂停等待处理。"
              : "后台长程任务已完成。";
        const said = filterTalk(result.text) || defaultSummary;
        snapshot.phase = finalPhase;
        snapshot.endedAt = this.now();
        snapshot.updatedAt = snapshot.endedAt;
        snapshot.summary = clip(oneLine(said), 240);
        this.activeGoals.delete(goalId);
        this.rememberFinishedGoal(snapshot);
        const statusLabel =
          finalPhase === "resting"
            ? "已暂停等待你协助"
            : finalPhase === "blocked"
              ? "已阻塞暂停"
              : "已完成";
        if (!(finalPhase === "resting" && handoffBubbleEmitted)) {
          this.put({
            id: newId("a"),
            ts: this.now(),
            role: "assistant",
            text: `后台任务「${shortTitle}」（${goalId}）${statusLabel}（共 ${result.steps.length} 步）：\n${said}`,
            steps: result.steps,
            via: "text",
          });
        }
        this.event({
          kind: "goal.lifecycle",
          level: finalPhase === "completed" ? "info" : "warn",
          msg: `background goal ${finalPhase} (${goalId}) in ${Date.now() - t0}ms`,
          data: {
            traceId,
            goalId,
            phase: finalPhase,
            handoffPending: result.handoffPending,
            round: snapshot.round,
            steps: result.steps.length,
            ms: Date.now() - t0,
          },
        });
      } catch (err) {
        if (!this.activeGoals.has(goalId) || abort.signal.aborted) return;
        const errMsg = err instanceof Error ? err.message : String(err);
        snapshot.phase = "failed";
        snapshot.endedAt = this.now();
        snapshot.updatedAt = snapshot.endedAt;
        snapshot.summary = clip(oneLine(errMsg), 200);
        this.activeGoals.delete(goalId);
        this.rememberFinishedGoal(snapshot);
        this.event({
          kind: "goal.lifecycle",
          level: "warn",
          msg: `background goal failed (${goalId}) after ${Date.now() - t0}ms: ${clip(oneLine(errMsg), 180)}`,
          data: { traceId, goalId, phase: "failed", round: snapshot.round, ms: Date.now() - t0 },
        });
        this.put({
          id: newId("a"),
          ts: this.now(),
          role: "assistant",
          text: `后台任务「${shortTitle}」中断：${formatUserFacingAssistantError(err)}`,
          error: true,
          via: "text",
        });
      }
    })();

    return { ok: true, snapshot: { ...snapshot } };
  }

  /**
   * Work handed over by the voice call. The backend writes the line; the voice
   * says it as it is (4.2): `say` is spoken, `keep` is for follow-up questions.
   */
  async delegate(
    objective: string,
    context: Array<{ role: string; content: string }>,
    signal: AbortSignal,
    sourceDevice?: AssistantSourceDevice,
  ): Promise<Script> {
    if (!this.llm && !(this.executionMode === "acp" && this.acpConfig?.harness)) {
      return { say: formatAssistantErrorByCode("no_model_configured", { surface: "voice" }), keep: "" };
    }
    this.preemptBackgroundWakes();
    const task = async (): Promise<Script> => {
      if (signal.aborted) return { say: "", keep: "" };
      const messages = this.messagesFromThread(VOICE_CONTEXT_ITEMS);
      pushUser(messages, delegateAsk(this.name, objective, context));
      const turnSourceDevice = sourceDevice ?? [...this.items].reverse().find((i) => i.role === "user")?.sourceDevice;
      this.setBusy(true, "语音任务");
      const t0 = Date.now();
      const turnMetrics: TurnMetrics = {
        startedAtMs: t0,
        firstTextAtMs: null,
      };
      const mergedAc = new AbortController();
      const onCallerAbort = () => mergedAc.abort();
      signal.addEventListener("abort", onCallerAbort, { once: true });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        mergedAc.abort();
      }, 22_000);
      try {
        const run = await this.run(messages, {
          occasion: "call",
          reportBusy: false,
          turnMetrics,
          ...(turnSourceDevice ? { sourceDevice: turnSourceDevice } : {}),
          sourceContext: {
            kind: "voice",
            excerpt: clip(oneLine(objective), WAKE_SOURCE_EXCERPT_MAX_CHARS) || undefined,
            at: this.now(),
          },
          signal: mergedAc.signal,
        });
        let script = splitScript(run.text || "好了。");
        // Notes are what the voice answers follow-up questions from: without them it can only ask again.
        if (!script.keep.trim() && run.notes.length) script = { ...script, keep: clip(run.notes.slice(-4).join("\n"), MAX_KEEP) };
        const totalMs = Math.max(0, Date.now() - t0);
        // 4.11: how long, and how much the voice was given to say (metadata only, no raw prose).
        this.event(textTurnEvent("voice", totalMs, run, { asked: objective, said: script.say }, { label: "call task", occasion: "call", extraCounts: { sayChars: Array.from(script.say).length, keepChars: Array.from(script.keep).length } }));
        return script;
      } catch (e) {
        const totalMs = Math.max(0, Date.now() - t0);
        const ttftMs = turnMetrics.firstTextAtMs !== null ? Math.max(0, turnMetrics.firstTextAtMs - t0) : null;
        if (timedOut && !signal.aborted) {
          this.event(failedTurnEvent({ label: "call task timed out", level: "warn", occasion: "call", totalMs, ttftMs, errorCode: "timeout", askedChars: Array.from(objective).length, configuredEffort: turnMetrics.configuredEffort, effectiveEffort: turnMetrics.effectiveEffort }));
          return { say: "后台这会儿响应有点慢，你稍后再问我一次吧。", keep: "" };
        }
        if (!signal.aborted) {
          this.event(failedTurnEvent({ label: "call task failed", level: "error", occasion: "call", totalMs, ttftMs, errorCode: classifyTurnErrorCode(e), askedChars: Array.from(objective).length, configuredEffort: turnMetrics.configuredEffort, effectiveEffort: turnMetrics.effectiveEffort }));
        }
        throw e;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", onCallerAbort);
        this.setBusy(false);
      }
    };
    const p = this.chain.then(task, task);
    this.chain = p.catch(() => undefined);
    return p;
  }

  private messagesFromThread(explicitLimit?: number, partitionBoundary?: ChannelPartitionThreadScope): Msg[] {
    return buildMessagesFromThread({
      freshItems: this.fresh(), explicitLimit, handoffCheckpoint: this.handoffCheckpoint ?? undefined,
      attachments: this.attachments, agents: this.host.agents(), handleOf: (a) => this.handleOf(a),
      ...(partitionBoundary ? { partitionBoundary } : {}),
    });
  }

  private async run(
    messages: Msg[],
    opts: {
      occasion: Occasion;
      appUserId?: string;
      pluginChat?: PluginChatTurn;
      image?: ImageChatTurn;
      outreach?: WakeOutreach;
      ownerDelivery?: OwnerDeliveryIntent;
      inboundText?: string;
      senderRole?: "owner" | "external" | "system";
      /** Only foreground interactive chat (`answer`) broadcasts chat-box busy status. */
      reportBusy?: boolean;
      /** Verified sender-device metadata for this turn (injected ONLY into model/ACP prompt context). */
      sourceDevice?: AssistantSourceDevice;
      /** Structured provenance automatically stamped onto memories saved in this run. */
      sourceContext?: AssistantMemorySource;
      signal?: AbortSignal;
      onDraft?: (
        text: string,
        steps: string[],
        meta?: {
          thinking?: string;
          thinkingStreaming?: boolean;
          traceSteps?: AssistantTraceStep[];
          streaming?: boolean;
          persist?: boolean;
        },
      ) => void;
      /** Only these tools exist for this run (a wake-up only reads). */
      allow?: Set<string>;
      maxRounds?: number;
      /** Optional explicit goal ID when launched by the background Goal Runner. */
      goalId?: string;
      /** Optional explicit trace ID for end-to-end correlation across Relay → Hostd → Desktop. */
      explicitTraceId?: string;
      /** Optional pre-parsed GoalModeRequest (e.g. from background goal launcher). */
      forceGoal?: GoalModeRequest;
      /** Optional callback draining live user steering instructions between rounds. */
      drainSteering?: () => string[];
      /** Optional progress callback for detached background goal heartbeats. */
      onGoalProgress?: (info: {
        round: number;
        maxRounds: number;
        phase: "active" | "resting" | "completed" | "blocked";
        lastStep: string;
        handoffPending: boolean;
      }) => void;
      /** Optional caller-supplied per-turn browser space ledger (used by background calendar tasks for auto-cleanup). */
      browserSpaces?: Map<string, { spaceId: string; createdByBackground: boolean; lastOwnership?: string }>;
      /** Optional explicit ACP session key override (isolates background wakes/reminders from `assistant:main`). */
      acpSessionKey?: string;
      /** First-class origin metadata for channel-originated turns. */
      origin?: AssistantOrigin;
      /** Autonomous-first 3-tier triage assessment for this turn. */
      triage?: TriageAssessment;
      /** Optional mutable latency, effort & token-usage tracker shared with caller for both success and failure logs. */
      turnMetrics?: TurnMetrics;
      /** Optional draft AssistantItem id for incremental `assistant_delta` emission via `DeltaBuffer`. */
      draftItemId?: string;
      /** Optional progress & side-effect tracker for scheduled calendar runs. */
      runTracker?: ScheduledRunTracker;
      outcomeVerifier?: StructuredTurnOutcomeVerifier;
  calendarWriteRejection?: string; lastCreatedCalendarTask?: WorkspaceTask; createdCalendarTaskIds?: string[]; calendarLedger?: CalendarTurnWriteLedger;
      /** Optional external channel partition isolation boundary. */
      partitionBoundary?: ChannelPartitionThreadScope;
    },
  ): Promise<{
    text: string;
    steps: string[];
    attachments?: AssistantItemAttachment[];
    thinking?: string;
    traceSteps: AssistantTraceStep[];
    tools: string[];
    actionStates: AssistantAction["state"][];
    hadActions: boolean;
    guard: string[];
    notes: string[];
    capturedMemoryIds: string[];
    memoryContext: TurnMemoryContext;
    goalPhase?: GoalPhase;
    handoffPending: boolean;
    ttftMs: number | null;
    totalMs: number;
    configuredEffort?: string;
    effectiveEffort?: string;
    usage?: LlmUsage;
  }> {
    const steps: string[] = [];
    const traceSteps: AssistantTraceStep[] = [];
    let fullThinking = "";
    let thinkingStreaming = false;
    let currentLiveText = "";
    let activeThinkingStepId: string | null = null;
    let activeThinkingText = "";
    let activeThinkingStartedAt = 0;
    let thinkingSeq = 0;
    const upsertTraceStep = (step: AssistantTraceStep) => upsertAssistantTraceStep(traceSteps, step);
    const closeActiveThinkingStep = () => {
      if (!activeThinkingStepId) return;
      const finalizedText = activeThinkingText.trim();
      const durationMs = Math.max(0, this.now() - activeThinkingStartedAt);
      upsertTraceStep({
        id: activeThinkingStepId,
        title: THINKING_TRACE_STEP_TITLE,
        kind: "thinking",
        status: "done",
        detail: extractThinkingTraceDetail(finalizedText, false),
        content: finalizedText || activeThinkingText,
        startedAt: activeThinkingStartedAt,
        durationMs,
      });
      activeThinkingStepId = null;
      activeThinkingText = "";
      activeThinkingStartedAt = 0;
      thinkingStreaming = false;
    };
    const turnMetrics: TurnMetrics = opts.turnMetrics ?? {
      startedAtMs: Date.now(),
      firstTextAtMs: null,
    };
    const deltaBuf = opts.onDraft
      ? createDeltaBuffer({
          itemId: opts.draftItemId ?? `draft_${newId("d")}`,
          now: () => this.now(),
          onDelta: (delta) => {
            if (opts.signal?.aborted) return;
            if (opts.draftItemId) {
              this.host.toViewers({
                type: "assistant_delta",
                itemId: delta.itemId,
                ...(delta.textDelta ? { textDelta: delta.textDelta } : {}),
                ...(delta.thinkingDelta ? { thinkingDelta: delta.thinkingDelta } : {}),
                seq: delta.seq,
              });
            }
          },
          onSnapshot: (snap, reason) => {
            if (opts.signal?.aborted) return;
            const persistOnSnapshot = reason !== "timer" && reason !== "size";
            opts.onDraft?.(snap.text, snap.steps, {
              ...(snap.thinking ? { thinking: snap.thinking } : {}),
              thinkingStreaming: snap.thinkingStreaming,
              ...(snap.traceSteps?.length ? { traceSteps: snap.traceSteps } : {}),
              streaming: snap.streaming,
              persist: persistOnSnapshot,
            });
          },
          onPersist: (snap) => {
            if (opts.signal?.aborted || !opts.draftItemId) return;
            const live = this.items.find((x) => x.id === opts.draftItemId);
            if (live) {
              this.persist({
                ...live,
                text: snap.text,
                steps: snap.steps,
                ...(snap.thinking ? { thinking: snap.thinking } : {}),
                thinkingStreaming: snap.thinkingStreaming,
                ...(snap.traceSteps?.length ? { traceSteps: snap.traceSteps } : {}),
                streaming: snap.streaming,
              });
            }
          },
        })
      : null;
    const emitLiveDraft = (force = false) => {
      if (!opts.onDraft || opts.signal?.aborted) return;
      deltaBuf?.setMetadata({ steps, traceSteps, thinkingStreaming });
      if (force) {
        deltaBuf?.flush("tool_boundary");
      } else {
        opts.onDraft(currentLiveText, [...steps], {
          ...(fullThinking ? { thinking: fullThinking } : {}),
          thinkingStreaming,
          ...(traceSteps.length ? { traceSteps: traceSteps.map((s) => ({ ...s })) } : {}),
          streaming: true,
        });
      }
    };
    const used: string[] = [];
    /** What the tools gave back, one clipped line each: the facts a call keeps when the model wrote none. */
    const notes: string[] = [];
    const reportBusy = opts.reportBusy === true;
    const plugins = this.pluginMap();
    const webhooks = this.storedWebhooks();
    const rawLatestUserText = latestUserMessageText(messages);
    const fallbackChatQuery = opts.sourceContext?.kind === "chat" ? opts.sourceContext.excerpt?.trim() ?? "" : "";
    const currentUserQuery =
      rawLatestUserText === "你好" && fallbackChatQuery && fallbackChatQuery !== "你好"
        ? fallbackChatQuery
        : rawLatestUserText || fallbackChatQuery;
    const goalReq = opts.forceGoal ?? (opts.occasion === "text" ? parseGoalModeRequest(currentUserQuery) : { active: false, objective: "", criteria: [] });
    const goalLedger = goalReq.active ? createGoalLedger(goalReq.objective, goalReq.criteria) : null;
    const goalId = opts.goalId ?? (goalLedger ? `goal_${newId("g")}` : undefined);
    const trimmedUserQuery = currentUserQuery.trim();
    let priorEndIdx = this.items.length;
    if (trimmedUserQuery) {
      let matchedUser = false;
      for (let i = this.items.length - 1; i >= 0; i -= 1) {
        const it = this.items[i]!;
        const itText = (it.text ?? "").trim();
        if (it.role === "user" && (itText === trimmedUserQuery || `[语音] ${itText}` === trimmedUserQuery)) {
          priorEndIdx = i;
          matchedUser = true;
          break;
        }
      }
      if (!matchedUser) {
        const lastItem = this.items[this.items.length - 1];
        if (lastItem?.role === "user" && (lastItem.attachments?.length ?? 0) > 0) {
          priorEndIdx = this.items.length - 1;
        }
      }
    }
    const priorHandoffItems =
      priorEndIdx > 0
        ? this.items.slice(Math.max(0, priorEndIdx - RECENT_HANDOFF_LOOKBACK_ITEMS * 3), priorEndIdx)
        : [];
    const requiresIsolatedBrowserOpen = Boolean(
      opts.sourceContext?.kind === "calendar_task" || opts.occasion === "woken",
    );
    const isBackgroundTask = Boolean(opts.goalId || requiresIsolatedBrowserOpen);
    const liveSourceDevice = refreshLiveAssistantSourceDevice(opts.sourceDevice, this.host.devices());
    const senderDeviceContext = formatAssistantSourceDeviceContext(liveSourceDevice);
    const outcomeVerifier = opts.outcomeVerifier ?? new StructuredTurnOutcomeVerifier({ now: () => this.now(), workspace: this.workspace, listReminders: () => this.reminders });
    const calendarLedger = (opts.occasion === "text" || opts.occasion === "call") && currentUserQuery ? createCalendarTurnWriteLedger(currentUserQuery, this.now()) : undefined;
    const turn: Turn = {
      pluginChat: opts.pluginChat, image: opts.image,
      outreach: opts.occasion === "woken" ? opts.outreach ?? new WakeOutreach() : undefined,
      outcomeVerifier, calendarLedger,
      replyTurnId: opts.draftItemId ?? newId("reply"),
      ownerDelivery: opts.ownerDelivery,
      ...(opts.inboundText ? { inboundText: opts.inboundText } : {}),
      ...(opts.senderRole ? { senderRole: opts.senderRole } : {}), isExternalPartition: Boolean(opts.partitionBoundary && !resolveChannelIsolationPolicy(opts.partitionBoundary.partitionKey).allowPersonalMemories),
      occasion: opts.occasion,
      facts: newFacts(),
      sourceContext: withActiveProject(opts.sourceContext, !opts.origin && !isBackgroundTask ? this.projectBots.store.getActiveProjectId() : null),
      capturedMemoryIds: [], seenMemoVersions: new Map(), recallToolProjections: new Map(),
      userQuery: currentUserQuery,
      priorHandoffItems,
      isBackgroundTask,
      requiresIsolatedBrowserOpen,
      browserSpaces: opts.browserSpaces ?? new Map(),
      unlockedChannelTools: new Set<string>(),
      generatedAttachments: [],
      ...(opts.origin ? { origin: opts.origin } : {}),
      ...(opts.triage ? { triage: opts.triage } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(goalId ? { goalId } : {}),
      ...(liveSourceDevice ? { sourceDevice: liveSourceDevice } : {}),
    };
    const goalPromptBlock = goalLedger
      ? `\n\n## 持久目标模式（/goal）\n目标：${goalLedger.objective}\n验收项：${goalLedger.criteria.map((c, i) => `${i + 1}. ${c.description}`).join("；")}\n要求：优先用 browser_act(op="batch") 合并多步操作；看截图估算画面位置点击/拖拽时务必附带 coordSpace="norm1000"（0..1000 比例坐标）避免点出视口外；游戏移动/蓄力可用 press(keys/holdMs) 与 drag(button/steps/durationMs)；遇 canvas/图形按钮用 visual_tags + visual_diff，结束前必须调用 verify 或 visual_diff 核验验收项；若遇真实登录/验证码/人工授权，立刻调用 handoff 进入零消耗等待，不要盲目重复无效动作。`
      : "";
    const boundChannelsForTurn = this.outboundGateway.availableChannels();
    const sortedBoundSocialChannels = boundChannelsForTurn
      .filter((c) => c !== "phone_push" && c !== "desktop_notify" && c !== "agents")
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const rawTriageDirective =
      opts.occasion === "text"
        ? buildTriagePromptDirective({
            origin: opts.origin,
            assessment: opts.triage,
            boundSocialChannels: sortedBoundSocialChannels,
          })
        : "";
    const splitTriage = splitTriageDirectiveStableAndVolatile(rawTriageDirective);
    const isExternalPartition = Boolean(opts.partitionBoundary && !resolveChannelIsolationPolicy(opts.partitionBoundary.partitionKey).allowPersonalMemories);
    const recordRecall = (opts.occasion === "text" || opts.occasion === "call") && !isExternalPartition;
    const actionChainEnabled = this.store.getSetting(SETTING_ACTION_CHAIN_ENABLED) === true;
    const preferDesktopChain = actionChainEnabled && !turn.isBackgroundTask && !turn.origin && opts.occasion === "text" &&
      hasFastDecisionRoute(resolveActionChainAccess(this.opts.actionChainSecrets,
        sanitizeDecisionBackendConfig(this.store.getSetting(SETTING_ACTION_CHAIN_BACKEND))).backend);
    const nowBoardTs = this.now();
    const presenceLines = isExternalPartition ? [] : [...this.socialChannelBoardLines(), ...this.sourceAtlasBoardLines(nowBoardTs)];
    const latestPriorItem = priorEndIdx > 0 ? this.items[priorEndIdx - 1] : undefined;
    const hasActiveContext = !isExternalPartition && (
      this.recentTurnTools.length > 0 ||
      Boolean(latestPriorItem && latestPriorItem.role === "assistant" && !latestPriorItem.error && latestPriorItem.text?.trim()));
    const skillPlaybookDyn = opts.occasion === "text" && !isExternalPartition ? this.fiveLayer.skills.buildDynamicContextForQuery(currentUserQuery) : "";
    const learnedModelsDyn = opts.occasion === "text" && !isExternalPartition ? (this.opts.learnedPluginModelsContext?.(plugins) ?? "") : "";
    const combinedGoalAndSkillDyn = [goalPromptBlock.trim(), skillPlaybookDyn, learnedModelsDyn].filter(Boolean).join("\n\n") || undefined;
    const buildRoundPrompt = (recordRoundRecall: boolean) => {
      const mem = isExternalPartition
        ? { stableCoreBlock: EMPTY_USER_MEMORY_STABLE_BLOCK, dynamicRecalledBlock: "", memoryContext: { injectedNodes: [], injectedIds: [], matchedTerms: [], totalNodes: 0, coreCount: 0, recalledCount: 0 } as TurnMemoryContext }
        : this.buildUserMemoryPrompt(currentUserQuery, recordRoundRecall, opts.occasion, turnMemoryScopes(turn.sourceContext), turn.seenMemoVersions);
      const compiled: CompiledSystemPrompt = compileSystemPrompt(
        {
          assistantName: this.name, occasion: opts.occasion, confirmMode: !this.direct(turn),
          stableCoreMemory: mem.stableCoreBlock,
          staticPluginHints: pluginPromptHints(plugins, { actionChainEnabled, pluginRuntime: this.pluginRuntime }),
          staticCapabilityIndex: this.capabilities.buildCompactPromptIndex(),
          staticTriageFramework: splitTriage.stable,
        },
        {
          occasion: opts.occasion, userQuery: currentUserQuery, hasActiveContext,
          backendBoard: isExternalPartition ? "" : this.backendBoard(),
          todoSnapshot: isExternalPartition ? "" : buildTodoOnlyBoard(nowBoardTs, this.workspace, this.items),
          presenceSnapshot: presenceLines.length ? presenceLines.join("\n") : undefined,
          senderDeviceContext: isExternalPartition ? undefined : (senderDeviceContext || undefined),
          recalledMemory: mem.dynamicRecalledBlock || undefined,
          triageVolatile: splitTriage.volatile || undefined,
          goalDynamicContext: combinedGoalAndSkillDyn,
        },
      );
      return { compiledSystem: compiled, system: renderCompiledSystemPrompt(compiled), memoryContext: mem.memoryContext };
    };
    let { compiledSystem, system, memoryContext } = buildRoundPrompt(recordRecall);
    const appUser = opts.appUserId && this.opts.getSocialPhone ? this.items.findLast(i => i.id === opts.appUserId && i.role === "user") : undefined;
    const appPhone = turn.appPhone = appUser && this.opts.getSocialPhone ? new PhoneAppTurn({
      phone:this.opts.getSocialPhone(), runtime:this.projectBots.collaboration, query:appUser.text, turnId:appUser.id,
      conversationId:this.items.find(i => i.role === "user")?.id, signal:opts.signal,
      authorized:() => !this.closed && this.items.findLast(i => i.role === "user") === appUser,
    }) : undefined;
    const appReply = appPhone && CHATUI_REPLY;
    const crossTurnContinuity = inheritCrossTurnTools({
      userQuery: currentUserQuery, recentTurnTools: this.recentTurnTools, recentUnlockedChannelTools: this.recentUnlockedChannelTools,
      lastAssistantText: latestPriorItem?.role === "assistant" && !latestPriorItem.error ? latestPriorItem.text : undefined,
      boundChannels: boundChannelsForTurn, isExternalPartition, knownToolNames: new Set([...TOOLS, ...FIVE_LAYER_TOOL_DEFS, ...APP_CAPABILITY_TOOL_DEFS].map((t) => t.name)),
    });
    if (crossTurnContinuity.inheritedChannelTools.size > 0) { turn.unlockedChannelTools ??= new Set<string>(); for (const name of crossTurnContinuity.inheritedChannelTools) turn.unlockedChannelTools.add(name); }
    const resolveCurrentTools = (): ToolDef[] => {
      if (turn.image) return turn.image.tools;
      const lazyChannelTools = resolveLazyChannelToolDefs({ origin: turn.origin, boundChannels: boundChannelsForTurn, unlockedToolNames: turn.unlockedChannelTools });
      const unlockedConnectorTools = this.connectorSetupFlow?.getUnlockedConnectorToolNames();
      const combined = [...filterBuiltinToolsByPlugins(TOOLS, plugins), ...FIVE_LAYER_TOOL_DEFS, ...APP_CAPABILITY_TOOL_DEFS, ...pluginToolDefs(plugins, webhooks, { actionChainEnabled, pluginRuntime: this.pluginRuntime }), ...lazyChannelTools, ...(unlockedConnectorTools?.size ? resolveDynamicConnectorToolDefs(unlockedConnectorTools) : [])];
      const tiered = selectToolsForTurn(combined.filter(tool => !isImageOperation(tool.name)), { occasion: opts.occasion, userQuery: currentUserQuery, allow: opts.allow, unlockedTools: turn.unlockedChannelTools, unlockedConnectorTools, stickyTools: crossTurnContinuity.stickyTools.size > 0 ? crossTurnContinuity.stickyTools : undefined, hasActiveContext });
      const ordered = prioritizeDesktopChain(sortToolsDeterministically(toolsForPluginChat(tiered, turn.pluginChat)), preferDesktopChain);
      if (appPhone) return [...ordered, ...appPhone.tools.filter(t => !ordered.some(o => o.name === t.name))].filter(t => appPhone.allowedAfterRead(t.name));
      return isExternalPartition ? [...filterToolsForChannelPartition(ordered, opts.partitionBoundary!.partitionKey), ...ordered.filter((t) => (turn.unlockedChannelTools?.has(t.name) && t.name === CHANNEL_REPLY_TOOL_MAP.feishu_group) || (Boolean(opts.triage?.shouldPreInvestigate) && (t.name === "read_logs" || t.name === "alerts" || t.name === "list_agents")))] : ordered;
    };
    const resolveRegisteredRelayToolNames = () => buildEligibleRegisteredRelayToolNames({
      restricted: Boolean(isExternalPartition || opts.allow || turn.image || turn.pluginChat?.intent || appPhone?.privateRound),
      occasion: opts.occasion, userQuery: currentUserQuery, readOnlyToolNames: READ_ONLY_TOOLS, isExcluded: isImageOperation,
      toolNameGroups: [filterBuiltinToolsByPlugins(TOOLS, plugins).map((t) => t.name), FIVE_LAYER_TOOL_DEFS.map((t) => t.name), APP_CAPABILITY_TOOL_DEFS.map((t) => t.name), pluginToolDefs(plugins, webhooks, { actionChainEnabled, pluginRuntime: this.pluginRuntime }).map((t) => t.name), CHANNEL_TOOL_NAMES, this.connectorSetupFlow?.getUnlockedConnectorToolNames() ?? []],
    });
    const tools = resolveCurrentTools();
    let rounds = resolveTurnRoundBudget({
      occasion: opts.occasion,
      explicitMaxRounds: opts.maxRounds,
      userQuery: currentUserQuery,
      goalMode: Boolean(goalLedger),
    });
    const routeEval = currentUserQuery ? evaluateAssistantSelfVsDelegate(currentUserQuery) : null;
    const rootSpan: AssistantSpanHandle = this.telemetryTree.startTrace(
      goalLedger ? "goal" : "turn",
      `assistant.${opts.occasion}`,
      {
        occasion: opts.occasion,
        executionMode: this.executionMode,
        ...(goalId ? { goalId, goalMode: true, objective: clip(oneLine(goalLedger!.objective), 120) } : {}),
        ...(routeEval ? { routeDecision: routeEval.decision, routeCategory: routeEval.category } : {}),
        toolBudget: tools.length,
        maxRounds: rounds,
      },
      opts.explicitTraceId,
    );
    turn.traceId = rootSpan.traceId;
    const seamTurnId = turn.replyTurnId ?? rootSpan.traceId;
    this.proactiveSeam.beginTurn(seamTurnId);
    if (goalLedger && goalId) {
      this.event({
        kind: "goal.lifecycle",
        level: "info",
        msg: `goal started (${goalId}): ${clip(oneLine(goalLedger.objective), 100)}`,
        data: { traceId: rootSpan.traceId, goalId, phase: goalLedger.phase, maxRounds: rounds, criteriaCount: goalLedger.criteria.length },
      });
    }
    if (routeEval) {
      const routeSpan = rootSpan.child("router", "route.self_vs_delegate", {
        decision: routeEval.decision,
        category: routeEval.category,
      });
      routeSpan.end("ok");
    }
    let finishedCleanly = false;
    /** What is said must match what was done in this run (the guard), and the log says when it did not. */
    const finish = (raw: string) => {
      finishedCleanly = true;
      this.proactiveSeam.endTurn(seamTurnId);
      deltaBuf?.dispose();
      closeActiveThinkingStep();
      thinkingStreaming = false;
      for (const ts of traceSteps) {
        if (ts.status === "running") ts.status = "done";
      }
      const g = guardClaims(raw, turn.facts);
      if (g.fixed.length) {
        this.event({ kind: "guard", level: "warn", msg: `${opts.occasion}: replaced a claim (${g.fixed.join(",")}) that the tools did not back: "${clip(oneLine(raw), 160)}" -> "${clip(oneLine(g.text), 80)}"` });
      }
      const nowEpochMs = Date.now();
      if (turnMetrics.firstTextAtMs === null && g.text.trim().length > 0) {
        turnMetrics.firstTextAtMs = nowEpochMs;
      }
      const totalMs = Math.max(0, nowEpochMs - turnMetrics.startedAtMs);
      const ttftMs =
        turnMetrics.firstTextAtMs !== null
          ? Math.max(0, Math.min(totalMs, turnMetrics.firstTextAtMs - turnMetrics.startedAtMs))
          : null;
      rootSpan.end("ok", undefined, {
        steps: steps.length,
        toolsUsed: used.length,
        guardFixes: g.fixed.length,
        ttftMs,
        totalMs,
        ...(turnMetrics.effectiveEffort ? { effectiveEffort: turnMetrics.effectiveEffort } : {}),
        ...usageTelemetryData(turnMetrics.usage),
      });
      if (used.length > 0 && (opts.occasion === "text" || opts.occasion === "side_question" || opts.occasion === "external_im")) this.recentTurnTools = [...new Set(used)];
      if (!isExternalPartition && (opts.occasion === "text" || opts.occasion === "side_question")) {
        const unlocked = new Set<string>([...(turn.unlockedChannelTools ?? []), ...used.filter((n) => CHANNEL_TOOL_NAMES.has(n))]);
        if (unlocked.size > 0) this.recentUnlockedChannelTools = [...unlocked];
      }
      const finalSanitized = sanitizeAssistantFinalReply(g.text);
      if (finalSanitized.strippedToolCall) this.event({ kind: "guard", level: "warn", msg: `${opts.occasion}: stripped raw tool_calls JSON leak (${finalSanitized.toolNames.join(",") || "unknown"})` });
      return { text: finalSanitized.text, steps, actionStates: turn.facts.actions.map(a => a.state), hadActions: turn.facts.actions.length > 0,
        ...(turn.generatedAttachments.length > 0 ? { attachments: [...turn.generatedAttachments] } : {}),
        ...(fullThinking.trim() ? { thinking: fullThinking.trim() } : {}),
        traceSteps,
        tools: used,
        guard: g.fixed,
        notes,
        capturedMemoryIds: turn.capturedMemoryIds,
        memoryContext,
        ...(goalLedger ? { goalPhase: goalLedger.phase } : {}),
        handoffPending: goalLedger?.handoffPending ?? false,
        ttftMs,
        totalMs,
        ...(turnMetrics.configuredEffort ? { configuredEffort: turnMetrics.configuredEffort } : {}),
        ...(turnMetrics.effectiveEffort ? { effectiveEffort: turnMetrics.effectiveEffort } : {}),
        ...(turnMetrics.usage ? { usage: turnMetrics.usage } : {}),
      };
    };
    // ACP Agent Harness dual-mode: run primary, voice, proactive wake/reminder, calendar task,
    // natural goal, and background /goal turns through isolated ACP sessions so pure ACP mode
    // achieves 100% parity with custom model mode without polluting main chat history.
    const explicitAcpEngine = this.executionMode === "acp" && Boolean(this.acpConfig?.harness);
    const preferSubLlmForWoken = opts.occasion === "woken" && Boolean(this.subLlm);
    const autoZeroStateAcp =
      !explicitAcpEngine && !preferSubLlmForWoken && !this.llm
        ? await this.discoverZeroStateAcpConfig()
        : null;
    const effectiveAcpConfig = explicitAcpEngine ? this.acpConfig : autoZeroStateAcp ?? undefined;
    const useAcpEngine = !preferSubLlmForWoken && Boolean(effectiveAcpConfig?.harness);
    const acpSessionKey =
      opts.acpSessionKey ??
      (isExternalPartition
        ? `assistant:ext:${buildChannelContextPartitionId(opts.partitionBoundary!.partitionKey)}`
        : opts.goalId
          ? `assistant:goal:${opts.goalId}`
          : opts.sourceContext?.kind === "calendar_task"
            ? `assistant:cal:${opts.sourceContext.taskId ?? "task"}`
            : opts.occasion === "woken"
              ? ACP_WOKEN_SESSION_KEY
              : ACP_ASSISTANT_SESSION_KEY);
    messages = [...messages];
    let privateAcp: Llm | undefined;
    let forceNewSessionNextCall = false;
    let emergencyHandoffUsed = false;
    let proactiveHandoffSeq = 0;
    // Only the actual owner of round zero can make a timeout stateful.
    let round0HadStatefulAcp = false;
    const activeLlm: Llm | undefined = preferSubLlmForWoken
      ? this.subLlm
      : useAcpEngine
        ? this.createAcpLlmForSession(acpSessionKey, {
            acpConfigOverride: explicitAcpEngine ? undefined : effectiveAcpConfig,
            onResolved: (device, cfg) => {
              round0HadStatefulAcp = this.statefulAcpSessions.has(`${device.id}:${acpSessionKey}:${cfg.harness}`);
              if (!turn.boundHostId) turn.boundHostId = device.id;
            },
            lightweight: opts.occasion === "woken",
            ...(senderDeviceContext ? { senderDeviceContext } : {}),
            fallbackLlm: this.llm,
            onBusy: (busyLabel) => {
              if (opts.signal?.aborted) return;
              if (reportBusy) this.setBusy(true, busyLabel);
            },
            onAcpSteps: (acpSteps) => {
              if (opts.signal?.aborted) return;
              for (const s of acpSteps) {
                if (s && !steps.includes(s)) steps.push(s);
              }
            },
            onAcpToolStep: (step) => {
              if (opts.signal?.aborted) return;
              const isNewToolStep = !traceSteps.some((s) => s.id === step.id);
              if (step.status === "running" || isNewToolStep) {
                closeActiveThinkingStep();
              }
              upsertTraceStep(step);
              if (step.status === "done" && step.title && !steps.includes(step.title)) {
                steps.push(step.title);
              }
              if (reportBusy && step.status !== "running" && !traceSteps.some((s) => s.status === "running")) {
                this.setBusy(true, "正在分析结果，规划下一步…");
              }
              emitLiveDraft(true);
            },
            onSessionRotated: ({ reason }) => {
              if (opts.signal?.aborted) return;
              const title = reason === "session_budget_exceeded" ? "旧会话历史较长，已自动交接至新会话继续"
                : reason === "saved_session_missing" || reason === "resume_unsupported" ? "原会话无法恢复，已在新会话中继续" : "";
              if (!title) return;
              upsertTraceStep({
                id: `acp-session-rotate-${currentRound}-${this.now()}`,
                kind: "note", title, status: "done",
              });
              if (!steps.includes(title)) steps.push(title);
              emitLiveDraft(true);
            },
            shouldDeferFallbackOnStaleTimeout: () => !emergencyHandoffUsed && currentRound === 0,
            resolveRegisteredToolNames: resolveRegisteredRelayToolNames,
          })
        : this.llm;
    if (!activeLlm) {
      throw new Error("未配置可用的文字模型");
    }
    if (useAcpEngine && effectiveAcpConfig?.effort) {
      turnMetrics.configuredEffort = effectiveAcpConfig.effort;
      turnMetrics.effectiveEffort = effectiveAcpConfig.effort;
    } else if (!useAcpEngine && this.opts.configuredEffort) {
      turnMetrics.configuredEffort = this.opts.configuredEffort;
      turnMetrics.effectiveEffort = this.opts.configuredEffort;
    }

    const activeModelForBudget = useAcpEngine ? effectiveAcpConfig?.model : this.opts.model;
    const isMainTextThread =
      opts.occasion === "text" && !opts.goalId && opts.sourceContext?.kind !== "calendar_task";
    const promptCacheScope =
      opts.goalId
        ? `goal-${opts.goalId}`
        : opts.sourceContext?.kind === "calendar_task"
          ? `cal-${opts.sourceContext.taskId ?? "task"}`
          : opts.occasion === "woken"
            ? "woken"
            : opts.occasion === "call"
              ? "call"
              : "main";
    const resolvePromptCacheKey = (): string =>
      formatPromptCacheKey(promptCacheScope, isMainTextThread ? this.handoffEpoch : proactiveHandoffSeq);
    let currentRound = 0;
    let notedHttpFailoverKey = "";
    let lastProactiveHandoffRound = -1;
    let turnRoundReportedInputTokens: number | null = null;
    let turnRoundReportedMessageCount = 0;
    const applyContextHandoff = (
      mode: "proactive" | "emergency",
      usagePct: number,
      emergencyReason?: "context_overflow" | "stale_acp_timeout",
    ) => {
      const priorOwnerUtterances = isMainTextThread
        ? this.items.slice(0, priorEndIdx).filter(isOwnerMemoryItem).map(item => scrubHandoffText(item.text).trim()).filter(Boolean)
        : [];
      const alignMainRound0Anchor = isMainTextThread && currentRound === 0 && priorEndIdx > 0;
      const packet = buildStructuredHandoffPacket(messages, {
        usagePct,
        existingSummary: isMainTextThread ? this.handoffCheckpoint?.summary : undefined,
        retainOnlyCurrentUserTurn: alignMainRound0Anchor,
        emergency: mode === "emergency",
        emergencyReason,
      });
      messages.splice(0, messages.length, ...packet.nextMessages);
      forceNewSessionNextCall = true;
      this.evictStatefulAcpSession(acpSessionKey);
      proactiveHandoffSeq += 1;
      turnRoundReportedInputTokens = null;
      turnRoundReportedMessageCount = 0;
      let effectiveEpoch = proactiveHandoffSeq;
      let anchorItemId: string | undefined;
      if (isMainTextThread && !appPhone?.privateRound) {
        const nextEpoch = this.handoffEpoch + 1;
        this.handoffEpoch = nextEpoch;
        effectiveEpoch = nextEpoch;
        this.resetReportedUsageTracking();
        if (priorEndIdx > 0) {
          const anchorItem = this.items[priorEndIdx - 1];
          if (anchorItem) {
            anchorItemId = anchorItem.id;
            this.saveHandoffCheckpoint({
              anchorItemId: anchorItem.id,
              anchorTs: anchorItem.ts,
              summary: packet.summary,
              usagePct: packet.usagePct,
              updatedAt: this.now(),
              epoch: nextEpoch,
              ...(mode === "emergency" ? { emergency: true } : {}),
            });
          }
        }
        if (this.sideHook) {
          const distillSource = clip(
            priorOwnerUtterances.join("\n"),
            HANDOFF_SIDE_DISTILL_MAX_CHARS,
          );
          if (distillSource) {
            this.sideHook({
              sourceKind: "user_chat",
              speaker: "owner",
              userText: distillSource,
              dedupKey: `handoff:e${nextEpoch}:${anchorItemId ?? this.now()}`,
              alreadySurfaced: true,
            });
          }
        }
      }
      const detailParts: string[] = [];
      if (packet.compactedTurns > 0) detailParts.push(`归档 ${packet.compactedTurns} 条历史消息`);
      if (packet.strippedImages > 0) detailParts.push(`剥离 ${packet.strippedImages} 张历史截图`);
      upsertTraceStep({
        id: `context-handoff-${mode}-${proactiveHandoffSeq}-${this.now()}`,
        kind: "note",
        title: packet.traceLabel,
        ...(detailParts.length ? { detail: detailParts.join("，") } : {}),
        status: "done",
      });
      if (!steps.includes(packet.traceLabel)) steps.push(packet.traceLabel);
      this.event({
        kind: "assistant.context_handoff",
        level: mode === "emergency" ? "warn" : "info",
        msg: `${mode} handoff (${packet.usagePct}%, scope=${promptCacheScope}, epoch=${effectiveEpoch}): compacted=${packet.compactedTurns} strippedImages=${packet.strippedImages} bytes=${packet.approxBytesBefore}->${packet.approxBytesAfter}`,
        data: {
          mode,
          scope: promptCacheScope,
          epoch: effectiveEpoch,
          promptCacheKey: resolvePromptCacheKey(),
          usagePct: packet.usagePct,
          compactedTurns: packet.compactedTurns,
          strippedImages: packet.strippedImages,
          approxBytesBefore: packet.approxBytesBefore,
          approxBytesAfter: packet.approxBytesAfter,
          ...(emergencyReason ? { emergencyReason } : {}),
        },
      });
      emitLiveDraft(true);
      return packet;
    };

    let lastOfferedToolNames: Set<string> | null = null;
    const answer = async (override?: { toolChoice?: "auto" | "none" }): Promise<Awaited<ReturnType<Llm>>> => {
      if (currentRound > 0 && !isExternalPartition) {
        ({ compiledSystem, system, memoryContext } = buildRoundPrompt(false));
        if (turn.recallToolProjections?.size) messages = reprojectRecallToolMessages(messages, turn.recallToolProjections, this.memoStore, this.now());
      }
      let live = "";
      currentLiveText = "";
      outcomeVerifier.resetRoundStream();
      deltaBuf?.resetRoundText();
      let notedReasoning = false;
      let roundStreamedReasoning = false;
      const useCrossTurnReportedTokens =
        currentRound === 0 &&
        isMainTextThread &&
        this.lastReportedInputTokens !== null &&
        this.lastReportedEpoch === this.handoffEpoch &&
        messages.length >= this.lastReportedMessageCount;
      const useInTurnReportedTokens =
        currentRound > 0 &&
        turnRoundReportedInputTokens !== null &&
        messages.length >= turnRoundReportedMessageCount;
      const useReportedInputTokens = useCrossTurnReportedTokens || useInTurnReportedTokens;
      const projectedReportedTokens = useCrossTurnReportedTokens
        ? this.lastReportedInputTokens! +
          estimateMessagesTokenDelta(messages.slice(this.lastReportedMessageCount))
        : useInTurnReportedTokens
          ? turnRoundReportedInputTokens! +
            estimateMessagesTokenDelta(messages.slice(turnRoundReportedMessageCount))
          : undefined;
      const effectiveThresholdRatio =
        this.opts.handoffThresholdRatio ?? ASSISTANT_PROACTIVE_HANDOFF_THRESHOLD_RATIO;
      const effectivePracticalBudget =
        this.opts.practicalInputTokenBudget ??
        (this.opts.contextWindowTokens === undefined ? ASSISTANT_PRACTICAL_INPUT_TOKEN_BUDGET : undefined);
      const usageBeforeRound = evaluateProactiveHandoffUsage(messages, {
        system,
        modelId: activeModelForBudget,
        reportedUsageTokens: projectedReportedTokens,
        preferReportedUsageTokens: useReportedInputTokens,
        contextWindowTokens: this.opts.contextWindowTokens,
        thresholdRatio: effectiveThresholdRatio,
        practicalInputTokenBudget: effectivePracticalBudget,
        retainOnlyCurrentUserTurn: isMainTextThread && currentRound === 0,
      });
      if (usageBeforeRound.shouldTrigger && lastProactiveHandoffRound !== currentRound) {
        lastProactiveHandoffRound = currentRound;
        applyContextHandoff("proactive", usageBeforeRound.usagePct);
      } else {
        const rollingWindow = this.opts.contextWindowTokens ?? ASSISTANT_PRACTICAL_INPUT_TOKEN_BUDGET;
        const rolling = this.rollingCompactor.compact({
          messages, contextWindowTokens: rollingWindow, nowMs: this.now(),
          lastCacheHitMs: this.lastCacheTouchMs ?? undefined,
          ...(opts.partitionBoundary ? { partitionKey: opts.partitionBoundary.partitionKey } : {}),
        });
        if (rolling.compacted) {
          messages = rolling.messages;
          this.event({
            kind: "assistant.context_handoff",
            level: "info",
            msg: `rolling compaction (${rolling.reason}): tokens=${rolling.tokensBefore}->${rolling.tokensAfter} archived=${rolling.archivedUnits} retained=${rolling.retainedUnits}`,
            data: {
              mode: rolling.reason,
              tokensBefore: rolling.tokensBefore,
              tokensAfter: rolling.tokensAfter,
              archivedUnits: rolling.archivedUnits,
              retainedUnits: rolling.retainedUnits,
            },
          });
        }
      }
      const compactRes = currentRound > 0 ? compactLongHorizonMessages(messages) : null;
      const compacted = compactRes ? compactRes.messages : messages;
      if (compactRes && (compactRes.compactedImages > 0 || compactRes.compactedSnapshots > 0)) {
        const compSpan = rootSpan.child("goal", "goal.compact", {
          round: currentRound,
          ...(goalId ? { goalId } : {}),
          compactedImages: compactRes.compactedImages,
          compactedSnapshots: compactRes.compactedSnapshots,
          retainedImages: compactRes.retainedImages,
        });
        compSpan.end("ok");
      }
      let imageCount = 0;
      for (const m of compacted) {
        if (Array.isArray(m.content)) {
          for (const b of m.content) if (b.type === "image") imageCount += 1;
        }
      }
      const dispatchForceNewSession = forceNewSessionNextCall || Boolean(appPhone?.privateRound);
      forceNewSessionNextCall = false;
      const effortNowMs = this.now();
      const hasPendingAction = this.items.some((it) => it.action?.state === "pending" && effortNowMs - it.action.createdAt <= ACTION_TTL_MS && (!it.action.expiresAt || it.action.expiresAt > effortNowMs));
      const hasRecentHandoff = hasRecentAssistantBrowserHandoff(turn.priorHandoffItems ?? []);
      const activeConfiguredEffort = useAcpEngine ? effectiveAcpConfig?.effort : this.opts.configuredEffort;
      const effortInput = {
        occasion: opts.occasion, userQuery: currentUserQuery, messages: compacted, round: currentRound,
        goalMode: Boolean(goalLedger), isBackgroundTask: turn.isBackgroundTask, hasRecentHandoff, hasPendingAction,
        configuredEffort: activeConfiguredEffort,
      };
      const effortDecision = useAcpEngine ? classifyAcpTurnEffort(effortInput) : classifyCloudTurnEffort(effortInput);
      const wokenLightweightFallback = !useAcpEngine && !preferSubLlmForWoken && opts.occasion === "woken";
      const promptCacheKey = resolvePromptCacheKey();
      if (effortDecision.configuredEffort) turnMetrics.configuredEffort = effortDecision.configuredEffort;
      if (effortDecision.effectiveEffort) turnMetrics.effectiveEffort = effortDecision.effectiveEffort;
      const modelSpan = rootSpan.child("model", "llm.round", {
        round: currentRound,
        ...(goalId ? { goalId } : {}),
        imageCount,
        promptCacheKey,
        toolChoice: override?.toolChoice ?? "auto",
        ...(effortDecision?.isLightweight || wokenLightweightFallback
          ? {
              adaptiveLightweight: true,
              ...(effortDecision?.reasoningEffortOverride
                ? { adaptiveEffortOverride: effortDecision.reasoningEffortOverride }
                : {}),
              adaptiveEffortReason: effortDecision?.reason ?? "woken_background_lightweight",
            }
          : {}),
        ...(dispatchForceNewSession ? { forceNewSession: true } : {}),
      });
      const roundTools = resolveCurrentTools();
      lastOfferedToolNames = new Set(roundTools.map((t) => t.name));
      try {
        const dispatch = appPhone?.privateRound && useAcpEngine
          ? privateAcp ??= this.createAcpLlmForSession("assistant:phone:lookup:"+phonePartitionToken(appPhone.context.turnId),
            {acpConfigOverride:explicitAcpEngine ? undefined : effectiveAcpConfig,permissionModeOverride:"ask"}) : activeLlm;
        if (!dispatch) throw new Error("当前设备无法开始隔离咨询");
        const out = await raceWithAbortSignal(
          dispatch({
            system,
            compiledSystem,
            messages: compacted,
            tools: roundTools,
            toolChoice: override?.toolChoice,
            promptCacheKey,
            ...(effortDecision?.isLightweight || wokenLightweightFallback ? { adaptiveLightweightEffort: true } : {}),
            ...(effortDecision?.reasoningEffortOverride
              ? { reasoningEffortOverride: effortDecision.reasoningEffortOverride }
              : {}),
            maxTokens: opts.occasion === "text" ? TEXT_MAX_OUTPUT_TOKENS : opts.occasion === "call" ? CALL_MAX_OUTPUT_TOKENS : WOKEN_MAX_OUTPUT_TOKENS,
            signal: opts.signal,
            ...(dispatchForceNewSession ? { forceNewSession: true } : {}),
            onReasoning: (delta) => {
              if (opts.signal?.aborted || appPhone?.holdDraft) return;
              if (!live && !notedReasoning && reportBusy) {
                notedReasoning = true;
                this.setBusy(
                  true,
                  currentRound > 0
                    ? override?.toolChoice === "none"
                      ? "正在汇总结果…"
                      : "正在分析结果，规划下一步…"
                    : "正在思考…",
                );
              }
              if (typeof delta === "string" && delta) {
                if (!activeThinkingStepId && !delta.trim()) return;
                const wasEmpty = fullThinking.length === 0;
                const wasOpen = activeThinkingStepId !== null;
                const thinkingChunk = fullThinking && !thinkingStreaming ? `\n${delta}` : delta;
                fullThinking += thinkingChunk;
                roundStreamedReasoning = true;
                thinkingStreaming = true;
                if (!activeThinkingStepId) {
                  const startedAt = this.now();
                  activeThinkingStepId = `think_${++thinkingSeq}`;
                  activeThinkingText = delta;
                  activeThinkingStartedAt = startedAt;
                  upsertTraceStep({
                    id: activeThinkingStepId,
                    title: THINKING_TRACE_STEP_TITLE,
                    kind: "thinking",
                    status: "running",
                    detail: extractThinkingTraceDetail(activeThinkingText, true),
                    content: activeThinkingText,
                    startedAt,
                  });
                } else {
                  activeThinkingText += delta;
                  upsertTraceStep({
                    id: activeThinkingStepId,
                    title: THINKING_TRACE_STEP_TITLE,
                    kind: "thinking",
                    status: "running",
                    detail: extractThinkingTraceDetail(activeThinkingText, true),
                    content: activeThinkingText,
                    startedAt: activeThinkingStartedAt,
                  });
                }
                deltaBuf?.setMetadata({ steps, traceSteps, thinkingStreaming });
                deltaBuf?.pushThinking(thinkingChunk);
                if (!wasEmpty && !wasOpen && activeThinkingStepId !== null) emitLiveDraft(true);
              }
            },
            onText: (d) => {
              if (opts.signal?.aborted || appPhone?.holdDraft || !d) return;
              if (!live && !/\S/.test(d)) return;
              if (turnMetrics.firstTextAtMs === null) {
                turnMetrics.firstTextAtMs = Date.now();
              }
              const closedThinking = activeThinkingStepId !== null;
              closeActiveThinkingStep();
              thinkingStreaming = false;
              live += d;
              currentLiveText = live;
              const safeDelta = outcomeVerifier.filterStreamingChunk(d, { occasion: opts.occasion, hasTools: roundTools.length > 0 });
              if (deltaBuf && safeDelta) {
                deltaBuf.setMetadata({ steps, traceSteps, thinkingStreaming });
                deltaBuf.pushText(safeDelta);
                if (closedThinking) {
                  deltaBuf.flush("tool_boundary");
                }
              }
            },
          }),
          opts.signal,
        );
        if (out.configuredEffort) {
          turnMetrics.configuredEffort = out.configuredEffort;
        }
        if (out.effectiveEffort) {
          turnMetrics.effectiveEffort = out.effectiveEffort;
        }
        if (out.usage) {
          turnMetrics.usage = accumulateTurnUsage(turnMetrics.usage, out.usage);
          if ((out.usage.cachedTokens ?? 0) > 0 || (out.usage.cacheCreationTokens ?? 0) > 0) {
            this.lastCacheTouchMs = this.now();
          }
          if (out.usage.inputTokens > 0) {
            turnRoundReportedInputTokens = out.usage.inputTokens;
            turnRoundReportedMessageCount = compacted.length;
            // Persist cross-turn baseline ONLY on Round 0 of the main text thread so transient
            // multi-round tool outputs (which are not stored verbatim in `this.items`) never
            // cause length-aliasing false handoffs on the next turn.
            if (isMainTextThread && currentRound === 0) {
              this.lastReportedInputTokens = out.usage.inputTokens;
              this.lastReportedMessageCount = compacted.length;
              this.lastReportedEpoch = this.handoffEpoch;
            }
          }
        }
        if (turnMetrics.firstTextAtMs === null && textOf(out.content).trim().length > 0) {
          turnMetrics.firstTextAtMs = Date.now();
        }
        closeActiveThinkingStep();
        thinkingStreaming = false;
        if (!roundStreamedReasoning && typeof out.reasoning === "string" && out.reasoning.trim()) {
          const nonStreamReasoning = out.reasoning.trim();
          fullThinking = fullThinking ? `${fullThinking}\n${nonStreamReasoning}` : nonStreamReasoning;
          const nowTs = this.now();
          upsertTraceStep({
            id: `think_${++thinkingSeq}`,
            title: THINKING_TRACE_STEP_TITLE,
            kind: "thinking",
            status: "done",
            detail: extractThinkingTraceDetail(nonStreamReasoning, false),
            content: nonStreamReasoning,
            startedAt: nowTs,
            durationMs: 0,
          });
          emitLiveDraft(true);
        } else if (!fullThinking && typeof out.reasoning === "string" && out.reasoning.trim()) {
          fullThinking = out.reasoning.trim();
        }
        if (out.failover) {
          const failoverKey = `${out.failover.fromProvider}:${out.failover.fromModel}->${out.failover.toProvider}:${out.failover.toModel}`;
          if (failoverKey !== notedHttpFailoverKey) {
            notedHttpFailoverKey = failoverKey;
            const fallbackLabel = formatUserModelDisplayName(out.failover.toModel, {
              fallback: out.failover.toModel,
            });
            const fromLabel = formatUserModelDisplayName(out.failover.fromModel, {
              fallback: out.failover.fromModel,
            });
            const title = `已切换至备用模型 ${fallbackLabel}`;
            const detail = `${out.failover.reason}（原主模型：${fromLabel}）`;
            upsertTraceStep({
              id: `http-failover-${currentRound}-${this.now()}`,
              kind: "note",
              title,
              detail,
              status: "done",
            });
            if (!steps.includes(title)) steps.push(title);
            emitLiveDraft(true);
          }
        }
        modelSpan.end("ok", undefined, {
          model: out.model,
          stopReason: out.stopReason,
          ...(out.effectiveEffort ? { effectiveEffort: out.effectiveEffort } : {}),
          ...usageTelemetryData(out.usage),
        });
        return out;
      } catch (err) {
        closeActiveThinkingStep();
        thinkingStreaming = false;
        modelSpan.end(opts.signal?.aborted ? "aborted" : "error", err);
        const errMsg = err instanceof Error ? err.message : String(err ?? "");
        const overflowErr = isContextOverflowError(err);
        const staleAcpTimeout =
          !overflowErr &&
          currentRound === 0 &&
          round0HadStatefulAcp &&
          /first_token_timeout|\btimeout\b|超时/i.test(errMsg);
        if (!emergencyHandoffUsed && !opts.signal?.aborted && (overflowErr || staleAcpTimeout)) {
          emergencyHandoffUsed = true;
          lastProactiveHandoffRound = currentRound;
          applyContextHandoff(
            "emergency",
            Math.max(usageBeforeRound.usagePct, 100),
            overflowErr ? "context_overflow" : "stale_acp_timeout",
          );
          if (reportBusy) this.setBusy(true, "正在交接上下文至新会话重试…");
          return answer(override);
        }
        throw err;
      }
    };
    try {
      let text = "";
      let nudged = false;
      let readOnlyBackfillUsed = false;
      let lastCallSignature = "";
    let identicalCallStreak = 0;
    const oscillationSignatures: string[] = [];
    let stagnated = false;
    const adaptiveStrategy = new AdaptiveStrategyTracker({
      availableTools: tools.map((t) => t.name), preferDesktopChain,
    });
    for (let round = 0; round < rounds; round++) {
      if (opts.signal?.aborted) {
        deltaBuf?.dispose();
        rootSpan.end("aborted");
        throw new Error("cancelled");
      }
      turn.outreach?.nextRound();
      currentRound = round;
      if (round > 0) this.proactiveSeam.commitTurnRound(seamTurnId);
      opts.runTracker?.setRound(round);
      // Agent backends have their own tool namespaces. Never hand the source or dispatch to their terminal.
      const modelAnswer = turn.image && useAcpEngine
        ? { content: [{ type: "tool_use" as const, id: newId("img"), name: turn.image.name, input: { prompt: turn.image.prompt } }], reasoning: undefined }
        : await answer();
      const res = { ...modelAnswer, content: modelAnswer.content.map(sanitizePluginCall) };
      text = textOf(res.content);
      const calls = res.content.filter((b): b is Extract<ContentBlock, { type: "tool_use" }> => b.type === "tool_use");
      if (appPhone && calls.length > 1 && calls.some(c => appPhone.managesImTool(c.name))) return finish("请每次指定一个目标，未发送。");
      if (appReply && calls.some(c => c.name === appReply.name)) {
        const draft = calls.length === 1 ? finalReplyInput(calls[0]!.input) : null;
        if (!draft) throw new Error("主对话只接受一次独立的最终回复");
        text = draft; calls.length = 0; // Same checks, cancellation and single draft id as ordinary app text.
      }
      if (turn.image ? !turn.image.accept(calls) : calls.some(call => isImageOperation(call.name))) {
        upsertTraceStep({ id: newId("img"), kind: "tool", title: "图片操作未匹配", status: "error" });
        return finish("没有生成图片：请求与原图或操作不一致，未提交图片服务。");
      }
      if (turn.pluginChat?.intent) {
        const request = turn.pluginChat.intent;
        if (!matchesPluginRequest(calls, request)) return finish("这次操作和你指定的插件不一致，没有改动。");
        if (!calls.length) {
          // The current user asked for this exact operation. Don't substitute an unverified model claim.
          const checked = await this.tool(SETUP_PLUGIN, { pluginId: request.pluginId }, turn);
          used.push(SETUP_PLUGIN);
          if (checked.step) steps.push(checked.step);
          return finish(turn.pluginChat.receipt?.summary ?? "未能核实插件状态。");
        }
      }
      if (!calls.length) {
        if (appPhone && !appPhone.mayShare(text)) return finish("已核对，原文保留在手机会话中。");
        const emptyMarkup = !text.trim();
        if (round < rounds - 1 && !nudged && (opts.occasion === "text" || opts.occasion === "woken") &&
          (emptyMarkup || (used.length === 0 && tools.length > 0 && promisesLookWithoutTools(text)))) {
          nudged = true;
          this.event({
            kind: "guard", level: "info",
            msg: emptyMarkup ? `${opts.occasion}: model emitted empty/disallowed tool markup, nudging once`
              : `${opts.occasion}: model promised a look without calling tools ("${clip(oneLine(text), 80)}"), nudging once`,
          });
          const nudge = emptyMarkup
            ? opts.occasion === "woken"
              ? "（刚才的工具调用标签不可用，未执行。请只用已声明的可用工具，或直接按“成了 / 要你定 / 没成 / 不用说”格式给出中文结论，不要输出 DSML/XML 工具标签。）"
              : "（刚才输出了不可用的工具调用标签，未执行。请只使用已声明的可用工具，或直接用中文回复结果，不要输出 DSML/XML 工具标签。）"
            : opts.occasion === "woken"
              ? "（你刚才还没有调用工具。现在直接调用 read_agent 查看对话或终端，拿到结果后按“成了 / 要你定 / 没成 / 不用说”格式回。）"
              : "（你刚才只说了要去查看，还没有调用任何工具。现在直接并行调用工具（如 read_agent / list_agents / browser_act），拿到结果后再回答我。）";
          messages.push({ role: "assistant", content: text || "（无有效输出）", ...(res.reasoning ? { reasoning: res.reasoning } : {}) }, { role: "user", content: nudge });
          continue;
        }
        if (goalLedger) {
          const verdict = evaluateStopHookGate(goalLedger, text, {
            oscillationDetected: stagnated,
            verifiedSatisfied: goalLedger.lastVerifiedSatisfied ?? undefined,
          });
          if (!verdict.allowStop && verdict.feedback && round < rounds - 1) {
            this.event({
              kind: "guard",
              level: "info",
              msg: `goal.stop_hook blocked premature finish (${verdict.reason}, attempt=${goalLedger.stopHookBlocks})`,
            });
            messages.push(
              { role: "assistant", content: text, ...(res.reasoning ? { reasoning: res.reasoning } : {}) },
              { role: "user", content: verdict.feedback },
            );
            continue;
          }
          if (!verdict.allowStop && goalLedger.phase === "active") {
            goalLedger.phase = goalLedger.handoffPending ? "resting" : "blocked";
          }
        }
        const isNativeAcpReply = "model" in res && typeof res.model === "string" && res.model.startsWith("acp:");
        if (opts.occasion === "text" && !isNativeAcpReply && !currentUserQuery.startsWith("[系统事件唤醒]")) {
          const tryReadOnlyBackfill = async (missing: readonly OutcomeDomainKey[], checked: readonly OutcomeDomainKey[]): Promise<string | null> => {
            if (readOnlyBackfillUsed || missing.length === 0) return null;
            const summary = await runBoundedReadOnlyBackfill({
              missingDomains: missing, checkedDomains: checked, offeredTools: lastOfferedToolNames, allowTools: opts.allow,
              alreadyUsedTools: new Set(used), userQuery: currentUserQuery, replyText: text, nowMs: this.now(),
              getTasks: () => this.workspace?.listTasks().map((r) => r.task) ?? [], getReminders: () => this.reminders,
              execReadOnlyTool: async (toolName, args) => {
                readOnlyBackfillUsed = true;
                try {
                  const r = await this.tool(toolName, args, turn);
                  used.push(toolName);
                  if (r.step) steps.push(r.step);
                  outcomeVerifier.recordToolResult(toolName, true, args, r.out);
                  return { ok: true, out: r.out };
                } catch (err) {
                  outcomeVerifier.recordToolResult(toolName, false, args, (err as Error).message);
                  return { ok: false, out: (err as Error).message };
                }
              },
            });
            return summary;
          };
          const hasCalRejection = Boolean(turn.calendarWriteRejection || turn.calendarLedger?.blockedWriteAttempted || turn.calendarLedger?.rejectedWrites.length);
          const verified = outcomeVerifier.verifyReply(text, currentUserQuery, { occasion: "text", hasWriteRejection: hasCalRejection });
          const calGuardReply = resolveCalendarWriteReplyGuard({ rejectedReason: turn.calendarWriteRejection, createdTask: turn.lastCreatedCalendarTask, ledger: turn.calendarLedger, replyText: text, nowMs: this.now() });
          if (calGuardReply) return finish(calGuardReply);
          if (verified.isTextTransform) return finish(noEmoji(text));
          if (!verified.allowed && verified.safeFallbackText) {
            const backfilled = verified.missingDomains?.length ? await tryReadOnlyBackfill(verified.missingDomains, verified.checkedDomains ?? []) : null;
            return finish(backfilled ?? verified.safeFallbackText);
          }
          const replyGate = this.proactiveSeam.gateReplyAndPromises(seamTurnId, {
            text, ownerSurface: turn.origin?.channel ?? "app", threadId: turn.origin?.threadId, round: round + 1,
            ...(verified.verifiedCommitment ? { persistedCommitments: [verified.verifiedCommitment], deadlineMs: verified.deadlineMs, expectedToolsForNewPromise: verified.expectedToolsForPromise } : {}),
          });
          if (shouldEnforceReplyClaimGate(replyGate, currentUserQuery, text, used)) {
            const backfilled = replyGate.violation === "repeated_unbacked_look_promise"
              ? await tryReadOnlyBackfill(extractClaimedDomains(`${currentUserQuery} ${text}`), []) : null;
            return finish(backfilled ?? replyGate.safeFallbackText!);
          }
        }
        return finish(noEmoji(text));
      }
      messages.push({ role: "assistant", content: res.content, ...(res.reasoning ? { reasoning: res.reasoning } : {}) });
      if (reportBusy) this.setBusy(true, describeRelayBatchBusyLabel(calls));
      const execCall = async (call: Extract<ContentBlock, { type: "tool_use" }>) => {
        let out: string;
        let step: string | undefined;
        let images: Array<{ mimeType: string; data: string }> | undefined;
        let isError = false;
        const input = (call.input ?? {}) as Record<string, unknown>;
        const phonePrivate = Boolean(appPhone && appPhone.isPrivateTool(call.name));
        const capabilityBlocked = opts.runTracker ? isScheduledToolCapabilityBlocked(call.name, opts.allow, this.pluginMap()) : false;
        opts.runTracker?.beforeToolCall(call.name, input, { capabilityBlocked });
        const toolMod = call.name.startsWith("browser_") ? "browser" : "tool";
        const stepTraceId = `relay_${round}_${call.id}`;
        const runningTitle = this.describeRelayToolRunningTitle(call.name, input);
        closeActiveThinkingStep();
        upsertTraceStep({
          id: stepTraceId,
          title: runningTitle,
          kind: toolMod,
          status: "running",
        });
        if (reportBusy && calls.length === 1) {
          this.setBusy(true, `正在${runningTitle}…`);
        }
        emitLiveDraft(true);
        const toolSpan = rootSpan.child(toolMod, call.name, {
          round,
          ...(goalId ? { goalId } : {}),
          ...(typeof input.op === "string" ? { op: input.op } : {}),
          ...(typeof input.device === "string" ? { device: input.device } : {}),
          ...(typeof input.spaceId === "string" ? { spaceId: input.spaceId } : {}),
        });
        const t0 = Date.now();
        try {
          if (opts.signal?.aborted) throw new Error("cancelled");
          const allowBoundSplitMedia = Boolean(!opts.allow && isExternalPartition && (call.name === "reply_qq" || call.name === "reply_wechat") && typeof input.mediaAssetId === "string");
          if ((opts.allow && !opts.allow.has(call.name)) || (lastOfferedToolNames && !lastOfferedToolNames.has(call.name) && !allowBoundSplitMedia && !isAuditableUnconfirmedCrossChannelGroupCall(call.name, input, turn.origin?.channel))) {
            const disabledMsg = disabledBuiltinToolMessage(call.name, this.pluginMap());
            if (disabledMsg) throw new Error(disabledMsg);
            if (turn.calendarLedger && (call.name === "create_calendar_task" || call.name === "batch_create_calendar_tasks" || call.name === "update_calendar_task")) turn.calendarLedger.blockedWriteAttempted = true;
            throw new Error("本轮未提供该工具，已拒绝执行");
          }
          if (appPhone && !appPhone.allowedAfterRead(call.name)) throw new Error("手机原件不能授权此操作");
          const r = appPhone && phonePrivate && !isImReply(call.name)
            ? await appPhone.execute(call.name,input) : await this.tool(call.name, input, turn, call.id);
          out = r.out;
          step = r.step;
          images = "images" in r ? r.images : undefined;
          toolSpan.end("ok", undefined, { step, hasImages: Boolean(images?.length) });
        } catch (e) {
          if (opts.signal?.aborted) {
            toolSpan.end("aborted", e);
            throw e;
          }
          out = `出错：${(e as Error).message}`;
          isError = true;
          toolSpan.end("error", e);
        }
        const elapsedMs = Math.max(1, Date.now() - t0);
        const inputBrief = turn.image ? "" : argSummary(input);
        const outBrief = clip(oneLine(out), 220);
        const traceDetail = phonePrivate ? undefined : isError
          ? outBrief
          : [inputBrief && inputBrief !== "{}" ? `参数: ${clip(inputBrief, 180)}` : "", outBrief ? `结果: ${outBrief}` : ""]
              .filter(Boolean)
              .join("\n") || undefined;
        upsertTraceStep({
          id: stepTraceId,
          title: step || runningTitle,
          kind: toolMod,
          status: isError || isPluginToolOutputFailure(out) ? "error" : "done",
          durationMs: elapsedMs,
          ...(traceDetail ? { detail: traceDetail } : {}),
        });
        if (reportBusy && !traceSteps.some((s) => s.status === "running")) {
          this.setBusy(true, "正在分析结果，规划下一步…");
        }
        emitLiveDraft(true);
        return { call, input, out, step, images, isError, capabilityBlocked, phonePrivate, ms: elapsedMs };
      };
      const isParallelReadOnlyCall = (c: Extract<ContentBlock, { type: "tool_use" }>) => {
        if (READ_ONLY_TOOLS.has(c.name)) return true;
        if (c.name === "browser_net") {
          return (c.input as Record<string, unknown> | undefined)?.action !== "clear";
        }
        return false;
      };
      const parallel = calls.length > 1 && calls.every(isParallelReadOnlyCall);
      let outcomes: Array<Awaited<ReturnType<typeof execCall>>>;
      try {
        outcomes = parallel
          ? await Promise.all(calls.map(execCall))
          : await (async () => {
              const seq: Array<Awaited<ReturnType<typeof execCall>>> = [];
              for (const c of calls) {
                if (opts.signal?.aborted) {
                  throw new Error("cancelled");
                }
                seq.push(await execCall(c));
              }
              return seq;
            })();
      } catch (err) {
        if (opts.signal?.aborted) {
          rootSpan.end("aborted");
        }
        throw err;
      }
      if (opts.signal?.aborted) {
        deltaBuf?.dispose();
        rootSpan.end("aborted");
        throw new Error("cancelled");
      }
      const results: ContentBlock[] = [];
      for (const item of outcomes) {
        used.push(item.call.name);
        if (item.step) steps.push(item.step);
        if (item.phonePrivate) {
          if (isImReply(item.call.name)) return finish(item.isError ? "未发送。"+item.out.replace(/^出错：/,"") : item.out);
          results.push({type:"tool_result",tool_use_id:item.call.id,content:clip(item.out,6000),is_error:item.isError || undefined});
          continue; // No raw private tool args/results in traces, timeline, memory or promise ledgers.
        }
        this.event({
          kind: "assistant.tool",
          level: item.isError ? "warn" : "info",
          msg: `${opts.occasion} ${item.call.name} ${item.isError ? "failed" : "ok"} ${item.ms}ms${item.isError ? `: ${clip(oneLine(item.out), 200)}` : ""}`,
          data: {
            traceId: rootSpan.traceId,
            ...(goalId ? { goalId } : {}),
            round,
            args: turn.image ? undefined : argSummary(item.input),
            result: item.isError || turn.image ? undefined : clip(oneLine(item.out), 200),
          },
        });
        if (!item.isError) notes.push(clip(oneLine(item.out), NOTE_CHARS));
        opts.runTracker?.recordToolCall(item.call.name, item.input, item.isError, item.isError ? undefined : item.out, item.step, { capabilityBlocked: item.capabilityBlocked });
        outcomeVerifier.recordToolResult(item.call.name, !item.isError, item.input, item.out);
        const persistedRef = !item.isError ? outcomeVerifier.latestPersistedCommitmentForTool(item.call.name) : undefined;
        this.proactiveSeam.recordToolExecution(seamTurnId, { toolName: item.call.name, ok: !item.isError, outputSummary: item.out, targetId: persistedRef?.id ?? extractSeamToolTargetId(item.input, item.call.id), ...(persistedRef ? { persistedCommitment: persistedRef } : {}) });
        results.push({ type: "tool_result", tool_use_id: item.call.id, content: clip(item.out, 6000), is_error: item.isError || undefined });
        if (item.images?.length) {
          for (const img of item.images) {
            results.push({ type: "image", mimeType: img.mimeType, data: img.data });
          }
        }
      }
      if (turn.image) return finish(turn.image.receipt(turn.generatedAttachments, outcomes.some(o => o.isError)));
      if (turn.pluginChat?.intent && turn.pluginChat.receipt) return finish(turn.pluginChat.receipt.summary);
      const roundSig = calls
        .map((c) => `${c.name}:${JSON.stringify(c.input ?? {})}`)
        .join("|");
      const outFingerprint = outcomes
        .map((o) => `${o.isError ? "E" : "O"}:${createHash("sha256").update(o.out).digest("hex").slice(0, OSCILLATION_HASH_HEX_LEN)}`)
        .join("|");
      const stateSig = `${roundSig}#${outFingerprint}`;
      oscillationSignatures.push(stateSig);
      const osc = detectToolOscillation(oscillationSignatures, { requireFullCycle: true });
      if (stateSig === lastCallSignature) {
        identicalCallStreak += 1;
      } else {
        lastCallSignature = stateSig;
        identicalCallStreak = 1;
      }
      if (goalLedger) {
        for (const item of outcomes) {
          const outText = item.out;
          const handoffBlocked =
            /agentHandoff|等待用户协助|等待用户接管|AGENT_HANDOFF_PENDING|STOPPED_BY_PERSON|USER_STOPPED|TAKEN_OVER/.test(
              outText,
            );
          const visualEffect = /visualDiff=changed:false|relevant:false/.test(outText)
            ? "no_visible_effect"
            : /visualDiff=changed:true[^\n]*relevant:true/.test(outText)
              ? "changed"
              : "unknown";
          const verifiedSatisfied = /verified=satisfied/.test(outText)
            ? true
            : /verified=failed/.test(outText)
              ? false
              : null;
          const stepOk = !item.isError && !/\bok=false\b/.test(outText);
          const handoffResolved =
            item.call.name === "browser_act" &&
            !handoffBlocked &&
            stepOk &&
            (/\bownership=agentWorking\b/.test(outText) || (item.input as { op?: unknown }).op === "resume");
          recordGoalCheckpoint(goalLedger, {
            round,
            tool: item.call.name,
            summary: clip(oneLine(outText), NOTE_CHARS),
            ok: stepOk,
            visualEffect,
            handoffBlocked,
            ...(handoffBlocked ? { handoffReason: clip(oneLine(outText), NOTE_CHARS) } : {}),
            ...(handoffResolved ? { handoffResolved: true } : {}),
            verifiedSatisfied,
            satisfyNextOnly: goalLedger.criteria.length > 1,
          });
          this.event({
            kind: "goal.checkpoint",
            level: handoffBlocked ? "warn" : "info",
            msg: `goal(${goalId}) r=${round + 1}/${rounds} ${item.call.name} visual=${visualEffect}${handoffBlocked ? " [handoff]" : ""}`,
            data: {
              traceId: rootSpan.traceId,
              goalId,
              round: round + 1,
              tool: item.call.name,
              ok: !item.isError && !/\bok=false\b/.test(outText),
              visualEffect,
              handoffBlocked,
              verifiedSatisfied,
              phase: goalLedger.phase,
            },
          });
        }
        const lastStepLabel =
          outcomes
            .map((o) => o.step || o.call.name)
            .filter(Boolean)
            .join(" / ") || `第 ${round + 1} 轮`;
        opts.onGoalProgress?.({
          round: round + 1,
          maxRounds: rounds,
          phase: goalLedger.phase,
          lastStep: lastStepLabel,
          handoffPending: goalLedger.handoffPending,
        });
      }
      const steered = opts.drainSteering?.() ?? [];
      if (steered.length > 0) {
        results.push({
          type: "text",
          text: `（主人实时补充指令，请立刻按此调整方向：${steered.join("；")}）`,
        });
      }
      const periodicStagnated =
        osc.oscillating && (osc.kind === "identical_streak" || osc.streak >= 4);
      const isInteractiveOscillation =
        (identicalCallStreak >= MAX_CONSECUTIVE_IDENTICAL_TOOL_CALLS || periodicStagnated) &&
        calls.some((c) => INTERACTIVE_EXPLORATION_TOOLS.has(c.name));
      const adaptiveDecision = adaptiveStrategy.observeRound({
        round,
        calls: outcomes.map((o) => ({
          name: o.call.name,
          input: o.input,
          out: o.out,
          isError: o.isError,
        })),
        oscillating: isInteractiveOscillation,
        oscillationKind: isInteractiveOscillation
          ? osc.kind === "periodic_loop"
            ? "periodic_loop"
            : "identical_streak"
          : "none",
        oscillationPeriod: osc.period,
      });
      if (adaptiveDecision.nudges.length > 0) {
        for (const nudge of adaptiveDecision.nudges) {
          results.push({ type: "text", text: nudge });
        }
        this.event({
          kind: "guard",
          level: adaptiveDecision.shouldHardBreak ? "warn" : "info",
          msg: `adaptive.${adaptiveDecision.reason} (stage=${adaptiveDecision.stage}, round=${round + 1}/${rounds})`,
          data: {
            traceId: rootSpan.traceId,
            ...(goalId ? { goalId } : {}),
            stage: adaptiveDecision.stage,
            reason: adaptiveDecision.reason,
          },
        });
      }
      if (adaptiveDecision.shouldHardBreak) {
        stagnated = true;
        if (goalLedger) goalLedger.oscillationDetected = true;
      }
      if (opts.maxRounds === undefined && opts.occasion === "text") {
        const targetBudget = resolveTurnRoundBudget({
          occasion: opts.occasion,
          userQuery: currentUserQuery,
          usedTools: used,
          stagnated,
          goalMode: Boolean(goalLedger),
        });
        if (!stagnated && targetBudget > rounds) {
          rounds = targetBudget;
        } else if (stagnated && rounds > round + 2) {
          rounds = round + 2;
        }
      }
      if (reportBusy) {
        this.setBusy(true, round === rounds - 2 ? "正在汇总结果…" : "正在分析结果，规划下一步…");
      }
      // The round after next does not exist: say so, so the answer comes instead of another look.
      if (round === rounds - 2) results.push({ type: "text", text: opts.occasion === "woken" ? "（这是最后一次查看，下一条直接按格式回。）" : "（这是最后一次查看。下一条就回答，别再调工具。）" });
      messages.push({ role: "user", content: results });
      currentLiveText = text;
      emitLiveDraft(true);
    }
    // Out of rounds: one more answer, from what was found, with no further look. The tools stay
    // declared (the history holds tool calls); a call the model still makes is not run.
    if (goalLedger && goalLedger.phase === "active") {
      goalLedger.phase = goalLedger.handoffPending ? "resting" : "blocked";
    }
    const lastMsg = messages[messages.length - 1];
    if (lastMsg && Array.isArray(lastMsg.content)) {
      lastMsg.content.push({ type: "text", text: getOutOfRoundsPrompt(opts.occasion) });
    } else {
      messages.push({ role: "user", content: getOutOfRoundsPrompt(opts.occasion) });
    }
    currentRound = rounds;
    try {
      const said = noEmoji(textOf((await answer({ toolChoice: "none" })).content));
      this.event({ kind: "assistant.turn", level: "warn", msg: `${opts.occasion}: used all ${rounds} rounds, answered from what was found${said ? "" : " (empty)"}` });
      if (said) return finish(said);
    } catch (e) {
      if (opts.signal?.aborted) throw e;
      this.event({ kind: "assistant.turn", level: "warn", msg: `${opts.occasion}: used all ${rounds} rounds, the last answer failed: ${clip((e as Error).message, 160)}` });
    }
    // Nothing came: whatever was done is still reported as it really ended.
    const done = turn.facts.actions.filter((a) => a.state !== "pending");
    const tail = done.length ? `办了的：${done.map((a) => `${a.title ?? a.kind}${a.state === "done" ? "成了" : a.state === "outcome_unknown" ? "结果待确认" : "没成"}`).join("，")}。` : "";
    return {
      ...finish(opts.occasion === "text" ? `查了几轮还没理清。${tail}你告诉我具体看哪个 agent？` : opts.occasion === "call" ? `查了几轮还没理清。${tail}你说具体看哪个？` : ""),
    };
    } finally {
      if (!finishedCleanly) {
        markReminderJournalTurnErrored(this.store, outcomeVerifier.createdReminderIds());
        if (turn.createdCalendarTaskIds?.length) markCalendarJournalTurnErrored(this.store, turn.createdCalendarTaskIds);
      }
      deltaBuf?.dispose();
    }
  }

  /** Whether actions in this run happen at once: always in a call, and in chats unless the person wants to be asked. */
  private direct(turn: Turn): boolean {
    return turn.occasion === "call" || this.confirmMode() === "never";
  }

  // -------------------------------------------------------------------------
  // Tools
  // -------------------------------------------------------------------------

  private deviceName(id: string): string {
    return this.host.devices().find((d) => d.id === id)?.name ?? "未知电脑";
  }

  private agentLine(a: Agent): string {
    const since = a.statusSince ? `（${ago(this.now() - a.statusSince)}）` : "";
    const where = [this.deviceName(a.deviceId), a.where].filter(Boolean).join(" / ");
    const folder = a.cwd ? a.cwd.split("/").filter(Boolean).pop() : "";
    const queued = a.queued ? ` | 输入框里排着 ${a.queued} 条没处理` : "";
    return `${a.key} | ${this.handleOf(a)} | 「${titleOf(a)}」 | ${a.harness} | ${STATUS_ZH[a.status]}${since} | ${where}${folder ? ` | ${folder}` : ""}${queued}`;
  }

  /**
   * The agent the person means: by key or terminal id, else by any name it goes
   * by (short name, herdr name, title, space, tab, folder, program, computer),
   * heard through speech recognition ("黑的演示端那边" is the space herdr演示端).
   * Nothing close enough: the error lists the closest ones instead of a bare "not found".
   */
  resolveAgent(ref: unknown): Agent {
    if (typeof ref !== "string" || !ref.trim()) throw new Error("需要 agent");
    const r = ref.trim().replace(/[「」]/g, "");
    const all = this.host.agents();
    const exact = all.find((a) => a.key === r);
    if (exact) return exact;
    const byLocal = all.filter(
      (a) => `${a.source}:${a.localId}` === r || a.localId === r || a.key.endsWith(`/${r}`) || `${this.deviceName(a.deviceId)}/${a.localId}`.toLowerCase() === r.toLowerCase(),
    );
    if (byLocal.length === 1) return byLocal[0]!;
    if (!foldName(r)) throw new Error("需要 agent");
    const handles = this.handles();
    const pool = all.filter((a) => !a.isShell);
    const names = (a: Agent) => agentNames(a, handles.get(a.key), this.deviceName(a.deviceId));
    const pick = pickOne(r, pool, names);
    if ("hit" in pick) return pick.hit;
    if ("several" in pick) {
      throw new Error(`「${r}」对得上 ${pick.several.length} 个 agent，用 key 指定；分不清就问我是哪个：\n${pick.several.slice(0, 6).map((s) => this.agentLine(s.item)).join("\n")}`);
    }
    if (!pool.length) throw new Error("现在一个 agent 都没有");
    const near = pick.none.length ? pick.none.map((s) => s.item) : [...pool].sort((a, b) => (b.statusSince ?? 0) - (a.statusSince ?? 0)).slice(0, 5);
    throw new Error(`没有完全对得上「${r}」的 agent。最接近的几个（话是语音转的，名字可能听岔了；挑最像的那个用它的 key，真分不清再问我）：\n${near.map((a) => this.agentLine(a)).join("\n")}`);
  }

  /** A call to a computer; an older herdr-pocket there answers "unknown method" for newer features. */
  private async ask<M extends RpcMethod>(
    deviceId: string,
    method: M,
    params: RpcParams<M>,
    timeoutMs = 15_000,
    signal?: AbortSignal,
  ): Promise<RpcResult<M>> {
    try {
      return await raceWithAbortSignal(this.host.call(deviceId, method, params, timeoutMs), signal);
    } catch (e) {
      if (signal?.aborted) throw new Error("cancelled");
      if (/^unknown method/i.test((e as Error).message)) throw new Error(`「${this.deviceName(deviceId)}」上的 herdr-pocket 版本旧，还没有这个功能，要先在那台电脑上更新`);
      throw e;
    }
  }

  /** The named computer, or every online one when none is named; a failing computer becomes a line, not a failure. */
  private async onHosts<T>(device: unknown, fn: (id: string) => Promise<T>, fallbackHostId?: string, extraCtx?: HostDeviceResolveContext): Promise<{ got: Array<{ id: string; value: T }>; failed: string[] }> {
    if (!isAllHostsSelector(device)) {
      const id = this.resolveDevice(device, fallbackHostId, extraCtx);
      return { got: [{ id, value: await fn(id) }], failed: [] };
    }
    const hosts = this.host.devices().filter((d) => d.kind === "host" && d.online);
    if (!hosts.length) throw new Error("现在没有电脑在线");
    const got: Array<{ id: string; value: T }> = [];
    const failed: string[] = [];
    await Promise.all(
      hosts.map(async (d) => {
        try {
          got.push({ id: d.id, value: await fn(d.id) });
        } catch (e) {
          failed.push(`${d.name}：${(e as Error).message}`);
        }
      }),
    );
    if (!got.length) throw new Error(failed.join("；"));
    return { got, failed };
  }

  /** Reads a session on the named computer, or on whichever online computer has it. */
  private async findSession(device: unknown, params: RpcParams<"sessions.read">): Promise<{ id: string; value: RpcResult<"sessions.read"> }> {
    const { got, failed } = await this.onHosts(device, (id) => this.ask(id, "sessions.read", params));
    const hit = got.find((g) => g.value?.session);
    if (!hit) throw new Error(failed.length ? failed.join("；") : "没有找到这个会话");
    return hit;
  }

  private sessionLine(deviceId: string, s: SessionInfo): string {
    const folder = s.cwd ? s.cwd.split("/").filter(Boolean).pop() : "";
    const open = s.agent ? this.host.agents().find((a) => a.key === s.agent) : undefined;
    return [
      this.deviceName(deviceId),
      s.key,
      `「${clip(oneLine(s.title || s.preview || "没有标题"), 40)}」`,
      [s.harness, s.model].filter(Boolean).join(" "),
      s.status === "working" ? "在跑" : `${ago(this.now() - s.updatedAt)}前`,
      s.costUsd !== undefined ? `$${s.costUsd.toFixed(2)}` : "",
      folder,
      open ? `正开在 agent「${titleOf(open)}」里` : s.parent ? "子 agent 的会话" : "",
    ]
      .filter(Boolean)
      .join(" | ");
  }

  /** Space or tab by id or by name ("空间" / "空间/标签"), for people who say names. */
  private findInLayout(spaces: LayoutSpace[], ref: unknown): { space: LayoutSpace; tab?: LayoutSpace["tabs"][number] } {
    if (typeof ref !== "string" || !ref.trim()) throw new Error("要说是哪个空间或标签");
    const r = ref.trim();
    for (const sp of spaces) {
      if (sp.id === r) return { space: sp };
      const tab = sp.tabs.find((t) => t.id === r);
      if (tab) return { space: sp, tab };
    }
    const [spName, tabName] = r.split("/").map((x) => x.trim());
    const space = pickSpace(spaces, spName!);
    if (!tabName) return { space };
    const tab = space.tabs.find((t) => t.name === tabName) ?? space.tabs.find((t) => foldName(t.name) === foldName(tabName));
    if (!tab) throw new Error(`空间「${space.name}」里没有标签「${tabName}」，有：${space.tabs.map((t) => t.name).join("、") || "没有标签"}`);
    return { space, tab };
  }

  /** Checks a desktop command against the live layout and says in words what it will do. */
  private async describeHerdr(deviceId: string, command: HerdrCommand, raw: Record<string, unknown>): Promise<{ args: Record<string, unknown>; summary: string }> {
    const { spaces } = await this.ask(deviceId, "herdr.layout", {});
    const args = { ...raw };
    // A terminal may be named the way agents are: by key or by title.
    if (typeof args.terminal === "string" && !/^t[0-9a-z]+$/.test(args.terminal)) {
      const a = this.resolveAgent(args.terminal);
      if (a.deviceId !== deviceId) throw new Error(`「${titleOf(a)}」不在「${this.deviceName(deviceId)}」上`);
      args.terminal = a.localId;
    }
    const where = this.deviceName(deviceId);
    const [scope, verb] = command.split(".") as [string, string];
    const terminalName = (t: unknown) => {
      for (const sp of spaces) for (const tab of sp.tabs) for (const x of tab.terminals) if (x.terminal === t || x.agent === t) return `「${clip(x.title || x.terminal, 30)}」`;
      return `终端 ${String(t)}`;
    };
    if (scope === "space" || scope === "tab") {
      const hit = this.findInLayout(spaces, args.id);
      if (scope === "tab" && !hit.tab) throw new Error("这是一个空间，不是标签；标签用它的 id，或写成“空间名/标签名”");
      args.id = scope === "space" ? hit.space.id : hit.tab!.id;
      const name = scope === "space" ? `空间「${hit.space.name}」` : `「${hit.space.name}」的标签「${hit.tab!.name}」`;
      const terminals = scope === "space" ? hit.space.tabs.reduce((n, t) => n + t.terminals.length, 0) : hit.tab!.terminals.length;
      const what: Record<string, string> = {
        rename: `把${name}改名为「${String(args.name ?? "")}」`,
        move: `把${name}移到第 ${String(args.index)} 位`,
        select: `在桌面显示${name}`,
        settle: `收起${name}`,
        unsettle: `把${name}放回列表`,
        close: `关闭${name}，里面的 ${terminals} 个终端会结束`,
      };
      return { args, summary: `${where}：${what[verb] ?? command}` };
    }
    if (command === "pane.split") return { args, summary: `${where}：把窗格向${args.direction === "down" ? "下" : "右"}分开，新开一个 ${String(args.launcher ?? "终端")}` };
    if (command === "pane.close") return { args, summary: `${where}：关闭一个窗格，它的终端会结束` };
    if (command === "terminal.pin") return { args, summary: `${where}：${args.pinned === false ? "取消置顶" : "置顶"}${terminalName(args.terminal)}` };
    return { args, summary: `${where}：${HERDR_COMMANDS[command].about.split("；")[0]}${args.terminal ? `（${terminalName(args.terminal)}）` : ""}` };
  }

  /**
   * Does an action now, or leaves it waiting for the person, as the setting
   * says. What comes back is the real outcome in words the model must keep to.
   */
  private async act(a: Omit<AssistantAction, "id" | "state" | "createdAt">, turn: Turn, ask: string, verb: string): Promise<{ out: string; step: string }> {
    if (!this.direct(turn)) {
      const act = this.propose(a).action!;
      turn.facts.actions.push({ kind: act.kind, state: "pending", agent: act.agent, title: act.agentTitle, seq: ++turn.facts.seq });
      return { out: `已生成待确认操作 ${act.id}，还没执行：${act.summary}。现在什么都还没发生，不能说已经办了。${ask}`, step: `准备${verb}` };
    }
    const item = this.propose(a, "running");
    const done = await this.execute(item);
    turn.facts.actions.push({ kind: done.kind, state: done.state, agent: done.agent, title: done.agentTitle ?? done.summary, result: done.result, seq: ++turn.facts.seq });
    return { out: this.outcome(done), step: done.state === "done" ? verb : `${verb}没成` };
  }

  /**
   * Acting at once on an agent not read in this turn: read it first and hold
   * the action once, so a wrong pick shows before anything reaches an agent.
   * Asking first needs none of this: the card lets the person check.
   */
  private async readFirst(a: Agent, turn: Turn, verb: "发" | "按"): Promise<{ out: string; step: string } | null> {
    if (!this.direct(turn) || turn.facts.reads.some((r) => r.agent === a.key) || turn.checked?.has(a.key)) return null;
    (turn.checked ??= new Set()).add(a.key);
    const again = "是它就原样再调用一次；不是它就换成对的 agent，拿不准就问我指的是哪个。";
    try {
      const seen = await this.tool("read_agent", verb === "按" ? { agent: a.key, what: "terminal", lines: 30 } : { agent: a.key, limit: 8 }, turn);
      return { out: `还没${verb}：先核对是不是它。\n${seen.out}\n${again}`, step: seen.step ?? `看了「${titleOf(a)}」` };
    } catch (e) {
      return { out: `还没${verb}：读不到「${titleOf(a)}」（${(e as Error).message}）。${again}`, step: `没读到「${titleOf(a)}」` };
    }
  }

  /** The tool result for an action that ran: only what really happened. */
  private outcome(act: AssistantAction): string {
    if (act.state === "outcome_unknown") {
      return `结果待确认：${act.summary}。原因：${act.result ?? "操作发出后连接中断或超时"}。请照实告知对方当前状态不确定，请先查看目标状态再决定是否重做，绝不要声称没办成或自动重试。`;
    }
    if (act.state !== "done") return `没办成：${act.summary}。原因：${act.result ?? "不清楚"}。照实告诉我没成和原因，不要说办了。`;
    const head = `办了：${act.summary}。结果：${act.result ?? "成了"}。`;
    if (act.kind === "send") return `${head}它还没有回复：不要说它回了什么。要知道它怎么回，等它停下来再用 read_agent 读；我要你盯着就用 set_reminder（until=finished），它停下时会自动告诉我。`;
    if (act.kind === "create" || act.kind === "resume") {
      const modelWarn =
        act.kind === "create" && /未能指定|未能生效|未回报模型是否生效/.test(act.result ?? "")
          ? "注意：所请求的模型或思考等级没有生效，请如实向对方说明原因，不要声称已按指定模型启动，可建议改用 set_agent_model 或换一个支持的程序。"
          : "";
      return `${head}${modelWarn}新 agent 过几秒会出现在列表里。`;
    }
    return head;
  }

  private describeRelayToolRunningTitle(name: string, input: Record<string, unknown>): string {
    return describeRelayToolRunningTitle(name, input);
  }

  private async tool(name: string, input: Record<string, unknown>, turn: Turn, toolUseId?: string): Promise<{ out: string; step?: string; images?: Array<{ mimeType: string; data: string }> }> {
    if (isPluginChatTool(name)) return chatPluginTool(name, input,
      turn.occasion === "text" && !turn.isBackgroundTask && !turn.origin ? turn.pluginChat : undefined);
    if (
      !turn.isBackgroundTask &&
      this.busy &&
      (name.startsWith("browser_") || name.startsWith("computer_") || name.startsWith("opencu_"))
    ) {
      this.turnSlots.setForegroundExclusive(true);
    }
    const blocked = disabledBuiltinToolMessage(name, this.pluginMap());
    if (blocked) return { out: blocked };
    const isManagedChannelReply = Object.values(CHANNEL_REPLY_TOOL_MAP).includes(name);
    const rawChannelReplyConfirmed = isManagedChannelReply && input.confirmed === true;
    // Resolve before hashing: a changed set of online hosts must not redirect an approval.
    const approval = input.approvedActionId;
    const desktop = name === "computer_act" || (name === "run_action_chain" && this.store.getSetting(SETTING_ACTION_CHAIN_ENABLED) === true)
      ? desktopDestination(this.host.devices(), name, input, turn, this.fiveLayer.safetyApprovals) : undefined;
    if (desktop) input = { ...input, device: desktop.id, hostCreatedAt: desktop.createdAt };
    const safetyCheck = evaluateToolSafetyBoundaryForTurn(name, input, this.fiveLayer, {
      askFirst: !this.direct(turn),
      ownerDelegatedBrowserResume: this.isOwnerDelegatedResumeTurn(turn),
      singleOutboundGatewayManaged: isManagedChannelReply,
    });
    if (safetyCheck.blocked) {
      this.propose({ kind: "safety_boundary", summary: safetyCheck.approvalCard.summary, toolName: safetyCheck.approvalCard.toolName, safetyActionId: safetyCheck.approvalCard.actionId, safetyPayloadHash: safetyCheck.approvalCard.payloadHash, args: safetyCheck.approvalCard.redactedArgs }, "pending");
      return safetyCheck.result;
    }
    input = rawChannelReplyConfirmed ? { ...safetyCheck.sanitizedArgs, confirmed: true } : safetyCheck.sanitizedArgs;
    if (desktop && safetyCheck.decision.riskClass === "local_safe") {
      const card = desktopDecision(desktop, this.fiveLayer.safetyApprovals, name, input, approval,
        safetyCheck.decision.payloadHash, this.direct(turn), OPENCU_READ_ONLY_TOOLS);
      if (card) {
        this.propose({ kind: "safety_boundary", summary: card.summary, toolName: name, safetyActionId: card.actionId,
          safetyPayloadHash: card.payloadHash, args: card.redactedArgs });
        return { out: "尚未执行，需要你先确认：" + card.summary + "。请用户确认操作卡，批准后用原参数带 approvedActionId=" +
          card.actionId + " 执行一次。", step: "等待确认桌面操控" };
      }
    }
    if (name === CONNECTOR_SETUP_TOOL_NAME) {
      if (!this.connectorSetupFlow) return { out: "当前中继未启用内联接入卡片流。", step: "检查连接接入流" };
      const latestUser = [...this.items].reverse().find((i) => i.role === "user");
      const res = await this.connectorSetupFlow.requestSetupReady(input, { fallbackResumeTask: latestUser?.text?.trim() });
      return { out: res.out, step: res.step };
    }
    if (isDynamicConnectorToolName(name) && this.connectorSetupFlow) {
      return await this.connectorSetupFlow.executeDynamicTool(name, name === "connector_feishu_user_send" && safetyCheck.decision.allowed && safetyCheck.decision.riskClass === "high_risk_write" ? { ...input, humanConfirmed: true } : input);
    }
    switch (name) {
      case "list_agents": {
        const status = typeof input.status === "string" ? input.status : "all";
        const query = typeof input.query === "string" ? input.query.trim() : "";
        let list = this.host.agents().filter((a) => (input.include_shells ? true : !a.isShell));
        if (status !== "all") list = list.filter((a) => a.status === status);
        if (typeof input.device === "string" && input.device) {
          const id = this.resolveDevice(input.device);
          list = list.filter((a) => a.deviceId === id);
        }
        if (query) {
          // By any name it goes by, the way the person says it.
          const handles = this.handles();
          const ranked = rank(query, list, (a) => agentNames(a, handles.get(a.key), this.deviceName(a.deviceId)));
          const plain = query.toLowerCase();
          const hit = new Set(ranked.filter((s) => s.score >= MATCH_MIN).map((s) => s.item));
          list = list.filter((a) => hit.has(a) || `${titleOf(a)} ${a.cwd ?? ""} ${a.harness} ${a.where ?? ""}`.toLowerCase().includes(plain));
        }
        const order: Record<AgentStatus, number> = { blocked: 0, working: 1, done: 2, idle: 3, unknown: 4 };
        list.sort((a, b) => order[a.status] - order[b.status] || (b.statusSince ?? 0) - (a.statusSince ?? 0));
        const shown = list.slice(0, 40);
        const out = shown.length
          ? `key | 叫法 | 标题 | 程序 | 状态 | 位置 | 文件夹\n${shown.map((a) => this.agentLine(a)).join("\n")}${list.length > shown.length ? `\n…还有 ${list.length - shown.length} 个` : ""}`
          : "没有符合条件的 agent。";
        return { out, step: `看了 ${list.length} 个 agent` };
      }
      case "list_devices": {
        const agents = this.host.agents();
        const out = this.host
          .devices()
          .map((d) =>
            d.kind === "host"
              ? `${d.id} | ${d.name} | 电脑 | ${d.online ? "在线" : `离线（${ago(this.now() - d.lastSeenAt)}前）`} | ${agents.filter((a) => a.deviceId === d.id && !a.isShell).length} 个 agent`
              : `${d.id} | ${d.name} | 手机 | ${d.online ? "在线" : "离线"}`,
          )
          .join("\n");
        return { out: out || "还没有设备", step: "看了设备列表" };
      }
      case "read_agent": {
        const a = this.resolveAgent(input.agent);
        turn.facts.reads.push({ agent: a.key, seq: ++turn.facts.seq });
        const what = /^(?:term|terminal)$/i.test(String(input.what ?? "").trim()) || !a.sessionKey ? "terminal" : "conversation";
        if (what === "terminal") {
          const lines = Math.min(Math.max(Number(input.lines ?? 60) || 60, 10), 300);
          const r = await this.host.call(a.deviceId, "terminal.read", { agent: a.key, lines }, 15_000);
          const text = (r.text ?? "").split("\n").map((l) => l.trimEnd()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
          turn.outreach?.observe(text);
          return { out: `${this.agentLine(a)}\n终端最后 ${lines} 行：\n${tail(text, 5000)}`, step: `看了「${titleOf(a)}」的终端` };
        }
        const limit = Math.min(Math.max(Number(input.limit ?? 30) || 30, 4), 80);
        const before = typeof input.before === "string" && input.before.trim() ? input.before.trim() : undefined;
        const breakerState = this.hostEventsBreaker.check(a.deviceId, this.now());
        if (breakerState.open) {
          return {
            out: `${this.agentLine(a)}\n这台电脑刚连续多次响应超时，已进入 ${Math.ceil(breakerState.remainingMs / 1000)} 秒过载退避保护，请稍后再读对话或先查看终端。`,
            step: `跳过过载电脑「${this.deviceName(a.deviceId)}」的对话读取`,
          };
        }
        let r;
        try {
          r = await this.host.call(a.deviceId, "session.events", { agent: a.key, limit, ...(before ? { before } : {}) }, 15_000);
          this.hostEventsBreaker.recordSuccess(a.deviceId);
        } catch (err) {
          const tripped = this.hostEventsBreaker.recordError(a.deviceId, err, this.now());
          if (tripped.opened) {
            this.event({ kind: "wake", level: "warn", msg: `session.events circuit breaker opened 30s for host ${a.deviceId} (${tripped.consecutiveTimeouts} timeouts)` });
          }
          throw err;
        }
        if (turn.outreach) for (const event of r.events) {
          if (event.kind === "assistant_message") turn.outreach.observe(event.text);
          if (event.kind === "tool_result" && event.is_error) turn.outreach.observe(event.output);
        }
        const more = r.more && r.nextBefore ? `\n（更早的对话还有，传 before=${r.nextBefore} 接着读）` : "";
        return {
          out: `${this.agentLine(a)}\n最近的对话：\n${tail(renderEvents(r.events), AGENT_CONVERSATION_CLIP_CHARS)}${more}`,
          step: `读了「${titleOf(a)}」的对话`,
        };
      }
      case "list_files": {
        const path = typeof input.path === "string" && input.path.trim() ? input.path.trim() : undefined;
        const cwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : undefined;
        const limit = Math.min(Math.max(Number(input.limit ?? 80) || 80, 1), ASSISTANT_LIST_FILES_MAX_ENTRIES);
        const hidden = input.hidden === true;
        if (typeof input.agent === "string" && input.agent.trim()) {
          const a = this.resolveAgent(input.agent);
          const relPath = normalizeAgentRelativeFilePath(path, a.cwd, { omitRoot: true });
          const r = await this.host.call(a.deviceId, "files.list", { agent: a.key, ...(relPath ? { path: relPath } : {}), hidden, limit }, 15_000);
          turn.outreach?.observe(r.entries[0]?.path);
          const lines = r.entries.slice(0, limit).map((e) => `${e.kind === "dir" ? "dir " : "file"} ${e.path}${e.size !== undefined ? ` (${e.size}B)` : ""}`);
          return {
            out: `目录：${r.root}${r.path ? `/${r.path}` : ""}\n${lines.join("\n") || "（目录为空）"}${r.truncated ? "\n…（目录项较多，可进入子目录查看）" : ""}`,
            step: `查看了「${titleOf(a)}」目录`,
          };
        }
        const id = this.resolveTurnDevice(input.device, turn, cwd ?? path);
        const r = await this.host.call(id, "files.list", { ...(cwd ? { cwd } : {}), ...(path ? { path } : { cwd: cwd ?? "~" }), hidden, limit }, 15_000);
        turn.outreach?.observe(r.entries[0]?.path);
        const lines = r.entries.slice(0, limit).map((e) => `${e.kind === "dir" ? "dir " : "file"} ${e.path}${e.size !== undefined ? ` (${e.size}B)` : ""}`);
        return {
          out: `电脑「${this.deviceName(id)}」目录：${r.root}${r.path ? `/${r.path}` : ""}\n${lines.join("\n") || "（目录为空）"}${r.truncated ? "\n…（目录项较多，可进入子目录查看）" : ""}`,
          step: `列出了「${this.deviceName(id)}」目录`,
        };
      }
      case "read_file": {
        const path = typeof input.path === "string" ? input.path.trim() : "";
        if (!path) throw new Error("需要提供文件路径 path");
        const cwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : undefined;
        const offset = typeof input.offset === "number" && Number.isFinite(input.offset) && input.offset > 0 ? Math.floor(input.offset) : 0;
        const maxBytes = Math.min(
          Math.max(Number(input.max_bytes ?? ASSISTANT_READ_FILE_DEFAULT_BYTES) || ASSISTANT_READ_FILE_DEFAULT_BYTES, 1024),
          ASSISTANT_READ_FILE_MAX_BYTES,
        );
        let r;
        let label = path;
        if (typeof input.agent === "string" && input.agent.trim()) {
          const a = this.resolveAgent(input.agent);
          const relPath = normalizeAgentRelativeFilePath(path, a.cwd) ?? path;
          r = await this.host.call(a.deviceId, "files.read", { agent: a.key, path: relPath, offset, maxBytes }, 15_000);
          label = `${titleOf(a)}/${r.path}`;
        } else {
          const id = this.resolveTurnDevice(input.device, turn, cwd ?? path);
          r = await this.host.call(id, "files.read", { ...(cwd ? { cwd } : {}), path, offset, maxBytes }, 15_000);
          label = `${this.deviceName(id)}:${r.path}`;
        }
        if (r.binary) {
          return { out: `文件 ${label}（${r.size}B）是二进制/媒体文件（${r.kind ?? "binary"}），未展开文本内容。`, step: `检查了文件 ${clip(path, 24)}` };
        }
        const text = r.text ?? "";
        turn.outreach?.observe(text);
        const actualOffset = typeof r.offset === "number" && Number.isFinite(r.offset) && r.offset >= 0 ? Math.floor(r.offset) : offset;
        const nextOffset = actualOffset + r.bytes;
        const more = r.truncated
          ? `\n…（已读 ${actualOffset}..${nextOffset} / 共 ${r.size} 字节，传 offset=${nextOffset} 可继续读后面内容）`
          : "";
        return {
          out: `文件 ${label}（${r.size}B）：\n${text}${more}`,
          step: `读取了文件 ${clip(path, 24)}`,
        };
      }
      case "list_launchers": {
        // No computer named: every computer that is on, one block each ("能建哪些", "各台电脑上有什么 agent").
        const named = typeof input.device === "string" && input.device.trim();
        const ids = named ? [this.resolveDevice(input.device)] : this.host.devices().filter((d) => d.kind === "host" && d.online).map((d) => d.id);
        if (!ids.length) throw new Error("现在没有在线的电脑");
        const blocks = await Promise.all(
          ids.map(async (id) => {
            try {
              const r = await this.host.call(id, "spaces.list", {}, 15_000);
              const progs = r.launchers.filter((l) => l.id !== "shell");
              return [
                `【${this.deviceName(id)}】${r.canCreate ? "可以新建" : `现在不能新建：${r.reason ?? "未知原因"}`}`,
                `装了 ${progs.length} 个 agent 程序：${progs.map((l) => formatLauncherLine(l, r.typesTask)).join("、") || "无"}；另外能开普通终端`,
                `空间：${r.spaces.map((s) => `${s.id}=${s.name}${s.folder ? `（${s.folder}）` : ""}`).join("、") || "无"}`,
                `常用文件夹：${r.folders.slice(0, 10).join("、") || "无"}`,
              ].join("\n");
            } catch (e) {
              return `【${this.deviceName(id)}】查不到：${(e as Error).message}`;
            }
          }),
        );
        return { out: blocks.join("\n\n"), step: ids.length === 1 ? `看了「${this.deviceName(ids[0]!)}」能开什么` : `看了 ${ids.length} 台电脑能开什么` };
      }
      case "list_agent_models": {
        const agentRef = typeof input.agent === "string" ? input.agent.trim() : "";
        const launcherRef = typeof input.launcher === "string" ? input.launcher.trim() : "";
        if (agentRef) {
          const a = this.resolveAgent(agentRef);
          const r = await this.ask(a.deviceId, "agent.models", { agent: a.key }, 15_000);
          const cap = r.canSwitch ? "支持切换模型" : `不支持切换：${r.reason ?? "受限"}`;
          const curParts: string[] = [];
          if (r.currentModel) curParts.push(`当前模型：${r.currentModel}`);
          if (r.currentThinking) curParts.push(`当前思考等级：${r.currentThinking}`);
          if (r.thinkingLevels?.length) curParts.push(`可选等级：${r.thinkingLevels.join("/")}`);
          const shown = r.models.slice(0, 25);
          const modelLines = shown.map((m) => {
            const labelPart = m.label && m.label !== m.id ? `（${m.label}）` : "";
            const levelPart = m.thinkingLevels?.length ? ` [等级: ${m.thinkingLevels.join("/")}]` : "";
            return `- ${m.id}${labelPart}${levelPart}`;
          });
          if (r.models.length > shown.length) {
            modelLines.push(`…（共 ${r.models.length} 个可用模型，以上列出前 ${shown.length} 个）`);
          }
          const lines = [
            `「${titleOf(a)}」（${r.harness}，${cap}）`,
            ...(curParts.length ? [curParts.join("；")] : []),
            ...(modelLines.length ? ["可用模型：", ...modelLines] : ["暂未发现可列出的模型。"]),
          ];
          return { out: lines.join("\n"), step: `查了「${this.handleOf(a)}」的可用模型` };
        }
        if (launcherRef) {
          const id = this.resolveDevice(input.device);
          let resolvedLauncher = launcherRef;
          try {
            const offer = await this.ask(id, "spaces.list", {}, 15_000);
            const direct = offer.launchers.find((l) => l.id === launcherRef);
            resolvedLauncher = direct ? direct.id : pickLauncher(offer.launchers, launcherRef).id;
          } catch {
            // Fall back to direct launcher string if spaces.list is unavailable; hostd validates it.
            resolvedLauncher = launcherRef.toLowerCase() === "agy" ? "antigravity" : launcherRef;
          }
          const r = await this.ask(
            id,
            "harness.models",
            { launcher: resolvedLauncher, ...(input.refresh === true ? { refresh: true } : {}) },
            20_000,
          );
          const shown = r.models.slice(0, 25);
          const modelLines = shown.map((m) => {
            const labelPart = m.label && m.label !== m.id ? `（${m.label}）` : "";
            const levelPart = m.thinkingLevels?.length ? ` [等级: ${m.thinkingLevels.join("/")}]` : "";
            return `- ${m.id}${labelPart}${levelPart}`;
          });
          if (r.models.length > shown.length) {
            modelLines.push(`…（共 ${r.models.length} 个可用模型，以上列出前 ${shown.length} 个）`);
          }
          const lines = [
            `【${this.deviceName(id)}】${r.launcher}（启动指定模型：${r.supportsLaunchModel ? "支持" : "不支持"}；启动指定思考等级：${r.supportsLaunchEffort ? "支持" : "不支持"}）`,
            ...(modelLines.length ? ["可用模型：", ...modelLines] : ["暂未缓存模型列表，可传 refresh=true 重新查询。"]),
          ];
          return { out: lines.join("\n"), step: `查了「${this.deviceName(id)}」${r.launcher} 的可用模型` };
        }
        throw new Error("请提供 agent（运行中的 agent）或 launcher（程序 id，如 antigravity、claude、codex）");
      }
      case "set_agent_model": {
        const a = this.resolveAgent(input.agent);
        const model = typeof input.model === "string" && input.model.trim() ? input.model.trim().slice(0, 120) : undefined;
        const effort = typeof input.effort === "string" && input.effort.trim() ? input.effort.trim().toLowerCase().slice(0, 32) : undefined;
        if (!model && !effort) throw new Error("请至少指定 model（模型）或 effort（思考等级）");
        const targetSpec = model && effort ? `${model}（${effort}）` : model ? model : `思考等级 ${effort}`;
        return this.act(
          {
            kind: "set_model",
            agent: a.key,
            agentTitle: titleOf(a),
            agentName: this.handleOf(a),
            device: a.deviceId,
            deviceName: this.deviceName(a.deviceId),
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
            summary: `将「${titleOf(a)}」切换到 ${targetSpec}`,
          },
          turn,
          "先用一句话问要不要切换；得到明确同意后再调用 confirm_action。",
          `切换了「${this.handleOf(a)}」的模型`,
        );
      }
      case "send_to_agent": {
        const a = this.resolveAgent(input.agent);
        const text = typeof input.text === "string" ? input.text.trim() : "";
        if (!text) throw new Error("要发送的内容是空的");
        const held = await this.readFirst(a, turn, "发");
        if (held) return held;
        // The person's own words stay beside the message made from them; the same words twice are just the message.
        const raw = typeof input.said === "string" ? input.said.trim().slice(0, 4000) : "";
        const said = raw && oneLine(raw) !== oneLine(text) ? raw : undefined;
        const r = await this.act(
          {
            kind: "send",
            agent: a.key,
            agentTitle: titleOf(a),
            agentName: this.handleOf(a),
            device: a.deviceId,
            deviceName: this.deviceName(a.deviceId),
            text: text.slice(0, 4000),
            said,
            summary: `给「${titleOf(a)}」发送：${clip(text, 80)}`,
          },
          turn,
          "先用一句话问要不要发；得到明确同意后再调用 confirm_action。",
          `给「${this.handleOf(a)}」发了消息`,
        );
        // Watching it: its next stop comes back as a notice with what it said.
        const sentOk = !r.out.startsWith("已生成待确认") && !r.out.startsWith("没办成");
        if (sentOk && input.watch === true) {
          const rem: Reminder = { id: newId("r"), text: `「${titleOf(a)}」回完了`, createdAt: this.now(), agent: a.key, until: "finished" };
          this.addReminder(rem);
          this.followThrough.registerCommitment({ agentKey: a.key, agentHandle: this.handleOf(a), userOriginalRequest: raw || turn.userQuery || text, delegatedText: text, reminderId: rem.id });
          return { out: `${r.out}\n已经盯上它了：它这一轮停下时会主动告诉我它说了什么。`, step: r.step };
        }
        if (sentOk && input.watch !== false) {
          this.followThrough.registerCommitment({ agentKey: a.key, agentHandle: this.handleOf(a), userOriginalRequest: raw || turn.userQuery || text, delegatedText: text });
        }
        return r;
      }
      case "press_keys": {
        const a = this.resolveAgent(input.agent);
        const keys = Array.isArray(input.keys) ? input.keys.filter((k): k is string => typeof k === "string" && !!k).slice(0, 16) : [];
        if (!keys.length) throw new Error("要按的键是空的");
        const held = await this.readFirst(a, turn, "按");
        if (held) return held;
        return this.act(
          { kind: "keys", agent: a.key, agentTitle: titleOf(a), device: a.deviceId, keys, summary: `在「${titleOf(a)}」按 ${keys.join(" ")}` },
          turn,
          "先用一句话问要不要按；得到明确同意后再调用 confirm_action。",
          `在「${titleOf(a)}」按了键`,
        );
      }
      case "create_agent":
      case "create_space": {
        const id = this.resolveDevice(input.device);
        const offer = await this.ask(id, "spaces.list", {});
        if (!offer.canCreate) throw new Error(`「${this.deviceName(id)}」现在不能新开：${offer.reason ?? "原因不明"}`);
        const model = typeof input.model === "string" && input.model.trim() ? input.model.trim().slice(0, 120) : undefined;
        const effort = typeof input.effort === "string" && input.effort.trim() ? input.effort.trim().toLowerCase().slice(0, 32) : undefined;
        // A space of its own starts with a plain terminal unless a program or model is named.
        const wanted =
          typeof input.launcher === "string" && input.launcher.trim()
            ? input.launcher.trim()
            : name === "create_space" && !model
              ? "shell"
              : "";
        let launcher: LaunchOption;
        if (wanted) {
          launcher = offer.launchers.find((l) => l.id === wanted) ?? pickLauncher(offer.launchers, wanted);
        } else if (model) {
          launcher = inferLauncherFromModel(offer.launchers, model);
        } else {
          throw new Error(`需要 launcher。这台电脑能开：${offer.launchers.map((l) => `${l.id}（${l.label}）`).join("、")}`);
        }
        const folder = typeof input.folder === "string" && input.folder ? input.folder : undefined;
        const task = typeof input.task === "string" && input.task.trim() ? input.task.trim().slice(0, 4000) : undefined;
        const short = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 60) : undefined);
        const spaceName = short(name === "create_space" ? (input.name ?? input.space_name) : input.space_name);
        const tabName = short(input.tab_name);
        // An existing space is named by id or by its name; without one the agent gets a new space.
        let space: { id: string; name: string } | undefined;
        if (name === "create_agent" && typeof input.space === "string" && input.space.trim()) space = pickSpace(offer.spaces, input.space);
        const place = space ? `的空间「${space.name}」里${tabName ? `新开标签「${tabName}」，` : ""}` : spaceName ? `新建空间「${spaceName}」，` : "新建一个空间，";
        // Programs that take no task at start get it typed in by hosts that can (typesTask); otherwise say it was not given.
        const carries = !!task && launcher.id !== "shell" && (launcher.takesTask || offer.typesTask === true);
        const dropped =
          task && !carries
            ? launcher.id === "shell"
              ? "普通终端不接任务，任务没交给它。"
              : `${launcher.label} 启动时不能带任务，这台电脑的 hostd 也还不会替它打进去（要更新），任务没交给它；等它起来再用 send_to_agent 发。`
            : "";
        const modelSpecText = model
          ? effort
            ? `${model} · ${effort}`
            : model
          : effort
            ? `思考等级 ${effort}`
            : "";
        const metaParen = modelSpecText
          ? `（${[modelSpecText, folder].filter(Boolean).join("，")}）`
          : folder
            ? `（${folder}）`
            : "";
        const r = await this.act(
          {
            kind: "create",
            device: id,
            deviceName: this.deviceName(id),
            launcher: launcher.id,
            folder,
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
            text: carries ? task : undefined,
            // Keep the choice on the action card through confirmation. It is local to the relay.
            ...(name === "create_agent" && carries && input.watch !== false ? { args: { watch: true } } : {}),
            space: space?.id,
            spaceName: space ? undefined : spaceName,
            tabName,
            summary: `在「${this.deviceName(id)}」${place}开一个 ${launcher.label}${metaParen}${carries ? `，任务：${clip(task!, 60)}${launcher.takesTask ? "" : "（等它启动好后打进去）"}` : ""}`,
          },
          turn,
          "先用一句话问要不要开；得到明确同意后再调用 confirm_action。",
          name === "create_space" ? "新建了空间" : "新开了 agent",
        );
        return dropped ? { ...r, out: `${r.out}\n${dropped}` } : r;
      }
      case "interrupt_agent": {
        const a = this.resolveAgent(input.agent);
        return this.act(
          { kind: "interrupt", agent: a.key, agentTitle: titleOf(a), device: a.deviceId, summary: `打断「${titleOf(a)}」正在跑的这一轮` },
          turn,
          "先用一句话问要不要打断；得到明确同意后再调用 confirm_action。",
          `打断了「${titleOf(a)}」`,
        );
      }
      case "close_agent": {
        const a = this.resolveAgent(input.agent);
        return this.act(
          { kind: "close", agent: a.key, agentTitle: titleOf(a), device: a.deviceId, summary: `关闭「${titleOf(a)}」，结束它的终端${a.subagents ? `和 ${a.subagents} 个子 agent` : ""}` },
          turn,
          "先用一句话问要不要关，说清会丢什么；得到明确同意后再调用 confirm_action。",
          `关了「${titleOf(a)}」`,
        );
      }
      case "list_spaces": {
        const id = this.resolveDevice(input.device);
        const { spaces } = await this.ask(id, "herdr.layout", {});
        const only = typeof input.space === "string" && input.space.trim() ? [this.findInLayout(spaces, input.space).space] : spaces;
        const lines: string[] = [];
        for (const sp of only) {
          lines.push(`空间「${sp.name}」 id=${sp.id}${sp.active ? " [桌面正显示]" : ""}${sp.folder ? ` | ${sp.folder}` : ""}`);
          for (const tab of sp.tabs) {
            const terms = tab.terminals.map((x) => `${x.terminal}「${clip(x.title || x.harness || "终端", 24)}」${x.status ? STATUS_ZH[x.status] : ""}${x.pane ? ` pane=${x.pane}` : ""}`);
            lines.push(`  标签「${tab.name}」 id=${tab.id}${tab.active ? " [当前]" : ""}${tab.settled ? " [已收起]" : ""}：${terms.join("；") || "空"}`);
          }
        }
        return { out: lines.join("\n") || "桌面 herdr 里还没有空间。", step: `看了「${this.deviceName(id)}」的空间` };
      }
      case "herdr_do": {
        const id = this.resolveDevice(input.device);
        const command = typeof input.command === "string" ? input.command : "";
        if (!Object.hasOwn(HERDR_COMMANDS, command)) throw new Error(`没有这个命令。可用的：${Object.keys(HERDR_COMMANDS).join("、")}`);
        const cmd = command as HerdrCommand;
        const raw = input.args && typeof input.args === "object" && !Array.isArray(input.args) ? (input.args as Record<string, unknown>) : {};
        const { args, summary } = await this.describeHerdr(id, cmd, raw);
        if (HERDR_COMMANDS[cmd].confirm) {
          return this.act({ kind: "herdr", device: id, deviceName: this.deviceName(id), command: cmd, args, summary }, turn, "先用一句话问要不要这样做；得到明确同意后再调用 confirm_action。", "改动了桌面 herdr");
        }
        await this.ask(id, "herdr.command", { command: cmd, args }, 20_000);
        this.event({ kind: "action", msg: `herdr ${cmd} done: ${summary}`, device: id });
        return { out: `做了：${summary}`, step: "调整了桌面 herdr" };
      }
      case "search_sessions": {
        const q = typeof input.query === "string" ? input.query.trim() : "";
        if (!q) throw new Error("要搜什么");
        const limit = Math.min(Math.max(Number(input.limit ?? 6) || 6, 1), 15);
        const { got, failed } = await this.onHosts(input.device, (id) => this.ask(id, "sessions.search", { q, limit }));
        const lines: string[] = [];
        let total = 0;
        for (const { id, value } of got) {
          total += value.total ?? 0;
          for (const r of value.results ?? []) {
            lines.push(`${this.deviceName(id)} | ${r.session} | 「${clip(oneLine(r.title || "没有标题"), 40)}」 | ${r.harness} | ${ago(this.now() - r.updatedAt)}前${r.cwd ? ` | ${r.cwd.split("/").filter(Boolean).pop()}` : ""}`);
            for (const h of r.hits ?? []) {
              turn.outreach?.observe(h.snippet);
              lines.push(`  - ${clip(h.snippet, 200)}`);
            }
          }
        }
        const out = lines.length ? `电脑 | 会话 key | 标题 | 程序 | 上次更新 | 文件夹（下面是命中的片段）\n${lines.join("\n")}` : "没有搜到。";
        return { out: [out, ...failed.map((f) => `没查成：${f}`)].join("\n"), step: `搜了会话记录（${total} 个会话里有）` };
      }
      case "list_sessions": {
        const limit = Math.min(Math.max(Number(input.limit ?? 12) || 12, 1), 40);
        const q = typeof input.filter === "string" && input.filter.trim() ? input.filter.trim() : undefined;
        const { got, failed } = await this.onHosts(input.device, (id) => this.ask(id, "sessions.list", { q, limit }));
        const rows = got.flatMap(({ id, value }) => (value.sessions ?? []).map((s) => ({ id, s }))).sort((a, b) => b.s.updatedAt - a.s.updatedAt).slice(0, limit);
        const out = rows.length ? `电脑 | 会话 key | 标题 | 程序和模型 | 状态 | 花费 | 文件夹\n${rows.map((r) => this.sessionLine(r.id, r.s)).join("\n")}` : "没有符合条件的会话。";
        return { out: [out, ...failed.map((f) => `没查成：${f}`)].join("\n"), step: `看了 ${rows.length} 个会话` };
      }
      case "read_session": {
        const session = typeof input.session === "string" ? input.session.trim() : "";
        if (!session) throw new Error("需要会话 key，先用 search_sessions 或 list_sessions 找");
        const limit = Math.min(Math.max(Number(input.limit ?? 30) || 30, 4), 80);
        const before = typeof input.before === "string" && input.before ? input.before : undefined;
        const { id, value } = await this.findSession(input.device, { session, limit, before });
        if (value.session.agent) turn.facts.reads.push({ agent: value.session.agent, seq: ++turn.facts.seq });
        const more = value.more && value.nextBefore ? `\n（更早的还有，传 before=${value.nextBefore} 接着读）` : "";
        return { out: `${this.sessionLine(id, value.session)}\n对话：\n${tail(renderEvents(value.events), AGENT_CONVERSATION_CLIP_CHARS)}${more}`, step: `读了会话「${clip(oneLine(value.session.title || value.session.preview || session), 24)}」` };
      }
      case "usage": {
        const since = typeof input.since === "string" && input.since.trim() ? input.since.trim() : "1d";
        const groupBy = (["harness", "model", "cwd", "day", "session"] as const).find((g) => g === input.group_by) ?? "harness";
        const { got, failed } = await this.onHosts(input.device, (id) => this.ask(id, "sessions.usage", { since, groupBy }));
        const lines: string[] = [];
        for (const { id, value } of got) {
          if (!value.total) continue;
          lines.push(`${this.deviceName(id)}（${since} 以来）：共 $${value.total.costUsd.toFixed(2)}，${value.total.sessions} 个会话，${value.total.prompts} 次提问，输出 ${tokens(value.total.output)} tokens`);
          for (const r of (value.rows ?? []).slice(0, 10)) lines.push(`  ${clip(groupBy === "cwd" ? r.label.split("/").filter(Boolean).slice(-2).join("/") : r.label, 40)} | $${r.costUsd.toFixed(2)} | ${r.sessions} 个会话 | 输出 ${tokens(r.output)}`);
        }
        lines.push("（以上是历史 token 与费用汇总；如需查看各订阅的实时剩余百分比与重置时间，请调用 quotas 工具；如需查看所有告警与提醒，请调用 alerts 工具。）");
        return { out: [...lines, ...failed.map((f) => `没查成：${f}`)].join("\n"), step: "看了花费" };
      }
      case "quotas": {
        const forceRefresh = input.force_refresh === true;
        const { got, failed } = await this.onHosts(input.device, (id) =>
          this.ask(id, "host.quotas", { forceRefresh }, HOST_QUOTAS_TIMEOUT_MS),
        );
        return { out: this.formatQuotasReport(got, failed), step: "查了订阅额度" };
      }
      case LIST_ACCOUNTS_TOOL_NAME:
        return executeListAccountsTool(input, {
          agents: this.host.agents(), nowMs: this.now(), deviceName: (id) => this.deviceName(id),
          onHosts: (dev, fn) => this.onHosts(dev, fn, turn.sourceDevice?.localHostId, this.turnDeviceCtx(turn)),
          callRpc: (id, method, params, timeoutMs) => this.ask(id, method as RpcMethod, params as never, timeoutMs),
        });
      case SWITCH_ACCOUNT_AND_RECOVER_TOOL_NAME:
        return executeSwitchAccountAndRecoverTool(input, {
          nowMs: this.now(), deviceName: (id) => this.deviceName(id),
          resolveDevice: (dev) => this.resolveTurnDevice(dev, turn),
          callRpc: (id, method, params, timeoutMs) => this.ask(id, method as RpcMethod, params as never, timeoutMs),
        });
      case "alerts": {
        const out = await this.collectAlertsReport(input);
        return { out, step: "查了告警提醒" };
      }
      case "resume_session": {
        const session = typeof input.session === "string" ? input.session.trim() : "";
        if (!session) throw new Error("需要会话 key");
        const { id, value } = await this.findSession(input.device, { session, limit: 1 });
        const s = value.session;
        const open = s.agent ? this.host.agents().find((a) => a.key === s.agent) : undefined;
        if (open) throw new Error(`这个会话正开在 agent「${titleOf(open)}」里，直接跟它说就行，不用再开`);
        let space: { id: string; name: string } | undefined;
        if (typeof input.space === "string" && input.space.trim()) space = this.findInLayout((await this.ask(id, "herdr.layout", {})).spaces, input.space).space;
        const title = clip(oneLine(s.title || s.preview || session), 40);
        return this.act(
          {
            kind: "resume",
            device: id,
            deviceName: this.deviceName(id),
            session,
            space: space?.id,
            summary: `在「${this.deviceName(id)}」${space ? `的空间「${space.name}」里` : ""}重新打开会话「${title}」（${s.harness}${s.cwd ? `，${s.cwd.split("/").filter(Boolean).pop()}` : ""}）`,
          },
          turn,
          "先用一句话问要不要重新打开；得到明确同意后再调用 confirm_action。",
          `重新打开了会话「${clip(title, 24)}」`,
        );
      }
      case "confirm_action": {
        const it = this.findAction(input.id);
        const act = it.action!;
        if (act.state !== "pending") return { out: `这个操作已经是「${formatActionStateLabel(act.state)}」了${act.result ? `：${act.result}` : ""}` };
        // The person must have said something after the proposal: the model alone cannot approve.
        const saidSince = this.items.some((x) => x.role === "user" && x.ts > act.createdAt);
        if (!saidSince) throw new Error("这个操作生成之后还没有收到回应。先问，等明确同意。");
        const claim = this.store.claimAssistantAction<AssistantItem>(it.id, act.id, {
          nowMs: this.now(),
          ttlMs: ACTION_TTL_MS,
          targetState: "running",
        });
        if (claim.item) {
          syncActionItemInMemory(this.items, claim.item);
        }
        if (claim.status === "expired") {
          if (claim.item) this.host.toViewers({ type: "assistant_item", item: claim.item });
          return { out: `这个操作已经是「已作废」了${claim.item?.action?.result ? `：${claim.item.action.result}` : ""}` };
        }
        if (claim.status !== "claimed" || !claim.item) {
          const curAct = claim.item?.action ?? act;
          return { out: `这个操作已经是「${formatActionStateLabel(curAct.state)}」了${curAct.result ? `：${curAct.result}` : ""}` };
        }
        const done = await this.execute(claim.item, true);
        turn.facts.actions.push({ kind: done.kind, state: done.state, agent: done.agent, title: done.agentTitle ?? done.summary, result: done.result, seq: ++turn.facts.seq });
        const step = done.state === "done" ? "执行了确认的操作" : done.state === "outcome_unknown" ? "操作结果待确认" : "操作没成功";
        return { out: this.outcome(done), step };
      }
      case "cancel_action": {
        const it = this.findAction(input.id);
        const act = it.action!;
        const claim = this.store.claimAssistantAction<AssistantItem>(it.id, act.id, {
          nowMs: this.now(),
          ttlMs: ACTION_TTL_MS,
          targetState: "cancelled",
          cancelResult: "不做了",
        });
        if (claim.item) {
          syncActionItemInMemory(this.items, claim.item);
          this.host.toViewers({ type: "assistant_item", item: claim.item });
        }
        if (claim.status === "claimed") {
          if (act.kind === "safety_boundary" && act.safetyActionId) this.fiveLayer.safetyApprovals.reject(act.safetyActionId);
          this.event({ kind: "action", msg: `${act.kind} cancelled: ${act.summary}` });
          return { out: "取消了", step: "取消了一个操作" };
        }
        if (claim.status === "expired") {
          return { out: `这个操作已经作废了${claim.item?.action?.result ? `：${claim.item.action.result}` : ""}`, step: "操作已作废" };
        }
        return { out: "取消了", step: "取消了一个操作" };
      }
      case "costs": {
        return { out: this.costs(input), step: "看了花费" };
      }
      case "read_logs": {
        if (!this.host.logs) throw new Error("这台服务器没开日志");
        const since = typeof input.since === "string" && input.since.trim() ? input.since.trim() : "1h";
        const sinceMs = parseAgo(since, this.now());
        const limit = Math.min(Math.max(Number(input.limit ?? 40) || 40, 1), 100);
        const level = (["warn", "error"] as const).find((l) => l === input.level);
        let device: string | undefined;
        if (typeof input.device === "string" && input.device.trim()) {
          const all = this.host.devices();
          const exact = all.find((x) => x.id === input.device);
          const pick = exact ? { hit: exact } : pickOne(input.device, all, (x) => [x.name]);
          if (!("hit" in pick)) throw new Error(`没有这台设备，现有：${all.map((x) => x.name).join("、")}`);
          device = pick.hit.id;
        }
        const rows = this.host.logs({
          since: sinceMs,
          device,
          kind: typeof input.kind === "string" && input.kind.trim() ? input.kind.trim() : undefined,
          levels: level === "error" ? ["error"] : level === "warn" ? ["warn", "error"] : undefined,
          text: typeof input.text === "string" && input.text.trim() ? input.text.trim().slice(0, 80) : undefined,
          limit,
        });
        for (const row of rows) turn.outreach?.observe(row.msg);
        const out = rows.length
          ? rows.map((r) => `${fmtClock(r.ts)} ${r.level === "info" ? "" : `${r.level.toUpperCase()} `}${r.source}${r.deviceName ? `/${r.deviceName}` : ""} ${r.kind}: ${clip(r.msg, 240)}`).join("\n")
          : `${since} 以来没有符合条件的日志。`;
        return { out, step: "看了日志" };
      }
      case "set_ask_first": {
        const on = input.ask === true;
        const s = this.setConfirm(on ? "always" : "never", "assistant");
        return {
          out: s.confirm === "always" ? "改好了：以后打字聊天里动手前先问你（通话里照样直接办）。" : "改好了：以后直接办，不再先问。",
          step: "改了动手前要不要先问",
        };
      }
      case "set_reminder": {
        const res = executeValidatedSetReminder({
          input, userQuery: turn.userQuery ?? "", nowMs: this.now(), store: this.store, reminders: this.reminders, newId,
          resolveAgent: (ref) => this.resolveAgent(ref), addReminder: (rem) => this.addReminder(rem),
          cancelReminder: (id) => this.cancelReminder(id),
          onWatchCreated: (active) => {
            this.followThrough.registerCommitment({ agentKey: active.agent!, agentHandle: this.handleByKey(active.agent), userOriginalRequest: turn.userQuery || active.text, delegatedText: active.text, reminderId: active.id, mergeExisting: true });
          },
        });
        if (res.kind === "already_fired" && res.firedAt !== undefined) {
          turn.outcomeVerifier?.recordAlreadyFiredReminderRetry(String(input.text ?? ""), res.firedAt);
        } else if (res.reminder) {
          turn.outcomeVerifier?.recordEntity({ kind: res.reminder.agent ? "watch" : "reminder", id: res.reminder.id, toolName: "set_reminder", action: "created", titleOrText: res.reminder.text, dueAt: res.reminder.dueAt });
        }
        return { out: res.out, step: res.step };
      }
      case "list_reminders": {
        const out = this.reminders.length
          ? this.reminders
              .map((r) => `${r.id} | ${r.text} | ${r.dueAt ? fmtTime(r.dueAt) : `盯着 ${this.handleByKey(r.agent)}（${r.until === "blocked" ? "卡住等人时" : "停下时"}）`}`)
              .join("\n")
          : "没有提醒";
        return { out, step: "看了提醒" };
      }
      case "cancel_reminder": {
        const remId = typeof input.id === "string" ? input.id.trim() : "";
        const conflict = findConflictingReminderTarget(this.reminders, remId, turn.userQuery ?? "");
        if (conflict.conflict) throw new Error(conflict.reason!);
        const existingRem = this.reminders.find((x) => x.id === remId);
        if (!remId || !this.cancelReminder(remId)) throw new Error("没有这个提醒");
        this.proactiveSeam.promiseLedger.cancelByCommitmentId(remId, "owner_cancelled");
        turn.outcomeVerifier?.recordEntity({ kind: "reminder", id: remId, toolName: "cancel_reminder", action: "cancelled", titleOrText: existingRem?.text });
        return { out: "取消了", step: "取消了一个提醒" };
      }
      case "remember_about_user": {
        const fact = typeof input.fact === "string" ? input.fact : "";
        const summary = typeof input.summary === "string" ? input.summary : undefined;
        const category = typeof input.category === "string" ? input.category : undefined;
        const tags = Array.isArray(input.tags) ? input.tags.filter((x): x is string => typeof x === "string") : undefined;
        const temporalKind =
          typeof input.temporal_kind === "string"
            ? (input.temporal_kind.trim() as AssistantMemoryTemporalKind)
            : undefined;
        const pinned = typeof input.pinned === "boolean" ? input.pinned : undefined;
        const sourceQuote = typeof input.source_quote === "string" ? input.source_quote : undefined;
        const topicKey = typeof input.topic_key === "string" ? input.topic_key.trim() || undefined : undefined;
        const evolutionReason = typeof input.evolution_reason === "string" ? input.evolution_reason.trim() || undefined : undefined;
        const relatedTo = Array.isArray(input.related_to)
          ? input.related_to.filter((x): x is string => typeof x === "string")
          : undefined;
        const explicitTaskId = typeof input.task_id === "string" ? input.task_id.trim() || undefined : undefined;
        const explicitAgent = typeof input.agent === "string" ? this.resolveOptionalAgent(input.agent) : undefined;
        const sources: AssistantMemorySource[] = [];
        const now = this.now();
        if (explicitAgent) {
          sources.push(this.buildAgentMemorySource(explicitAgent, { excerpt: sourceQuote, taskId: explicitTaskId, at: now }));
        } else if (turn.sourceContext) {
          sources.push({
            ...turn.sourceContext,
            ...(explicitTaskId && !turn.sourceContext.taskId ? { taskId: explicitTaskId } : {}),
            ...(sourceQuote && !turn.sourceContext.excerpt ? { excerpt: clip(oneLine(sourceQuote), WAKE_SOURCE_EXCERPT_MAX_CHARS) } : {}),
            at: now,
          });
        } else if (explicitTaskId) {
          const tTitle = this.workspace?.getTask(explicitTaskId)?.task.title;
          sources.push({ kind: "calendar_task", taskId: explicitTaskId, ...(tTitle ? { taskTitle: tTitle } : {}), at: now });
        }
        const linkedTaskIds = [
          ...(explicitTaskId ? [explicitTaskId] : []),
          ...(turn.sourceContext?.taskId ? [turn.sourceContext.taskId] : []),
        ];
        const { entry, node, autoLinked, replaced } = this.rememberUserFact(fact, category, {
          summary,
          tags,
          temporalKind,
          pinned,
          sourceQuote,
          topicKey,
          sources,
          linkedTaskIds,
          evolutionReason,
          relatedTo, reconcileSemantic: true,
          explicitRemember: !turn.origin && !turn.isBackgroundTask && explicitMemoryRequest(turn.userQuery),
        });
        turn.capturedMemoryIds.push(node.id);
        const memoRes = retireSupersededMemoForRemember({ memoStore: this.memoStore, fact: entry.fact, userQuery: turn.userQuery, evolutionReason, relatedTo, scopes: turnMemoryScopes(turn.sourceContext), assistantId: "main", isExternalGroup: turn.origin?.chatType === "group" && turn.origin?.channel !== "app", nowMs: now, seenMemoVersions: turn.seenMemoVersions });
        if (memoRes.disabled.length > 0) this.host.toViewers({ type: "assistant_memories", revision: this.memoStore.getRevision(), by: "assistant" });
        return { out: formatRememberUserFactOutput({ id: entry.id, fact: entry.fact, replaced, autoLinked, memoRes }), step: "记下了你的偏好" };
      }
      case "update_memory": {
        const memId = typeof input.id === "string" ? input.id.trim() : "";
        if (!memId) throw new Error("需要提供要更新的记忆 id");
        const existing = this.memoryMesh.get(memId, this.now());
        if (!existing || !canUseTurnMemory(existing, turn.sourceContext)) throw new Error(`没有找到记忆 ${memId}`);
        const explicitTaskId = typeof input.task_id === "string" ? input.task_id.trim() || undefined : undefined;
        const now = this.now();
        const linkedTaskIds = explicitTaskId
          ? [...new Set([...(existing.linkedTaskIds ?? []), explicitTaskId])]
          : undefined;
        const sources: AssistantMemorySource[] | undefined = turn.sourceContext
          ? [{ ...turn.sourceContext, ...(explicitTaskId ? { taskId: explicitTaskId } : {}), at: now }]
          : explicitTaskId
            ? [{ kind: "calendar_task", taskId: explicitTaskId, taskTitle: this.workspace?.getTask(explicitTaskId)?.task.title, at: now }]
            : undefined;
        const out = this.memoryMesh.update(
          memId,
          {
            ...(typeof input.fact === "string" && input.fact.trim() ? { fact: input.fact } : {}),
            ...(typeof input.summary === "string" ? { summary: input.summary } : {}),
            ...(typeof input.category === "string" ? { category: input.category } : {}),
            ...(Array.isArray(input.tags) ? { tags: input.tags.filter((x): x is string => typeof x === "string") } : {}),
            ...(typeof input.temporal_kind === "string" ? { temporalKind: input.temporal_kind.trim() as AssistantMemoryTemporalKind } : {}),
            ...(typeof input.validity === "string" ? { validity: input.validity.trim() as AssistantMemoryValidity } : {}),
            ...(typeof input.pinned === "boolean" ? { pinned: input.pinned } : {}),
            ...(typeof input.topic_key === "string" ? { topicKey: input.topic_key } : {}),
            ...(typeof input.evolution_reason === "string" ? { evolutionReason: input.evolution_reason } : {}),
            ...(linkedTaskIds ? { linkedTaskIds } : {}),
            ...(sources ? { sources } : {}),
          },
          { nowMs: now },
        );
        if (explicitTaskId) this.linkTaskToMemory(explicitTaskId, out.node.id);
        turn.capturedMemoryIds.push(out.node.id);
        this.host.toViewers({ type: "assistant_memories", revision: out.stats.revision, by: "assistant" });
        return {
          out: `已演进更新记忆（${out.node.id} · v${out.node.version}）：${out.node.fact}`,
          step: "更新了一条记忆",
        };
      }
      case "recall_memories": {
        const query = typeof input.query === "string" ? input.query.trim() : "";
        if (!query) throw new Error("需要回忆的关键词或话题（query）");
        const limit = typeof input.limit === "number" && Number.isFinite(input.limit) && input.limit > 0 ? Math.floor(input.limit) : RECALL_TOOL_DEFAULT_LIMIT;
        const filterSourceKind = typeof input.source_kind === "string" ? (input.source_kind.trim() as AssistantMemorySourceKind) : undefined;
        const filterTaskId = typeof input.task_id === "string" ? input.task_id.trim() || undefined : undefined;
        const turnScopes = turnMemoryScopes(turn.sourceContext);
        const res = this.memoryMesh.search(query, {
          scopes: turnScopes, limit: filterSourceKind || filterTaskId ? Math.min(limit * 3, 40) : limit,
          nowMs: this.now(), includeDormant: input.include_dormant === true, includeDisputed: input.include_disputed !== false, recordRecall: true,
        });
        const filteredHits = res.hits.filter((h) => {
          if (filterSourceKind && !h.node.sources?.some((s) => s.kind === filterSourceKind)) return false;
          if (filterTaskId && !h.node.linkedTaskIds?.includes(filterTaskId) && !h.node.sources?.some((s) => s.taskId === filterTaskId)) return false;
          return true;
        }).slice(0, limit);
        if (!filterSourceKind && !filterTaskId) {
          blendFtsRecallHits(this.unifiedMemory, filteredHits, { query, limit, scopes: turnScopes, nowMs: this.now() });
        }
        const isExternalGroup = turn.origin?.chatType === "group" && turn.origin?.channel !== "app";
        const memoRecalled = !filterSourceKind && !filterTaskId ? recallAuthorizedMemosForTurn({ memoStore: this.memoStore, query, scopes: turnScopes, assistantId: "main", isExternalGroup, nowMs: this.now(), limit, seenMemoVersions: turn.seenMemoVersions }) : { lines: [], entries: [] };
        turn.outreach?.observe(filteredHits[0]?.node.fact ?? memoRecalled.firstFact);
        if (!filteredHits.length && !memoRecalled.lines.length) {
          return { out: `围绕「${clip(query, 40)}」暂时没联想到相关记忆。`, step: "联想回忆了相关记忆" };
        }
        const meshLines = filteredHits.map((h) => {
          const n = h.node;
          const hop = h.hop === 0 ? "直连" : h.hop === 1 ? "1跳联想" : "2跳联想";
          const lastEvo = n.evolution?.[n.evolution.length - 1];
          const evo = lastEvo ? ` | 曾觉得「${clip(oneLine(lastEvo.previousFact), 50)}」` : "";
          const srcTag = formatMemorySourceTag(n.sources);
          const taskTag = n.linkedTaskIds?.length ? ` [关联任务 ${n.linkedTaskIds.join(",")}]` : "";
          const flag = n.validity === "disputed" ? " [冲突待核]" : n.pinned ? " [置顶]" : "";
          return `- ${n.id} | [${hop}] ${n.category ?? "通用"}${flag}${srcTag ? ` ${srcTag}` : ""}${taskTag} | ${n.fact}${evo}`;
        });
        const headerStatsSuffix = `引擎 ${res.stats.engine}，${res.stats.lastQueryMs.toFixed(2)}ms`;
        return recordAndFormatRecallToolOutput({ toolUseId, ledger: turn.recallToolProjections, query, assistantId: "main", scopes: turnScopes, isExternalGroup, headerStatsSuffix, meshLines, memoRecalled });
      }
      case "link_memories": {
        const sourceId = typeof input.source_id === "string" ? input.source_id.trim() : "";
        const targetId = typeof input.target_id === "string" ? input.target_id.trim() : "";
        const relation =
          typeof input.relation === "string" && input.relation.trim()
            ? (input.relation.trim() as AssistantMemoryEdgeRelation)
            : "related";
        const reason = typeof input.reason === "string" ? input.reason : undefined;
        if (![sourceId, targetId].every(id => canUseTurnMemory(this.memoryMesh.get(id, this.now()), turn.sourceContext))) throw new Error("没有找到对应的记忆");
        const { edge, stats } = this.memoryMesh.createEdge(
          { sourceId, targetId, relation, origin: "assistant", reason },
          { nowMs: this.now(), defaultOrigin: "assistant" },
        );
        this.host.toViewers({ type: "assistant_memories", revision: stats.revision, by: "assistant" });
        return {
          out: `已建立关联（${edge.id}）：${edge.sourceId} --[${edge.relation}]--> ${edge.targetId}${edge.reason ? `（${edge.reason}）` : ""}`,
          step: "关联了两条记忆",
        };
      }
      case "list_user_memory": {
        const sourceKind = typeof input.source_kind === "string" ? (input.source_kind.trim() as AssistantMemorySourceKind) : undefined;
        const taskId = typeof input.task_id === "string" ? input.task_id.trim() || undefined : undefined;
        const listed = this.memoryMesh.list({
          nowMs: this.now(),
          limit: LIST_MEMORY_DISPLAY_LIMIT, scopes: turnMemoryScopes(turn.sourceContext), activeOnly: true,
          ...(sourceKind ? { sourceKind } : {}),
          ...(taskId ? { taskId } : {}),
        });
        const out = listed.nodes.length
          ? listed.nodes
              .map((m) => {
                const srcTag = formatMemorySourceTag(m.sources);
                const taskTag = m.linkedTaskIds?.length ? `任务:${m.linkedTaskIds.join(",")}` : "";
                const flags = [m.pinned ? "置顶" : "", m.tier, m.validity !== "current" ? m.validity : "", srcTag, taskTag]
                  .filter(Boolean)
                  .join("/");
                return `${m.id} | ${m.category ?? "通用"} | ${flags} | ${m.fact}`;
              })
              .join("\n")
          : "目前还没记下任何个人偏好";
        return { out, step: "看了记下的个人偏好" };
      }
      case "forget_about_user": {
        const key = typeof input.id_or_keyword === "string" ? input.id_or_keyword : "";
        const scopes = turnMemoryScopes(turn.sourceContext);
        const removed = this.forgetUserFact(key, scopes);
        const memoRes = revokeMemoReferenceForForget({ memoStore: this.memoStore, key, scopes, assistantId: "main", isExternalGroup: turn.origin?.chatType === "group" && turn.origin?.channel !== "app", nowMs: this.now(), seenMemoVersions: turn.seenMemoVersions });
        if (memoRes.disabled.length > 0) this.host.toViewers({ type: "assistant_memories", revision: this.memoStore.getRevision(), by: "assistant" });
        return formatForgetUserFactOutput(removed, memoRes);
      }
      case "list_calendar_tasks": {
        if (!this.workspace) throw new Error("日历任务空间未启用");
        return formatCalendarTaskListOutput(this.workspace.listTasks().map((e) => e.task), input, this.now());
      }
      case "create_calendar_task": {
        if (!this.workspace) throw new Error("日历任务空间未启用");
        const res = executeValidatedCreateCalendarTask({ input, userQuery: turn.userQuery ?? "", skipUserQueryValidation: turn.occasion !== "text" && turn.occasion !== "call", ledger: turn.calendarLedger, nowMs: this.now(), store: this.store, workspace: this.workspace, resolveTargetKey: (raw) => this.resolveAgent(raw).key });
        if (res.kind === "rejected") { turn.calendarWriteRejection = res.reason; return { out: res.out, step: res.step }; }
        if (res.kind === "blocked_prose") return { out: res.out, step: res.step };
        if (res.kind === "created") {
          this.host.toViewers({ type: "assistant_workspace", version: res.version });
          if (res.task.linkedMemoryIds?.length) this.linkMemoriesToTask(res.task.linkedMemoryIds, res.task);
          (turn.createdCalendarTaskIds ??= []).push(res.task.id);
        }
        turn.lastCreatedCalendarTask = res.task;
        turn.outcomeVerifier?.recordEntity({ kind: "task", id: res.task.id, toolName: "create_calendar_task", action: "created", titleOrText: res.task.title, dueAt: resolveScheduledTaskDueAt(res.task) ?? undefined });
        return { out: res.out, step: res.step };
      }
      case "batch_create_calendar_tasks": {
        if (!this.workspace) throw new Error("日历任务空间未启用");
        const batchRes = executeBatchCreateCalendarTasks({
          workspace: this.workspace, store: this.store, rawList: Array.isArray(input.tasks) ? input.tasks : [], maxBatch: MAX_BATCH_CALENDAR_TASKS, nowMs: this.now(), userQuery: turn.userQuery, skipUserQueryValidation: turn.occasion !== "text" && turn.occasion !== "call", ledger: turn.calendarLedger,
          resolveTargetKey: (raw) => this.resolveAgent(raw).key,
          onTaskCreated: (task, isNew) => { if (isNew) (turn.createdCalendarTaskIds ??= []).push(task.id); turn.outcomeVerifier?.recordEntity({ kind: "task", id: task.id, toolName: "batch_create_calendar_tasks", action: "created", titleOrText: task.title, dueAt: resolveScheduledTaskDueAt(task) ?? undefined }); },
        });
        if (batchRes.rejectedReason && !batchRes.lastTask) turn.calendarWriteRejection = batchRes.rejectedReason;
        if (batchRes.lastVersion !== null) this.host.toViewers({ type: "assistant_workspace", version: batchRes.lastVersion });
        return { out: batchRes.out, step: batchRes.step };
      }
      case "update_calendar_task": {
        if (!this.workspace) throw new Error("日历任务空间未启用");
        if (isProseOnlyNoWriteRequest(turn.userQuery ?? "")) return { out: "用户只要求改写文字，没有修改日历任务。", step: "跳过修改日历任务" };
        const taskId = typeof input.id === "string" ? input.id.trim() : "";
        if (!taskId) throw new Error("需要提供任务 id");
        const existing = this.workspace.getTask(taskId);
        if (!existing) throw new Error(`日历里没有找到任务 ${taskId}`);
        const cur = existing.task;
        const now = this.now();
        const next: WorkspaceTask = { ...cur, updatedAt: now };
        if (typeof input.title === "string" && input.title.trim()) {
          next.title = noEmoji(input.title).trim().slice(0, 160);
        }
        let scheduleMoved = false;
        if (typeof input.date_key === "string" && input.date_key.trim()) {
          const d = input.date_key.trim();
          const normalized = d === "today" ? zonedDateKey(now) : d;
          if (normalized !== "backlog" && !isValidCalendarDateKey(normalized)) {
            throw new Error("date_key 需要是合法的 YYYY-MM-DD 日期、today 或 backlog");
          }
          if (normalized !== cur.dateKey) scheduleMoved = true;
          next.dateKey = normalized;
        }
        if (input.scheduled_time !== undefined) {
          const s = typeof input.scheduled_time === "string" ? input.scheduled_time.trim() : "";
          if (s && !TASK_SCHEDULED_TIME_RE.test(s)) {
            throw new Error("scheduled_time 需要是 HH:MM 或 HH:MM-HH:MM");
          }
          if (s) {
            next.scheduledTime = s;
            if (
              next.recurrence &&
              next.recurrence.kind !== "cron" &&
              (!next.recurrence.times || next.recurrence.times.length <= 1)
            ) {
              const normStart = normalizeHHMM(s.split("-")[0]?.trim() || s);
              if (normStart) {
                next.recurrence = { ...next.recurrence, times: [normStart] };
              }
            }
          } else {
            delete next.scheduledTime;
          }
          scheduleMoved = true;
        }
        if (input.trigger_at === null) {
          delete next.triggerAt;
          scheduleMoved = true;
        } else if (typeof input.trigger_at === "number" && Number.isSafeInteger(input.trigger_at) && input.trigger_at > 0) {
          next.triggerAt = input.trigger_at;
          scheduleMoved = true;
        } else if (typeof input.trigger_at === "string" && input.trigger_at.trim()) {
          const parsed = Date.parse(input.trigger_at.trim());
          if (!Number.isFinite(parsed)) {
            throw new Error(`trigger_at 不是合法 ISO 时间，例如 2026-12-14T09:30:00${utcOffset(now)}`);
          }
          next.triggerAt = Math.round(parsed);
          scheduleMoved = true;
        } else if (scheduleMoved) {
          if (next.dateKey !== "backlog" && next.scheduledTime) {
            const computed = zonedDateTimeToEpochMs(next.dateKey, next.scheduledTime);
            if (computed === null) {
              throw new Error(`排期时间 ${next.dateKey} ${next.scheduledTime} 在当前时区（${timeZone()}）不存在，请调整时间或传精确 ISO trigger_at`);
            }
            next.triggerAt = computed;
          } else {
            delete next.triggerAt;
          }
        }
        if (input.executor === "human" || input.executor === "assistant") {
          next.executor = input.executor;
          if (input.executor === "human") {
            next.triggerAssistant = false;
          } else if (input.trigger_assistant === undefined && resolveScheduledTaskDueAt(next) !== null) {
            next.triggerAssistant = true;
          }
        }
        if (typeof input.trigger_assistant === "boolean") {
          next.triggerAssistant = next.executor === "human" ? false : input.trigger_assistant;
        }
        if (next.executor === "human" && next.triggerAssistant === true) {
          next.triggerAssistant = false;
        }
        const nextDueAfterEdit = resolveScheduledTaskDueAt(next);
        if (nextDueAfterEdit === null) {
          if (input.trigger_assistant === true || (next.dateKey === "backlog" && typeof input.scheduled_time === "string" && input.scheduled_time.trim() && next.triggerAt === undefined)) {
            throw new Error("待排期或无具体触发时间的任务无法开启自动唤醒；请先指定 YYYY-MM-DD 日期+时段或精确 ISO trigger_at");
          }
          // Moving a scheduled task to backlog / clearing its time disarms automatic wake deterministically.
          delete next.triggerAssistant;
          delete next.triggerAt;
        }
        if (scheduleMoved) {
          if (nextDueAfterEdit !== null && next.lastTriggeredAt !== undefined && nextDueAfterEdit > next.lastTriggeredAt) {
            delete next.lastTriggeredAt;
          }
        }
        if (input.status === "todo" || input.status === "doing" || input.status === "review" || input.status === "done") {
          next.status = input.status;
          if (input.status === "done" && input.trigger_assistant !== true && !next.recurrence) {
            next.triggerAssistant = false;
          }
          if (cur.status === "done" && input.status !== "done") {
            if (next.trace?.completionReceipt) {
              const { completionReceipt: _stale, ...cleanTrace } = next.trace;
              next.trace = cleanTrace;
            }
            this.notifyTaskReopened(cur.id, cur);
          }
        }
        applyCalendarTaskMetadataPatch(cur, next, input, now, ASSISTANT_MEMORY_LIMITS.maxLinkedTaskIds, () => newId("tm"));
        if (scheduleMoved && next.status !== "done" && (turn.occasion === "text" || turn.occasion === "call")) {
          const check = validateCalendarTaskAgainstUserQuery(next, turn.userQuery ?? "", now, { isUpdate: true });
          if (!check.ok) { turn.calendarWriteRejection = check.reason; return { out: `未更新日历任务：${check.reason}`, step: "未更新日历任务" }; }
          turn.lastCreatedCalendarTask = next;
        }
        const row = this.workspace.upsertTask(next);
        this.host.toViewers({ type: "assistant_workspace", version: row.version });
        if (next.linkedMemoryIds?.length) this.linkMemoriesToTask(next.linkedMemoryIds, next);
        turn.outcomeVerifier?.recordEntity({ kind: "task", id: next.id, toolName: "update_calendar_task", action: "updated", titleOrText: next.title, dueAt: resolveScheduledTaskDueAt(next) ?? undefined });
        if (next.status === "done" || next.triggerAssistant === false || resolveTaskExecutor(next) === "human") this.proactiveSeam.promiseLedger.cancelByCommitmentId(next.id, "owner_updated");
        return {
          out: `已更新日历任务 ${next.id}（${next.title} · ${next.dateKey}${next.scheduledTime ? ` ${next.scheduledTime}` : ""} · ${next.status}）`,
          step: `更新了日历任务「${clip(next.title, 20)}」`,
        };
      }
      case "batch_update_calendar_tasks": {
        if (!this.workspace) throw new Error("日历任务空间未启用");
        const res = executeBatchUpdateCalendarTasks({
          workspace: this.workspace,
          updates: Array.isArray(input.updates) ? input.updates : [],
          maxBatch: MAX_BATCH_CALENDAR_TASKS,
          nowMs: this.now(),
          userQuery: turn.userQuery,
          newTraceMsgId: () => newId("tm"),
          onTaskReopened: (taskId, prev) => this.notifyTaskReopened(taskId, prev),
          onTaskUpdated: (next) => {
            turn.outcomeVerifier?.recordEntity({ kind: "task", id: next.id, toolName: "batch_update_calendar_tasks", action: "updated", titleOrText: next.title, dueAt: resolveScheduledTaskDueAt(next) ?? undefined });
            if (next.status === "done" || next.triggerAssistant === false || resolveTaskExecutor(next) === "human") {
              this.proactiveSeam.promiseLedger.cancelByCommitmentId(next.id, "owner_updated");
            }
          },
        });
        if (res.lastVersion !== null) this.host.toViewers({ type: "assistant_workspace", version: res.lastVersion });
        return { out: res.out, step: res.step };
      }
      case "delete_calendar_task": {
        if (!this.workspace) throw new Error("日历任务空间未启用");
        const taskId = typeof input.id === "string" ? input.id.trim() : "";
        if (!taskId) throw new Error("需要提供任务 id");
        const row = this.workspace.deleteTask(taskId);
        if (!row) return { out: `日历里没有找到任务 ${taskId}` };
        this.host.toViewers({ type: "assistant_workspace", version: row.version });
        this.proactiveSeam.promiseLedger.cancelByCommitmentId(taskId, "owner_deleted");
        turn.outcomeVerifier?.recordEntity({ kind: "task", id: taskId, toolName: "delete_calendar_task", action: "deleted" });
        return { out: `已从日历删除任务 ${taskId}`, step: "删除了一条日历任务" };
      }
      case "computer_devices": {
        const { got, failed } = await this.onHosts(input.device, id =>
          describeOpenCuHost(id, this.deviceName(id), this.ask.bind(this), turn.signal), turn.sourceDevice?.localHostId, this.turnDeviceCtx(turn));
        if (turn.signal?.aborted) throw new Error("cancelled");
        got.sort((a, b) => a.id.localeCompare(b.id));
        return { out: [...got.map(row => row.value), ...failed].join("\n\n"), step: "查看了 OpenCU 可操控设备" };
      }
      case "computer_act": {
        const toolName = typeof input.tool === "string" ? input.tool.trim() : "";
        if (!toolName) {
          throw new Error("需要提供 OpenCU tool 名称，例如 list_apps / get_app_state / activate_app / click / type_text / paste / press_key / scroll / run_actions");
        }
        const id = checkDesktopHost(this.host.devices(), desktop!);
        const argsObj =
          input.args && typeof input.args === "object" && !Array.isArray(input.args)
            ? (input.args as Record<string, unknown>)
            : undefined;
        const ownerDelegatedResume = this.isOwnerDelegatedResumeTurn(turn);
        const r = await this.ask(
          id,
          "cu.act",
          {
            tool: toolName,
            ...(argsObj ? { args: argsObj } : {}),
            ...(typeof input.target === "string" && input.target.trim() ? { target: input.target.trim() } : {}),
            ...(typeof input.session_id === "string" && input.session_id.trim() ? { sessionId: input.session_id.trim() } : {}),
            agentKey: ASSISTANT_CU_AGENT_KEY,
            actor: "agent",
            ...(ownerDelegatedResume ? { ownerDelegatedResume: true } : {}),
          },
          COMPUTER_USE_RPC_TIMEOUT_MS,
          turn.signal,
        );
        const recovery = computerUseRecovery(r, toolName);
        if (recovery) return recovery;
        const agentDesktopMeta = r.meta?.["opencu/agentDesktop"];
        const consentRaw =
          agentDesktopMeta && typeof agentDesktopMeta === "object"
            ? (agentDesktopMeta as Record<string, unknown>).consentPending
            : undefined;
        const consentNote =
          consentRaw && typeof consentRaw === "object"
            ? `consentPending=等待用户在电脑弹窗中点击同意授权应用「${String((consentRaw as Record<string, unknown>).app ?? "目标应用")}」`
            : "";
        const images: Array<{ mimeType: string; data: string }> = [];
        for (const c of r.content ?? []) {
          if (
            images.length === 0 &&
            c.type === "image" &&
            typeof c.data === "string" &&
            c.data.length > 0 &&
            c.data.length <= MAX_TOOL_IMAGE_BASE64_CHARS
          ) {
            images.push({ mimeType: c.mimeType || "image/png", data: c.data });
          }
        }
        if (
          images.length === 0 &&
          typeof r.screenshotBase64 === "string" &&
          r.screenshotBase64.length > 0 &&
          r.screenshotBase64.length <= MAX_TOOL_IMAGE_BASE64_CHARS
        ) {
          images.push({ mimeType: "image/png", data: r.screenshotBase64 });
        }
        const textParts = (r.content ?? [])
          .map((c) => (typeof c.text === "string" ? c.text : c.mimeType ? `[已附带 ${c.mimeType} 截图]` : ""))
          .filter(Boolean);
        const body = [
          `sessionId=${r.sessionId} ok=${r.ok} platform=${r.platform} mode=${r.mode} ownership=${r.ownership}`,
          r.errorCode ? `errorCode=${r.errorCode}` : "",
          r.errorMessage ? `error=${r.errorMessage}` : "",
          consentNote,
          ...textParts,
        ]
          .filter(Boolean)
          .join("\n")
          .slice(0, 8000);
        return { out: body || "ok", step: `OpenCU ${toolName}`, ...(images.length ? { images } : {}) };

      }
      case "goal_status": {
        const list = this.getBackgroundGoals();
        if (!list.length) return { out: "当前没有运行中或最近的后台长程任务。", step: "查看后台任务" };
        const lines = list.map(
          (g) =>
            `${g.id} | phase=${g.phase} | round=${g.round}/${g.maxRounds} | trace=${g.traceId} | ${clip(oneLine(g.objective), 60)} | 最新=${clip(oneLine(g.lastStep), 60)}`,
        );
        return { out: lines.join("\n"), step: "查看后台任务" };
      }
      case "goal_steer": {
        const instruction = typeof input.instruction === "string" ? input.instruction.trim() : "";
        const targetId = typeof input.goalId === "string" ? input.goalId.trim() : undefined;
        if (!instruction) throw new Error("goal_steer 需要提供 instruction");
        const updated = this.steerBackgroundGoal(instruction, targetId);
        if (!updated) return { out: "当前没有运行中的后台长程任务可调整。", step: "调整后台任务" };
        return { out: `已向后台任务 ${updated.id} 注入实时指令：${instruction}`, step: "调整后台任务" };
      }
      case "goal_stop": {
        const targetId = typeof input.goalId === "string" ? input.goalId.trim() : undefined;
        const stopped = this.stopBackgroundGoal(targetId);
        if (!stopped.length) return { out: "当前没有运行中的后台长程任务。", step: "停止后台任务" };
        return {
          out: `已停止 ${stopped.length} 个后台任务：${stopped.map((g) => `${g.id}（已跑 ${g.round} 轮）`).join("、")}`,
          step: "停止后台任务",
        };
      }
      case NOTIFY_OWNER_TOOL_NAME: {
        const urgency: "normal" | "urgent" = input.urgency === "urgent" ? "urgent" : "normal";
        const dedupKey = typeof input.dedupKey === "string" ? input.dedupKey.trim() : "";
        const title = typeof input.title === "string" ? input.title.trim() : "";
        const summary = typeof input.summary === "string" ? input.summary.trim() : "";
        if (!dedupKey || !title || !summary) {
          throw new Error("notify_owner 需要提供 urgency、dedupKey、title 与 summary");
        }
        const channels = Array.isArray(input.channels)
          ? input.channels
              .map((c) => normalizeReachoutChannel(c))
              .filter((c): c is AssistantReachoutChannel => Boolean(c))
          : undefined;
        const sourceChannel =
          typeof input.sourceChannel === "string" && input.sourceChannel.trim()
            ? normalizeOriginChannel(input.sourceChannel)
            : turn.origin?.channel;
        const actionHint = typeof input.actionHint === "string" && input.actionHint.trim() ? input.actionHint.trim() : undefined;
        const sender =
          typeof input.sender === "string" && input.sender.trim()
            ? input.sender.trim()
            : turn.origin?.sender;
        const threadId =
          typeof input.threadId === "string" && input.threadId.trim()
            ? input.threadId.trim()
            : turn.origin?.threadId;
        const rawAgent = typeof input.agent === "string" && input.agent.trim() ? input.agent.trim() : undefined;
        let resolvedAgentKey: string | undefined = rawAgent;
        if (rawAgent) {
          try {
            resolvedAgentKey = this.resolveAgent(rawAgent).key;
          } catch {
            resolvedAgentKey = rawAgent;
          }
        }
        const taskId = typeof input.taskId === "string" && input.taskId.trim() ? input.taskId.trim() : undefined;
        const collapsibleDetails: AssistantCollapsibleDetail[] | undefined = Array.isArray(input.collapsibleDetails)
          ? input.collapsibleDetails
              .filter((d): d is Record<string, unknown> => Boolean(d && typeof d === "object"))
              .slice(0, INLINE_PROSE_DETAIL_MAX_ITEMS)
              .map((d, idx): AssistantCollapsibleDetail => {
                const st =
                  d.status === "urgent" ||
                  d.status === "waiting" ||
                  d.status === "done" ||
                  d.status === "running" ||
                  d.status === "info"
                    ? d.status
                    : undefined;
                return {
                  id: `d_${idx + 1}`,
                  label: typeof d.label === "string" ? d.label.trim() : `事项 ${idx + 1}`,
                  summary: typeof d.summary === "string" ? d.summary.trim() : "",
                  ...(st ? { status: st } : {}),
                };
              })
              .filter((d) => Boolean(d.summary))
          : undefined;

        const escalateBackup = input.escalateBackup !== false;
        turn.outreach?.inspectBeforeNotify(summary);
        const res: OutboundDispatchResult = await this.outboundGateway.notifyOwner({
          urgency,
          channels, userExplicitDualChannel: turn.ownerDelivery === "dual",
          sourceChannel,
          dedupKey,
          title,
          summary,
          actionHint,
          sender,
          threadId,
          space: turn.origin?.space,
          agent: resolvedAgentKey,
          taskId,
          escalateBackup,
          ...(collapsibleDetails?.length ? { collapsibleDetails } : {}),
          ...(turn.occasion !== "woken" && (turn.origin || turn.inboundText || turn.userQuery)
            ? { inboundTurn: { inboundText: turn.inboundText ?? turn.userQuery ?? "", origin: turn.origin ?? { channel: "app", chatType: "dm" }, senderRole: turn.senderRole ?? (turn.origin ? "external" : "owner"), occasion: turn.occasion } }
            : {}),
        });
        if (res.status === "sent") {
          const chLabels = res.deliveredChannels.map((c) => channelDisplayLabel(c)).join("、") || "时间线";
          return {
            out: `已通过唯一出站总闸触达主人（级别=${urgency === "urgent" ? "Tier 2 紧急" : "Tier 1 常规"}，通道=${chLabels}，incidentKey=${res.incidentKey}）。任意端已读或回复后会自动停止后续升级提醒。`,
            step: urgency === "urgent" ? `紧急触达（${chLabels}）` : `同步提醒（${chLabels}）`,
          };
        }
        return {
          out: `出站总闸已拦截本次通知（status=${res.status}，原因=${res.reason ?? "规则抑制"}，incidentKey=${res.incidentKey}）。`,
          step: "总闸已抑制重复提醒",
        };
      }
      case LIST_SOCIAL_CHANNELS_TOOL_NAME: {
        const tasks = this.workspace?.listTasks() ?? [];
        const openTaskCount = tasks.filter((r) => r.task.status !== "done").length;
        const scheduledTaskCount = tasks.filter((r) => r.task.status !== "done" && r.task.triggerAssistant).length;
        const report = formatSocialChannelsToolOutput({
          devices: this.host.devices(),
          agents: this.host.agents(),
          socialSnapshots: this.currentSocialSnapshots(),
          ownerActivity: this.ownerActivity.snapshot(this.now()),
          teaSummary: this.opts.getTeaSourceSummary?.() ?? null,
          openTaskCount,
          scheduledTaskCount,
          webhookCount: this.storedWebhooks().length,
        });
        return {
          out: report,
          step: "查看了外部连接与活跃状态",
        };
      }
      case SEARCH_TOOLS_TOOL_NAME: {
        const query = typeof input.query === "string" ? input.query.trim() : "";
        const found = searchLazyChannelTools(query);
        if (!turn.unlockedChannelTools) turn.unlockedChannelTools = new Set<string>();
        for (const def of found) {
          turn.unlockedChannelTools.add(def.name);
        }
        if (found.length === 0) {
          return { out: `未找到与「${query}」匹配的渠道工具。`, step: "检索渠道能力" };
        }
        const summaryLines = found.map((d) => `- ${d.name}：${d.description}`);
        return {
          out: `已为本轮按需挂载 ${found.length} 个渠道工具（下一轮可直接调用）：\n${summaryLines.join("\n")}`,
          step: `挂载 ${found.length} 个渠道能力`,
        };
      }
      case ACK_INCIDENT_TOOL_NAME: {
        const incidentKey = typeof input.incidentKey === "string" ? input.incidentKey.trim() : "";
        if (!incidentKey) throw new Error("ack_incident 需要提供 incidentKey");
        const ch =
          typeof input.channel === "string" && input.channel.trim()
            ? normalizeOriginChannel(input.channel)
            : turn.origin?.channel ?? "app";
        const res = this.acknowledgeIncident(incidentKey, {
          channel: ch,
          actor: turn.origin?.sender,
        });
        return {
          out: `已记录 Ack-Stop（incidentKey=${res.incidentKey}，渠道=${channelDisplayLabel(ch)}，取消后续升级定时器=${res.stoppedTimers}）。`,
          step: "已停止后续提醒",
        };
      }
      case CHANNEL_REPLY_TOOL_MAP.wechat:
      case CHANNEL_REPLY_TOOL_MAP.feishu_dm:
      case CHANNEL_REPLY_TOOL_MAP.feishu_group:
      case CHANNEL_REPLY_TOOL_MAP.qq:
      case CHANNEL_REPLY_TOOL_MAP.wecom:
      case CHANNEL_REPLY_TOOL_MAP.dingtalk:
        return executeChannelReply(name, input, turn, this.outboundGateway, this.opts.onSocialActivity, this.pluginRuntime);
      default: {
        const turnAuthority = resolveAssistantTurnAuthority({
          occasion: turn.occasion, origin: turn.origin, senderRole: turn.senderRole, isExternalPartition: turn.isExternalPartition,
          isBackgroundTask: turn.isBackgroundTask, userQuery: turn.userQuery, askFirst: !this.direct(turn), humanApproved: safetyCheck.decision.allowed && safetyCheck.decision.riskClass === "high_risk_write", items: this.items,
        });
        if (APP_CAPABILITY_TOOL_NAMES.has(name)) {
          const capRes = await this.capabilities.executeTool(name, input, turnAuthority, { signal: turn.signal });
          if (capRes) return capRes;
        }
        const fiveLayerRes = await executeFiveLayerTool(name, input, {
          runtime: this.fiveLayer, askFirst: !this.direct(turn), ownerAuthority: turnAuthority, preVerifiedDecision: safetyCheck.decision,
          resolveHostDeviceId: (ref) => (typeof ref === "string" && ref.trim() ? this.resolveDevice(ref) : this.host.devices().find((d) => d.kind === "host" && d.online)?.id ?? this.resolveDevice(ref)),
          callHost: <T = unknown>(id: string, method: string, params: Record<string, unknown>, timeoutMs?: number) => this.ask(id, method as RpcMethod, params as never, timeoutMs, turn.signal) as unknown as Promise<T>,
        });
        if (fiveLayerRes) return fiveLayerRes;
        const ownerDelegatedBrowserResume = this.isOwnerDelegatedResumeTurn(turn);
        const actionChainEnabled = this.store.getSetting(SETTING_ACTION_CHAIN_ENABLED) === true;
        const access = name === "run_action_chain" && actionChainEnabled
          ? resolveActionChainAccess(this.opts.actionChainSecrets, sanitizeDecisionBackendConfig(this.store.getSetting(SETTING_ACTION_CHAIN_BACKEND)))
          : undefined;
        const pluginResult = await executePluginTool(name, input, {
          plugins: imagePermissionsForChat(this.pluginMap(), name, turn.image),
          webhooks: this.storedWebhooks(),
          actionChainEnabled, actionChainBackend: access?.backend, actionChainApiKey: access?.apiKey,
          webSearchConfig: this.opts.webSearch?.(),
          pluginRuntime: this.pluginRuntime, imageLease: turn.image,
          readUploadedAttachment: (id) => this.attachments?.readForDownload(id) ?? null,
          userQuery: turn.userQuery,
          currentTurnImageAttachmentIds: turn.occasion === "text" && !turn.isBackgroundTask ? (this.items.findLast((it) => it.role === "user")?.attachments ?? []).filter((a) => a.kind === "image" && a.id.startsWith("att_")).map((a) => a.id) : undefined,
          resolveDevice: (ref) => desktop ? checkDesktopHost(this.host.devices(), desktop) : this.resolveTurnDevice(ref, turn, typeof input.cwd === "string" ? input.cwd : undefined),
          deviceName: (id) => this.deviceName(id),
          callHost: <T = unknown>(id: string, method: string, params: Record<string, unknown>, timeoutMs?: number) =>
            this.ask(id, method as RpcMethod, params as never, timeoutMs, turn.signal) as unknown as Promise<T>,
          signal: turn.signal,
          cancelActionChain: (devId, runId) => {
            void this.ask(
              devId,
              "actionChain.cancel",
              runId ? { runId } : {},
              ACP_CANCEL_RPC_TIMEOUT_MS,
            ).catch(() => {});
          },
          ownerDelegatedBrowserResume,
          traceId: turn.traceId,
          goalId: turn.goalId,
          isBackgroundTask: turn.isBackgroundTask,
          requiresIsolatedBrowserOpen: turn.requiresIsolatedBrowserOpen,
          getPinnedBrowserSpace: (devId) => turn.browserSpaces?.get(devId)?.spaceId,
          clearPinnedBrowserSpace: (devId, spaceId) => {
            if (!turn.browserSpaces) return;
            const prev = turn.browserSpaces.get(devId);
            if (!prev) return;
            if (!spaceId || prev.spaceId === spaceId) {
              turn.browserSpaces.delete(devId);
            }
          },
          setPinnedBrowserSpace: (devId, spaceId, meta) => {
            if (!turn.browserSpaces) return;
            const prev = turn.browserSpaces.get(devId);
            turn.browserSpaces.set(devId, {
              spaceId,
              createdByBackground: Boolean(prev?.createdByBackground || meta?.createdByBackground),
              lastOwnership: meta?.ownership ?? prev?.lastOwnership,
            });
          },
          requireConfirm: (opKey, summary, confirmedArg) => {
            if (desktop || this.direct(turn)) return null;
            const proposedAt = this.pendingPluginConfirms.get(opKey);
            const userAgreedAfter =
              proposedAt !== undefined &&
              this.items.some((x) => x.role === "user" && x.ts > proposedAt);
            if (confirmedArg && userAgreedAfter) {
              this.pendingPluginConfirms.delete(opKey);
              return null;
            }
            this.pendingPluginConfirms.set(opKey, this.now());
            return `尚未执行，需要你先确认：${summary}。先用一句话问用户是否允许；得到用户明确同意后再带 confirmed=true 调用。`;
          },
        });
        if (pluginResult) {
          if (pluginResult.media?.length) {
            turn.generatedAttachments.push(...mediaAssetsToAttachments(pluginResult.media));
          }
          const images = pluginResult.images?.map((img) => ({ mimeType: img.mime, data: img.data }));
          return { out: pluginResult.out, step: pluginResult.step, ...(images?.length ? { images } : {}) };
        }
        throw new Error(`没有 ${name} 这个工具`);
      }
    }
  }

  /**
   * Server-verified check for whether the current live owner turn authorizes resuming a
   * handed-off/user-owned browser or OpenCU session (either explicit delegation or a natural
   * post-handoff completion confirmation like "我帮你登录了" right after an assistant handoff).
   */
  private isOwnerDelegatedResumeTurn(turn: Turn): boolean {
    const isOwnerLiveTurn = turn.occasion === "text" || turn.occasion === "call";
    if (!isOwnerLiveTurn) return false;
    const queryText = (turn.userQuery ?? "").trim();
    if (!queryText) return false;
    if (isOwnerExplicitBrowserDelegation(queryText)) return true;
    const priorItems = turn.priorHandoffItems ?? [];
    return hasRecentAssistantBrowserHandoff(priorItems) && isOwnerPostHandoffCompletion(queryText);
  }

  private addReminder(r: Reminder): void {
    this.store.putReminder(r.id, r);
    this.reminders.push(r);
    this.host.toViewers({ type: "assistant_reset" });
    this.event({ kind: "reminder", msg: `set: ${clip(r.text, 120)}${r.agent ? ` (watching ${this.handleByKey(r.agent)} until ${r.until})` : ""}${r.dueAt ? ` at ${fmtTime(r.dueAt)}` : ""}` });
  }

  /** Live cost and context of the open agents, by agent, space or computer. */
  private costs(input: Record<string, unknown>): string {
    return formatAgentCostsSummary(this.host.agents(), input, {
      resolveDevice: (ref) => this.resolveDevice(ref),
      deviceName: (id) => this.deviceName(id),
      handleOf: (a) => this.handleOf(a),
    });
  }

  private turnDeviceCtx(turn: Turn, cwdHint?: string): HostDeviceResolveContext {
    return { boundHostId: turn.boundHostId, pinnedBrowserHostIds: turn.browserSpaces?.size ? [...turn.browserSpaces.keys()] : undefined, ...(cwdHint ? { cwdHint } : {}) };
  }

  private resolveTurnDevice(ref: unknown, turn: Turn, cwdHint?: string): string {
    const id = this.resolveDevice(ref, turn.sourceDevice?.localHostId, this.turnDeviceCtx(turn, cwdHint));
    turn.boundHostId = id;
    return id;
  }

  private resolveDevice(ref: unknown, fallbackHostId?: string, extraCtx?: HostDeviceResolveContext): string {
    return resolveHostDeviceWithContext(this.host.devices(), ref, { fallbackHostId, agents: this.host.agents(), ...extraCtx });
  }

  /** A card in the thread. `pending` waits for the person; `running` is about to run (no confirmation needed). */
  private propose(a: Omit<AssistantAction, "id" | "state" | "createdAt">, state: "pending" | "running" = "pending"): AssistantItem {
    if (state === "pending") {
      for (const it of this.items) {
        if (it.action?.state === "pending") {
          this.put({ ...it, action: { ...it.action, state: "cancelled", result: "被新的操作替代" } });
        }
      }
    }
    const createdAt = this.now();
    const action = buildGuardedAssistantAction(a, {
      id: `act_${randomUUID().slice(0, 12)}`,
      state,
      createdAt,
      ttlMs: ACTION_TTL_MS,
    });
    const item = this.put({ id: `item-${action.id}`, ts: createdAt, role: "assistant", text: "", action });
    if (state === "pending") {
      this.event({ kind: "action", msg: `${action.kind} proposed, waiting for confirmation: ${action.summary}`, device: action.device });
    }
    return item;
  }

  private findAction(id: unknown): AssistantItem {
    const it = this.items.find((x) => x.action && (x.action.id === id || x.action.safetyActionId === id));
    if (!it) throw new Error("没有这个操作");
    if (it.action!.state === "pending" && this.now() - it.action!.createdAt > ACTION_TTL_MS) {
      return this.put({ ...it, action: { ...it.action!, state: "expired", result: "等了 10 分钟没确认，作废了。" } });
    }
    return it;
  }

  /** Atomic CAS action decision (`BEGIN IMMEDIATE` single-winner, optional `payloadHash` 409 check). */
  async decide(actionId: string, decision: "confirm" | "cancel", opts?: { payloadHash?: string }): Promise<AssistantItem> {
    const existing = this.items.find((x) => x.action && (x.action.id === actionId || x.action.safetyActionId === actionId));
    if (!existing) throw new Error("没有这个操作");
    const targetState = decision === "cancel" ? "cancelled" : "running";
    const claim = this.store.claimAssistantAction<AssistantItem>(existing.id, existing.action!.id, { nowMs: this.now(), ttlMs: ACTION_TTL_MS, expectedPayloadHash: opts?.payloadHash, targetState });
    if (claim.status === "not_found") throw new Error("没有这个操作");
    if (claim.status === "conflict") throw new ActionConflictError(actionId, opts?.payloadHash, claim.item?.action?.payloadHash);
    const synced = claim.item ? syncActionItemInMemory(this.items, claim.item) : existing;
    if (claim.status === "expired") { this.host.toViewers({ type: "assistant_item", item: synced }); return synced; }
    if (claim.status === "already_decided") return synced;
    if (decision === "cancel") {
      if (synced.action!.kind === "safety_boundary" && synced.action!.safetyActionId) this.fiveLayer.safetyApprovals.reject(synced.action!.safetyActionId);
      this.event({ kind: "action", msg: `${synced.action!.kind} cancelled in the app: ${synced.action!.summary}`, device: synced.action!.device });
      this.host.toViewers({ type: "assistant_item", item: synced });
      return synced;
    }
    this.host.toViewers({ type: "assistant_item", item: synced });
    await this.execute(synced, true);
    return this.items.find((x) => x.id === synced.id) ?? synced;
  }

  /** Atomically invalidates an existing pending action matching `expectedPayloadHash` and proposes a revised action. */
  editAction(actionId: string, expectedPayloadHash: string, nextDraft: Omit<AssistantAction, "id" | "state" | "createdAt">): AssistantItem {
    const existing = this.items.find((x) => x.action && x.action.id === actionId);
    if (!existing) throw new Error("没有这个操作");
    const claim = this.store.claimAssistantAction<AssistantItem>(existing.id, actionId, { nowMs: this.now(), ttlMs: ACTION_TTL_MS, expectedPayloadHash, targetState: "cancelled", cancelResult: "已修改并重新生成" });
    if (claim.status === "not_found") throw new Error("没有这个操作");
    if (claim.status === "conflict") throw new ActionConflictError(actionId, expectedPayloadHash, claim.item?.action?.payloadHash);
    if (claim.item) { syncActionItemInMemory(this.items, claim.item); this.host.toViewers({ type: "assistant_item", item: claim.item }); }
    if (claim.status !== "claimed") throw new ActionConflictError(actionId, expectedPayloadHash, claim.item?.action?.payloadHash);
    return this.propose(nextDraft, "pending");
  }

  private async execute(it: AssistantItem, alreadyClaimed = false): Promise<AssistantAction> {
    const act = it.action!;
    if (!alreadyClaimed) this.put({ ...it, action: { ...act, state: "running" } });
    const t0 = Date.now();
    const { state, result } = await runAssistantActionExecution(act, {
      now: () => this.now(), agentByKey: (key) => this.agentByKey(key),
      callHostDirect: (dev, method, params, timeoutMs) => this.host.call(dev, method, params, timeoutMs),
      askHost: (dev, method, params, timeoutMs) => this.ask(dev, method, params, timeoutMs),
      markTouched: (key, ts) => { this.touched.set(key, ts); },
      addReminder: (r) => {
        this.addReminder(r);
        if (r.agent && r.until === "finished") {
          this.followThrough.registerCommitment({ agentKey: r.agent, agentHandle: this.handleByKey(r.agent), userOriginalRequest: act.text || r.text, delegatedText: act.text || r.text, reminderId: r.id, mergeExisting: true });
        }
      },
      hasSeenAgent: (key) => this.runs.has(key), watchFirstResult: (a) => this.watchFirstResult(a), newReminderId: () => newId("r"),
      approveSafetyAction: (sid, hash) => { this.fiveLayer.safetyApprovals.approve(sid, hash); return `已批准系统安全审批单（${sid}），可按原参数执行一次`; },
    });
    const done: AssistantAction = { ...act, state, result };
    this.put({ ...it, action: done });
    if (act.kind === "send" && state === "done" && alreadyClaimed && act.agent && act.text) {
      this.followThrough.registerCommitment({ agentKey: act.agent, agentHandle: act.agentName ?? this.handleByKey(act.agent), userOriginalRequest: act.said || act.text, delegatedText: act.text });
    }
    this.event({
      kind: "action", level: state === "done" ? "info" : "warn",
      msg: `${act.kind} ${state} ${Date.now() - t0}ms: ${act.summary} -> ${clip(oneLine(result), 200)}`, device: act.device,
      data: { agent: act.agent, launcher: act.launcher, space: act.space ?? act.spaceName, command: act.command, said: act.said ? clip(oneLine(act.said), 200) : undefined },
    });
    return done;
  }

  // -------------------------------------------------------------------------
  // Watching agents
  // -------------------------------------------------------------------------

  /** A websocket handover is not evidence of continuous work. */
  detachHost(deviceId: string): void { this.runs.disconnect(deviceId); this.workspace?.calendarIdentity?.disconnect(deviceId); }

  /** Called with every full agent list a computer publishes. */
  onAgents(deviceId: string, agents: Agent[]): void {
    const t = this.now();
    this.workspace?.calendarIdentity?.observe(agents, t, deviceId);
    for (const { agent: a, prior, becameErrored, lease } of this.runs.observe(deviceId, agents, t)) {
      if (a.status === "working" || prior === "blocked") this.reasons.delete(a.key);
      if (a.status === "working") {
        this.wakeQueueMgr.cancelKey(a.key);
        this.wakeCoalescer.recordProgress(a.key);
        const pending = this.silentReconcileTimers.get(a.key);
        if (pending) { clearTimeout(pending); this.silentReconcileTimers.delete(a.key); }
      }
      if (prior === undefined) {
        this.watchFirstResult(a);
      } else if (a.status === "blocked") {
        this.later(isErrorStop(a) ? 0 : (this.opts.blockedDelayMs ?? DEFAULT_BLOCKED_DELAY_MS), () => this.onBlocked(a.key, lease));
      } else if ((prior === "working" || becameErrored) && (a.status === "done" || a.status === "idle")) {
        this.scheduleStopped(a, t);
      }
    }
    this.boardChanged();
  }

  // A first idle frame may just be startup. Only explicit results for watched tasks count.
  private watchFirstResult(a?: Agent): void {
    if (!a || a.restoredQuiet || a.isShell || !this.touched.has(a.key)) return;
    if (a.status !== "done" && a.status !== "blocked") return;
    const reminder = this.watchers(a.key, "finished")[0];
    if (!reminder) return;
    if (a.status === "blocked") {
      const lease = this.runs.capture(a);
      this.later(this.opts.blockedDelayMs ?? DEFAULT_BLOCKED_DELAY_MS, async () => {
        if (this.reminders.includes(reminder)) await this.onBlocked(a.key, lease);
      });
    } else if (!this.stops.some(stop => stop.key === a.key && this.runs.current(stop.lease, a))) {
      this.scheduleStopped(a, this.now());
    }
  }

  private scheduleStopped(a: Agent, t: number): void {
    const lease = this.runs.capture(a);
    const ranMs = lease?.member.elapsedMs ?? Math.max(0, t - (this.runs.since(a.key) ?? t));
    if (!this.worthLooking(a, t, ranMs)) {
      this.scheduleSilentCalendarReconcile(a);
      return;
    }
    const stop: Stop = { key: a.key, at: t, ranMs, desk: a.status === "idle", lease };
    // Deduplicate queued stops for the same agent so rapid working<->done flickers never pile up duplicate wakes.
    this.stops = this.stops.filter((s) => s.key !== a.key);
    this.stops.push(stop);
    this.later(isErrorStop(a) ? 0 : (this.opts.doneDelayMs ?? 10_000), () => this.onStopped(stop));
  }

  /**
   * Schedules a silent calendar-only reconciliation check for an agent turn that did NOT pass
   * chat wake thresholds (e.g. desktop-watched `idle` <3min or short `<45s` turn), preventing
   * notification spam while keeping open calendar tasks synced across all online computers.
   */
  private scheduleSilentCalendarReconcile(a: Agent): void {
    if (this.closed || !this.workspace || a.isShell || a.restoredQuiet) return;
    if (a.errored || isQuotaOrRateLimitErrorText(a.statusNote)) return;
    if (!this.hasOpenReconcilableCalendarTasks()) return;

    const existing = this.silentReconcileTimers.get(a.key);
    if (existing) clearTimeout(existing);
    const delayMs = Math.min(this.opts.doneDelayMs ?? DEFAULT_SILENT_RECONCILE_DELAY_MS, DEFAULT_SILENT_RECONCILE_DELAY_MS);
    const key = a.key;
    const timer = setTimeout(() => {
      this.silentReconcileTimers.delete(key);
      if (this.closed) return;
      const live = this.agentByKey(key);
      if (!live || live.isShell || live.restoredQuiet) return;
      if (live.status !== "done" && live.status !== "idle") return;
      if (live.errored || isQuotaOrRateLimitErrorText(live.statusNote)) return;
      if ((live.subagentsWorking ?? 0) > 0) return;
      void this.reconcileOpenCalendarTasksWithSessions({
        agentKeys: [key],
        allowLlmJudge: true,
      }).catch((e) => {
        this.event({
          kind: "task.auto_complete",
          level: "warn",
          msg: `silent calendar reconcile failed (${key}): ${(e as Error).message.slice(0, 140)}`,
          data: { agent: key },
        });
      });
    }, delayMs);
    this.silentReconcileTimers.set(key, timer);
  }

  private hasOpenReconcilableCalendarTasks(): boolean {
    if (!this.workspace) return false;
    const token = this.workspace.changeToken();
    if (this.openReconcilableCache?.token === token) {
      return this.openReconcilableCache.hasOpen;
    }
    const hasOpen = this.workspace
      .listTasks()
      .some((r) => r.task.status !== "done" && !isRecurringWorkspaceTask(r.task));
    this.openReconcilableCache = { token, hasOpen };
    return hasOpen;
  }

  /** The thresholds of 4.6 that are known the moment a turn ends. */
  private worthLooking(a: Agent, t: number, ranMs: number): boolean {
    if (a.errored || isQuotaOrRateLimitErrorText(a.statusNote)) return true;
    if (this.watchers(a.key, "finished").length) return true;
    if (this.followThrough.hasActiveForAgent(a.key)) return true;
    if (this.openCalendarTasksForAgent(a).length > 0) return true;
    // It ended already seen on the desktop: the person may still have walked away from a long turn.
    if (a.status === "idle" && ranMs < (this.opts.deskTurnMs ?? 180_000)) return false;
    const touched = this.touched.get(a.key);
    if (touched !== undefined && t - touched < TOUCH_WINDOW_MS) return true;
    // A short turn is a quick question and answer, or agents passing notes: the board is enough.
    return ranMs >= (this.opts.minTurnMs ?? 45_000);
  }

  /** Reminders the person set on this agent that fire on this kind of stop. */
  private watchers(key: string, kind: "blocked" | "finished"): Reminder[] {
    return this.reminders.filter((r) => r.agent === key && (kind === "blocked" || r.until !== "blocked"));
  }

  private later(ms: number, fn: () => Promise<void>): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn().catch((e) => this.event({ kind: "wake", level: "warn", msg: `notice failed: ${(e as Error).message.slice(0, 200)}` }));
    }, ms);
    this.timers.add(t);
  }

  private agentByKey(key: string): Agent | undefined {
    return this.host.agents().find((x) => x.key === key);
  }

  /** Same agent, same kind of event: at most once per gap (used for blind fallbacks with no observable state). */
  private gapPassed(key: string, kind: string): boolean {
    const gapKey = `${key}:${kind}`;
    const last = this.lastNotice.get(gapKey);
    if (last !== undefined && this.now() - last < (this.opts.noticeGapMs ?? 120_000)) return false;
    this.lastNotice.set(gapKey, this.now());
    return true;
  }

  /** Restores persisted bounded LRU wake fingerprints & event watermarks from SQLite across relay restarts. */
  private loadWakeFingerprints(): void {
    try {
      const raw = this.store.getSetting<unknown>(SETTING_WAKE_FINGERPRINTS);
      if (!Array.isArray(raw)) return;
      for (const entry of raw) {
        if (!Array.isArray(entry) || entry.length !== 2) continue;
        const [key, val] = entry;
        if (typeof key !== "string" || !key || !val || typeof val !== "object") continue;
        const fp = val as Partial<WakeFingerprint>;
        if (
          typeof fp.lastEventId !== "string" ||
          typeof fp.wants !== "string" ||
          typeof fp.terminalHash !== "string" ||
          typeof fp.verdict !== "string" ||
          typeof fp.interactionToken !== "string"
        ) {
          continue;
        }
        const normalized: WakeFingerprint = {
          lastEventId: fp.lastEventId,
          wants: fp.wants,
          terminalHash: fp.terminalHash,
          verdict: fp.verdict as NoticeVerdict,
          interactionToken: fp.interactionToken,
        };
        this.lastEmittedWakeFingerprint.set(key, normalized);
        if (
          normalized.lastEventId &&
          !key.startsWith("cal:") &&
          !key.startsWith("batch:") &&
          !key.startsWith("side-wake:") &&
          !key.startsWith("rem:")
        ) {
          this.lastWakeEventId.set(key, normalized.lastEventId);
        }
      }
      while (this.lastEmittedWakeFingerprint.size > MAX_WAKE_FINGERPRINTS) {
        const oldest = this.lastEmittedWakeFingerprint.keys().next().value;
        if (oldest === undefined) break;
        this.lastEmittedWakeFingerprint.delete(oldest);
      }
    } catch {
      // Non-fatal: corrupt or inaccessible KV never blocks boot.
    }
  }

  private persistWakeFingerprints(): void {
    try {
      this.store.putSetting(SETTING_WAKE_FINGERPRINTS, [...this.lastEmittedWakeFingerprint.entries()]);
    } catch {
      // Non-fatal during shutdown / closed DB.
    }
  }

  /**
   * Restart-safe deterministic token capturing explicit user interactions with an agent
   * (`send`/`keys`/`interrupt`/`close`/`create` + delegated commitments). Persisted IDs survive
   * relay restarts so restarts never falsely clear wake fingerprints.
   */
  private agentInteractionToken(key: string): string {
    let base = "none";
    for (let i = this.items.length - 1; i >= 0; i -= 1) {
      const act = this.items[i]?.action;
      if (act && act.agent === key && act.state === "done") {
        base = `act:${act.id}`;
        break;
      }
    }
    if (base === "none") {
      const touchedAt = this.touched.get(key);
      if (touchedAt !== undefined) base = `touch:${touchedAt}`;
    }
    return this.followThrough.interactionTokenForAgent(key, base);
  }

  /** Returns the active fingerprint for `key`, clearing it ONLY when `interactionToken` genuinely advances. */
  private activeWakeFingerprint(
    key: string,
    interactionToken: string,
  ): { fp?: WakeFingerprint; userInteracted: boolean } {
    const fp = this.lastEmittedWakeFingerprint.get(key);
    if (!fp) return { fp: undefined, userInteracted: false };
    if (interactionToken !== "none" && fp.interactionToken !== interactionToken) {
      this.lastEmittedWakeFingerprint.delete(key);
      this.persistWakeFingerprints();
      this.followThrough.deleteBackstopDedup(`agent:${key}`);
      return { fp: undefined, userInteracted: true };
    }
    return { fp, userInteracted: false };
  }

  private recordWakeFingerprint(key: string, fp: WakeFingerprint): void {
    this.lastEmittedWakeFingerprint.delete(key);
    this.lastEmittedWakeFingerprint.set(key, fp);
    while (this.lastEmittedWakeFingerprint.size > MAX_WAKE_FINGERPRINTS) {
      const oldest = this.lastEmittedWakeFingerprint.keys().next().value;
      if (oldest === undefined) break;
      this.lastEmittedWakeFingerprint.delete(oldest);
    }
    this.persistWakeFingerprints();
  }

  private clearWakeFingerprint(key: string): void {
    if (this.lastEmittedWakeFingerprint.delete(key)) {
      this.persistWakeFingerprints();
    }
  }

  private isExactWakeFingerprintMatch(
    fp: WakeFingerprint,
    lastEventId: string,
    wants: string,
    terminalHash: string,
  ): boolean {
    return fp.lastEventId === lastEventId && fp.wants === wants && fp.terminalHash === terminalHash;
  }

  private isUnchangedNonProgressRepeat(
    priorFp: WakeFingerprint,
    verdict: NoticeVerdict,
    lastEventId: string,
    wants: string,
    terminalHash: string,
    allowDowngradeFallback = false,
  ): boolean {
    if (!NON_PROGRESS_WAKE_VERDICTS.has(priorFp.verdict)) {
      return false;
    }
    if (!allowDowngradeFallback && (!NON_PROGRESS_WAKE_VERDICTS.has(verdict) || priorFp.verdict !== verdict)) {
      return false;
    }
    const hasStructuredIdentity = Boolean(lastEventId || wants);
    if (hasStructuredIdentity) {
      return priorFp.lastEventId === lastEventId && priorFp.wants === wants;
    }
    return Boolean(terminalHash) && priorFp.terminalHash === terminalHash;
  }

  private acquireInFlightWake(key: string, sig: string): boolean {
    let set = this.inFlightWakeSignatures.get(key);
    if (set?.has(sig)) return false;
    if (!set) {
      set = new Set<string>();
      this.inFlightWakeSignatures.set(key, set);
    }
    set.add(sig);
    return true;
  }

  private releaseInFlightWake(key: string, sig: string): void {
    const set = this.inFlightWakeSignatures.get(key);
    if (!set) return;
    set.delete(sig);
    if (set.size === 0) this.inFlightWakeSignatures.delete(key);
  }

  /** Computes a deterministic hash of currently observed devices, non-shell agents, and task spec for calendar delta gating. */
  private computeCalendarObservedSnapshotHash(task: WorkspaceTask): string {
    const devices = this.host
      .devices()
      .map((d) => `${d.id}:${d.online ? "1" : "0"}`)
      .sort();
    const agents = this.host
      .agents()
      .filter((a) => !a.isShell)
      .map((a) => {
        const normPrev = normalizeTerminalForWakeFingerprint(a.preview ?? "");
        const evId = this.lastWakeEventId.get(a.key) ?? "";
        return `${a.key}|${a.status}|${a.sessionKey ?? ""}|${evId}|${a.subagentsWorking ?? 0}|${normPrev}`;
      })
      .sort();
    const spec = `${task.id}\0${task.title}\0${task.goal ?? ""}\0${task.notes ?? ""}\0${task.sourceUrl ?? ""}\0${task.assigneeAgentKey ?? ""}`;
    return hashWakeContent(`${spec}\nD:${devices.join(",")}\nA:${agents.join("\n")}`);
  }

  /** An agent has been waiting for the person for a few seconds: say what it wants. */
  private async onBlocked(key: string, lease?: StopLease): Promise<void> {
    if (this.closed) return;
    const a = this.agentByKey(key);
    if (!this.runs.current(lease, a) || a.status !== "blocked") return;
    const watching = this.watchers(key, "blocked");
    const activeCommitments = this.followThrough.activeForAgent(key);
    const isUserDelegated = watching.length > 0 || activeCommitments.length > 0;
    const hasExplicitBlockedWatcher = watching.some((r) => r.until === "blocked");
    const interactionToken = this.agentInteractionToken(key);
    const { fp: prevFp } = this.activeWakeFingerprint(key, interactionToken);
    const handle = this.handleOf(a);
    const blocked = await this.blockedMaterial(a, handle, watching, buildFollowThroughPromptSection(activeCommitments, "blocked"), isUserDelegated);
    if (this.closed || !this.runs.current(lease, this.agentByKey(key))) return;

    // Deterministic pre-LLM delta gate: identical (lastEventId, wants, terminalHash) skips LLM and emit.
    if (!hasExplicitBlockedWatcher && blocked && prevFp && this.isExactWakeFingerprintMatch(prevFp, blocked.lastEventId, blocked.wants, blocked.terminalHash)) {
      this.event({ kind: "wake", msg: `suppressed unchanged blocked poll for ${handle}`, data: { agent: key, lastEventId: blocked.lastEventId, verdict: prevFp.verdict } });
      return;
    }
    const fallbackTerminalHash = !blocked ? hashWakeContent(`no-material:blocked:${normalizeTerminalForWakeFingerprint(a.preview ?? "")}`) : "";
    const allowBlindFallbackRepeat = this.opts.noticeGapMs === 0;
    if (!watching.length && !blocked) {
      const priorHadObservedState = Boolean(prevFp && (prevFp.lastEventId || prevFp.wants));
      if (prevFp && NON_PROGRESS_WAKE_VERDICTS.has(prevFp.verdict) && (priorHadObservedState || (!allowBlindFallbackRepeat && prevFp.terminalHash === fallbackTerminalHash))) {
        this.event({ kind: "wake", msg: `suppressed unchanged blind blocked fallback for ${handle}`, data: { agent: key, verdict: prevFp.verdict } });
        return;
      }
      if (!this.gapPassed(key, "blocked")) return;
    }

    const priorFp = prevFp;
    const inFlightSig = blocked ? `${blocked.lastEventId}\0${blocked.wants}\0${blocked.terminalHash}` : `no-material:${fallbackTerminalHash}`;
    if (inFlightSig && !this.acquireInFlightWake(key, inFlightSig)) {
      this.event({ kind: "wake", msg: `suppressed concurrent duplicate blocked wake for ${handle}`, data: { agent: key, lastEventId: blocked?.lastEventId } });
      return;
    }

    // Preserve `until: "finished"` reminders across transient blocked/quota pauses; only consume `until: "blocked"`.
    for (const r of watching) if (r.until === "blocked") this.cancelReminder(r.id, { preserveCommitment: true });
    const blockCauseKey = deriveWakeCauseKey({ deviceId: a.deviceId, errored: Boolean(a.errored), statusNote: a.statusNote, kind: "block" });
    const blockCoalesce = this.wakeCoalescer.check({ agentKey: key, causeKey: blockCauseKey, interactionToken, lastEventId: blocked?.lastEventId, isUserDelegated: isUserDelegated || hasExplicitBlockedWatcher });
    let looked: ParsedWakeWithMemories | null = null;
    const wakeLease: { current?: WakeBudgetLease } = {};
    try {
      looked = blocked && blockCoalesce.allow
        ? await this.look(blocked.material, isUserDelegated ? WAKE_TOOLS : false, this.opts.blockedWakeTimeoutMs ?? 25_000, isUserDelegated ? ACP_REMINDER_SESSION_KEY : ACP_WOKEN_SESSION_KEY, isUserDelegated ? "user_delegated" : "background", undefined, { wakeKey: key, onLease: (l) => { wakeLease.current = l; } })
        : null;
      if (!blockCoalesce.allow) this.event({ kind: "wake", msg: `coalesced ambient blocked wake for ${handle} (${blockCoalesce.reason})`, data: { agent: key, reason: blockCoalesce.reason } });
    } finally {
      if (inFlightSig) this.releaseInFlightWake(key, inFlightSig);
    }

    const latestAgent = this.agentByKey(key);
    if (this.closed || (lease && !this.runs.current(lease, latestAgent))) { wakeLease.current?.release(); return; }
    const isErroredAgent = Boolean(latestAgent?.errored ?? a.errored) || isQuotaOrRateLimitErrorText(latestAgent?.statusNote ?? a.statusNote);
    if ((isErroredAgent || latestAgent?.interaction) && looked &&
        looked.verdict !== "failed" && looked.verdict !== "paused" && looked.verdict !== "decide") { wakeLease.current?.release(); looked = null; }
    const delegatedCompleted = isUserDelegated && looked?.verdict === "ok";
    if (!hasExplicitBlockedWatcher && latestAgent?.status !== "blocked" && !delegatedCompleted) { wakeLease.current?.release(); return; }
    if (!hasExplicitBlockedWatcher && !isErroredAgent && !delegatedCompleted && looked && (looked.verdict === "skip" || looked.verdict === "running" || looked.verdict === "ok" || looked.verdict === "progress")) {
      wakeLease.current?.release();
      this.wakeCoalescer.recordSuppressedOrFailed({ agentKey: key, causeKey: blockCauseKey, interactionToken, lastEventId: blocked?.lastEventId });
      if (blocked && priorFp && blocked.lastEventId === priorFp.lastEventId && blocked.wants === priorFp.wants) {
        this.recordWakeFingerprint(key, { ...priorFp, terminalHash: blocked.terminalHash, interactionToken });
      }
      this.event({ kind: "wake", msg: `suppressed false blocked alert for ${handle} (${looked.verdict})`, data: { agent: key, verdict: looked.verdict } });
      return;
    }
    const told = looked && looked.verdict !== "skip" && looked.say ? looked : null;
    const blockedOut = resolveBlockedWakeOutcome({
      handle, told, isErroredAgent, delegatedCompleted, hasExplicitBlockedWatcher: hasExplicitBlockedWatcher || isUserDelegated,
      hasLiveInteraction: Boolean(latestAgent?.interaction), liveInteractionPrompt: latestAgent?.interaction?.prompt,
      hasActiveVoice: this.voices.size > 0, errNote: (latestAgent?.statusNote ?? a.statusNote)?.trim(), verdictTitle: VERDICT_TITLE,
    });
    if (blockedOut.silent) {
      wakeLease.current?.release();
      this.wakeCoalescer.recordSuppressedOrFailed({ agentKey: key, causeKey: blockCauseKey, interactionToken, lastEventId: blocked?.lastEventId });
      this.event({ kind: "wake", msg: `kept silent on blocked wake without concrete decision for ${handle}`, data: { agent: key } });
      if (!priorFp && looked !== null) this.recordWakeFingerprint(key, { lastEventId: blocked?.lastEventId ?? (this.lastWakeEventId.get(key) ?? ""), wants: blocked?.wants ?? "", terminalHash: blocked?.terminalHash ?? fallbackTerminalHash, verdict: "paused", interactionToken });
      return;
    }
    const { verdict, title, say } = blockedOut;
    const latestPriorFp = this.activeWakeFingerprint(key, interactionToken).fp ?? priorFp;
    if (!hasExplicitBlockedWatcher && !delegatedCompleted && blocked && latestPriorFp && this.isUnchangedNonProgressRepeat(latestPriorFp, verdict, blocked.lastEventId, blocked.wants, blocked.terminalHash, told === null)) {
      wakeLease.current?.release();
      this.wakeCoalescer.recordSuppressedOrFailed({ agentKey: key, causeKey: blockCauseKey, interactionToken, lastEventId: blocked.lastEventId });
      if (told !== null || !blockCoalesce.allow) this.recordWakeFingerprint(key, { lastEventId: blocked.lastEventId, wants: blocked.wants, terminalHash: blocked.terminalHash, verdict: latestPriorFp.verdict, interactionToken });
      this.event({ kind: "wake", msg: `suppressed repeat ${verdict} blocked notice for ${handle} (state unchanged)`, data: { agent: key, verdict, lastEventId: blocked.lastEventId } });
      return;
    }
    if (this.agentByKey(key)?.status === "blocked") this.reasons.set(key, say);
    this.lastNotice.set(`${key}:blocked`, this.now());
    const stateFingerprint = blocked
      ? `${interactionToken}:${blocked.lastEventId}:${blocked.wants}:${blocked.terminalHash}`
      : allowBlindFallbackRepeat
        ? `${interactionToken}:no-material:${fallbackTerminalHash}:${this.runs.since(key) ?? 0}`
        : `${interactionToken}:no-material:${fallbackTerminalHash}`;
    if (delegatedCompleted) for (const r of watching) this.cancelReminder(r.id, { preserveCommitment: true });
    let blockedNoticeSuppressed = false;
    const emitted = await this.emit(
      { kind: watching.length ? "reminder" : delegatedCompleted ? "done" : "blocked", title, body: say, verdict,
        details: told?.details || undefined, ...this.runs.member(delegatedCompleted ? lease : undefined, a) },
      {
        scopeKey: `agent:${key}`, localOnly: blockedOut.localOnly || (!isErroredAgent && !blocked),
        ...(told?.externalImText ? { externalImText: told.externalImText } : {}), stateFingerprint,
        bypassBackstop: hasExplicitBlockedWatcher || delegatedCompleted, interactionToken,
        lastEventId: blocked ? blocked.lastEventId : allowBlindFallbackRepeat && !isErroredAgent && !isUserDelegated ? `blind:${this.runs.since(key) ?? 0}` : (this.lastWakeEventId.get(key) ?? ""),
        onSuppressed: () => { blockedNoticeSuppressed = true; wakeLease.current?.release(); },
      },
    );
    if (!blockedNoticeSuppressed && told) { wakeLease.current?.commit(); this.wakeCoalescer.recordProgress(key); }
    else { wakeLease.current?.release(); if (!isUserDelegated) this.wakeCoalescer.recordSuppressedOrFailed({ agentKey: key, causeKey: blockCauseKey, interactionToken, lastEventId: blocked?.lastEventId }); }
    if (delegatedCompleted) {
      if (activeCommitments.length > 0) this.settleDelegatedFollowThrough(key, emitted, { verdict: "ok", lastEventId: blocked?.lastEventId || undefined, hasSubstantiveOutcome: true, isQuotaPause: false, hasTold: Boolean(told) });
    } else if (activeCommitments.length > 0) {
      this.followThrough.markPausedBlocked(key, { noticeHash: computeNormalizedNoticeBodyHash(emitted.body, emitted.details), lastEventId: blocked?.lastEventId || undefined });
    }
    if (blocked) {
      this.recordWakeFingerprint(key, {
        lastEventId: blocked.lastEventId,
        wants: blocked.wants,
        terminalHash: blocked.terminalHash,
        verdict,
        interactionToken,
      });
    } else {
      this.recordWakeFingerprint(key, {
        lastEventId: this.lastWakeEventId.get(key) ?? "",
        wants: "",
        terminalHash: fallbackTerminalHash,
        verdict,
        interactionToken,
      });
    }
    if (told?.memories.length) {
      this.captureAgentTurnMemories(a, emitted, told, undefined);
    }
  }

  /** A turn ended and stayed ended: look at it alone, or together with the others that stopped with it. */
  private async onStopped(stop: Stop): Promise<void> {
    if (this.closed || !this.stops.includes(stop)) return;
    const drop = () => {
      this.stops = this.stops.filter((s) => s !== stop);
    };
    const a = this.agentByKey(stop.key);
    if (!this.runs.current(stop.lease, a)) return drop();
    const initialIsErrored = isErrorStop(a);
    // `done` that became `idle` within the delay was opened on the desktop; working or blocked again is not a stop.
    const still =
      a && !a.isShell && (stop.desk || initialIsErrored ? a.status === "idle" || a.status === "done" : a.status === "done");
    if (!a || !still) return drop();
    const watching = this.watchers(stop.key, "finished");
    const activeCommitments = this.followThrough.activeForAgent(stop.key);
    const isUserDelegated = watching.length > 0 || activeCommitments.length > 0;
    if ((a.subagentsWorking ?? 0) > 0 && this.now() - stop.at < (this.opts.subagentWaitMs ?? 30 * 60_000)) {
      // The turn is not really over while its subagents run: look again later.
      this.later(this.opts.subagentPollMs ?? 15_000, () => this.onStopped(stop));
      return;
    }
    if (!isUserDelegated && !initialIsErrored && this.runs.batchable(stop, a)) {
      const window = this.opts.batchWindowMs ?? 10_000;
      const group = this.stops.filter((s) => Math.abs(s.at - stop.at) <= window && !this.watchers(s.key, "finished").length && !this.followThrough.hasActiveForAgent(s.key) && this.runs.batchable(s, this.agentByKey(s.key)));
      if (group.length >= (this.opts.batchSize ?? 4)) {
        // Many at once usually share one cause (quota, network, the computer slept): one look, one notice.
        this.stops = this.stops.filter((s) => !group.includes(s));
        await this.lookAtMany(group);
        return;
      }
    }
    drop();

    const interactionToken = this.agentInteractionToken(stop.key);
    const { fp: prevFp, userInteracted } = this.activeWakeFingerprint(stop.key, interactionToken);
    const handle = this.handleOf(a);
    const finished = await this.finishedMaterial(a, handle, stop.ranMs, watching, userInteracted, buildFollowThroughPromptSection(activeCommitments, "finished"));
    if (this.closed || !this.runs.current(stop.lease, this.agentByKey(stop.key))) return;

    // Deterministic pre-LLM delta gate: identical (lastEventId, wants, terminalHash) skips LLM.
    // Also suppresses unchanged non-progress repeats when a surviving `until="finished"` watcher keeps the same interactionToken.
    const unchangedWatchingRepeat =
      watching.length > 0 &&
      Boolean(prevFp) &&
      prevFp!.interactionToken === interactionToken &&
      NON_PROGRESS_WAKE_VERDICTS.has(prevFp!.verdict);
    if (
      (!watching.length || unchangedWatchingRepeat) &&
      finished &&
      prevFp &&
      this.isExactWakeFingerprintMatch(prevFp, finished.lastEventId, finished.wants, finished.terminalHash)
    ) {
      this.event({
        kind: "wake",
        msg: `suppressed unchanged stop poll for ${handle}`,
        data: { agent: stop.key, lastEventId: finished.lastEventId, verdict: prevFp.verdict },
      });
      return;
    }
    if (!watching.length && !initialIsErrored && finished && !finished.hasNewEvents && !finished.material) {
      this.event({
        kind: "wake",
        msg: `suppressed unchanged stop poll for ${handle} (no new events after watermark)`,
        data: { agent: stop.key, lastEventId: finished.lastEventId },
      });
      return;
    }
    const fallbackLastEv = this.lastWakeEventId.get(stop.key) ?? "";
    const fallbackTerminalHash = !finished
      ? hashWakeContent(
          `no-material:stopped:${a.status}:${initialIsErrored ? `errored:${a.statusNote ?? ""}:` : ""}${normalizeTerminalForWakeFingerprint(a.preview ?? "")}`,
        )
      : "";
    const allowBlindFallbackRepeat = this.opts.noticeGapMs === 0;
    if (!watching.length && !finished) {
      const priorHadObservedState = Boolean(prevFp && (prevFp.lastEventId || prevFp.wants));
      if (
        !initialIsErrored &&
        prevFp &&
        NON_PROGRESS_WAKE_VERDICTS.has(prevFp.verdict) &&
        (priorHadObservedState
          ? prevFp.lastEventId === fallbackLastEv
          : !allowBlindFallbackRepeat && prevFp.terminalHash === fallbackTerminalHash)
      ) {
        this.event({
          kind: "wake",
          msg: `suppressed unchanged fallback stop poll for ${handle}`,
          data: { agent: stop.key, lastEventId: fallbackLastEv, verdict: prevFp.verdict },
        });
        return;
      }
      if (!initialIsErrored && !this.gapPassed(stop.key, "done")) return;
    }

    const priorFp = prevFp;
    // NEVER clear `lastEmittedWakeFingerprint` before `look()` completes: on throw/timeout the prior
    // fingerprint remains intact so subsequent polls cannot bypass dedup.

    const inFlightSig = finished ? `${finished.lastEventId}\0${finished.wants}\0${finished.terminalHash}` : `no-material:${fallbackTerminalHash}`;
    if (inFlightSig && !this.acquireInFlightWake(stop.key, inFlightSig)) {
      this.event({
        kind: "wake",
        msg: `suppressed concurrent duplicate stop wake for ${handle}`,
        data: { agent: stop.key, lastEventId: finished?.lastEventId },
      });
      return;
    }

    const evidence = finished?.saidText ?? finished?.terminal;
    const outreach = new WakeOutreach(evidence && finished?.material && clip(finished.material, WAKE_MATERIAL_MAX_CHARS).includes(evidence) ? evidence : undefined);
    const stopCauseKey = deriveWakeCauseKey({ deviceId: a.deviceId, errored: initialIsErrored, statusNote: a.statusNote, kind: "stop" });
    const stopCoalesce = this.wakeCoalescer.check({ agentKey: stop.key, causeKey: stopCauseKey, interactionToken, lastEventId: finished?.lastEventId ?? fallbackLastEv, isUserDelegated: isUserDelegated || initialIsErrored });
    let looked: ParsedWakeWithMemories | null = null;
    const wakeLease: { current?: WakeBudgetLease } = {};
    try {
      if (!stopCoalesce.allow) {
        this.event({ kind: "wake", msg: `coalesced ambient stop wake for ${handle} (${stopCoalesce.reason})`, data: { agent: stop.key, reason: stopCoalesce.reason, stormCount: stopCoalesce.stormCount } });
      } else {
        looked = finished?.material
          ? await this.look(finished.material, isUserDelegated ? WAKE_TOOLS : BACKGROUND_WAKE_TOOLS, this.opts.wakeTimeoutMs ?? 60_000, isUserDelegated ? ACP_REMINDER_SESSION_KEY : ACP_WOKEN_SESSION_KEY, isUserDelegated ? "user_delegated" : "background", outreach, { wakeKey: stop.key, onLease: (l) => { wakeLease.current = l; } })
          : null;
      }
    } finally {
      if (inFlightSig) this.releaseInFlightWake(stop.key, inFlightSig);
    }

    if (this.closed || !this.runs.current(stop.lease, this.agentByKey(stop.key))) { wakeLease.current?.release(); return; }
    if (finished?.lastEventId) this.lastWakeEventId.set(stop.key, finished.lastEventId);
    const latestAgent = this.agentByKey(stop.key);
    const isErroredAgent = Boolean(latestAgent?.errored ?? a.errored) || isQuotaOrRateLimitErrorText(latestAgent?.statusNote ?? a.statusNote);
    if ((looked?.verdict === "skip" || (looked && isBoilerplate(looked.say))) && !watching.length && !isErroredAgent) {
      wakeLease.current?.release();
      this.wakeCoalescer.recordSuppressedOrFailed({ agentKey: stop.key, causeKey: stopCauseKey, interactionToken, lastEventId: finished?.lastEventId });
      if (finished && priorFp && finished.lastEventId === priorFp.lastEventId && finished.wants === priorFp.wants) {
        this.recordWakeFingerprint(stop.key, { ...priorFp, terminalHash: finished.terminalHash, interactionToken });
      }
      this.event({ kind: "wake", msg: `looked at ${this.handleOf(a)}: nothing to tell`, data: { agent: stop.key } });
      return;
    }
    const told = looked && looked.verdict !== "skip" && looked.say && !(isErroredAgent && looked.verdict === "ok") ? looked : null;
    const verdict: NoticeVerdict = told ? (isErroredAgent && told.verdict !== "failed" && told.verdict !== "paused" ? "failed" : (told.verdict as NoticeVerdict)) : isErroredAgent ? "failed" : "stopped";

    const latestPriorFp = this.activeWakeFingerprint(stop.key, interactionToken).fp ?? priorFp;
    if (!watching.length && !isErroredAgent && finished && latestPriorFp && this.isUnchangedNonProgressRepeat(latestPriorFp, verdict, finished.lastEventId, finished.wants, finished.terminalHash, told === null)) {
      wakeLease.current?.release();
      this.wakeCoalescer.recordSuppressedOrFailed({ agentKey: stop.key, causeKey: stopCauseKey, interactionToken, lastEventId: finished.lastEventId });
      if (told !== null || !stopCoalesce.allow) this.recordWakeFingerprint(stop.key, { lastEventId: finished.lastEventId, wants: finished.wants, terminalHash: finished.terminalHash, verdict: latestPriorFp.verdict, interactionToken });
      this.event({ kind: "wake", msg: `suppressed repeat ${verdict} stop notice for ${handle} (state unchanged)`, data: { agent: stop.key, verdict, lastEventId: finished.lastEventId } });
      return;
    }

    const errNote = (latestAgent?.statusNote ?? a.statusNote)?.trim();
    const say = told?.say ?? (isErroredAgent ? (errNote ? `${handle}已暂停：${errNote}` : `${handle}出错已暂停。`) : `${handle}停了。`);
    if (this.stillStopped(stop.key)) this.reasons.set(stop.key, say);
    this.lastNotice.set(`${stop.key}:done`, this.now());
    const stateFingerprint = finished
      ? `${interactionToken}:${finished.lastEventId}:${finished.wants}:${finished.terminalHash}`
      : allowBlindFallbackRepeat
        ? `${interactionToken}:no-material:${fallbackLastEv}:${fallbackTerminalHash}:${this.runs.since(stop.key) ?? 0}`
        : `${interactionToken}:no-material:${fallbackLastEv}:${fallbackTerminalHash}`;
    const hasQuotaNote = isQuotaOrRateLimitErrorText(latestAgent?.statusNote ?? a.statusNote);
    const keepWatching = hasQuotaNote || ((finished?.hasNewEvents ?? true) && (verdict === "paused" || verdict === "running" || verdict === "progress" || (verdict === "stopped" && !told)));
    if (!keepWatching) for (const r of watching) this.cancelReminder(r.id, { preserveCommitment: true });
    let stopNoticeSuppressed = false;
    const suppressChatTimeline = !told && !isErroredAgent && !watching.length;
    const emitted = await this.emit(
      { kind: watching.length ? "reminder" : "done", ...this.runs.member(stop.lease, a), title: `${handle} · ${VERDICT_TITLE[verdict]}`, body: say, verdict, details: told?.details || undefined },
      {
        scopeKey: `agent:${stop.key}`, localOnly: outreach.explicitOutreachDone || (!isErroredAgent && (!told || !outreach.inspected)),
        suppressChatTimeline, stateFingerprint, bypassBackstop: watching.length > 0, interactionToken,
        lastEventId: finished?.lastEventId ?? fallbackLastEv,
        onSuppressed: () => { stopNoticeSuppressed = true; wakeLease.current?.release(); },
      },
    );
    if (!stopNoticeSuppressed && !suppressChatTimeline && told) { wakeLease.current?.commit(); this.wakeCoalescer.recordProgress(stop.key); }
    else { wakeLease.current?.release(); if (!isUserDelegated) this.wakeCoalescer.recordSuppressedOrFailed({ agentKey: stop.key, causeKey: stopCauseKey, interactionToken, lastEventId: finished?.lastEventId ?? fallbackLastEv }); }
    if (activeCommitments.length > 0) {
      this.settleDelegatedFollowThrough(stop.key, emitted, { verdict, lastEventId: finished?.lastEventId || undefined, hasSubstantiveOutcome: Boolean(told), isQuotaPause: hasQuotaNote || verdict === "paused", hasTold: Boolean(told) });
    }
    if (finished) {
      this.recordWakeFingerprint(stop.key, {
        lastEventId: finished.lastEventId,
        wants: finished.wants,
        terminalHash: finished.terminalHash,
        verdict,
        interactionToken,
      });
    } else {
      this.recordWakeFingerprint(stop.key, {
        lastEventId: fallbackLastEv,
        wants: "",
        terminalHash: fallbackTerminalHash,
        verdict,
        interactionToken,
      });
    }
    if (told) {
      this.captureAgentTurnMemories(a, emitted, told, finished?.askedExcerpt);
      if (verdict === "ok" && !isErroredAgent && finished?.lastEventId) {
        try {
          this.memoryDistiller.completed(this.buildAgentMemorySource(a, { noticeId: emitted.id }), [told.say, told.details].join("\n"));
        } catch { /* Completion and task reconciliation do not depend on background memory. */ }
      }
      if (finished?.calendarVerified) await this.strikeCompletedTasksFromAgentTurn(a, handle, told, finished);
    } else if (looked === null && !isErroredAgent && finished?.saidText && this.hasOpenReconcilableCalendarTasks()) {
      await this.reconcileOpenCalendarTasksWithSessions({ agentKeys: [a.key], allowLlmJudge: false });
    }
  }

  private stillStopped(key: string): boolean {
    const s = this.agentByKey(key)?.status;
    return s === "done" || s === "idle";
  }

  private async lookAtMany(group: Stop[]): Promise<void> {
    if (this.closed) return;
    const cohort = new Map(group.map(stop => [stop.key, stop]));
    const valid = (a: Agent) => this.runs.batchable(cohort.get(a.key)!, this.agentByKey(a.key));
    const active = (entry: BatchEntry) => valid(entry.agent);
    const changedEntries: BatchEntry[] = [];
    for (const stop of cohort.values()) {
      const a = this.agentByKey(stop.key);
      if (!a || !this.runs.batchable(stop, a)) continue;
      const handle = this.handleOf(a);
      const interactionToken = this.agentInteractionToken(a.key);
      const { fp: prevFp } = this.activeWakeFingerprint(a.key, interactionToken);
      const events = await this.recentEvents(a, 20);
      if (!valid(a)) continue;
      const lastEventId = events.length > 0 ? events[events.length - 1]!.id : (this.lastWakeEventId.get(a.key) ?? "");
      let text = "";
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const ev = events[i]!;
        if (ev.kind === "assistant_message" && ev.text.trim()) {
          text = stripMd(ev.text);
          break;
        }
      }
      if (!text) {
        try {
          const r = await this.host.call(a.deviceId, "terminal.read", { agent: a.key, lines: 15 }, 5000);
          const clean = (r.text ?? "").split("\n").map((l) => l.trimEnd()).filter(Boolean).slice(-6).join("\n");
          if (clean) text = clip(clean, 300);
        } catch {
          /* host offline or unsupported */
        }
      }
      const terminalHash = hashTerminalForWakeFingerprint(text || a.preview || "");
      if (
        prevFp &&
        (this.isExactWakeFingerprintMatch(prevFp, lastEventId, "", terminalHash) ||
          (NON_PROGRESS_WAKE_VERDICTS.has(prevFp.verdict) && Boolean(lastEventId) && prevFp.lastEventId === lastEventId))
      ) {
        continue;
      }
      changedEntries.push({ agent: a, handle, lastEventId, text, terminalHash, interactionToken });
    }
    if (this.closed) return;
    let sortedEntries = changedEntries.filter(active).sort((x, y) => x.agent.key.localeCompare(y.agent.key));
    if (!sortedEntries.length) {
      this.event({
        kind: "wake",
        msg: `suppressed unchanged batch stop poll (${cohort.size} agents)`,
      });
      return;
    }

    let { batchKey, batchInteractionToken, batchStateHash, handles } = batchEvidence(sortedEntries);
    let { fp: prevBatchFp } = this.activeWakeFingerprint(batchKey, batchInteractionToken);
    if (prevBatchFp && prevBatchFp.terminalHash === batchStateHash) {
      this.event({
        kind: "wake",
        msg: `suppressed unchanged batch wake (${sortedEntries.length} agents)`,
      });
      return;
    }
    if (!this.acquireInFlightWake(batchKey, batchStateHash)) {
      this.event({
        kind: "wake",
        msg: `suppressed concurrent duplicate batch wake (${sortedEntries.length} agents)`,
      });
      return;
    }

    const said: Array<{ handle: string; text: string }> = [];
    for (const e of sortedEntries) {
      if (said.length >= 3) break;
      if (e.text) said.push({ handle: e.handle, text: clip(oneLine(e.text), 300) });
    }
    const outreach = new WakeOutreach(...said.map(s => s.text));
    let looked: ParsedWakeWithMemories | null = null;
    const batchWakeLease: { current?: WakeBudgetLease } = {};
    try {
      looked = said.length ? await this.look(wakeBatch(handles, said), true, this.opts.wakeTimeoutMs ?? 60_000, ACP_WOKEN_SESSION_KEY, "background", outreach, { wakeKey: batchKey, onLease: (l) => { batchWakeLease.current = l; } }) : null;
    } finally {
      this.releaseInFlightWake(batchKey, batchStateHash);
    }
    if (this.closed) { batchWakeLease.current?.release(); return; }
    const survivors = sortedEntries.filter(active);
    if (!survivors.length) { batchWakeLease.current?.release(); return; }
    if (survivors.length !== sortedEntries.length) {
      batchWakeLease.current?.release();
      sortedEntries = survivors;
      looked = null;
      ({ batchKey, batchInteractionToken, batchStateHash, handles } = batchEvidence(sortedEntries));
      ({ fp: prevBatchFp } = this.activeWakeFingerprint(batchKey, batchInteractionToken));
      if (prevBatchFp?.terminalHash === batchStateHash) return;
    }
    for (const e of sortedEntries) this.lastNotice.set(`${e.agent.key}:done`, this.now());
    if (looked?.verdict === "skip" || (looked && isBoilerplate(looked.say))) {
      batchWakeLease.current?.release();
      for (const e of sortedEntries) if (e.lastEventId) this.lastWakeEventId.set(e.agent.key, e.lastEventId);
      this.event({ kind: "wake", msg: `looked at batch (${sortedEntries.length}): nothing to tell` });
      return;
    }
    const told = looked?.say ? looked : null;
    const verdict: NoticeVerdict = told ? (told.verdict as NoticeVerdict) : "stopped";
    if (told === null && prevBatchFp && NON_PROGRESS_WAKE_VERDICTS.has(prevBatchFp.verdict)) {
      batchWakeLease.current?.release();
      this.event({ kind: "wake", msg: `suppressed repeat fallback batch notice (${sortedEntries.length} agents)` });
      return;
    }
    const say = told?.say ?? `${sortedEntries.length} 个停了：${handles.slice(0, 3).join("、")}。`;
    for (const e of sortedEntries) if (this.stillStopped(e.agent.key)) this.reasons.set(e.agent.key, say);
    let batchSuppressed = false;
    await this.emit(
      {
        kind: "done", targetIdentity: batchKey,
        completionMembers: sortedEntries.map(e => this.runs.member(cohort.get(e.agent.key)?.lease, e.agent)),
        title: told && verdict !== "stopped" ? `${sortedEntries.length} 个 · ${VERDICT_TITLE[verdict]}` : `${sortedEntries.length} 个停了`,
        body: say, verdict, details: told?.details || `停下的：${handles.join("、")}`,
      },
      { scopeKey: batchKey, localOnly: outreach.explicitOutreachDone || !outreach.inspected || !told, suppressChatTimeline: !told, stateFingerprint: batchStateHash, onSuppressed: () => { batchSuppressed = true; batchWakeLease.current?.release(); } },
    );
    if (!batchSuppressed && told) batchWakeLease.current?.commit();
    else batchWakeLease.current?.release();
    this.recordWakeFingerprint(batchKey, {
      lastEventId: "",
      wants: "",
      terminalHash: batchStateHash,
      verdict,
      interactionToken: batchInteractionToken,
    });
    for (const e of sortedEntries) {
      if (e.lastEventId) this.lastWakeEventId.set(e.agent.key, e.lastEventId);
      this.recordWakeFingerprint(e.agent.key, {
        lastEventId: e.lastEventId,
        wants: "",
        terminalHash: e.terminalHash,
        verdict,
        interactionToken: e.interactionToken,
      });
    }
    if (verdict === "ok" && this.hasOpenReconcilableCalendarTasks()) {
      const okKeys = sortedEntries
        .filter((e) => !e.agent.errored && !isQuotaOrRateLimitErrorText(e.agent.statusNote))
        .map((e) => e.agent.key);
      if (okKeys.length > 0) {
        await this.reconcileOpenCalendarTasksWithSessions({ agentKeys: okKeys, allowLlmJudge: true });
      }
    }
  }

  /**
   * Wakes the model to look at an agent that stopped: read-only, off the chat
   * queue, no "thinking" indicator. Null when it could not look in time.
   */
  private async look(
    material: string,
    tools: boolean | Set<string>,
    timeoutMs: number,
    acpSessionKey = ACP_WOKEN_SESSION_KEY,
    pool: WakeBudgetPool = "background",
    outreach = new WakeOutreach(),
    wakeOpts?: { wakeKey?: string; onLease?: (lease: WakeBudgetLease) => void },
  ): Promise<ParsedWakeWithMemories | null> {
    const acpReady = this.executionMode === "acp" && Boolean(this.acpConfig?.harness);
    if (!this.llm && !this.subLlm && !acpReady) return null;
    if (this.now() < this.wakeQuotaCooldownUntil) {
      return null;
    }
    if (!this.wakeBudget.canConsume(pool)) {
      this.event({ kind: "wake", level: "warn", msg: "wake-up limit reached, using the fixed sentence" });
      return null;
    }
    if (this.busy && this.turnSlots.isForegroundExclusive()) {
      await this.turnSlots.waitForForegroundIdle();
      if (this.closed) return null;
    }
    const wakeKey = wakeOpts?.wakeKey ?? `${pool}:${acpSessionKey}`;
    const slot = await this.wakeQueueMgr.acquire({ key: wakeKey, priority: pool });
    if (slot.status !== "acquired") {
      if (slot.status === "dropped_overflow" || slot.status === "queue_timeout") {
        this.event({ kind: "wake", level: "info", msg: `dropped stale queued wake (${slot.status})`, data: { wakeKey, status: slot.status } });
      }
      return null;
    }
    if (this.closed) { slot.release(); return null; }
    const budgetLease = this.wakeBudget.acquireLease(pool);
    if (!budgetLease) {
      slot.release();
      this.event({ kind: "wake", level: "warn", msg: "wake-up limit reached, using the fixed sentence" });
      return null;
    }
    const ac = new AbortController();
    const untrackAbort = this.wakeQueueMgr.trackActiveAbort(wakeKey, ac);
    let timer: NodeJS.Timeout | undefined;
    const t0 = Date.now();
    const requested = tools === true ? BACKGROUND_WAKE_TOOLS : tools === false ? new Set<string>() : tools;
    const allowSet = requested === BACKGROUND_WAKE_TOOLS && !this.outboundGateway.availableChannels().some(isSocialChannel) ? LOCAL_WAKE_TOOLS : requested;
    let leaseHandedOff = false;
    try {
      const running = this.run([{ role: "user", content: clip(material, WAKE_MATERIAL_MAX_CHARS) }], {
        occasion: "woken", outreach,
        signal: ac.signal,
        allow: allowSet,
        maxRounds: allowSet.size > 0 ? WAKE_TOOL_ROUNDS : 1,
        acpSessionKey,
      });
      // Late is the same as never: the fixed sentence goes out instead.
      const late = new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          ac.abort();
          resolve(null);
        }, timeoutMs);
      });
      running.catch(() => undefined);
      const run = await Promise.race([running, late]);
      if (!run) {
        budgetLease.release();
        this.event({ kind: "wake", level: "warn", msg: `wake-up gave no answer in ${timeoutMs}ms` });
        return null;
      }
      if (!run.text.trim()) { budgetLease.release(); return null; }
      const out = parseWakeWithMemories(run.text);
      if (out.verdict !== "skip" && !out.say.trim()) { budgetLease.release(); return null; }
      if (out.verdict === "skip" || isBoilerplate(out.say)) {
        budgetLease.release();
      } else if (wakeOpts?.onLease) {
        leaseHandedOff = true;
        wakeOpts.onLease(budgetLease);
      } else {
        budgetLease.commit();
      }
      this.event({
        kind: "wake",
        msg: `woke ${Date.now() - t0}ms verdict=${out.verdict}${usageLogSuffix(run.usage)}: ${clip(out.say, 120)}`,
        ...(run.usage ? { data: usageTelemetryData(run.usage) } : {}),
      });
      return out;
    } catch (e) {
      budgetLease.release();
      const errMsg = ((e as Error)?.message ?? String(e)).slice(0, 200);
      if (/(?:\b429\b|quota exhausted|insufficient_quota|rate[ _-]?limit)/i.test(errMsg)) {
        this.wakeQuotaCooldownUntil = this.now() + 5 * 60_000;
        this.event({ kind: "wake", level: "warn", msg: `wake-up paused 5m (quota/rate limit): ${errMsg}` });
      } else if (!ac.signal.aborted) {
        this.event({ kind: "wake", level: "error", msg: `wake-up failed after ${Date.now() - t0}ms: ${errMsg}` });
      }
      return null;
    } finally {
      if (!leaseHandedOff) budgetLease.release();
      untrackAbort();
      clearTimeout(timer);
      slot.release();
    }
  }

  private async recentEvents(a: Agent, limit: number): Promise<ConvEvent[]> {
    if (!a.sessionKey) return [];
    if (this.hostEventsBreaker.check(a.deviceId, this.now()).open) return [];
    try {
      const events = (await this.host.call(a.deviceId, "session.events", { agent: a.key, limit }, 8000)).events ?? [];
      this.hostEventsBreaker.recordSuccess(a.deviceId);
      return events;
    } catch (err) {
      const tripped = this.hostEventsBreaker.recordError(a.deviceId, err, this.now());
      if (tripped.opened) {
        this.event({ kind: "wake", level: "warn", msg: `session.events circuit breaker opened 30s for host ${a.deviceId} (${tripped.consecutiveTimeouts} timeouts)` });
      }
      return [];
    }
  }

  private async lastWords(a: Agent): Promise<string> {
    const events = await this.recentEvents(a, 20);
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]!;
      if (e.kind === "assistant_message" && e.text.trim()) return stripMd(e.text);
    }
    try {
      const r = await this.host.call(a.deviceId, "terminal.read", { agent: a.key, lines: 15 }, 5000);
      const clean = (r.text ?? "").split("\n").map((l) => l.trimEnd()).filter(Boolean).slice(-6).join("\n");
      if (clean) return clip(clean, 300);
    } catch {
      /* host offline or unsupported */
    }
    return "";
  }

  /** What the turn was about and how it ended (5.5); null when there is nothing to read. */
  private async finishedMaterial(
    a: Agent,
    handle: string,
    ranMs: number,
    watching: Reminder[],
    userInteracted = false,
    followThroughNote?: string,
  ): Promise<{
    material: string;
    hasNewEvents: boolean;
    lastEventId: string;
    wants: string;
    terminalHash: string;
    askedExcerpt?: string;
    askedText?: string;
    spokenText?: string;
    saidText?: string;
    terminal?: string;
    calendarVerified?: boolean;
  } | null> {
    const page = this.workspace ? await readCalendarEvidence(this.host, a, 120, { preserveUnscoped: true }) : undefined;
    const events = this.workspace ? page?.events ?? [] : await this.recentEvents(a, 120);
    const lastEventId = events.length > 0 ? events[events.length - 1]!.id : "";

    // Deterministic run-slice boundary: start after the last event already processed by a prior wake,
    // capturing the initial input through every intermediate user input & agent reply until completion.
    const prevWatermarkId = this.lastWakeEventId.get(a.key);
    const prevWatermarkIdx = prevWatermarkId ? events.findIndex((e) => e.id === prevWatermarkId) : -1;
    const hasNewEvents = !(prevWatermarkIdx >= 0 && prevWatermarkIdx === events.length - 1);
    const prevEventWasAssistant =
      prevWatermarkIdx >= 0 &&
      events[prevWatermarkIdx]?.kind === "assistant_message" &&
      Boolean(events[prevWatermarkIdx]?.text.trim());
    const searchStart = prevWatermarkIdx >= 0 ? prevWatermarkIdx + 1 : 0;

    const pendingCall = findPendingBlockedToolCall(events.slice(-10));
    const wants = pendingCall ? `${pendingCall.name}：${clip(oneLine(toolInput(pendingCall.input)), 300)}` : "";

    // When watermark already sits on the final event, never fall back to the full stale `events` array.
    // Only explicit reminder watchers (`watching.length > 0`) may inspect the latest completed turn context.
    if (!hasNewEvents && !watching.length && prevEventWasAssistant && !userInteracted) {
      return {
        material: "",
        hasNewEvents: false,
        lastEventId,
        wants,
        terminalHash: "",
      };
    }

    const sliceStart = !hasNewEvents && watching.length > 0 ? 0 : searchStart;
    const userIndices: number[] = [];
    for (let i = sliceStart; i < events.length; i += 1) {
      const ev = events[i]!;
      if (ev.kind === "user_message" && !ev.synthetic) userIndices.push(i);
    }
    const latestAskedIdx = userIndices.length > 0 ? userIndices[userIndices.length - 1]! : -1;
    const asked = latestAskedIdx >= 0 ? events[latestAskedIdx] : undefined;
    const turnEvents = !hasNewEvents && !watching.length
      ? []
      : latestAskedIdx >= 0
        ? events.slice(latestAskedIdx + 1)
        : prevWatermarkIdx >= 0 && !watching.length
          ? events.slice(searchStart)
          : events;

    // Capture full running -> done multi-step trajectory ONLY for exchanges belonging to this working run
    // (after prior wake watermark, or at/after this agent's workingSince start — never leaking stale prior turns).
    const workingStartTs = this.runs.since(a.key);
    const runUserIndices =
      prevWatermarkIdx >= 0
        ? userIndices
        : typeof workingStartTs === "number"
          ? userIndices.filter((idx) => {
              const evTs = events[idx]!.ts;
              return idx === latestAskedIdx || (typeof evTs === "number" && evTs >= workingStartTs);
            })
          : latestAskedIdx >= 0
            ? [latestAskedIdx]
            : [];

    const trajectoryLines: string[] = [];
    if (runUserIndices.length > 1) {
      const boundedUsers = runUserIndices.slice(-MAX_RUN_USER_EXCHANGES);
      for (let idx = 0; idx < boundedUsers.length; idx += 1) {
        const uPos = boundedUsers[idx]!;
        const nextPos = idx + 1 < boundedUsers.length ? boundedUsers[idx + 1]! : events.length;
        const uEv = events[uPos]!;
        if (uEv.kind === "user_message") {
          trajectoryLines.push(`[输入 ${idx + 1}] ${clip(oneLine(uEv.text), 200)}`);
        }
        const replyEv = [...events.slice(uPos + 1, nextPos)]
          .reverse()
          .find((e) => e.kind === "assistant_message" && e.text.trim());
        if (replyEv && replyEv.kind === "assistant_message") {
          trajectoryLines.push(`[输出 ${idx + 1}] ${clip(oneLine(replyEv.text), 240)}`);
        }
      }
    }

    const said = [...turnEvents].reverse().find((e) => e.kind === "assistant_message" && e.text.trim());
    const failed = new Set(turnEvents.flatMap((e) => (e.kind === "tool_result" && e.is_error ? [e.call_id] : [])));
    const did = turnEvents
      .flatMap((e) => (e.kind === "tool_call" ? [e] : []))
      .slice(-10)
      .map((e) => `${failed.has(e.call_id) ? "[出错] " : ""}${e.name}：${clip(oneLine(toolInput(e.input)), 120)}`);
    let terminal = "";
    if (!said) {
      try {
        const r = await this.host.call(a.deviceId, "terminal.read", { agent: a.key, lines: 40 }, 6000);
        terminal = tail((r.text ?? "").split("\n").map((l) => l.trimEnd()).join("\n").replace(/\n{3,}/g, "\n\n").trim(), 2500);
      } catch {
        /* host offline or unsupported */
      }
    }
    const terminalHash = hashTerminalForWakeFingerprint(terminal);
    if (!said && !did.length && !terminal) {
      if (!hasNewEvents) {
        return {
          material: "",
          hasNewEvents: false,
          lastEventId,
          wants,
          terminalHash,
        };
      }
      return null;
    }
    const askedText = asked?.kind === "user_message" ? clip(asked.text.trim(), 600) : undefined;
    const spoken = asked?.kind === "user_message" ? this.relayedFrom(a.key, asked.text) : undefined;
    const first = a.preview && oneLine(a.preview).slice(0, 40) !== oneLine(askedText ?? "").slice(0, 40) ? clip(oneLine(a.preview), 200) : undefined;
    const space = spaceOf(a);
    const saidText = said?.kind === "assistant_message" ? headTail(said.text.trim(), 900, 500) : undefined;
    const relatedTasks = this.workspace && page?.scoped
      ? findCandidateOpenTasksForAgent(
          this.workspace.listTasks().map((r) => r.task),
          {
            agentKey: a.key,
            ...this.completionIdentityScope(a),
            spaceName: space,
            agentTitle: titleOf(a),
            agentCwd: a.cwd,
            askedText,
            spokenText: spoken,
            saidText,
            previewText: a.preview,
          },
          6,
        )
      : [];
    const linkedTasksText = relatedTasks.length
      ? relatedTasks.slice(0, 6).map((t) => `${t.id} | ${t.title} (${t.status})`).join("\n")
      : undefined;
    const material = wakeFinished({
      handle,
      harness: HARNESS_NAMES[a.harness] ?? a.harness,
      device: this.deviceName(a.deviceId),
      space,
      duration: span(ranMs),
      subagents: a.subagentsWorking ?? 0,
      key: a.key,
      reminder: watching.map((r) => r.text).join("\n") || undefined,
      followThrough: followThroughNote,
      linkedTasks: linkedTasksText,
      asked: askedText,
      spoken,
      trajectory: trajectoryLines.length ? clip(trajectoryLines.join("\n"), WAKE_TRAJECTORY_MAX_CHARS) : undefined,
      first,
      said: saidText,
      did: did.join("\n") || undefined,
      terminal: terminal || undefined,
    });
    return {
      material,
      hasNewEvents,
      lastEventId,
      wants,
      terminalHash,
      askedExcerpt: askedText ? clip(oneLine(askedText), WAKE_SOURCE_EXCERPT_MAX_CHARS) : undefined,
      askedText,
      spokenText: spoken,
      saidText, terminal, calendarVerified: page?.scoped,
    };
  }

  private resolveOptionalAgent(ref: string): Agent | undefined {
    const clean = ref.trim();
    if (!clean) return undefined;
    const direct = this.agentByKey(clean);
    if (direct) return direct;
    const agents = this.host.agents().filter((a) => !a.isShell);
    const pick = pickOne(clean, agents, (a) => [this.handleOf(a), a.title, spaceOf(a), a.localId]);
    return "hit" in pick ? pick.hit : undefined;
  }

  private buildAgentMemorySource(
    a: Agent,
    opts: { noticeId?: string; taskId?: string; taskTitle?: string; excerpt?: string; at?: number } = {},
  ): AssistantMemorySource {
    const space = spaceOf(a);
    return {
      kind: "agent_turn",
      deviceId: a.deviceId,
      deviceName: this.deviceName(a.deviceId),
      ...(space ? { spaceName: space } : {}),
      agentKey: a.key,
      agentTitle: titleOf(a),
      harness: HARNESS_NAMES[a.harness] ?? a.harness,
      ...(a.sessionKey ? { sessionKey: a.sessionKey } : {}),
      ...(opts.taskId ? { taskId: opts.taskId } : {}),
      ...(opts.taskTitle ? { taskTitle: opts.taskTitle } : {}),
      ...(opts.noticeId ? { noticeId: opts.noticeId } : {}),
      ...(opts.excerpt ? { excerpt: clip(oneLine(opts.excerpt), WAKE_SOURCE_EXCERPT_MAX_CHARS) } : {}),
      at: opts.at ?? this.now(),
    };
  }

  private loadAutoStrikeLedger(): void {
    try {
      const raw = this.store.getSetting<unknown>(SETTING_AUTO_STRIKE_LEDGER);
      if (!Array.isArray(raw)) return;
      for (const item of raw) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const rec = item as Partial<AutoStrikeLedgerEntry>;
        if (
          typeof rec.taskId !== "string" ||
          !rec.taskId ||
          typeof rec.agentKey !== "string" ||
          typeof rec.sessionStateFingerprint !== "string" ||
          typeof rec.autoStruckVersion !== "number" ||
          typeof rec.struckAt !== "number"
        ) {
          continue;
        }
        const entry: AutoStrikeLedgerEntry = {
          taskId: rec.taskId,
          agentKey: rec.agentKey,
          sessionStateFingerprint: rec.sessionStateFingerprint,
          ...(typeof rec.evidenceHash === "string" && rec.evidenceHash ? { evidenceHash: rec.evidenceHash } : {}),
          autoStruckVersion: rec.autoStruckVersion,
          struckAt: rec.struckAt,
          ...(rec.reopened === true ? { reopened: true } : {}),
          ...(typeof rec.reopenedAt === "number" && Number.isSafeInteger(rec.reopenedAt) ? { reopenedAt: rec.reopenedAt } : {}),
        };
        const arr = this.autoStrikeLedger.get(entry.taskId) ?? [];
        arr.push(entry);
        this.autoStrikeLedger.set(entry.taskId, arr);
      }
      this.pruneAutoStrikeLedger();
    } catch {
      // Non-fatal: corrupt KV never blocks boot.
    }
  }

  private pruneAutoStrikeLedger(): void {
    const flat: AutoStrikeLedgerEntry[] = [];
    for (const entries of this.autoStrikeLedger.values()) {
      flat.push(...entries);
    }
    if (flat.length <= MAX_AUTO_STRIKE_LEDGER_ENTRIES) return;
    flat.sort((a, b) => a.struckAt - b.struckAt);
    const keep = flat.slice(-MAX_AUTO_STRIKE_LEDGER_ENTRIES);
    this.autoStrikeLedger.clear();
    for (const e of keep) {
      const arr = this.autoStrikeLedger.get(e.taskId) ?? [];
      arr.push(e);
      this.autoStrikeLedger.set(e.taskId, arr);
    }
  }

  private persistAutoStrikeLedger(): void {
    try {
      this.pruneAutoStrikeLedger();
      const flat: AutoStrikeLedgerEntry[] = [];
      for (const entries of this.autoStrikeLedger.values()) {
        flat.push(...entries);
      }
      this.store.putSetting(SETTING_AUTO_STRIKE_LEDGER, flat);
    } catch {
      // Non-fatal on closed DB.
    }
  }

  private computeNormalizedEvidenceHash(rawText: string): string {
    const stripped = rawText.replace(AGENT_NOTICE_OK_HEADER_RE, "").trim();
    if (!stripped) return "";
    return hashWakeContent(normalizeTerminalForWakeFingerprint(stripped));
  }

  /**
   * Records an external auto-strike (e.g. performed by `SideAssistant`) into the persisted
   * auto-strike ledger so manual reopen detection & undo fences apply uniformly across all paths.
   */
  recordExternalAutoStrike(info: { taskId: string; agentKey?: string; evidence: string; version: number }): void {
    const strippedEvidence = info.evidence.replace(AGENT_NOTICE_OK_HEADER_RE, "").trim();
    const evidenceHash = this.computeNormalizedEvidenceHash(info.evidence);
    const liveAgent = info.agentKey ? this.agentByKey(info.agentKey) : undefined;
    const fp = liveAgent
      ? this.computeSessionStateFingerprint(liveAgent, "", strippedEvidence || info.evidence)
      : hashWakeContent([info.agentKey ?? "*", evidenceHash].join("|"));
    this.recordAutoStrikeLedger(info.taskId, info.agentKey || "*", fp, info.version, evidenceHash);
  }

  /**
   * Records that a task was manually reopened by the owner so cross-host reconciliation
   * will never re-strike it against the same or any pre-reopen session state — even when the
   * task was previously completed by `SideAssistant` or manually (no prior ledger entry).
   */
  notifyTaskReopened(taskId: string, prevTask?: WorkspaceTask | null): void {
    const now = this.now();
    const entries = this.autoStrikeLedger.get(taskId) ?? [];
    let changed = false;
    for (const entry of entries) {
      if (!entry.reopened || (entry.reopenedAt ?? 0) < now) {
        entry.reopened = true;
        entry.reopenedAt = Math.max(entry.reopenedAt ?? 0, now);
        changed = true;
      }
    }
    const receipt = prevTask?.trace?.completionReceipt;
    const watermarkAgentKey = receipt?.agentKey || "*";
    const receiptEvidenceHash = receipt?.summary ? this.computeNormalizedEvidenceHash(receipt.summary) : "";
    const hasWatermark = entries.some(
      (e) =>
        e.reopened === true &&
        e.agentKey === watermarkAgentKey &&
        e.sessionStateFingerprint === "*" &&
        (e.reopenedAt ?? 0) >= now &&
        (!receiptEvidenceHash || e.evidenceHash === receiptEvidenceHash),
    );
    if (!hasWatermark) {
      const currentVersion = this.workspace?.getTask(taskId)?.version ?? 0;
      entries.push({
        taskId,
        agentKey: watermarkAgentKey,
        sessionStateFingerprint: "*",
        ...(receiptEvidenceHash ? { evidenceHash: receiptEvidenceHash } : {}),
        autoStruckVersion: currentVersion,
        struckAt: receipt?.completedAt ?? now,
        reopened: true,
        reopenedAt: now,
      });
      this.autoStrikeLedger.set(taskId, entries);
      changed = true;
    }
    if (changed) {
      this.persistAutoStrikeLedger();
    }
  }

  private recordAutoStrikeLedger(
    taskId: string,
    agentKey: string,
    sessionStateFingerprint: string,
    autoStruckVersion: number,
    evidenceHash = "",
  ): void {
    const arr = this.autoStrikeLedger.get(taskId) ?? [];
    const existingIdx = arr.findIndex(
      (e) => e.agentKey === agentKey && e.sessionStateFingerprint === sessionStateFingerprint,
    );
    const entry: AutoStrikeLedgerEntry = {
      taskId,
      agentKey,
      sessionStateFingerprint,
      ...(evidenceHash ? { evidenceHash } : {}),
      autoStruckVersion,
      struckAt: this.now(),
    };
    if (existingIdx >= 0) arr[existingIdx] = entry;
    else arr.push(entry);
    this.autoStrikeLedger.set(taskId, arr);
    this.persistAutoStrikeLedger();
  }

  /**
   * User-reopen undo fence: detects explicitly notified reopens, direct workspace reopen edits
   * (`currentVersion > autoStruckVersion` while `status !== "done"`), and reopened tasks carrying
   * a prior `completionReceipt`. Blocks both the original session fingerprint AND any pre-reopen
   * stale sessions on other computers, as well as preview-only heartbeat bumps with unchanged evidence.
   */
  private isBlockedByUserReopenFence(
    task: WorkspaceTask,
    currentVersion: number,
    agentKey: string,
    sessionStateFingerprint: string,
    sessionActivityTs = 0,
    evidenceHash = "",
  ): boolean {
    const receipt = task.trace?.completionReceipt;
    if (
      receipt &&
      typeof receipt.completedAt === "number" &&
      task.updatedAt > receipt.completedAt &&
      ((receipt.agentKey && receipt.agentKey === agentKey && sessionActivityTs <= task.updatedAt) ||
        (sessionActivityTs > 0 && sessionActivityTs <= task.updatedAt))
    ) {
      return true;
    }
    const entries = this.autoStrikeLedger.get(task.id);
    if (!entries || entries.length === 0) return false;
    let dirty = false;
    let blocked = false;
    for (const entry of entries) {
      if (currentVersion > entry.autoStruckVersion && !entry.reopened) {
        entry.reopened = true;
        entry.reopenedAt = Math.max(entry.reopenedAt ?? 0, task.updatedAt);
        dirty = true;
      }
      if (!entry.reopened) continue;
      const agentMatches = entry.agentKey === "*" || entry.agentKey === agentKey;
      const fpMatches =
        entry.sessionStateFingerprint !== "*" && entry.sessionStateFingerprint === sessionStateFingerprint;
      const evidenceMatches = Boolean(evidenceHash && entry.evidenceHash && entry.evidenceHash === evidenceHash);
      if (agentMatches && (fpMatches || evidenceMatches)) {
        blocked = true;
      } else if (
        (entry.agentKey === "*" || entry.sessionStateFingerprint === "*") &&
        agentMatches &&
        entry.reopenedAt !== undefined &&
        (sessionActivityTs <= 0 || sessionActivityTs <= entry.reopenedAt)
      ) {
        blocked = true;
      } else if (
        entry.reopenedAt !== undefined &&
        sessionActivityTs > 0 &&
        sessionActivityTs <= entry.reopenedAt
      ) {
        blocked = true;
      }
    }
    if (dirty) {
      this.persistAutoStrikeLedger();
    }
    return blocked;
  }

  /**
   * Fingerprints the session's actual completed turn content (excluding volatile `a.status`
   * such as `done -> idle` when the user focuses the terminal) so focusing a finished terminal
   * never mints a new fingerprint or bypasses the user-reopen undo fence.
   */
  private computeSessionStateFingerprint(
    a: Agent,
    lastEventId: string,
    evidenceText: string,
  ): string {
    return hashWakeContent(
      [
        a.key,
        a.sessionKey ?? "",
        lastEventId,
        hashWakeContent(normalizeTerminalForWakeFingerprint(evidenceText)),
      ].join("|"),
    );
  }

  private commitAutoCompletedTask(
    a: Agent,
    hit: MatchedTaskCompletion,
    snapshotVersion: number,
    sessionStateFingerprint: string,
    rawEvidence: string,
    opts?: { silent?: boolean; sessionActivityTs?: number },
  ): { match: CalendarReconciliationMatch; version: number } | null {
    if (!this.workspace) return null;
    const fresh = this.workspace.getTask(hit.task.id);
    if (!fresh || fresh.task.status === "done" || isRecurringWorkspaceTask(fresh.task)) return null;
    if (fresh.version !== snapshotVersion || !sameCalendarSession(a, this.agentByKey(a.key))) return null;
    const live = this.completionIdentityScope(a);
    if (!scopeOpenCalendarTasksForAgent([fresh.task], {
      agentKey:a.key, ...live, spaceName:spaceOf(a), agentCwd:a.cwd,
    }, live).eligibleTaskIds.has(fresh.task.id)) return null;
    const evidenceHash = this.computeNormalizedEvidenceHash(rawEvidence);
    if (
      this.isBlockedByUserReopenFence(
        fresh.task,
        fresh.version,
        a.key,
        sessionStateFingerprint,
        opts?.sessionActivityTs ?? a.updatedAt ?? 0,
        evidenceHash,
      )
    ) {
      return null;
    }

    const now = this.now();
    const deviceName = this.deviceName(a.deviceId);
    const sessionTitle = titleOf(a);
    const space = spaceOf(a);
    const harnessLabel = HARNESS_NAMES[a.harness] ?? a.harness;
    const receipt = buildTaskCompletionReceipt({
      sourceKind: "agent_session",
      deviceId: a.deviceId,
      deviceName,
      agentKey: a.key,
      sessionTitle,
      sessionKey: a.sessionKey,
      spaceName: space,
      harness: harnessLabel,
      summary: rawEvidence,
      matchReason: hit.matchReason ?? hit.reason,
      completedAt: now,
    });
    const receiptLine = formatTaskCompletionReceiptLine(receipt);
    const sessionSnapshot: TaskSessionSnapshot = {
      agentKey: a.key,
      title: sessionTitle,
      ...(a.sessionKey ? { sessionKey: a.sessionKey } : {}),
      ...(a.harness ? { harness: a.harness } : {}),
      deviceId: a.deviceId,
      deviceName,
      ...(space ? { spaceName: space } : {}),
      capturedAt: now,
    };
    const prevTrace = fresh.task.trace ?? { messages: [] };
    const updated: WorkspaceTask = {
      ...fresh.task,
      status: "done",
      triggerAssistant: false,
      updatedAt: now,
      trace: {
        ...prevTrace,
        sessionSnapshot,
        completionReceipt: receipt,
        executionResult: receiptLine,
        messages: [
          ...prevTrace.messages,
          {
            id: newId("tm"),
            role: "assistant" as const,
            text: receiptLine,
            ts: now,
          },
        ].slice(-MAX_TASK_TRACE_MESSAGES_RETAINED),
      },
    };
    try {
      const committed = this.workspace.write({
        kind: "task",
        id: updated.id,
        base: fresh.version,
        mutation: `cal-sync-${randomUUID()}`,
        value: updated,
      });
      if (!committed.changed || !committed.receipt.saved) {
        return null;
      }
      const newVersion = committed.receipt.row.version;
      this.recordAutoStrikeLedger(updated.id, a.key, sessionStateFingerprint, newVersion, evidenceHash);
      this.event({
        kind: "task.auto_complete",
        level: "info",
        msg: `auto-completed task ${updated.id} (${clip(updated.title, 36)}) via ${hit.reason} from ${deviceName}/${sessionTitle}`,
        data: {
          taskId: updated.id,
          reason: hit.reason,
          confidence: hit.confidence,
          agent: a.key,
          deviceId: a.deviceId,
          deviceName,
          sessionTitle,
          ...(opts?.silent ? { silent: true } : {}),
        },
      });
      return {
        version: newVersion,
        match: {
          taskId: updated.id,
          title: updated.title,
          deviceId: a.deviceId,
          deviceName,
          agentKey: a.key,
          sessionTitle,
          reason: hit.reason,
          confidence: hit.confidence,
          receipt,
        },
      };
    } catch (err) {
      this.event({
        kind: "task.auto_complete",
        level: "warn",
        msg: `failed to auto-complete task ${updated.id}: ${(err as Error).message.slice(0, 120)}`,
        data: { taskId: updated.id, agent: a.key },
      });
      return null;
    }
  }

  private async strikeCompletedTasksFromAgentTurn(
    a: Agent,
    _handle: string,
    looked: { verdict: string; say: string; details: string; taskDoneIds?: string[] },
    finished:
      | {
          lastEventId?: string;
          askedText?: string;
          spokenText?: string;
          saidText?: string;
        }
      | null
      | undefined,
  ): Promise<void> {
    if (!this.workspace || looked.verdict !== "ok") return;
    const evidenceText = [looked.say, looked.details].filter(Boolean).join(" — ") || finished?.saidText || "";
    const sessionStateFingerprint = this.computeSessionStateFingerprint(
      a,
      finished?.lastEventId ?? "",
      finished?.saidText || evidenceText,
    );

    const evidenceHash = this.computeNormalizedEvidenceHash(finished?.saidText || evidenceText);
    const sessionActivityTs = a.updatedAt ?? this.now();
    const openRows = this.workspace
      .listTasks()
      .filter(
        (r) =>
          r.task.status !== "done" &&
          !isRecurringWorkspaceTask(r.task) &&
          !this.isBlockedByUserReopenFence(r.task, r.version, a.key, sessionStateFingerprint, sessionActivityTs, evidenceHash),
      );
    if (openRows.length === 0) return;

    const versionById = new Map(openRows.map((r) => [r.task.id, r.version]));
    const candidateTasks = openRows.map((r) => r.task);
    const completionCtx: AgentCompletionContext = {
      verdict: "ok",
      agentKey: a.key,
      ...this.completionIdentityScope(a),
      deviceName: this.deviceName(a.deviceId),
      spaceName: spaceOf(a),
      agentTitle: titleOf(a),
      agentCwd: a.cwd,
      askedText: finished?.askedText,
      spokenText: finished?.spokenText,
      saidText: finished?.saidText,
      previewText: a.preview,
      wakeSummary: looked.say,
      wakeDetails: looked.details,
      explicitDoneTaskIds: looked.taskDoneIds,
    };

    let hits = matchOpenTasksForAgentCompletion(candidateTasks, completionCtx);
    if (hits.length === 0) {
      const judgeLlm = this.getSubAssistantRuntime().llm ?? this.llm;
      if (judgeLlm) {
        hits = await judgeTaskCompletionsWithLlm(judgeLlm, candidateTasks, completionCtx);
      }
    }
    if (hits.length === 0) return;

    let lastVersion: number | null = null;
    for (const hit of hits) {
      const snapshotVersion = versionById.get(hit.task.id);
      if (snapshotVersion === undefined) continue;
      const res = this.commitAutoCompletedTask(a, hit, snapshotVersion, sessionStateFingerprint, evidenceText, {
        sessionActivityTs,
      });
      if (res) lastVersion = res.version;
    }
    if (lastVersion !== null) {
      this.host.toViewers({ type: "assistant_workspace", version: lastVersion });
    }
  }

  /**
   * Reconciles open non-recurring calendar tasks against ALL online computers' completed/idle
   * non-shell agent sessions, using deterministic delta fingerprinting, Layer-1 bilingual semantic
   * matching + optional Layer-2 structured LLM judge, CAS atomic writes, source attribution
   * receipts, and the owner-reopen undo fence.
   */
  async reconcileOpenCalendarTasksWithSessions(opts?: {
    agentKeys?: readonly string[];
    allowLlmJudge?: boolean;
    force?: boolean;
  }): Promise<CalendarReconciliationResult> {
    const result: CalendarReconciliationResult = {
      scannedAgents: 0,
      openTasks: 0,
      completed: [],
      skippedReopened: 0,
      skippedUnchanged: 0,
    };
    if (this.closed || !this.workspace) return result;

    const initialOpenRows = this.workspace
      .listTasks()
      .filter((r) => r.task.status !== "done" && !isRecurringWorkspaceTask(r.task));
    result.openTasks = initialOpenRows.length;
    if (initialOpenRows.length === 0) return result;

    const openTaskStateHash = hashWakeContent(
      initialOpenRows
        .map((r) => `${r.task.id}:${r.version}`)
        .sort()
        .join("|"),
    );

    const deviceMap = new Map(this.host.devices().map((d) => [d.id, d]));
    const targetKeys = opts?.agentKeys?.length ? new Set(opts.agentKeys) : null;
    const candidates = this.host
      .agents()
      .filter((a) => {
        if (targetKeys && !targetKeys.has(a.key)) return false;
        if (a.isShell || a.restoredQuiet) return false;
        if (a.status !== "done" && a.status !== "idle") return false;
        if (a.errored || isQuotaOrRateLimitErrorText(a.statusNote)) return false;
        if ((a.subagentsWorking ?? 0) > 0) return false;
        const dev = deviceMap.get(a.deviceId);
        if (dev && !dev.online) return false;
        return true;
      })
      .sort((x, y) => {
        const statusOrder = (s: AgentStatus) => (s === "done" ? 0 : 1);
        return statusOrder(x.status) - statusOrder(y.status) || (y.updatedAt ?? 0) - (x.updatedAt ?? 0);
      })
      .slice(0, MAX_RECONCILE_AGENTS_PER_PASS).map(a => ({...a}));

    const struckTaskIds = new Set<string>();
    const scannedFingerprints = new Map<string, string>();
    let lastVersion: number | null = null;
    const allowLlmJudge = opts?.allowLlmJudge !== false;
    const reconcileTier: "l1" | "l2" = allowLlmJudge ? "l2" : "l1";

    for (const a of candidates) {
      if (this.closed) break;
      const activeTier = this.inFlightReconcileAgentKeys.get(a.key);
      if (activeTier && (activeTier === "l2" || activeTier === reconcileTier)) {
        result.skippedUnchanged += 1;
        continue;
      }
      this.inFlightReconcileAgentKeys.set(a.key, reconcileTier);
      try {
        result.scannedAgents += 1;

        const page = await readCalendarEvidence(this.host, a, RECONCILE_EVENTS_LIMIT);
        if (!page || !sameCalendarSession(a, this.agentByKey(a.key))) continue;
        const events = page.events;
        if (this.closed) break;

        const lastEventId = events.length > 0 ? events[events.length - 1]!.id : "";
        let latestUserIdx = -1;
        for (let i = events.length - 1; i >= 0; i -= 1) {
          const ev = events[i]!;
          if (ev.kind === "user_message" && !ev.synthetic) {
            latestUserIdx = i;
            break;
          }
        }
        const askedEvent = latestUserIdx >= 0 ? events[latestUserIdx] : undefined;
        const askedText = askedEvent?.kind === "user_message" ? clip(askedEvent.text.trim(), 600) : undefined;
        const turnSlice = latestUserIdx >= 0 ? events.slice(latestUserIdx + 1) : events;

        const latestReply = [...turnSlice]
          .reverse()
          .find((e) => e.kind === "assistant_message" && e.text.trim());
        const sessionActivityTs =
          (typeof latestReply?.ts === "number" && latestReply.ts > 0 ? latestReply.ts : 0) ||
          (events.length > 0 && typeof events[events.length - 1]!.ts === "number" ? events[events.length - 1]!.ts! : 0) ||
          (a.updatedAt ?? 0);
        let saidText = latestReply?.kind === "assistant_message" ? headTail(stripMd(latestReply.text.trim()), 900, 500) : "";

        // Detect trailing unresolved tool error in the latest turn (after any earlier recovery).
        let hasUnresolvedToolError = false;
        for (let i = turnSlice.length - 1; i >= 0; i -= 1) {
          const ev = turnSlice[i]!;
          if (ev.kind === "assistant_message" && ev.text.trim()) break;
          if (ev.kind === "tool_result") {
            hasUnresolvedToolError = Boolean(ev.is_error);
            break;
          }
        }

        let previewText = a.preview?.trim() ?? "";
        if (!saidText && !previewText && a.status === "done") {
          try {
            const term = await this.host.call(
              a.deviceId,
              "terminal.read",
              { agent: a.key, lines: RECONCILE_TERMINAL_LINES },
              RECONCILE_TERMINAL_TIMEOUT_MS,
            );
            const cleanTerm = (term.text ?? "")
              .split("\n")
              .map((l) => l.trimEnd())
              .filter(Boolean)
              .slice(-8)
              .join(" ");
            if (cleanTerm) previewText = clip(cleanTerm, 600);
          } catch {
            /* host offline or unsupported */
          }
        }

        const primaryEvidence = saidText || previewText;
        const sessionStateFingerprint = this.computeSessionStateFingerprint(a, lastEventId, primaryEvidence);
        const baseScopeSig = `${sessionStateFingerprint}:${openTaskStateHash}`;
        const prevSig = this.lastReconciledSessionSig.get(a.key);
        const alreadyCovered =
          prevSig === `${baseScopeSig}:l2` || (!allowLlmJudge && prevSig === `${baseScopeSig}:l1`);
        if (!opts?.force && alreadyCovered) {
          result.skippedUnchanged += 1;
          continue;
        }

        const recordReconciledSig = () => {
          scannedFingerprints.set(a.key, sessionStateFingerprint);
          const nextSig = `${baseScopeSig}:${reconcileTier}`;
          if (!allowLlmJudge && this.lastReconciledSessionSig.get(a.key) === `${baseScopeSig}:l2`) {
            return;
          }
          this.lastReconciledSessionSig.delete(a.key);
          this.lastReconciledSessionSig.set(a.key, nextSig);
          while (this.lastReconciledSessionSig.size > MAX_RECONCILED_SESSION_SIGS) {
            const oldest = this.lastReconciledSessionSig.keys().next().value;
            if (oldest === undefined) break;
            this.lastReconciledSessionSig.delete(oldest);
          }
        };

        if (!primaryEvidence || !isSessionOutputCompleted(primaryEvidence, { askedText, hasUnresolvedToolError })) {
          recordReconciledSig();
          continue;
        }

        // Re-read current open rows to respect concurrent edits and prior matches in this pass.
        const currentOpenRows: Array<{ task: WorkspaceTask; version: number; savedAt: number }> = this.workspace
          .listTasks()
          .filter((r) => r.task.status !== "done" && !isRecurringWorkspaceTask(r.task) && !struckTaskIds.has(r.task.id));
        if (currentOpenRows.length === 0) break;

        const primaryEvidenceHash = this.computeNormalizedEvidenceHash(primaryEvidence);
        const eligibleRows: Array<{ task: WorkspaceTask; version: number; savedAt: number }> = [];
        for (const row of currentOpenRows) {
          // Older hosts without a page-level session key may label events with a local id.
          // Only an explicit global task code is usable then, never a name, binding or LLM guess.
          if (!page.scoped && (row.task.assigneeAgentKey || row.task.spaceKey || row.task.trace?.sessionSnapshot)) continue;
          if (
            this.isBlockedByUserReopenFence(
              row.task,
              row.version,
              a.key,
              sessionStateFingerprint,
              sessionActivityTs,
              primaryEvidenceHash,
            )
          ) {
            result.skippedReopened += 1;
            continue;
          }
          eligibleRows.push(row);
        }
        if (eligibleRows.length === 0) {
          recordReconciledSig();
          continue;
        }

        const versionById = new Map(eligibleRows.map((r) => [r.task.id, r.version]));
        const candidateTasks = eligibleRows.map((r) => r.task);
        const completionCtx: AgentCompletionContext = {
          verdict: "ok",
          agentKey: a.key,
          ...this.completionIdentityScope(a),
          deviceName: this.deviceName(a.deviceId),
          spaceName: spaceOf(a),
          agentTitle: titleOf(a),
          agentCwd: a.cwd,
          askedText,
          saidText: saidText || undefined,
          previewText: previewText || undefined,
          wakeSummary: primaryEvidence,
        };

        let hits = matchOpenTasksForAgentCompletion(candidateTasks, completionCtx);
        if (!page.scoped) hits = hits.filter(hit => hit.reason === "task_code");
        if (page.scoped && hits.length === 0 && allowLlmJudge) {
          const judgeLlm = this.getSubAssistantRuntime().llm ?? this.llm;
          if (judgeLlm) {
            hits = await judgeTaskCompletionsWithLlm(judgeLlm, candidateTasks, completionCtx);
          }
        }

        for (const hit of hits) {
          if (struckTaskIds.has(hit.task.id)) continue;
          const snapshotVersion = versionById.get(hit.task.id);
          if (snapshotVersion === undefined) continue;
          const committed = this.commitAutoCompletedTask(
            a,
            hit,
            snapshotVersion,
            sessionStateFingerprint,
            primaryEvidence,
            { silent: true, sessionActivityTs },
          );
          if (committed) {
            struckTaskIds.add(committed.match.taskId);
            lastVersion = committed.version;
            result.completed.push(committed.match);
          }
        }

        recordReconciledSig();
      } finally {
        if (this.inFlightReconcileAgentKeys.get(a.key) === reconcileTier) {
          this.inFlightReconcileAgentKeys.delete(a.key);
        }
      }
    }

    if (lastVersion !== null) {
      // Refresh delta watermarks against the post-commit open task set so an immediate follow-up
      // reconciliation pass at the same or lower tier skips cleanly without re-matching.
      const finalOpenRows = this.workspace
        .listTasks()
        .filter((r) => r.task.status !== "done" && !isRecurringWorkspaceTask(r.task));
      const finalOpenHash = hashWakeContent(
        finalOpenRows
          .map((r) => `${r.task.id}:${r.version}`)
          .sort()
          .join("|"),
      );
      for (const [agentKey, fp] of scannedFingerprints) {
        const finalSig = `${fp}:${finalOpenHash}:${reconcileTier}`;
        if (!allowLlmJudge && this.lastReconciledSessionSig.get(agentKey) === `${fp}:${finalOpenHash}:l2`) {
          continue;
        }
        this.lastReconciledSessionSig.delete(agentKey);
        this.lastReconciledSessionSig.set(agentKey, finalSig);
      }
      this.host.toViewers({ type: "assistant_workspace", version: lastVersion });
    }
    return result;
  }

  private completionIdentityScope(a: Agent) {
    const liveAgents = this.host.agents();
    this.workspace?.calendarIdentity?.observe(liveAgents, this.now());
    return {
      deviceId: a.deviceId, spaceId: a.spaceId, tabId: a.tabId, sessionKey: a.sessionKey,
      exitedToShell: a.exitedToShell, isShell: a.isShell,
      spaceAliases: resolveSpaceAliasNames(a, this.spaceRenameIndex),
      liveAgents, identityIndex: this.spaceRenameIndex,
    };
  }

  private openCalendarTasksForAgent(a: Agent): WorkspaceTask[] {
    if (!this.workspace) return [];
    const scope = this.completionIdentityScope(a);
    return scopeOpenCalendarTasksForAgent(
      this.workspace.listTasks().map((r) => r.task),
      { agentKey: a.key, ...scope, where: a.where, spaceName: spaceOf(a), agentCwd: a.cwd },
      { liveAgents: scope.liveAgents, identityIndex: scope.identityIndex, allowUnscopedTasks: false },
    ).eligibleTasks;
  }

  /**
   * Lightly persists structured, source-attributed memories extracted alongside an agent wake card.
   * Uses canonical topicKey consolidation so multi-turn work on one agent evolves a single clean node
   * instead of fragmenting duplicates, and never overwrites owner/pinned memories.
   */
  private captureAgentTurnMemories(
    a: Agent,
    notice: Notice,
    looked: { verdict: string; say: string; details: string; memories: ParsedWakeMemory[] },
    askedExcerpt: string | undefined,
  ): void {
    if (!this.autoMemoryEnabled()) return;
    const now = this.now();
    const space = spaceOf(a);
    const matchingTasks = this.openCalendarTasksForAgent(a);
    const defaultTask = matchingTasks.find((t) => t.assigneeAgentKey === a.key);
    const source = this.buildAgentMemorySource(a, {
      noticeId: notice.id,
      taskId: defaultTask?.id,
      taskTitle: defaultTask?.title,
      excerpt: askedExcerpt || looked.say,
      at: now,
    });

    // Only persist structured memories explicitly extracted by the wake model (`---memory`).
    // Never dump raw routine wake cards into long-term memory as 14-day episodic entries.
    const entries: ParsedWakeMemory[] = looked.memories;
    if (entries.length === 0) return;

    for (const item of entries) {
      const cleanFact = noEmoji(item.fact).trim();
      if (!cleanFact) continue;
      const boundTaskId = item.taskId || defaultTask?.id;
      const hasExplicitTopic = Boolean(item.topicKey);
      const effectiveKind = item.temporalKind ?? "current_state";
      const admission = evaluateMemoryAdmission(
        {
          fact: cleanFact,
          category: item.category || space || "进展",
          temporalKind: effectiveKind,
          authority: "inferred",
          topicKey: item.topicKey,
          linkedTaskIds: boundTaskId ? [boundTaskId] : undefined,
        },
        { origin: "agent_turn", hasExplicitTopicKey: hasExplicitTopic },
      );
      if (!admission.admit) {
        this.memoryMesh.recordAdmissionBlocked();
        this.event({
          kind: "wake",
          level: "info",
          msg: `memory admission blocked (${admission.reason}, score=${admission.score}) for ${a.key}`,
        });
        continue;
      }
      const taskTitle = boundTaskId ? this.workspace?.getTask(boundTaskId)?.task.title : undefined;
      const itemSource: AssistantMemorySource = {
        ...source,
        ...(boundTaskId ? { taskId: boundTaskId } : {}),
        ...(taskTitle ? { taskTitle } : {}),
      };
      const topicKey = item.topicKey || `agent:${a.key}:${(item.category || "进展").toLowerCase()}`;
      try {
        this.rememberUserFact(cleanFact, item.category || space || "进展", {
          summary: item.summary,
          tags: item.tags?.length ? item.tags : [space, HARNESS_NAMES[a.harness] ?? a.harness].filter((x): x is string => Boolean(x)),
          temporalKind: effectiveKind,
          authority: "inferred",
          sourceQuote: askedExcerpt || looked.say,
          topicKey,
          sources: [itemSource],
          linkedTaskIds: boundTaskId ? [boundTaskId] : undefined,
          evolutionReason: "Agent 回合完成后自动更新",
          reconcileSemantic: true,
        });
      } catch (err) {
        this.event({
          kind: "wake",
          level: "warn",
          msg: `auto memory capture skipped for ${a.key}: ${(err as Error).message.slice(0, 140)}`,
        });
      }
    }
  }

  /**
   * The person's own words behind the message the assistant last relayed to this
   * agent, when that message is the one it worked on: the turn is judged against them.
   */
  private relayedFrom(key: string, asked: string): string | undefined {
    const sent = [...this.items].reverse().find((x) => x.action?.kind === "send" && x.action.agent === key && x.action.state === "done")?.action;
    if (!sent?.said || !sent.text) return undefined;
    return oneLine(asked).includes(oneLine(sent.text).slice(0, 60)) ? clip(sent.said.trim(), 600) : undefined;
  }

  /** What a waiting agent shows and wants to run (5.5); null when neither can be read. */
  private async blockedMaterial(
    a: Agent,
    handle: string,
    watching: Reminder[],
    followThroughNote?: string,
    allowTools = false,
  ): Promise<{ material: string; lastEventId: string; wants: string; terminalHash: string } | null> {
    let terminal = "";
    try {
      const r = await this.host.call(a.deviceId, "terminal.read", { agent: a.key, lines: 40 }, 6000);
      terminal = tail((r.text ?? "").split("\n").map((l) => l.trimEnd()).join("\n").replace(/\n{3,}/g, "\n\n").trim(), 2500);
    } catch {
      /* the conversation may still say what it wants */
    }
    const events = await this.recentEvents(a, 10);
    const lastEventId = events.length > 0 ? events[events.length - 1]!.id : "";
    const call = findPendingBlockedToolCall(events);
    const wants = call ? `${call.name}：${clip(oneLine(toolInput(call.input)), 300)}` : "";
    const statusHint = allowTools && (a.errored || a.statusNote) ? (a.statusNote?.trim() || "agent 状态异常已暂停") : "";
    if (!terminal && !wants && !statusHint) return null;
    const terminalHash = hashTerminalForWakeFingerprint(terminal || statusHint);
    const material = wakeBlocked({
      handle,
      harness: HARNESS_NAMES[a.harness] ?? a.harness,
      device: this.deviceName(a.deviceId),
      duration: span(this.now() - (a.statusSince ?? this.now())),
      key: a.key,
      reminder: watching.map((r) => r.text).join("\n") || undefined,
      followThrough: followThroughNote,
      wants: wants || statusHint || undefined,
      terminal: terminal || undefined,
      allowTools,
    });
    return { material, lastEventId, wants, terminalHash };
  }

  private async emit(
    n: Omit<Notice, "id" | "ts">,
    dedupOpts?: {
      scopeKey?: string; localOnly?: boolean; suppressChatTimeline?: boolean;
      stateFingerprint?: string; bypassBackstop?: boolean; interactionToken?: string; lastEventId?: string; externalImText?: string;
      onSuppressed?: () => void;
    },
  ): Promise<Notice> {
    const scopeKey =
      dedupOpts?.scopeKey ??
      (n.taskId
        ? `task:${n.taskId}`
        : n.agent
          ? `agent:${n.agent}`
          : n.targetIdentity
            ? `target:${n.targetIdentity}`
            : `kind:${n.kind}:${clip(oneLine(n.title), 48)}`);
    const runBodyDedup = Boolean(n.agent) || Boolean(dedupOpts?.stateFingerprint);
    const resolvedInteractionToken = dedupOpts?.interactionToken ?? (n.agent ? this.agentInteractionToken(n.agent) : "none");
    const resolvedLastEventId = n.agent
      ? (dedupOpts?.lastEventId ?? (this.lastWakeEventId.get(n.agent) ?? ""))
      : (dedupOpts?.stateFingerprint ?? "");
    const bodyDedup = runBodyDedup
      ? this.followThrough.checkNoticeBodyDedup({ scopeKey, interactionToken: resolvedInteractionToken, lastEventId: resolvedLastEventId, body: n.body, details: n.details })
      : null;
    if (bodyDedup?.suppress) {
      dedupOpts?.onSuppressed?.();
      this.event({ kind: "wake", msg: `suppressed repeated notice body in emit() (${scopeKey})`, data: { scopeKey, agent: n.agent, taskId: n.taskId, noticeId: bodyDedup.priorNoticeId } });
      return { ...n, title: redactOutboundSecrets(n.title), body: redactOutboundSecrets(n.body), ...(n.details !== undefined ? { details: redactOutboundSecrets(n.details) } : {}), id: bodyDedup.priorNoticeId ?? newId("n"), ts: this.now() };
    }
    const normalizedTextHash = hashWakeContent(
      normalizeNoticeTextForDedup(`${n.kind}\0${n.verdict ?? ""}\0${n.title}\0${n.body}\0${n.details ?? ""}`),
    );
    const derivedStateFingerprint =
      dedupOpts?.stateFingerprint ??
      (n.agent
        ? `${resolvedInteractionToken}:${resolvedLastEventId}:${this.agentByKey(n.agent)?.status ?? ""}:${hashTerminalForWakeFingerprint(this.agentByKey(n.agent)?.preview ?? "")}`
        : "");
    const prior = this.followThrough.getBackstopDedup(scopeKey);
    if (
      !dedupOpts?.bypassBackstop &&
      prior &&
      prior.textHash === normalizedTextHash &&
      prior.stateFingerprint === derivedStateFingerprint
    ) {
      dedupOpts?.onSuppressed?.();
      this.event({
        kind: "wake",
        msg: `suppressed duplicate notice in emit() backstop (${scopeKey})`,
        data: { scopeKey, agent: n.agent, taskId: n.taskId, noticeId: prior.noticeId },
      });
      return {
        ...n,
        title: redactOutboundSecrets(n.title),
        body: redactOutboundSecrets(n.body),
        ...(n.details !== undefined ? { details: redactOutboundSecrets(n.details) } : {}),
        id: prior.noticeId,
        ts: this.now(),
      };
    }
    const calendarErr = isCalendarErrorNotice(n);
    const routineCalendar = isRoutineCalendarBriefingNotice(n);
    const assessment =
      n.triageTier !== undefined || routineCalendar
        ? null
        : classifyTriageEvent({
            text: [n.title, dedupOpts?.externalImText ?? n.body].filter(Boolean).join("\n"),
            origin: n.origin,
            verdict: n.verdict,
            explicitUrgent: n.urgent,
            boundChannels: this.outboundGateway.availableChannels(),
          });
    const baseTier: AssistantTriageTier =
      n.triageTier ?? (routineCalendar ? 1 : assessment?.tier ?? (n.urgent ? 2 : 1));
    const floorInAppActionable =
      n.triageTier === undefined &&
      baseTier === 0 &&
      (n.kind === "reminder" || n.kind === "blocked" || n.verdict === "decide" || n.verdict === "failed") &&
      n.verdict !== "running" &&
      n.verdict !== "paused";
    const resolvedTier: AssistantTriageTier = floorInAppActionable ? 1 : baseTier;
    const resolvedUrgent = n.urgent ?? (calendarErr || resolvedTier === 2);
    const anchorStatus = verdictToAnchorStatus(calendarErr ? "failed" : n.verdict, {
      urgent: resolvedUrgent,
      triageTier: resolvedTier,
      kind: n.kind,
    });
    const derivedAnchors: AssistantInlineAnchor[] = n.anchors?.length
      ? n.anchors.map((a) => ({
          ...a,
          label: formatInlineAnchorLabel(a.label, a.channel, a.targetKind),
        }))
      : [
          ...(n.origin && n.origin.channel !== "system" && n.origin.channel !== "app"
            ? [
                {
                  id: "origin",
                  channel: n.origin.channel,
                  label: formatInlineAnchorLabel(
                    n.origin.sender
                      ? `${channelDisplayLabel(n.origin.channel)} · ${n.origin.sender}`
                      : channelDisplayLabel(n.origin.channel),
                    n.origin.channel,
                    n.origin.threadId ? "channel_thread" : "none",
                  ),
                  status: anchorStatus,
                  targetKind: (n.origin.threadId ? "channel_thread" : "none") as AssistantInlineAnchor["targetKind"],
                  ...(n.origin.threadId ? { targetId: n.origin.threadId } : {}),
                },
              ]
            : []),
          ...(n.agent
            ? [
                {
                  id: "agent",
                  channel: "terminal" as AssistantOriginChannel,
                  label: formatInlineAnchorLabel(this.handleByKey(n.agent), "terminal", "agent"),
                  status: anchorStatus,
                  targetKind: "agent" as const,
                  targetId: n.agent,
                  detail: n.title,
                },
              ]
            : n.taskId
              ? [
                  {
                    id: "task",
                    label: formatInlineAnchorLabel(n.title.split("·")[0]?.trim() || n.title, undefined, "task"),
                    status: anchorStatus,
                    targetKind: "task" as const,
                    targetId: n.taskId,
                    detail: n.title,
                  },
                ]
              : []),
        ];
    const derivedDetails: AssistantCollapsibleDetail[] = n.collapsibleDetails?.length
      ? [...n.collapsibleDetails]
      : (n.details ?? "")
          .split("\n")
          .map((line) => line.replace(/^[-*•]\s+/, "").trim())
          .filter(Boolean)
          .slice(0, INLINE_PROSE_DETAIL_MAX_ITEMS)
          .map((line, idx) => ({
            id: `det_${idx + 1}`,
            ...deriveMeaningfulDetailLabel(line, idx),
            status: anchorStatus,
          }));
    const incidentKey = n.incidentKey ?? scopeKey;
    // Natural assistant prose: only keep explicit caller-supplied actions (e.g. confirm_action / reply_channel).
    // Never auto-append redundant "知道了 / 去处理 / 看任务" action buttons; inline anchors & natural replies handle jump + ack.
    const derivedActions: AssistantInlineAction[] = n.actions?.length ? [...n.actions] : [];
    const notice: Notice = {
      ...n,
      id: newId("n"),
      ts: this.now(),
      presentation: n.presentation ?? "inline_prose",
      triageTier: resolvedTier,
      ...(resolvedUrgent ? { urgent: true } : {}),
      ...(derivedAnchors.length > 0 ? { anchors: derivedAnchors } : {}),
      ...(derivedDetails.length > 0 ? { collapsibleDetails: derivedDetails } : {}),
      ...(derivedActions.length > 0 ? { actions: derivedActions } : {}),
      dedupKey: n.dedupKey ?? scopeKey,
      incidentKey,
    };
    const prepared = this.outboundGateway.prepareProactiveNotice(notice, {
      stateFingerprint: `${normalizedTextHash}:${derivedStateFingerprint}`,
      bypassAckGate: dedupOpts?.bypassBackstop === true,
      escalateBackup: !dedupOpts?.localOnly,
      allowEmergencyMultiChannelChase: false,
      explicitIncidentKey: Boolean(n.incidentKey),
      ...(dedupOpts?.externalImText ? { externalImText: dedupOpts.externalImText } : {}),
    });
    if (prepared.suppressed) {
      dedupOpts?.onSuppressed?.();
      this.event({
        kind: "wake",
        msg: `proactive notice suppressed by SingleOutboundGateway (${prepared.result.status}: ${scopeKey})`,
        data: { scopeKey, incidentKey, reason: prepared.result.reason },
      });
      return prepared.sanitizedNotice;
    }
    const { externalDelivered, failed } =
      prepared.externalTargets.length > 0
        ? await this.outboundGateway.dispatchPreparedExternalTargets(prepared)
        : { externalDelivered: [], failed: [] };
    let committedNotice: Notice = notice;
    const gatewayRes = this.outboundGateway.commitPreparedProactiveNotice(prepared, {
      externalDelivered,
      failed,
      onBeforeLocalDeliver: (deliveredNotice) => {
        committedNotice = deliveredNotice;
        this.followThrough.recordBackstopDedup(scopeKey, { textHash: normalizedTextHash, stateFingerprint: derivedStateFingerprint, noticeId: deliveredNotice.id });
        if (bodyDedup) this.followThrough.recordNoticeBodyDedup({ scopeKey, interactionToken: resolvedInteractionToken, lastEventId: resolvedLastEventId, normalizedBodyHash: bodyDedup.normalizedBodyHash, noticeId: deliveredNotice.id });
        this.store.putNotice(deliveredNotice.id, deliveredNotice.ts, deliveredNotice);
        if (dedupOpts?.suppressChatTimeline) {
          dedupOpts.onSuppressed?.();
          this.event({ kind: "wake", level: "info", msg: `suppressed bare stopped notice from chat timeline (${scopeKey})`, data: { scopeKey, agent: deliveredNotice.agent, verdict: deliveredNotice.verdict } });
        } else {
          this.put({
            id: `item-${deliveredNotice.id}`, ts: deliveredNotice.ts, role: "notice",
            text: [deliveredNotice.body, deliveredNotice.details].filter(Boolean).join("\n"),
            notice: deliveredNotice, ...(deliveredNotice.origin ? { origin: deliveredNotice.origin } : {}),
            triageTier: resolvedTier, ...(derivedAnchors.length > 0 ? { anchors: derivedAnchors } : {}),
            ...(derivedDetails.length > 0 ? { collapsibleDetails: derivedDetails } : {}),
            ...(derivedActions.length > 0 ? { actions: derivedActions } : {}),
            ...(deliveredNotice.incidentKey ? { incidentKey: deliveredNotice.incidentKey } : {}),
          });
        }
      },
    });
    const deliveredNotice: Notice = gatewayRes.notice ?? committedNotice;
    this.event({
      kind: "notice",
      msg: `${deliveredNotice.kind}${deliveredNotice.verdict ? `/${deliveredNotice.verdict}` : ""}: ${deliveredNotice.title} — ${clip(deliveredNotice.body, 120)}`,
      data: {
        agent: deliveredNotice.agent,
        phones: this.sinks.size,
        calls: this.voices.size,
        channels: deliveredNotice.deliveredChannels?.join(",") || undefined,
      },
    });
    this.boardChanged();
    if (!deliveredNotice.targetIdentity?.startsWith("side-wake:")) {
      const srcAgent = deliveredNotice.agent ? this.agentByKey(deliveredNotice.agent) : undefined;
      const srcSpace = srcAgent ? spaceOf(srcAgent) : undefined;
      this.sideHook?.({
        sourceKind: "agent_notice",
        speaker: "system",
        userText: [deliveredNotice.title, deliveredNotice.body, deliveredNotice.details].filter(Boolean).join("\n"),
        dedupKey: `notice:${deliveredNotice.id}`,
        urgent: false,
        alreadySurfaced: true,
        sourceAgentKey: deliveredNotice.agent,
        ...(srcAgent ? {
          sourceDeviceId: srcAgent.deviceId,
          sourceDeviceName: this.deviceName(srcAgent.deviceId),
          sourceSessionTitle: titleOf(srcAgent),
          ...(srcAgent.sessionKey ? { sourceSessionKey: srcAgent.sessionKey } : {}),
          ...(srcAgent.harness ? { sourceHarness: HARNESS_NAMES[srcAgent.harness] ?? srcAgent.harness } : {}),
          ...(srcSpace ? { sourceSpaceName: srcSpace } : {}),
        } : {}),
        sourceTaskId: deliveredNotice.taskId,
      });
    }
    return deliveredNotice;
  }

  private tickReminders(): void {
    const t = this.now();
    for (const r of [...this.reminders]) {
      if (!r.dueAt || r.dueAt > t) continue;
      if (this.firingReminderIds.has(r.id)) continue;
      const occKey = `rem:${r.id}:${r.dueAt}`;
      if (this.lastEmittedWakeFingerprint.has(occKey)) {
        // Already fired before a restart/crash — clean up without double-firing.
        this.cancelReminder(r.id);
        continue;
      }
      this.firingReminderIds.add(r.id);
      try {
        const removed = this.cancelReminder(r.id);
        if (!removed) continue;
        markReminderJournalFired(this.store, r.id, t);
        this.recordWakeFingerprint(occKey, {
          lastEventId: String(r.dueAt),
          wants: "",
          terminalHash: hashWakeContent(normalizeNoticeTextForDedup(r.text)),
          verdict: "progress",
          interactionToken: occKey,
        });
        // A reminder at a time is the person's own sentence: said as it is, nobody looks at anything.
        void this.emit(
          {
            kind: "reminder",
            title: "提醒",
            body: `到点了：${clip(r.text, 52)}`,
            details: r.agent ? `关于 ${this.handleByKey(r.agent)}` : undefined,
            agent: r.agent,
          },
          {
            scopeKey: occKey,
            stateFingerprint: occKey,
          },
        );
      } finally {
        this.firingReminderIds.delete(r.id);
      }
    }
    void this.tickCalendarTasks();
    this.tickPeriodicCalendarReconcile();
    if (!this.closed && !this.busy) {
      this.fiveLayer.maybeRunNightlyConsolidation(t);
      this.memoryDistiller.idle();
    }
    // Deterministic idle Sleep-Time Consolidation (zero LLM tokens, at most once per 6 hours).
    const SLEEP_CONSOLIDATION_INTERVAL_MS = 6 * 3_600_000;
    if (!this.closed && !this.busy && t - this.lastSleepConsolidationAt >= SLEEP_CONSOLIDATION_INTERVAL_MS) {
      this.lastSleepConsolidationAt = t;
      try {
        this.memoryDistiller.dream(t);
        const res = this.memoryMesh.consolidate({ nowMs: t });
        if (res.archived > 0 || res.merged > 0 || res.prunedEdges > 0 || res.promoted > 0) {
          this.host.toViewers({ type: "assistant_memories", revision: res.stats.revision, by: "assistant" });
          this.event({
            kind: "assistant.memory.consolidation",
            level: "info",
            msg: `sleep-time consolidation: archived=${res.archived} merged=${res.merged} prunedEdges=${res.prunedEdges} promoted=${res.promoted}`,
            data: { archived: res.archived, merged: res.merged, prunedEdges: res.prunedEdges, promoted: res.promoted },
          });
        }
      } catch {
        // Non-fatal background maintenance.
      }
    }
  }

  /**
   * Delta-gated periodic reconciliation across online computers' completed/idle sessions.
   * Zero workspace decryptions and zero RPCs when neither open tasks nor online agent states changed.
   */
  private tickPeriodicCalendarReconcile(): void {
    if (this.closed || !this.workspace || this.periodicReconcileInFlight) return;
    const doneAgents = this.host.agents().filter(
      (a) =>
        !a.isShell &&
        !a.restoredQuiet &&
        (a.status === "done" || a.status === "idle") &&
        !a.errored &&
        !isQuotaOrRateLimitErrorText(a.statusNote) &&
        (a.subagentsWorking ?? 0) === 0,
    );
    if (doneAgents.length === 0) return;
    if (!this.hasOpenReconcilableCalendarTasks()) return;
    const token = this.workspace.changeToken();
    const agentSig = doneAgents
      .map((a) => `${a.key}|${a.status}|${a.updatedAt ?? 0}|${(a.preview ?? "").slice(0, 80)}`)
      .sort()
      .join("\n");
    const periodicKey = `${token}:${hashWakeContent(agentSig)}`;
    if (periodicKey === this.lastPeriodicReconcileKey) return;
    this.lastPeriodicReconcileKey = periodicKey;
    this.periodicReconcileInFlight = true;
    void this.reconcileOpenCalendarTasksWithSessions({ allowLlmJudge: false })
      .catch(() => undefined)
      .finally(() => {
        this.periodicReconcileInFlight = false;
      });
  }

  /**
   * Checks scheduled calendar tasks (`triggerAssistant === true`) and wakes Xiaoyang
   * once per scheduled instant (`lastTriggeredAt < dueAt`, deterministic, zero magic windows).
   */
  tickCalendarTasks(): Promise<void>[] {
    if (this.closed || !this.workspace) return [];
    const now = this.now();
    this.scheduledRetry.retireExpired(now);
    // Read before scanning so any concurrent edit or trigger watermark invalidates this scan.
    const token = this.workspace.changeToken();
    const zone = timeZone();
    const last = this.calendarScan;
    if (last?.token === token && last.zone === zone && now < last.nextDueAt) return [];
    const entries = this.workspace.listTasks();
    const healRes = this.healStaleRecurringTasksFromEntries(entries, now, zone);
    const postHealToken = healRes.healed > 0 ? this.workspace.changeToken() : token;
    let nextDueAt = Infinity;
    const launched: Promise<void>[] = [];
    for (const entry of entries) {
      const task = healRes.updatedTasks.get(entry.task.id) ?? entry.task;
      if (!task.triggerAssistant || task.recurrence?.paused === true || resolveTaskExecutor(task) === "human") { this.scheduledRetry.cancelTask(task.id); continue; }
      const dueAt = resolveScheduledTaskDueAt(task, zone);
      const isPendingRestartRetry = dueAt !== null && (task.lastTriggeredAt ?? 0) >= dueAt &&
        task.trace?.recoverable === true && (task.trace.lastRunStatus === "timed_out" || task.trace.lastRunStatus === "failed") &&
        !this.scheduledRetry.hasPendingRetry(task.id);
      if (dueAt === null || ((task.lastTriggeredAt ?? 0) >= dueAt && !isPendingRestartRetry)) continue;
      // A manually completed task (never triggered) stays disarmed; an auto-completed task that was
      // explicitly rescheduled forward (dueAt > lastTriggeredAt) re-arms cleanly for the new slot.
      if (task.status === "done" && task.lastTriggeredAt === undefined) continue;
      // Leave due work eligible for the next tick if in flight or the watermark write fails.
      nextDueAt = Math.min(nextDueAt, dueAt);
      if (dueAt > now || this.activeCalendarTriggers.has(task.id)) continue;

      this.activeCalendarTriggers.add(task.id);
      if (isPendingRestartRetry) {
        this.scheduledRetry.seedAttemptCount(task.id, dueAt, Math.max(1, task.trace?.retryCount ?? 1));
      }
      // Persist watermark before launching async analysis so concurrent ticks or crashes never double-fire.
      const marked: WorkspaceTask = isPendingRestartRetry ? task : {
        ...task,
        ...(task.status === "done" ? { status: "todo" as const } : {}),
        ...(task.trace ? { trace: prepareTaskTraceForNewOccurrence(task.trace) } : {}),
        lastTriggeredAt: now,
        updatedAt: now,
      };
      if (!isPendingRestartRetry) {
        try {
          const markRow = this.workspace.upsertTask(marked);
          this.host.toViewers({ type: "assistant_workspace", version: markRow.version });
        } catch (err) {
          this.activeCalendarTriggers.delete(task.id);
          this.event({ kind: "reminder", level: "warn", msg: `calendar trigger watermark failed (${task.id}): ${(err as Error).message}` });
          continue;
        }
      }

      const job = this.runCalendarTaskTrigger(marked, {
        taskId: marked.id,
        createdAt: marked.createdAt,
        dueAt,
        triggerWatermark: marked.lastTriggeredAt!,
        baselineResult: marked.trace?.executionResult,
      }).finally(() => {
        this.activeCalendarTriggers.delete(task.id);
      });
      launched.push(job);
    }
    this.calendarScan = { token: postHealToken, zone, nextDueAt };
    return launched;
  }

  private isCalendarOccurrenceCurrent(fence: {
    taskId: string;
    createdAt: number;
    dueAt: number;
    triggerWatermark: number;
    baselineResult?: string;
  }): { latest: WorkspaceTask; resultChanged: boolean } | null {
    if (!this.workspace) return null;
    const found = this.workspace.getTask(fence.taskId);
    if (!found) return null;
    const cur = found.task;
    // Fence 1: deleted & recreated with the same id -> different createdAt
    if (cur.createdAt !== fence.createdAt) return null;
    // Fence 2: disarmed, paused, completed, or switched to human ownership while wake was in flight
    if (!cur.triggerAssistant || cur.status === "done" || cur.recurrence?.paused === true || resolveTaskExecutor(cur) === "human") return null;
    // Fence 3: rescheduled to a different instant (e.g. moved 09:30 -> 10:30)
    if (resolveScheduledTaskDueAt(cur) !== fence.dueAt) return null;
    // Fence 4: watermark cleared or superseded by another trigger
    if (cur.lastTriggeredAt !== fence.triggerWatermark) return null;
    const resultChanged = (cur.trace?.executionResult ?? "") !== (fence.baselineResult ?? "");
    return { latest: cur, resultChanged };
  }

  private advanceStructuredRecurrence(
    fence: { taskId: string; createdAt: number; dueAt: number; triggerWatermark: number; baselineResult?: string },
    afterMsOverride?: number,
  ): void {
    if (!this.workspace) return;
    // Re-verify occurrence fence & live existence so deleted, disarmed, completed, or concurrently
    // rescheduled tasks are NEVER resurrected or overwritten by an in-flight trigger completion.
    const current = this.isCalendarOccurrenceCurrent(fence);
    if (!current) return;
    const latest = current.latest;
    if (!latest.recurrence || latest.recurrence.paused) return;
    const nextOcc = computeNextScheduledOccurrence(
      latest.recurrence,
      Math.max(fence.dueAt, afterMsOverride ?? this.now()),
      latest.scheduledTime?.split("-")[0]?.trim() || "09:00",
      isValidCalendarDateKey(latest.dateKey) ? latest.dateKey : undefined,
    );
    if (!nextOcc) return;
    const cleanedRecurrence =
      latest.recurrence.skipNextDateKey === latest.dateKey
        ? { ...latest.recurrence, skipNextDateKey: undefined }
        : latest.recurrence;
    const row = this.workspace.upsertTask({
      ...latest,
      dateKey: nextOcc.dateKey,
      scheduledTime: nextOcc.scheduledTime,
      triggerAt: nextOcc.triggerAt,
      triggerAssistant: true,
      recurrence: cleanedRecurrence,
      status: "todo",
      updatedAt: this.now(),
    });
    this.host.toViewers({ type: "assistant_workspace", version: row.version });
  }

  private async runCalendarTaskTrigger(
    task: WorkspaceTask,
    fence: {
      taskId: string;
      createdAt: number;
      dueAt: number;
      triggerWatermark: number;
      baselineResult?: string;
    },
  ): Promise<void> {
    const titleShort = clip(task.title, 28);
    const schedLabel = task.scheduledTime ? `${task.dateKey} ${task.scheduledTime}` : task.dateKey;
    const calFpKey = `cal:${task.id}`;
    const calendarInteractionToken = (t: WorkspaceTask): string => buildCalendarInteractionToken(t, fence.dueAt);
    const calSpan = this.telemetryTree.startTrace("calendar", "calendar.trigger", {
      taskId: task.id,
      schedLabel,
      hasScheduledAction: Boolean(task.scheduledAction),
      hasRecurrence: Boolean(task.recurrence),
    });

    // Deterministic scheduled agent dispatch (Issue #89): zero LLM overhead, guaranteed delivery + recurrence advance.
    if (task.scheduledAction?.kind === "send_to_agent") {
      const dispatchSpan = calSpan.child("scheduled_dispatch", "calendar.send_to_agent", {
        agentKey: task.scheduledAction.agentKey,
      });
      try {
        const currentCheck = this.isCalendarOccurrenceCurrent(fence);
        if (!currentCheck) {
          dispatchSpan.end("skipped");
          calSpan.end("skipped");
          return;
        }
        const targetKey = task.scheduledAction.agentKey;
        const targetAgent = this.agentByKey(targetKey);
        const deviceId = targetAgent?.deviceId ?? targetKey.split("/")[0] ?? "";
        if (!targetAgent || !deviceId) {
          const offlineMsg = `定时任务「${task.title}」（${schedLabel}）到点，但目标会话当前离线或不存在，未能自动投递指令。`;
          const snapHash = this.computeCalendarObservedSnapshotHash(currentCheck.latest);
          const outHash = hashWakeContent(normalizeNoticeTextForDedup(offlineMsg));
          const token = calendarInteractionToken(currentCheck.latest);
          const prevFp = this.activeWakeFingerprint(calFpKey, token).fp;
          if (!prevFp || prevFp.lastEventId !== snapHash || prevFp.wants !== outHash) {
            await this.emit(
              { kind: "reminder", taskId: task.id, title: `定时投递未送达 · ${titleShort}`, body: offlineMsg },
              { scopeKey: `task:${task.id}`, stateFingerprint: `offline:${targetKey}:${snapHash}` },
            );
            this.recordWakeFingerprint(calFpKey, {
              lastEventId: snapHash,
              wants: outHash,
              terminalHash: snapHash,
              verdict: "paused",
              interactionToken: token,
            });
          } else {
            this.event({
              kind: "wake",
              msg: `suppressed unchanged recurring offline dispatch notice (${task.id})`,
            });
          }
          this.appendCalendarTaskResult(fence, offlineMsg, { persistExecutionResult: false });
          dispatchSpan.end("error", new Error("target agent offline"));
          calSpan.end("error", new Error("target agent offline"));
          this.advanceStructuredRecurrence(fence);
          return;
        }
        await this.ask(deviceId, "terminal.send", {
          agent: targetAgent.key,
          text: task.scheduledAction.text,
          enter: task.scheduledAction.enter !== false,
        });
        if (!this.isCalendarOccurrenceCurrent(fence)) {
          dispatchSpan.end("skipped");
          calSpan.end("skipped");
          return;
        }
        const okMsg = `已按时向「${titleOf(targetAgent)}」投递指令：${clip(task.scheduledAction.text, 80)}（${schedLabel}）。`;
        await this.emit(
          { kind: "reminder", taskId: task.id, verdict: "ok", triageTier: 1, title: `定时指令已送达 · ${titleShort}`, body: okMsg },
          { scopeKey: `task:${task.id}`, stateFingerprint: `sent:${fence.dueAt}:${targetAgent.key}` },
        );
        this.appendCalendarTaskResult(fence, okMsg, { persistExecutionResult: true });
        this.advanceStructuredRecurrence(fence);
        try {
          this.recurringAdvanceHook?.(currentCheck.latest.id, fence.dueAt);
        } catch { /* non-fatal */ }
        dispatchSpan.end("ok");
        calSpan.end("ok");
        return;
      } catch (err) {
        if (!this.isCalendarOccurrenceCurrent(fence)) {
          dispatchSpan.end("skipped");
          calSpan.end("skipped");
          return;
        }
        const errMsg = `定时任务「${task.title}」投递失败：${(err as Error).message}`;
        const snapHash = this.computeCalendarObservedSnapshotHash(task);
        const sendAlert = resolveScheduledFailureAlertPolicy(task);
        await this.emit(
          { kind: "reminder", taskId: task.id, verdict: "failed", triageTier: sendAlert.triageTier, urgent: sendAlert.urgent, title: `定时投递失败 · ${titleShort}`, body: errMsg },
          { scopeKey: `task:${task.id}`, stateFingerprint: `err:${fence.dueAt}:${snapHash}` },
        ).catch(() => {});
        this.appendCalendarTaskResult(fence, errMsg, { persistExecutionResult: false, traceMeta: { lastRunStatus: "failed", failedStage: "send_to_agent", lastAttemptAt: this.now(), recoverable: false } });
        this.advanceStructuredRecurrence(fence);
        dispatchSpan.end("error", err);
        calSpan.end("error", err);
        return;
      }
    }

    if (!this.llm && !(this.executionMode === "acp" && this.acpConfig?.harness)) {
      const fallback = buildScheduledNoLlmFallbackText(task, schedLabel);
      const currentCheck = this.isCalendarOccurrenceCurrent(fence);
      if (!currentCheck) return;
      const snapHash = this.computeCalendarObservedSnapshotHash(currentCheck.latest);
      const outHash = hashWakeContent(normalizeNoticeTextForDedup(fallback));
      const token = calendarInteractionToken(currentCheck.latest);
      const prevFp = this.activeWakeFingerprint(calFpKey, token).fp;
      if (currentCheck.latest.recurrence && prevFp && prevFp.lastEventId === snapHash && prevFp.wants === outHash) {
        this.event({ kind: "wake", msg: `suppressed unchanged no-llm recurring calendar notice (${task.id})` });
        this.advanceStructuredRecurrence(fence);
        return;
      }
      const splitFallback = splitCalendarNoticeBodyAndDetails(fallback);
      await this.emit(
        { kind: "reminder", taskId: task.id, triageTier: 1, title: `日历任务 · ${titleShort}`, body: splitFallback.body, details: splitFallback.details },
        { scopeKey: `task:${task.id}`, stateFingerprint: currentCheck.latest.recurrence ? `nollm-rec:${snapHash}` : `nollm-once:${fence.dueAt}:${snapHash}` },
      );
      this.recordWakeFingerprint(calFpKey, { lastEventId: snapHash, wants: outHash, terminalHash: snapHash, verdict: "stopped", interactionToken: token });
      this.appendCalendarTaskResult(fence, fallback, { persistExecutionResult: false });
      this.advanceStructuredRecurrence(fence);
      return;
    }
    const promptLines = buildScheduledTaskPromptLines(task, schedLabel);
    const calBrowserSpaces = new Map<
      string,
      { spaceId: string; createdByBackground: boolean; lastOwnership?: string }
    >();
    const runTracker = new ScheduledRunTracker(this.now(), {
      isFenceValid: () => Boolean(this.isCalendarOccurrenceCurrent(fence)),
      onBeforeSideEffectWrite: (toolName) => {
        // Persist pre-write intent BEFORE any non-read-only/unknown tool executes (fail-closed on persistence error).
        this.appendCalendarTaskResult(fence, "", {
          persistExecutionResult: false, throwOnPersistError: true,
          traceMeta: { lastRunStatus: "unverified", failedStage: `before_write:${toolName}`, lastAttemptAt: this.now(), recoverable: false },
        });
      },
    });
    const handleScheduledFailure = async (failTask: WorkspaceTask, err?: unknown, emptyReply = false) => {
      const plan = buildScheduledFailurePlan({
        task: failTask, dueAt: fence.dueAt, nowMs: this.now(), tracker: runTracker, retryManager: this.scheduledRetry, err, emptyReply,
        onRetryExpire: () => { this.advanceStructuredRecurrence(fence, this.now() - 1); },
        onRetryFire: () => {
          if (this.closed || this.activeCalendarTriggers.has(fence.taskId)) return;
          const cur = this.isCalendarOccurrenceCurrent(fence);
          if (!cur) { this.scheduledRetry.clear(fence.taskId, fence.dueAt); return; }
          if (isScheduledRetrySupersededByNextOccurrence(cur.latest, fence.dueAt, this.now(), computeNextScheduledOccurrence)) {
            this.scheduledRetry.clear(fence.taskId, fence.dueAt);
            this.advanceStructuredRecurrence(fence, this.now() - 1);
            return;
          }
          this.activeCalendarTriggers.add(fence.taskId);
          void this.runCalendarTaskTrigger(cur.latest, fence).finally(() => this.activeCalendarTriggers.delete(fence.taskId));
        },
      });
      this.appendCalendarTaskResult(fence, plan.traceNote, { persistExecutionResult: false, traceMeta: plan.traceMeta });
      if (plan.shouldEmitNotice) {
        const snapHash = this.computeCalendarObservedSnapshotHash(failTask);
        await this.emit(
          { kind: "reminder", taskId: failTask.id, verdict: "failed", triageTier: plan.triageTier, urgent: plan.urgent, title: plan.noticeTitle, body: clip(plan.copy, CALENDAR_NOTICE_BODY_MAX_CHARS) },
          { scopeKey: `task:${failTask.id}`, localOnly: plan.localOnly, stateFingerprint: `${plan.stateFingerprintTag}:${snapHash}` },
        );
      }
      if (!plan.retryScheduled) { this.scheduledRetry.clear(fence.taskId, fence.dueAt); this.advanceStructuredRecurrence(fence); }
      void this.proactiveSeam.handleModelFailure({ error: err, occasion: "scheduled_task" }).catch(() => {});
      calSpan.end("error", err instanceof Error ? err : new Error(plan.classification.reason));
      this.event({ kind: "reminder", level: "warn", msg: `calendar task ${plan.classification.transientKind} (${plan.classification.failedStage}): ${failTask.id} retry=${plan.retryScheduled ? plan.retryAttempt : "none"}` });
    };
    try {
      if (this.busy && this.turnSlots.isForegroundExclusive()) {
        await this.turnSlots.waitForForegroundIdle();
        if (this.closed || !this.isCalendarOccurrenceCurrent(fence)) return;
      }
      const calVerifier = new StructuredTurnOutcomeVerifier({ now: () => this.now(), workspace: this.workspace, listReminders: () => this.reminders });
      // Background scheduled execution MUST stay silent on foreground chat busy indicator (`reportBusy: false`).
      const r = await this.run([{ role: "user", content: promptLines.join("\n") }], {
        occasion: "scheduled_task",
        reportBusy: false,
        browserSpaces: calBrowserSpaces,
        runTracker,
        outcomeVerifier: calVerifier,
        sourceContext: {
          kind: "calendar_task",
          taskId: task.id,
          taskTitle: task.title,
          ...(task.spaceKey ? { spaceName: task.spaceKey } : {}),
          ...(task.assigneeAgentKey ? { agentKey: task.assigneeAgentKey } : {}),
          at: this.now(),
        },
        allow: CALENDAR_TRIGGER_TOOLS,
        maxRounds: 8,
      });
      // Re-verify occurrence fence AFTER async LLM work finishes: if the task was rescheduled,
      // deleted/recreated, disarmed, or completed in the meantime, discard stale output cleanly.
      const currentCheck = this.isCalendarOccurrenceCurrent(fence);
      if (!currentCheck) {
        this.event({
          kind: "reminder",
          level: "info",
          msg: `calendar trigger fenced (stale occurrence dropped): ${fence.taskId} (${titleShort})`,
        });
        return;
      }
      const latestTitleShort = clip(currentCheck.latest.title, 28);
      const rawReplyUnfiltered = noEmoji(r.text).trim();
      const sanitizedReply = sanitizeAssistantNoticePayload(rawReplyUnfiltered, { taskTitle: latestTitleShort });
      const rawReply = sanitizedReply.degraded ? "" : sanitizedReply.text;
      if (sanitizedReply.degraded && sanitizedReply.strippedToolCall) {
        await this.emit(
          {
            kind: "reminder",
            taskId: currentCheck.latest.id,
            verdict: "failed",
            triageTier: 1,
            title: `日历任务 · ${latestTitleShort}`,
            body: sanitizedReply.text,
          },
          {
            scopeKey: `task:${currentCheck.latest.id}`,
            stateFingerprint: `degraded:${fence.dueAt}:${hashWakeContent(sanitizedReply.text)}`,
          },
        );
        this.appendCalendarTaskResult(fence, sanitizedReply.text, {
          persistExecutionResult: true,
          traceMeta: { lastRunStatus: "failed", lastAttemptAt: this.now(), recoverable: true },
        });
        calSpan.end("error");
        return;
      }
      const capFailure = detectScheduledCapabilityFailure({ task: currentCheck.latest, replyText: rawReply, tracker: runTracker });
      if (capFailure) {
        await handleScheduledFailure(currentCheck.latest, new Error(capFailure), false);
        return;
      }
      const schedOutcome = calVerifier.verifyReply(rawReply, `${currentCheck.latest.title} ${currentCheck.latest.goal ?? ""}`, { occasion: "scheduled_task", task: currentCheck.latest });
      if (!schedOutcome.allowed) {
        await handleScheduledFailure(currentCheck.latest, new Error(`unverified_scheduled_outcome:${schedOutcome.reason ?? ""}`), false);
        return;
      }
      const calQuiet = resolveQuietTurnDisposition(rawReply, {
        occasion: "scheduled_task",
        hasActions: r.hadActions,
        hasAttachments: Boolean(r.attachments?.length),
      });
      if (calQuiet.quiet) {
        this.scheduledRetry.clear(fence.taskId, fence.dueAt);
        this.appendCalendarTaskResult(fence, "", { persistExecutionResult: false, traceMeta: { lastRunStatus: "ok", lastAttemptAt: this.now(), recoverable: false } });
        this.event({ kind: "reminder", level: "info", msg: `calendar task quiet exit (${calQuiet.reason}): ${currentCheck.latest.id} (${latestTitleShort})`, data: { taskId: currentCheck.latest.id, quietReason: calQuiet.reason } });
        this.advanceStructuredRecurrence(fence);
        try { this.recurringAdvanceHook?.(currentCheck.latest.id, fence.dueAt); } catch { /* Non-fatal */ }
        calSpan.end("ok");
        return;
      }
      const snapshotHash = this.computeCalendarObservedSnapshotHash(currentCheck.latest);
      const token = calendarInteractionToken(currentCheck.latest);
      if (!rawReply) {
        await handleScheduledFailure(currentCheck.latest, undefined, true);
        return;
      }

      this.scheduledRetry.clear(fence.taskId, fence.dueAt);
      // Deterministic delta gate for periodic calendar patrols: unchanged observed snapshot + unchanged normalized output stays silent.
      const outputHash = hashWakeContent(normalizeNoticeTextForDedup(rawReply));
      const prevCalFp = this.activeWakeFingerprint(calFpKey, token).fp;
      if (prevCalFp && prevCalFp.lastEventId === snapshotHash && prevCalFp.wants === outputHash) {
        this.appendCalendarTaskResult(fence, "", { persistExecutionResult: false, traceMeta: { lastRunStatus: "ok", lastAttemptAt: this.now(), recoverable: false } });
        this.event({ kind: "wake", msg: `suppressed unchanged periodic calendar patrol notice: ${currentCheck.latest.id} (${latestTitleShort})`, data: { taskId: currentCheck.latest.id, snapshotHash, outputHash } });
        this.advanceStructuredRecurrence(fence);
        try { this.recurringAdvanceHook?.(currentCheck.latest.id, fence.dueAt); } catch { /* Non-fatal */ }
        calSpan.end("ok");
        return;
      }

      const keepFullBriefing = shouldKeepFullCalendarBriefingBody(rawReply, {
        hasRecurrence: Boolean(currentCheck.latest.recurrence),
      });
      const calendarPayload = keepFullBriefing
        ? { body: formatCalendarBriefingNoticeBody(rawReply), details: undefined }
        : splitCalendarNoticeBodyAndDetails(rawReply);
      const emitted = await this.emit(
        {
          kind: "reminder",
          taskId: currentCheck.latest.id,
          verdict: "ok",
          triageTier: 1,
          title: `日历任务 · ${latestTitleShort}`,
          body: calendarPayload.body,
          details: calendarPayload.details,
        },
        {
          scopeKey: `task:${currentCheck.latest.id}`,
          stateFingerprint: currentCheck.latest.recurrence ? `rec:${snapshotHash}` : `once:${fence.dueAt}:${snapshotHash}`,
        },
      );
      this.recordWakeFingerprint(calFpKey, {
        lastEventId: snapshotHash,
        wants: outputHash,
        terminalHash: snapshotHash,
        verdict: "progress",
        interactionToken: token,
      });
      const oneOffEval = evaluateOneOffCalendarTriggerCompletion(currentCheck.latest, rawReply);
      this.appendCalendarTaskResult(fence, rawReply, {
        persistExecutionResult: true,
        markOneOffDone: oneOffEval.shouldMarkDone,
        traceMeta: { lastRunStatus: "ok", lastAttemptAt: this.now(), recoverable: false },
      });
      this.proactiveSeam.promiseLedger.fulfillByCommitmentId(currentCheck.latest.id, rawReply);
      if (oneOffEval.shouldMarkDone) {
        this.event({
          kind: "task.auto_complete",
          level: "info",
          msg: `auto-completed one-off scheduled task ${currentCheck.latest.id} (${latestTitleShort})`,
          data: { taskId: currentCheck.latest.id, reason: oneOffEval.reason },
        });
      }
      this.advanceStructuredRecurrence(fence);
      try {
        this.recurringAdvanceHook?.(currentCheck.latest.id, fence.dueAt);
      } catch {
        // Non-fatal: recurrence advancement must never fail the already-delivered calendar result.
      }
      calSpan.end("ok");
      // Auto-record one canonical evolving memory node bound to this calendar task if the run didn't already write one.
      if (r.capturedMemoryIds.length === 0) {
        try {
          this.rememberUserFact(
            clip(oneLine(`${currentCheck.latest.title}：${rawReply}`), WAKE_AUTO_MEMORY_FACT_MAX_CHARS),
            "任务",
            buildCalendarAutoMemoryOptions({
              task: currentCheck.latest, titleShort: latestTitleShort, rawReply,
              noticeId: emitted.id, noticeTs: emitted.ts,
              maxSummaryChars: MAX_AUTO_MEMORY_SUMMARY_CHARS, maxExcerptChars: WAKE_SOURCE_EXCERPT_MAX_CHARS,
            }),
          );
        } catch {
          // Non-fatal: calendar notice & trace are already persisted.
        }
      }
      this.sideHook?.({
        sourceKind: "calendar_trigger",
        speaker: "system",
        userText: `日历任务「${currentCheck.latest.title}」执行结果：${clip(rawReply, 1500)}`,
        dedupKey: `cal:${currentCheck.latest.id}:${fence.dueAt}`,
        sourceTaskId: currentCheck.latest.id,
        sourceAgentKey: currentCheck.latest.assigneeAgentKey,
      });
      this.event({ kind: "reminder", msg: `calendar task triggered: ${task.id} (${latestTitleShort})` });
    } catch (err) {
      const curCheck = err instanceof ScheduledFenceStaleError ? null : this.isCalendarOccurrenceCurrent(fence);
      if (!curCheck) {
        this.event({
          kind: "reminder",
          level: "info",
          msg: `calendar trigger error fenced (stale occurrence dropped): ${fence.taskId}`,
        });
        return;
      }
      await handleScheduledFailure(curCheck.latest, err, false);
    } finally {
      for (const [devId, info] of calBrowserSpaces.entries()) {
        if (info.createdByBackground && info.lastOwnership !== "agentHandoff") {
          await this.ask(devId, "browser.act", {
            op: "finish",
            spaceId: info.spaceId,
            agentKey: "__assistant__",
            actor: "agent",
            background: true,
          }).catch(() => undefined);
        }
      }
    }
  }

  private appendCalendarTaskResult(
    fence: { taskId: string; createdAt: number; dueAt: number; triggerWatermark: number; baselineResult?: string },
    reply: string,
    opts: { persistExecutionResult: boolean; markOneOffDone?: boolean; traceMeta?: ScheduledTraceMetaPatch; throwOnPersistError?: boolean },
  ): void {
    const check = this.isCalendarOccurrenceCurrent(fence);
    if (!check || !this.workspace) return;
    const { latest, resultChanged } = check;
    const now = this.now();
    const prevTrace = latest.trace ?? { messages: [] };
    // Keep legitimate edits (title/goal/notes) on the same occurrence, and NEVER overwrite a newer manual executionResult.
    const nextExecutionResult =
      opts.persistExecutionResult && !resultChanged
        ? clip(reply, 1200)
        : prevTrace.executionResult;
    const shouldComplete = Boolean(opts.markOneOffDone && !latest.recurrence);
    const updated: WorkspaceTask = {
      ...latest,
      ...(shouldComplete ? { status: "done" as const } : {}),
      updatedAt: now,
      trace: buildScheduledTaskTrace(prevTrace, {
        nowMs: now, messageId: newId("tm"), replyText: reply, nextExecutionResult, meta: opts.traceMeta,
      }),
    };
    try {
      const row = this.workspace.upsertTask(updated);
      this.host.toViewers({ type: "assistant_workspace", version: row.version });
    } catch (err) {
      if (opts.throwOnPersistError) throw err;
    }
  }

  // -------------------------------------------------------------------------
  // Names and the snapshot
  // -------------------------------------------------------------------------

  private handles(): Map<string, string> {
    return handlesFor(this.host.agents(), (id) => this.deviceName(id));
  }

  /** The short name the person hears and reads for an agent (4.4). */
  private handleOf(a: Agent): string {
    return this.handles().get(a.key) ?? titleOf(a);
  }

  private handleByKey(key: string | undefined): string {
    const a = key ? this.agentByKey(key) : undefined;
    return a ? this.handleOf(a) : "一个已经关掉的 agent";
  }

  private boardChanged(): void {
    if (!this.voices.size) return;
    const sig = `${this.host
      .agents()
      .filter((a) => !a.isShell)
      .map((a) => `${a.key}:${a.status}`)
      .join("|")}#${[...this.reasons].join("|")}`;
    if (sig === this.boardSig) return;
    this.boardSig = sig;
    for (const v of this.voices) v.board?.();
  }

  private boardContext(nowMs = this.now()) {
    const socialSnapshots = this.currentSocialSnapshots();
    const hasSocialSummaryLine = buildSocialChannelBoardLines(socialSnapshots).length > 0;
    const atlas = this.buildCurrentSourceAtlas(nowMs, { dedupeSocialSummary: hasSocialSummaryLine });
    return {
      now: nowMs,
      devices: this.host.devices(),
      agents: this.host.agents(),
      items: this.items,
      reminders: this.reminders,
      reasons: this.reasons,
      workspace: this.workspace,
      socialSnapshots,
      sourceAtlasPromptBlock: atlas.promptBlock || undefined,
      deviceName: (id: string) => this.deviceName(id),
    };
  }

  /** Voice call snapshot (at most 300 characters, no keys). */
  voiceBoard(): string {
    return buildVoiceBoard(this.boardContext());
  }

  /** Backend live status snapshot with agent keys. */
  private backendBoard(): string {
    return buildBackendBoard(this.boardContext());
  }

  private sourceAtlasBoardLines(nowMs: number): string[] {
    const hasSocialSummaryLine = this.socialChannelBoardLines().length > 0;
    const atlas = this.buildCurrentSourceAtlas(nowMs, { dedupeSocialSummary: hasSocialSummaryLine });
    return atlas.promptBlock ? [atlas.promptBlock] : [];
  }

  private socialChannelBoardLines(): string[] {
    return buildSocialChannelBoardLines(this.currentSocialSnapshots());
  }

  private formatQuotasReport(got: ReadonlyArray<{ id: string; value: HostQuotasResult }>, failed: readonly string[]): string {
    return formatQuotasReport(got, failed, this.now(), (id) => this.deviceName(id));
  }

  private async collectAlertsReport(input: Record<string, unknown>): Promise<string> {
    return collectAlertsReport(input, {
      now: this.now(),
      devices: this.host.devices(),
      agents: this.host.agents(),
      items: this.items,
      reminders: this.reminders,
      reasons: this.reasons,
      workspace: this.workspace,
      resolveDevice: (ref) => this.resolveDevice(ref),
      deviceName: (id) => this.deviceName(id),
      agentByKey: (key) => this.agentByKey(key),
      handleByKey: (key) => this.handleByKey(key),
      recentNotices: (sinceMs, limit) => this.store.noticesSince<Notice>(sinceMs, limit),
      queryLogs: this.host.logs ? (q) => this.host.logs!(q) : undefined,
      askHost: (dev, method, params, timeoutMs) => this.ask(dev, method, params, timeoutMs),
    });
  }

  /** Notices a phone missed while its push channel was down. */
  noticesSince(since: number): Notice[] {
    return this.store.noticesSince<Notice>(Math.max(since, this.now() - 86_400_000), 20);
  }
}

// ---------------------------------------------------------------------------
// Built-in Tools (`computer_act` stays anchored here for source-contract checks)
// ---------------------------------------------------------------------------

const COMPUTER_ACT_TOOL: ToolDef = {
  name: "computer_act",
  description:
    "操控已授权电脑或手机。先 get_app_state({ app, includeOCR: true }) 观察；点击文字优先 click({ app, ocrTarget })；长文本、多行或命令优先 paste({ app, text, format: \"text\" })；多步用 run_actions({ app, actions: [{ method: \"click\", ocrTarget }], includeOCR: true })。GPU/Canvas 或空 AX 树勿循环重试，改用 get_app_state({app, includeScreenshot: true})；网页用 `browser_act`；遇急停、登录、支付或授权必须停下告知用户。",
  input_schema: {
    type: "object",
    properties: {
      device: { type: "string", description: "完整电脑名或设备 ID，多机时遵守用户明确指向，不能猜测或改用其他电脑" },
      tool: {
        type: "string",
        description:
          "OpenCU 工具名：list_apps / get_app_state / activate_app / click / drag / type_text / paste / press_key / scroll / set_value / select_text / perform_secondary_action / run_actions / agent_desktop / open_url",
      },
      args: { type: "object", description: "指定 app；回车用 Return。批次每步用 method，可用 guard 和 until；坐标须新截图。步骤失败时先重读状态，不重放。" },
      target: { type: "string", description: "host 或 android:<序列号>" },
      session_id: { type: "string" },
      approvedActionId: { type: "string", description: "仅在用户批准操作卡后使用；原参数一次有效。" },
    },
    required: ["tool"],
  },
};

const TOOLS: ToolDef[] = buildBuiltinTools(COMPUTER_ACT_TOOL);

const VERDICT_TITLE: Record<NoticeVerdict, string> = {
  ok: "跑完了",
  running: "还在跑",
  progress: "有进展",
  decide: "等你",
  paused: "等恢复",
  stopped: "已停下",
  failed: "出错了",
};

function newId(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${randomUUID().slice(0, 6)}`;
}
